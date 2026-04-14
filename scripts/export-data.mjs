#!/usr/bin/env node

/**
 * Export the local SQLite DB into gzipped NDJSON shards for distribution.
 * Each shard is ~50MB compressed. Upload them to GitHub Releases, R2, or any CDN.
 *
 * Usage:
 *   node scripts/export-data.mjs [--output ./data]
 *
 * Output:
 *   data/chunks-001.ndjson.gz   (~50MB each)
 *   data/chunks-002.ndjson.gz
 *   ...
 *   data/glossary.ndjson.gz     (tiny)
 *   data/manifest.json          (shard list + counts)
 */

import Database from 'better-sqlite3';
import { createWriteStream, mkdirSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { createGzip } from 'zlib';
import { pipeline } from 'stream/promises';
import { Readable } from 'stream';

const DB_PATH = join(homedir(), '.cf-docs', 'vectors.db');
const ROWS_PER_SHARD = 2000; // ~50MB compressed per shard

const args = process.argv.slice(2);
let outDir = './data';
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--output' && args[i + 1]) outDir = args[++i];
}

mkdirSync(outDir, { recursive: true });

function bufferToBase64(buf) {
  if (!buf) return null;
  return Buffer.from(buf).toString('base64');
}

async function exportChunks(db) {
  const total = db.prepare('SELECT COUNT(*) as c FROM chunks').get().c;
  console.log(`Exporting ${total} chunks...`);

  let offset = 0;
  let shardNum = 0;
  const shards = [];

  while (offset < total) {
    shardNum++;
    const shardName = `chunks-${String(shardNum).padStart(3, '0')}.ndjson.gz`;
    const shardPath = join(outDir, shardName);

    const rows = db.prepare(`
      SELECT id, product, file_path, title, heading_hierarchy, content, chunk_index,
             url, pcx_content_type, embedding, hyde_questions, hyde_embedding
      FROM chunks ORDER BY id LIMIT ? OFFSET ?
    `).all(ROWS_PER_SHARD, offset);

    const lines = rows.map(r => JSON.stringify({
      id: r.id,
      product: r.product,
      file_path: r.file_path,
      title: r.title,
      heading_hierarchy: r.heading_hierarchy,
      content: r.content,
      chunk_index: r.chunk_index,
      url: r.url,
      pcx_content_type: r.pcx_content_type,
      embedding: bufferToBase64(r.embedding),
      hyde_questions: r.hyde_questions,
      hyde_embedding: bufferToBase64(r.hyde_embedding),
    })).join('\n') + '\n';

    const gzip = createGzip({ level: 6 });
    const out = createWriteStream(shardPath);
    await pipeline(Readable.from(lines), gzip, out);

    shards.push({ name: shardName, rows: rows.length });
    offset += rows.length;
    process.stdout.write(`\r  Shard ${shardNum}: ${offset}/${total} chunks`);
  }

  console.log(`\n  ${shardNum} shards written.`);
  return shards;
}

async function exportGlossary(db) {
  const rows = db.prepare('SELECT id, product, term, definition, associated_products, embedding FROM glossary').all();
  console.log(`Exporting ${rows.length} glossary entries...`);

  const lines = rows.map(r => JSON.stringify({
    id: r.id,
    product: r.product,
    term: r.term,
    definition: r.definition,
    associated_products: r.associated_products,
    embedding: bufferToBase64(r.embedding),
  })).join('\n') + '\n';

  const shardPath = join(outDir, 'glossary.ndjson.gz');
  const gzip = createGzip({ level: 6 });
  const out = createWriteStream(shardPath);
  await pipeline(Readable.from(lines), gzip, out);

  console.log(`  glossary.ndjson.gz written.`);
  return rows.length;
}

async function main() {
  const db = new Database(DB_PATH, { readonly: true });

  const chunkShards = await exportChunks(db);
  const glossaryCount = await exportGlossary(db);

  const totalChunks = chunkShards.reduce((sum, s) => sum + s.rows, 0);
  const manifest = {
    version: '1.0.0',
    exported_at: new Date().toISOString(),
    chunks: { total: totalChunks, shards: chunkShards },
    glossary: { total: glossaryCount, file: 'glossary.ndjson.gz' },
    embedding_model: 'text-embedding-3-large',
    embedding_dims: 3072,
  };

  const { writeFileSync } = await import('fs');
  writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

  console.log(`\nManifest: ${join(outDir, 'manifest.json')}`);
  console.log(`Total: ${totalChunks} chunks + ${glossaryCount} glossary in ${chunkShards.length} shards`);

  db.close();
}

main().catch(err => { console.error(err); process.exit(1); });
