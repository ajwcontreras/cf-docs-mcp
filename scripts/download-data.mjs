#!/usr/bin/env node

/**
 * Download pre-built data shards and seed them into your Worker.
 *
 * Usage:
 *   node scripts/download-data.mjs --url https://your-worker.workers.dev [--secret YOUR_SECRET]
 *
 * This downloads gzipped NDJSON shards from the data release URL,
 * decompresses them, and POSTs each batch to the Worker's seed endpoints.
 */

import { createGunzip } from 'zlib';
import { pipeline } from 'stream/promises';
import { Readable } from 'stream';

const args = process.argv.slice(2);
let workerUrl = '';
let seedSecret = '';
let dataBaseUrl = '';

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--url' && args[i + 1]) workerUrl = args[++i];
  if (args[i] === '--secret' && args[i + 1]) seedSecret = args[++i];
  if (args[i] === '--data-url' && args[i + 1]) dataBaseUrl = args[++i];
}

if (!workerUrl) {
  console.error('Usage: node scripts/download-data.mjs --url https://your-worker.workers.dev [--data-url https://...] [--secret SECRET]');
  process.exit(1);
}

// Default data URL — update this when you publish a release
if (!dataBaseUrl) {
  dataBaseUrl = 'https://github.com/AdrianWilliamsGH/cf-docs-mcp/releases/latest/download';
}

const SEED_BATCH_SIZE = 100;
const MAX_RETRIES = 3;

async function postBatch(endpoint, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (seedSecret) headers['Authorization'] = `Bearer ${seedSecret}`;
  const payload = JSON.stringify(body);

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      const resp = await fetch(`${workerUrl}${endpoint}`, {
        method: 'POST',
        headers,
        body: payload,
      });
      if (!resp.ok) {
        const text = await resp.text();
        if (attempt < MAX_RETRIES - 1) {
          console.error(`  Retry ${attempt + 1}: ${resp.status}`);
          await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
          continue;
        }
        throw new Error(`${endpoint} failed (${resp.status}): ${text.slice(0, 200)}`);
      }
      return resp.json();
    } catch (err) {
      if (attempt < MAX_RETRIES - 1 && err.message?.includes('fetch failed')) {
        console.error(`  Retry ${attempt + 1}: ${err.message}`);
        await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

async function downloadAndDecompress(url) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Download failed (${resp.status}): ${url}`);

  const chunks = [];
  const gunzip = createGunzip();

  // Collect decompressed data
  const decompressed = [];
  gunzip.on('data', (chunk) => decompressed.push(chunk));

  const body = resp.body;
  for await (const chunk of body) {
    gunzip.write(chunk);
  }

  await new Promise((resolve, reject) => {
    gunzip.end(() => resolve());
    gunzip.on('error', reject);
  });

  const text = Buffer.concat(decompressed).toString('utf-8');
  return text.trim().split('\n').map(line => JSON.parse(line));
}

async function main() {
  console.log(`Data source: ${dataBaseUrl}`);
  console.log(`Target:      ${workerUrl}\n`);

  // Download manifest
  console.log('Downloading manifest...');
  const manifestResp = await fetch(`${dataBaseUrl}/manifest.json`);
  if (!manifestResp.ok) throw new Error(`Failed to download manifest: ${manifestResp.status}`);
  const manifest = await manifestResp.json();

  console.log(`  ${manifest.chunks.total} chunks in ${manifest.chunks.shards.length} shards`);
  console.log(`  ${manifest.glossary.total} glossary entries`);
  console.log(`  Model: ${manifest.embedding_model} (${manifest.embedding_dims} dims)\n`);

  // Seed chunks shard by shard
  let totalSeeded = 0;
  for (const shard of manifest.chunks.shards) {
    console.log(`Downloading ${shard.name}...`);
    const rows = await downloadAndDecompress(`${dataBaseUrl}/${shard.name}`);
    console.log(`  ${rows.length} rows, seeding...`);

    // Batch POST
    for (let i = 0; i < rows.length; i += SEED_BATCH_SIZE) {
      const batch = rows.slice(i, i + SEED_BATCH_SIZE);
      await postBatch('/admin/seed-chunks', { chunks: batch });
      totalSeeded += batch.length;
      process.stdout.write(`\r  Seeded ${totalSeeded}/${manifest.chunks.total}`);
    }
    console.log('');
  }

  // Seed glossary
  console.log(`\nDownloading glossary...`);
  const glossaryRows = await downloadAndDecompress(`${dataBaseUrl}/${manifest.glossary.file}`);
  await postBatch('/admin/seed-glossary', { entries: glossaryRows });
  console.log(`  ${glossaryRows.length} glossary entries seeded.`);

  // Verify
  console.log('\nVerifying...');
  const headers = {};
  if (seedSecret) headers['Authorization'] = `Bearer ${seedSecret}`;
  const statusResp = await fetch(`${workerUrl}/admin/status`, { headers });
  const status = await statusResp.json();
  console.log('Remote status:', status);
  console.log('\nDone!');
}

main().catch(err => { console.error('Failed:', err.message); process.exit(1); });
