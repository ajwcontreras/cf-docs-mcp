#!/usr/bin/env node

/**
 * Seed your Worker from the pre-built data in the repo's data/ directory.
 * No external downloads, no API keys needed — just the repo and a deployed Worker.
 *
 * Usage:
 *   node scripts/seed-from-data.mjs --url https://your-worker.workers.dev [--secret YOUR_SECRET]
 */

import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, '..', 'data');
const SEED_BATCH_SIZE = 100;
const MAX_RETRIES = 3;

const args = process.argv.slice(2);
let workerUrl = '';
let seedSecret = '';

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--url' && args[i + 1]) workerUrl = args[++i];
  if (args[i] === '--secret' && args[i + 1]) seedSecret = args[++i];
}

if (!workerUrl) {
  console.error('Usage: node scripts/seed-from-data.mjs --url https://your-worker.workers.dev [--secret SECRET]');
  process.exit(1);
}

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
          console.error(`\n  Retry ${attempt + 1}: ${resp.status}`);
          await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
          continue;
        }
        throw new Error(`${endpoint} failed (${resp.status}): ${text.slice(0, 200)}`);
      }
      return resp.json();
    } catch (err) {
      if (attempt < MAX_RETRIES - 1 && (err.cause?.code === 'EPIPE' || err.message?.includes('fetch failed'))) {
        console.error(`\n  Retry ${attempt + 1}: ${err.message}`);
        await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

function readNdjson(filePath) {
  return readFileSync(filePath, 'utf-8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
}

async function main() {
  const manifest = JSON.parse(readFileSync(join(DATA_DIR, 'manifest.json'), 'utf-8'));

  console.log(`Data:   ${DATA_DIR}`);
  console.log(`Target: ${workerUrl}`);
  console.log(`\n  ${manifest.chunks.total} chunks in ${manifest.chunks.shards.length} shards`);
  console.log(`  ${manifest.glossary.total} glossary entries`);
  console.log(`  ${manifest.embedding_model} (${manifest.embedding_dims} dims)\n`);

  // Seed chunks
  let totalSeeded = 0;
  for (const shard of manifest.chunks.shards) {
    const shardFile = shard.name.replace('.gz', ''); // plain NDJSON, no compression
    const filePath = join(DATA_DIR, shardFile);
    process.stdout.write(`Loading ${shardFile}...`);
    const rows = readNdjson(filePath);
    process.stdout.write(` ${rows.length} rows\n`);

    for (let i = 0; i < rows.length; i += SEED_BATCH_SIZE) {
      const batch = rows.slice(i, i + SEED_BATCH_SIZE);
      await postBatch('/admin/seed-chunks', { chunks: batch });
      totalSeeded += batch.length;
      process.stdout.write(`\r  Seeded ${totalSeeded}/${manifest.chunks.total}`);
    }
    console.log('');
  }

  // Seed glossary
  console.log(`\nLoading glossary...`);
  const glossaryFile = manifest.glossary.file.replace('.gz', '');
  const glossaryRows = readNdjson(join(DATA_DIR, glossaryFile));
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
