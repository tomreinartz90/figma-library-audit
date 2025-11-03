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
const backoff = (ms) => new Promise(r => setTimeout(r, ms));

// ---- API helpers
async function getFile(key, params = {}) {
    const { data } = await API.get(`/files/${key}`, { params });
    return data;
}

async function getFileNodes(key, ids) {
    // Batch page IDs; merge nodes[id].components into a single map
    const batchSize = 100;
    const chunks = [];
    for (let i = 0; i < ids.length; i += batchSize) chunks.push(ids.slice(i, i + batchSize));

    const all = { nodes: {}, components: {} };
    for (const chunk of chunks) {
        const { data } = await API.get(`/files/${key}/nodes`, { params: { ids: chunk.join(',') } });
        Object.assign(all.nodes, data.nodes || {});
        // IMPORTANT: components are nested under each node entry, not top-level
        for (const nodeEntry of Object.values(data.nodes || {})) {
            if (nodeEntry && nodeEntry.components) {
                Object.assign(all.components, nodeEntry.components);
            }
        }
        await backoff(80);
    }
    return all;
}

async function getComponentMetaByKey(componentKey) {
    // Requires library_assets:read
    const { data } = await API.get(`/components/${componentKey}`);
    return data.meta; // { key, file_key, node_id, name, ... }
}

async function getFileNameByKey(fileKey) {
    const data = await getFile(fileKey, { depth: 1 });
    return data.name;
}

// ---- tree utils
function collectPages(fileDocument) {
    return (fileDocument.children || []).filter(n => n.type === 'CANVAS');
}

function walk(node, out = []) {
    if (!node) return out;
    if (node.type === 'INSTANCE') out.push(node);
    if (node.children) for (const c of node.children) walk(c, out);
    return out;
}

// ---- main
(async () => {
    console.log('Fetching page list…');
    const file = await getFile(FILE_KEY, { depth: 2 }); // pages + top-level frames
    const pages = collectPages(file.document);
    const pageIds = pages.map(p => p.id);

    console.log(`Fetching ${pageIds.length} page payload(s)…`);
    const { nodes, components: pageComponentsMap } = await getFileNodes(FILE_KEY, pageIds);

    // Gather all instances across all fetched pages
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

    // Build a map of local component node_id -> {name,key,...} (from nodes[id].components)
    const componentNodeIdToMeta = new Map();
    for (const [nodeId, meta] of Object.entries(pageComponentsMap || {})) {
        componentNodeIdToMeta.set(nodeId, meta); // meta includes .key and .name for local or remote mains
    }

    // Reduce: componentKey -> usage entry
    const usage = new Map();

    for (const inst of instances) {
        // Instances expose componentId (node id of main) in REST payload.
        const mainNodeId = inst.componentId || inst.mainComponentId || null;
        let compName = '(unknown component)';
        let compKey = null;

        if (mainNodeId && componentNodeIdToMeta.has(mainNodeId)) {
            const meta = componentNodeIdToMeta.get(mainNodeId);
            compName = meta.name || compName;
            compKey = meta.key || null; // key exists for published (including remote) mains
        }

        const mapKey = compKey || `UNRESOLVED:${compName}`;
        const entry = usage.get(mapKey) || {
            componentName: compName,
            componentKey: compKey,
            instanceCount: 0,
            libraryFileKey: null,
            libraryName: null,
        };
        entry.instanceCount += 1;
        usage.set(mapKey, entry);
    }

    // Resolve library file keys for all resolvable component keys
    const distinctKeys = [...usage.values()]
        .map(e => e.componentKey)
        .filter(Boolean);
    const uniqueKeys = [...new Set(distinctKeys)];

    console.log(`Resolving ${uniqueKeys.length} component key(s) to library files…`);
    const keyToFileKey = new Map();

    await Promise.all(uniqueKeys.map(key =>
        limit(async () => {
            try {
                const meta = await getComponentMetaByKey(key);
                keyToFileKey.set(key, meta.file_key || null);
            } catch (e) {
                // Likely missing scope or unpublished; leave unresolved
            }
        })
    ));

    // Resolve file names for libraries
    const uniqueFileKeys = [...new Set([...keyToFileKey.values()].filter(Boolean))];
    const fileKeyToName = new Map();

    console.log(`Fetching ${uniqueFileKeys.length} library name(s)…`);
    await Promise.all(uniqueFileKeys.map(fk =>
        limit(async () => {
            try {
                const name = await getFileNameByKey(fk);
                fileKeyToName.set(fk, name);
            } catch (e) { /* ignore */ }
        })
    ));

    // Fill library info onto usage
    for (const entry of usage.values()) {
        if (entry.componentKey && keyToFileKey.has(entry.componentKey)) {
            const fk = keyToFileKey.get(entry.componentKey);
            entry.libraryFileKey = fk || null;
            entry.libraryName = (fk && fileKeyToName.get(fk)) || null;
        }
    }

    // Emit CSV
    const rows = [
        ['component_name', 'component_key', 'instance_count', 'library_name', 'library_file_key'],
        ...[...usage.values()]
            .sort((a, b) => b.instanceCount - a.instanceCount)
            .map(e => [e.componentName, e.componentKey || '', e.instanceCount, e.libraryName || '', e.libraryFileKey || '']),
    ];

    const out = path.join(process.cwd(), `figma-library-usage-${FILE_KEY}.csv`);
    await new Promise((resolve, reject) =>
        stringify(rows, (err, csv) => (err ? reject(err) : (fs.writeFileSync(out, csv, 'utf8'), resolve())))
    );

    // Console summary
    const byLib = new Map();
    for (const e of usage.values()) {
        const k = e.libraryName || 'UNRESOLVED / Local / Unpublished';
        const arr = byLib.get(k) || [];
        arr.push(e);
        byLib.set(k, arr);
    }

    console.log('\n=== Components by Library ===');
    for (const [lib, arr] of byLib) {
        const total = arr.reduce((s, e) => s + e.instanceCount, 0);
        console.log(`\n• ${lib} — ${total} instance(s)`);
        for (const e of arr.sort((a, b) => b.instanceCount - a.instanceCount).slice(0, 20)) {
            console.log(`   - ${e.componentName} (${e.instanceCount}) ${e.componentKey ? '' : '[unresolved]'}`);
        }
        if (arr.length > 20) console.log(`   …and ${arr.length - 20} more`);
    }

    console.log(`\nCSV written: ${out}`);
})().catch(err => {
    console.error('Failed:', err?.response?.data || err.message);
    process.exit(1);
});
