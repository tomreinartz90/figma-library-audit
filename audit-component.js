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

// --- helpers
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const limit = pLimit(5); // concurrency to play nicely with rate limits

async function getFile(key, params = {}) {
    const { data } = await API.get(`/files/${key}`, { params });
    return data;
}

async function getFileNodes(key, ids) {
    // Figma allows up to ~300 ids per call; we’ll batch just in case
    const chunks = [];
    const batchSize = 150;
    for (let i = 0; i < ids.length; i += batchSize) {
        chunks.push(ids.slice(i, i + batchSize));
    }
    const results = { nodes: {}, components: {} };
    for (const chunk of chunks) {
        const params = { ids: chunk.join(',') };
        const { data } = await API.get(`/files/${key}/nodes`, { params });
        Object.assign(results.nodes, data.nodes || {});
        Object.assign(results.components, data.components || {});
        await sleep(500); // tiny backoff
    }
    return results;
}

async function getPublishedComponentMeta(componentKey) {
    // Returns data including the source file key
    const { data } = await API.get(`/components/${componentKey}`);
    return data.meta; // { key, file_key, node_id, name, ... }
}

async function getFileName(fileKey) {
    const { name } = await getFile(fileKey, { depth: 1 });
    return name;
}

// Walk the document tree and collect Instance nodes
function collectInstanceNodes(node, out = []) {
    if (!node) return out;
    if (node.type === 'INSTANCE') out.push(node);
    if (node.children) {
        for (const child of node.children) collectInstanceNodes(child, out);
    }
    return out;
}

(async () => {
    console.log('Fetching file...');
    const file = await getFile(FILE_KEY);
    const root = file.document;

    console.log('Collecting instances...');
    const instances = collectInstanceNodes(root);

    if (instances.length === 0) {
        console.log('No component instances found.');
        return;
    }

    // We need to map each instance → its published component key
    // /files/:key/nodes returns a "components" map that helps link instances to components
    // We’ll query using the instance node IDs.
    const instanceIds = instances.map((n) => n.id);
    console.log(`Resolving ${instanceIds.length} instances to main components...`);
    const { components: instanceToComponentMeta } = await getFileNodes(FILE_KEY, instanceIds);

    // Build a map of componentKey -> { name, instanceCount, libraryFileKey, libraryName }
    const componentUsage = new Map();

    // Step 1: count instances by component key
    for (const inst of instances) {
        const meta = instanceToComponentMeta[inst.id];
        // meta may be undefined for odd edge cases (unpublished, detached, or legacy links)
        const componentKey = meta?.key || null;
        const componentName = meta?.name || '(unknown component)';
        const key = componentKey || `UNRESOLVED:${componentName}`;

        const entry = componentUsage.get(key) || {
            componentName,
            instanceCount: 0,
            componentKey: componentKey,
            libraryFileKey: null,
            libraryName: null,
        };
        entry.instanceCount += 1;
        componentUsage.set(key, entry);
    }

    // Step 2: for all resolvable published components, fetch their library file key & name
    const resolvableKeys = [...componentUsage.values()]
        .filter((e) => e.componentKey)
        .map((e) => e.componentKey);

    // De-dupe
    const uniqueKeys = [...new Set(resolvableKeys)];

    console.log(`Fetching metadata for ${uniqueKeys.length} published components...`);
    const keyToFileKey = new Map();

    await Promise.all(
        uniqueKeys.map((k) =>
            limit(async () => {
                try {
                    const meta = await getPublishedComponentMeta(k);
                    keyToFileKey.set(k, meta.file_key);
                } catch {
                    // If the component isn’t published or token lacks team library scope,
                    // leave it unresolved; it will appear under UNRESOLVED in the report.
                }
            })
        )
    );

    // Resolve library names (file names) for each file key
    const fileKeys = [...new Set([...keyToFileKey.values()].filter(Boolean))];
    const fileKeyToName = new Map();

    console.log(`Fetching library names for ${fileKeys.length} files...`);
    await Promise.all(
        fileKeys.map((fk) =>
            limit(async () => {
                try {
                    const name = await getFileName(fk);
                    fileKeyToName.set(fk, name);
                } catch {
                    // leave missing
                }
            })
        )
    );

    // Fill in library info
    for (const entry of componentUsage.values()) {
        if (entry.componentKey && keyToFileKey.has(entry.componentKey)) {
            const libKey = keyToFileKey.get(entry.componentKey);
            entry.libraryFileKey = libKey || null;
            entry.libraryName = (libKey && fileKeyToName.get(libKey)) || null;
        }
    }

    // Produce CSV
    const rows = [
        ['component_name', 'component_key', 'instance_count', 'library_name', 'library_file_key'],
        ...[...componentUsage.values()]
            .sort((a, b) => b.instanceCount - a.instanceCount)
            .map((e) => [
                e.componentName,
                e.componentKey || '',
                e.instanceCount,
                e.libraryName || '',
                e.libraryFileKey || '',
            ]),
    ];

    const outPath = path.join(process.cwd(), `figma-library-usage-${FILE_KEY}.csv`);
    await new Promise((resolve, reject) =>
        stringify(rows, (err, csv) => {
            if (err) return reject(err);
            fs.writeFileSync(outPath, csv, 'utf8');
            resolve();
        })
    );

    // Console summary grouped by library
    const byLibrary = new Map();
    for (const e of componentUsage.values()) {
        const key = e.libraryName || 'UNRESOLVED / Local / Unpublished';
        const arr = byLibrary.get(key) || [];
        arr.push(e);
        byLibrary.set(key, arr);
    }

    console.log('\n=== Components by Library ===');
    for (const [lib, arr] of byLibrary) {
        const total = arr.reduce((s, e) => s + e.instanceCount, 0);
        console.log(`\n• ${lib} — ${total} instance(s)`);
        for (const e of arr.sort((a, b) => b.instanceCount - a.instanceCount).slice(0, 20)) {
            console.log(`   - ${e.componentName} (${e.instanceCount}) ${e.componentKey ? '' : '[unpublished/remote unresolved]'}`);
        }
        if (arr.length > 20) console.log(`   …and ${arr.length - 20} more`);
    }

    console.log(`\nCSV written: ${outPath}`);
})().catch((err) => {
    console.error('Failed:', err?.response?.data || err.message);
    process.exit(1);
});
