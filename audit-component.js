#!/usr/bin/env node
import {config} from "dotenv";

/**
 * Figma Library Usage Auditor
 * - Lists all component instances used in a file
 * - Resolves each to its published component + source library (file)
 * - Emits CSV: component_name,component_key,instance_count,library_name,library_file_key
 *
 * Requirements:
 *   FIGMA_TOKEN, FILE_KEY in env (.env or process env)
 *
 * Notes:
 * - Uses:
 *   GET /v1/files/:key
 *   GET /v1/files/:key/nodes?ids=...
 *   GET /v1/components/:key
 *   GET /v1/files/:key  (for library file name)
 */
import fs from "fs";

import path from "path";

import axios from "axios";

import {stringify} from "csv-stringify";

import pLimit from "p-limit";
// --- config
config();
const FIGMA_TOKEN = process.env.FIGMA_TOKEN;
const FILE_KEY = process.env.FILE_KEY;
if (!FIGMA_TOKEN || !FILE_KEY) {
    console.error('Set FIGMA_TOKEN and FILE_KEY in environment variables.');
    process.exit(1);
}
const API = axios.create({
    baseURL: 'https://api.figma.com/v1',
    headers: { 'X-Figma-Token': FIGMA_TOKEN },
    timeout: 60_000,
});

const limit = pLimit(6);
const nap = (ms) => new Promise(r => setTimeout(r, ms));

// ---------- API helpers
async function getFile(key, params = {}) {
    const { data } = await API.get(`/files/${key}`, { params });
    return data;
}
async function getFileNodes(fileKey, ids) {
    const batchSize = 100;
    const chunks = [];
    for (let i = 0; i < ids.length; i += batchSize) chunks.push(ids.slice(i, i + batchSize));
    const merged = { nodes: {}, components: {} };
    for (const chunk of chunks) {
        const { data } = await API.get(`/files/${fileKey}/nodes`, { params: { ids: chunk.join(',') } });
        Object.assign(merged.nodes, data.nodes || {});
        // components live under each node entry:
        for (const nodeEntry of Object.values(data.nodes || {})) {
            if (nodeEntry && nodeEntry.components) Object.assign(merged.components, nodeEntry.components);
        }
        await nap(80);
    }
    return merged;
}
async function getComponentMetaByKey(componentKey) {
    const { data } = await API.get(`/components/${componentKey}`);
    return data.meta; // { key, file_key, node_id, name, ... }
}

// Caches to avoid redundant calls
const nodeCache = new Map(); // key: `${fileKey}:${nodeId}` -> {document: {...}}
async function getNode(fileKey, nodeId) {
    const cacheKey = `${fileKey}:${nodeId}`;
    if (nodeCache.has(cacheKey)) return nodeCache.get(cacheKey);
    const { nodes } = await getFileNodes(fileKey, [nodeId]);
    const node = nodes?.[nodeId];
    nodeCache.set(cacheKey, node || null);
    return node || null;
}

async function getFileName(fileKey) {
    const data = await getFile(fileKey, { depth: 1 });
    return data.name;
}

// ---------- tree utils
function collectPages(fileDocument) {
    return (fileDocument.children || []).filter(n => n.type === 'CANVAS');
}
function walk(node, out = []) {
    if (!node) return out;
    if (node.type === 'INSTANCE') out.push(node);
    if (node.children) for (const c of node.children) walk(c, out);
    return out;
}

// Heuristic fallback: try to split a variant-ish name into base + variant if no componentSet
function splitVariantish(name) {
    if (!name) return { base: '(unknown)', variant: '' };
    // Common patterns: "Button / Size=Small, State=Default" or "button/primary/..." or "Badge"
    const hasPropsComma = name.includes('=') && name.includes(',');
    if (name.includes(' / ')) {
        const [base, ...rest] = name.split(' / ');
        return { base: base.trim(), variant: rest.join(' / ').trim() };
    }
    if (name.includes('/')) {
        const [base, ...rest] = name.split('/');
        return { base: base.trim(), variant: rest.join('/').trim() };
    }
    if (hasPropsComma) {
        return { base: name.split(',')[0].split('=')[0].trim(), variant: name.trim() };
    }
    return { base: name.trim(), variant: '' };
}

