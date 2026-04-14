#!/usr/bin/env node

/**
 * Seed script: reads from local SQLite (~/.cf-docs/vectors.db)
 * and POSTs batches to the deployed Worker's admin endpoints.
 *
 * Usage:
 *   node scripts/seed.mjs [--url https://cf-docs-mcp.YOUR.workers.dev] [--secret YOUR_SEED_SECRET]
 *
 * For local dev:
 *   node scripts/seed.mjs --url http://localhost:8787
 */

import Database from 'better-sqlite3';
import { join } from 'path';
import { homedir } from 'os';

const DB_PATH = join(homedir(), '.cf-docs', 'vectors.db');
const BATCH_SIZE = 100; // rows per POST (keep payloads manageable with base64 BLOBs)
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 2000;

// Parse CLI args
const args = process.argv.slice(2);
let workerUrl = 'http://localhost:8787';
let seedSecret = '';
let resumeFrom = 0;

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--url' && args[i + 1]) workerUrl = args[++i];
  if (args[i] === '--secret' && args[i + 1]) seedSecret = args[++i];
  if (args[i] === '--resume' && args[i + 1]) resumeFrom = parseInt(args[++i]);
}

function bufferToBase64(buf) {
  if (!buf) return null;
  return Buffer.from(buf).toString('base64');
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
          console.error(`\n  Retry ${attempt + 1}: ${resp.status} ${text.slice(0, 100)}`);
          await new Promise(r => setTimeout(r, RETRY_DELAY_MS * (attempt + 1)));
          continue;
        }
        throw new Error(`POST ${endpoint} failed (${resp.status}): ${text}`);
      }

      return resp.json();
    } catch (err) {
      if (attempt < MAX_RETRIES - 1 && (err.code === 'EPIPE' || err.cause?.code === 'EPIPE' || err.message?.includes('fetch failed'))) {
        console.error(`\n  Retry ${attempt + 1}: ${err.message}`);
        await new Promise(r => setTimeout(r, RETRY_DELAY_MS * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }

  return resp.json();
}

async function seedChunks(db) {
  const total = db.prepare('SELECT COUNT(*) as count FROM chunks').get().count;
  console.log(`Seeding ${total} chunks...`);

  let offset = resumeFrom;
  let totalInserted = resumeFrom;

  while (offset < total) {
    const rows = db.prepare(`
      SELECT id, product, file_path, title, heading_hierarchy, content, chunk_index,
             url, pcx_content_type, embedding, hyde_questions, hyde_embedding
      FROM chunks
      ORDER BY id
      LIMIT ? OFFSET ?
    `).all(BATCH_SIZE, offset);

    if (rows.length === 0) break;

    const chunks = rows.map(row => ({
      id: row.id,
      product: row.product,
      file_path: row.file_path,
      title: row.title,
      heading_hierarchy: row.heading_hierarchy,
      content: row.content,
      chunk_index: row.chunk_index,
      url: row.url,
      pcx_content_type: row.pcx_content_type,
      embedding: bufferToBase64(row.embedding),
      hyde_questions: row.hyde_questions,
      hyde_embedding: bufferToBase64(row.hyde_embedding),
    }));

    const result = await postBatch('/admin/seed-chunks', { chunks });
    totalInserted += result.inserted;
    offset += rows.length;

    const pct = ((offset / total) * 100).toFixed(1);
    process.stdout.write(`\r  Chunks: ${totalInserted}/${total} (${pct}%)`);
  }

  console.log(`\n  Done: ${totalInserted} chunks seeded.`);
}

async function seedGlossary(db) {
  const rows = db.prepare(`
    SELECT id, product, term, definition, associated_products, embedding
    FROM glossary
  `).all();

  console.log(`Seeding ${rows.length} glossary entries...`);

  const entries = rows.map(row => ({
    id: row.id,
    product: row.product,
    term: row.term,
    definition: row.definition,
    associated_products: row.associated_products,
    embedding: bufferToBase64(row.embedding),
  }));

  // Glossary is small enough for a single batch
  const result = await postBatch('/admin/seed-glossary', { entries });
  console.log(`  Done: ${result.inserted} glossary entries seeded.`);
}

async function main() {
  console.log(`Reading from: ${DB_PATH}`);
  console.log(`Posting to:   ${workerUrl}\n`);

  const db = new Database(DB_PATH, { readonly: true });

  try {
    await seedChunks(db);
    await seedGlossary(db);

    // Verify
    console.log('\nVerifying...');
    const headers = {};
    if (seedSecret) headers['Authorization'] = `Bearer ${seedSecret}`;
    const statusResp = await fetch(`${workerUrl}/admin/status`, { headers });
    const status = await statusResp.json();
    console.log('Remote status:', status);
  } finally {
    db.close();
  }
}

main().catch(err => {
  console.error('Seed failed:', err);
  process.exit(1);
});