// ---------- main
(async () => {
    console.log('Fetching pages…');
    const file = await getFile(FILE_KEY, { depth: 2 });
    const pages = collectPages(file.document);
    const pageIds = pages.map(p => p.id);

    console.log(`Fetching ${pageIds.length} page payload(s)…`);
    const { nodes, components: pageComponentsMap } = await getFileNodes(FILE_KEY, pageIds);

    // Gather instances on each page
    const instances = [];
    for (const pageId of pageIds) {
        const pageDoc = nodes?.[pageId]?.document;
        if (!pageDoc) continue;
        walk(pageDoc, instances);
    }
    if (instances.length === 0) {
        console.log('No component instances found.');
        return;
    }

    // Map: main component nodeId in THIS file -> { name, key }
    const nodeIdToComponentMeta = new Map(Object.entries(pageComponentsMap || {}));

    // We’ll aggregate by a composite identity so variants roll up by base name:
    // Identity = componentKey (if any) else mainComponentNodeId
    const usage = new Map(); // id -> { baseName, variantName, componentKey, libraryFileKey, libraryName, instanceCount }

    // Caches for remote metas and library resolution
    const keyToRemoteMeta = new Map(); // componentKey -> { file_key, node_id, name }
    const keyToLibraryFileKey = new Map(); // componentKey -> file_key
    const fileKeyToName = new Map(); // file_key -> name
    const componentSetNameCache = new Map(); // `${fileKey}:${componentSetId}` -> name

    // Resolve base+variant names for a single instance
    async function resolveNamesForInstance(inst) {
        // 1) Try to find the main component metadata from page map
        const mainNodeId = inst.componentId || inst.mainComponentId || null;
        const localMeta = mainNodeId ? nodeIdToComponentMeta.get(mainNodeId) : null;
        const componentKey = localMeta?.key || null;         // if published
        const variantName = localMeta?.name || '(unknown variant)';

        // 2) If published (componentKey), hop to remote file to get the component set name
        if (componentKey) {
            if (!keyToRemoteMeta.has(componentKey)) {
                try {
                    const meta = await getComponentMetaByKey(componentKey); // includes file_key & node_id (of main)
                    keyToRemoteMeta.set(componentKey, meta);
                    keyToLibraryFileKey.set(componentKey, meta.file_key || null);
                } catch {
                    keyToRemoteMeta.set(componentKey, null);
                    keyToLibraryFileKey.set(componentKey, null);
                }
            }
            const remote = keyToRemoteMeta.get(componentKey);
            if (remote && remote.file_key && remote.node_id) {
                // fetch the main component node in its source file
                const mainNode = await getNode(remote.file_key, remote.node_id);
                const compDoc = mainNode?.document;
                const componentSetId = compDoc?.componentSetId || null;

                if (componentSetId) {
                    const cacheKey = `${remote.file_key}:${componentSetId}`;
                    if (!componentSetNameCache.has(cacheKey)) {
                        const setNode = await getNode(remote.file_key, componentSetId);
                        const setName = setNode?.document?.name || '(unknown)';
                        componentSetNameCache.set(cacheKey, setName);
                    }
                    const baseName = componentSetNameCache.get(`${remote.file_key}:${componentSetId}`);
                    return { baseName, variantName, componentKey, libraryFileKey: remote.file_key };
                }

                // No component set? Single component without variants—use its node name as base
                const fallbackName = compDoc?.name || remote.name || '(unknown)';
                const { base, variant } = splitVariantish(fallbackName);
                return { baseName: base, variantName: variant || variantName, componentKey, libraryFileKey: remote.file_key };
            }

            // Remote meta failed — fall back to splitting the local variant name
            const { base, variant } = splitVariantish(variantName);
            return { baseName: base, variantName: variant, componentKey, libraryFileKey: null };
        }

        // 3) Not published (local main). Resolve base via this file’s main node -> componentSetId
        if (mainNodeId) {
            const mainNode = await getNode(FILE_KEY, mainNodeId);
            const compDoc = mainNode?.document;
            const componentSetId = compDoc?.componentSetId || null;
            if (componentSetId) {
                const cacheKey = `${FILE_KEY}:${componentSetId}`;
                if (!componentSetNameCache.has(cacheKey)) {
                    const setNode = await getNode(FILE_KEY, componentSetId);
                    const setName = setNode?.document?.name || '(unknown)';
                    componentSetNameCache.set(cacheKey, setName);
                }
                const baseName = componentSetNameCache.get(`${FILE_KEY}:${componentSetId}`);
                return { baseName, variantName, componentKey: null, libraryFileKey: null };
            }
            // Single local component (no variants)
            const fallback = compDoc?.name || variantName;
            const { base, variant } = splitVariantish(fallback);
            return { baseName: base, variantName: variant, componentKey: null, libraryFileKey: null };
        }

        // 4) Last resort
        const { base, variant } = splitVariantish(variantName);
        return { baseName: base, variantName: variant, componentKey: null, libraryFileKey: null };
    }

    console.log(`Resolving ${instances.length} instance(s) to base + variant names…`);
    await Promise.all(instances.map(inst => limit(async () => {
        const { baseName, variantName, componentKey, libraryFileKey } = await resolveNamesForInstance(inst);
        // identity for grouping: prefer componentKey, else baseName+variantName pair fallback by main node id is messy;
        // We group by componentKey when available, else by baseName + variantName string.
        const id = componentKey || `LOCAL:${baseName}::${variantName}`;
        const entry = usage.get(id) || {
            baseName, variantName, componentKey: componentKey || '',
            instanceCount: 0, libraryFileKey: libraryFileKey || '', libraryName: ''
        };
        entry.instanceCount += 1;
        // Harmonise base/variant if multiple instances provided slightly different strings
        if (!entry.baseName && baseName) entry.baseName = baseName;
        if (!entry.variantName && variantName) entry.variantName = variantName;
        if (!entry.libraryFileKey && libraryFileKey) entry.libraryFileKey = libraryFileKey;
        usage.set(id, entry);
    })));

    // Resolve library names
    const libKeys = [...new Set([...usage.values()].map(e => e.libraryFileKey).filter(Boolean))];
    await Promise.all(libKeys.map(fk => limit(async () => {
        if (!fileKeyToName.has(fk)) {
            try {
                const name = await getFileName(fk);
                fileKeyToName.set(fk, name);
            } catch { /* ignore */ }
        }
    })));
    for (const e of usage.values()) {
        e.libraryName = e.libraryFileKey ? (fileKeyToName.get(e.libraryFileKey) || '') : '';
    }

    // Emit CSV
    const rows = [
        ['base_component_name', 'variant_name', 'component_key', 'instance_count', 'library_name', 'library_file_key'],
        ...[...usage.values()]
            .sort((a, b) => b.instanceCount - a.instanceCount)
            .map(e => [e.baseName, e.variantName, e.componentKey, e.instanceCount, e.libraryName, e.libraryFileKey]),
    ];
    const outPath = path.join(process.cwd(), `figma-library-usage-${FILE_KEY}.csv`);
    await new Promise((resolve, reject) =>
        stringify(rows, (err, csv) => (err ? reject(err) : (fs.writeFileSync(outPath, csv, 'utf8'), resolve())))
    );

    // Console snapshot grouped by base component
    const byBase = new Map();
    for (const e of usage.values()) {
        const k = e.baseName || '(unknown)';
        const arr = byBase.get(k) || [];
        arr.push(e);
        byBase.set(k, arr);
    }
    console.log('\n=== Usage by Base Component ===');
    for (const [base, arr] of [...byBase.entries()].sort((a,b)=> {
        const ta = a[1].reduce((s, x) => s + x.instanceCount, 0);
        const tb = b[1].reduce((s, x) => s + x.instanceCount, 0);
        return tb - ta;
    }).slice(0, 20)) {
        const total = arr.reduce((s, x) => s + x.instanceCount, 0);
        console.log(`\n• ${base} — ${total}`);
        for (const e of arr.sort((a,b)=>b.instanceCount-a.instanceCount).slice(0,5)) {
            const lib = e.libraryName || 'local/unpublished';
            const v = e.variantName ? ` (${e.variantName})` : '';
            console.log(`   - ${e.componentKey || 'local'}${v} — ${e.instanceCount} [${lib}]`);
        }
    }

    console.log(`\nCSV written: ${outPath}`);
})().catch(err => {
    console.error('Failed:', err?.response?.data || err.message);
    process.exit(1);
});