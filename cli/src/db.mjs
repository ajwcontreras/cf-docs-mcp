import Database from 'better-sqlite3';
import { mkdirSync, existsSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

const DB_DIR = join(homedir(), '.cf-docs');
const DB_PATH = join(DB_DIR, 'vectors.db');

let _db = null;

export function getDbPath() {
  return DB_PATH;
}

export function getDb() {
  if (_db) return _db;

  mkdirSync(DB_DIR, { recursive: true });
  _db = new Database(DB_PATH);

  _db.pragma('journal_mode = WAL');
  _db.pragma('synchronous = NORMAL');
  _db.pragma('cache_size = -64000'); // 64MB cache

  _db.exec(`
    CREATE TABLE IF NOT EXISTS chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product TEXT NOT NULL,
      file_path TEXT NOT NULL,
      title TEXT,
      heading_hierarchy TEXT,
      content TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      url TEXT,
      pcx_content_type TEXT,
      embedding BLOB,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_chunks_product ON chunks(product);
    CREATE INDEX IF NOT EXISTS idx_chunks_path ON chunks(file_path);
    CREATE INDEX IF NOT EXISTS idx_chunks_hash ON chunks(content_hash);

    CREATE TABLE IF NOT EXISTS glossary (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product TEXT NOT NULL,
      term TEXT NOT NULL,
      definition TEXT NOT NULL,
      associated_products TEXT,
      embedding BLOB,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_glossary_product ON glossary(product);
    CREATE INDEX IF NOT EXISTS idx_glossary_term ON glossary(term);

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  // Migrate: add HyDE columns if missing
  const cols = _db.pragma('table_info(chunks)').map(c => c.name);
  if (!cols.includes('hyde_questions')) {
    _db.exec(`
      ALTER TABLE chunks ADD COLUMN hyde_questions TEXT;
      ALTER TABLE chunks ADD COLUMN hyde_embedding BLOB;
    `);
  }
  if (!cols.includes('hyde_questions_browser')) {
    _db.exec(`ALTER TABLE chunks ADD COLUMN hyde_questions_browser TEXT;`);
  }

  return _db;
}


export function closeDb() {
  if (_db) {
    _db.close();
    _db = null;
  }
}

// --- Chunk operations ---

export function upsertChunk(chunk) {
  const db = getDb();
  const existing = db.prepare(
    'SELECT id FROM chunks WHERE file_path = ? AND chunk_index = ?'
  ).get(chunk.file_path, chunk.chunk_index);

  if (existing) {
    db.prepare(`
      UPDATE chunks SET
        product = ?, title = ?, heading_hierarchy = ?, content = ?,
        content_hash = ?, url = ?, pcx_content_type = ?, embedding = NULL
      WHERE id = ?
    `).run(
      chunk.product, chunk.title, chunk.heading_hierarchy, chunk.content,
      chunk.content_hash, chunk.url, chunk.pcx_content_type, existing.id
    );
    return existing.id;
  }

  const result = db.prepare(`
    INSERT INTO chunks (product, file_path, title, heading_hierarchy, content,
      chunk_index, content_hash, url, pcx_content_type)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    chunk.product, chunk.file_path, chunk.title, chunk.heading_hierarchy,
    chunk.content, chunk.chunk_index, chunk.content_hash, chunk.url,
    chunk.pcx_content_type
  );
  return result.lastInsertRowid;
}

export function bulkInsertChunks(chunks) {
  const db = getDb();
  const insert = db.prepare(`
    INSERT INTO chunks (product, file_path, title, heading_hierarchy, content,
      chunk_index, content_hash, url, pcx_content_type)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const tx = db.transaction((items) => {
    for (const c of items) {
      insert.run(
        c.product, c.file_path, c.title, c.heading_hierarchy,
        c.content, c.chunk_index, c.content_hash, c.url, c.pcx_content_type
      );
    }
  });
  tx(chunks);
}

export function getChunksWithoutEmbeddings(limit = 500) {
  return getDb().prepare(
    'SELECT id, content, heading_hierarchy, product FROM chunks WHERE embedding IS NULL LIMIT ?'
  ).all(limit);
}

export function updateEmbeddings(updates) {
  const db = getDb();
  const stmt = db.prepare('UPDATE chunks SET embedding = ? WHERE id = ?');
  const tx = db.transaction((items) => {
    for (const { id, embedding } of items) {
      stmt.run(embedding, id);
    }
  });
  tx(updates);
}

export function getAllEmbeddings(product = null) {
  const db = getDb();
  if (product) {
    return db.prepare(
      'SELECT id, product, file_path, title, heading_hierarchy, content, url, pcx_content_type, embedding FROM chunks WHERE embedding IS NOT NULL AND product = ?'
    ).all(product);
  }
  return db.prepare(
    'SELECT id, product, file_path, title, heading_hierarchy, content, url, pcx_content_type, embedding FROM chunks WHERE embedding IS NOT NULL'
  ).all();
}

export function getStats() {
  const db = getDb();
  const total = db.prepare('SELECT COUNT(*) as count FROM chunks').get().count;
  const embedded = db.prepare('SELECT COUNT(*) as count FROM chunks WHERE embedding IS NOT NULL').get().count;
  const products = db.prepare('SELECT DISTINCT product FROM chunks ORDER BY product').all().map(r => r.product);
  const glossaryCount = db.prepare('SELECT COUNT(*) as count FROM glossary').get().count;
  const glossaryEmbedded = db.prepare('SELECT COUNT(*) as count FROM glossary WHERE embedding IS NOT NULL').get().count;
  const lastIngest = db.prepare("SELECT value FROM meta WHERE key = 'last_ingest'").get();
  const docsPath = db.prepare("SELECT value FROM meta WHERE key = 'docs_path'").get();

  return {
    total_chunks: total,
    embedded_chunks: embedded,
    pending_chunks: total - embedded,
    products,
    product_count: products.length,
    glossary_terms: glossaryCount,
    glossary_embedded: glossaryEmbedded,
    last_ingest: lastIngest?.value,
    docs_path: docsPath?.value
  };
}

export function clearAll() {
  const db = getDb();
  db.exec('DELETE FROM chunks; DELETE FROM glossary; DELETE FROM meta;');
}

export function clearProduct(product) {
  const db = getDb();
  db.prepare('DELETE FROM chunks WHERE product = ?').run(product);
  db.prepare('DELETE FROM glossary WHERE product = ?').run(product);
}

export function setMeta(key, value) {
  getDb().prepare(
    'INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)'
  ).run(key, value);
}

export function getMeta(key) {
  return getDb().prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value;
}

// --- Glossary operations ---

export function bulkInsertGlossary(entries) {
  const db = getDb();
  db.prepare('DELETE FROM glossary').run();
  const insert = db.prepare(`
    INSERT INTO glossary (product, term, definition, associated_products)
    VALUES (?, ?, ?, ?)
  `);
  const tx = db.transaction((items) => {
    for (const e of items) {
      insert.run(e.product, e.term, e.definition, e.associated_products);
    }
  });
  tx(entries);
}

export function getGlossaryWithoutEmbeddings(limit = 500) {
  return getDb().prepare(
    'SELECT id, term, definition, product FROM glossary WHERE embedding IS NULL LIMIT ?'
  ).all(limit);
}

export function updateGlossaryEmbeddings(updates) {
  const db = getDb();
  const stmt = db.prepare('UPDATE glossary SET embedding = ? WHERE id = ?');
  const tx = db.transaction((items) => {
    for (const { id, embedding } of items) {
      stmt.run(embedding, id);
    }
  });
  tx(updates);
}

export function getAllGlossaryEmbeddings() {
  return getDb().prepare(
    'SELECT id, product, term, definition, associated_products, embedding FROM glossary WHERE embedding IS NOT NULL'
  ).all();
}

export function searchGlossaryByTerm(term) {
  return getDb().prepare(
    'SELECT * FROM glossary WHERE term LIKE ? COLLATE NOCASE'
  ).all(`%${term}%`);
}

export function getProductChunkCounts() {
  return getDb().prepare(`
    SELECT product, COUNT(*) as chunks,
           SUM(CASE WHEN embedding IS NOT NULL THEN 1 ELSE 0 END) as embedded
    FROM chunks GROUP BY product ORDER BY product
  `).all();
}

// --- HyDE enrichment operations ---

export function getChunksWithoutHyde(limit = 200, product = null) {
  const db = getDb();
  // Skip: navigation chunks, tiny chunks (<100 chars), duplicate content (keep lowest id per hash)
  const filter = `
    hyde_questions IS NULL
    AND (pcx_content_type IS NULL OR pcx_content_type != 'navigation')
    AND length(content) >= 100
    AND id IN (SELECT MIN(id) FROM chunks GROUP BY content_hash)
  `;
  if (product) {
    const products = product.split(',').map(p => p.trim());
    const placeholders = products.map(() => '?').join(',');
    return db.prepare(
      `SELECT id, content, heading_hierarchy, product, title, pcx_content_type FROM chunks WHERE ${filter} AND product IN (${placeholders}) LIMIT ?`
    ).all(...products, limit);
  }
  return db.prepare(
    `SELECT id, content, heading_hierarchy, product, title, pcx_content_type FROM chunks WHERE ${filter} LIMIT ?`
  ).all(limit);
}

export function updateHydeQuestions(updates) {
  const db = getDb();
  const stmt = db.prepare('UPDATE chunks SET hyde_questions = ?, hyde_embedding = NULL WHERE id = ?');
  const tx = db.transaction((items) => {
    for (const { id, questions } of items) {
      stmt.run(questions, id);
    }
  });
  tx(updates);
}

export function getChunksWithHydeNoEmbedding(limit = 500) {
  return getDb().prepare(
    'SELECT id, hyde_questions, heading_hierarchy, product FROM chunks WHERE hyde_questions IS NOT NULL AND hyde_embedding IS NULL LIMIT ?'
  ).all(limit);
}

export function updateHydeEmbeddings(updates) {
  const db = getDb();
  const stmt = db.prepare('UPDATE chunks SET hyde_embedding = ? WHERE id = ?');
  const tx = db.transaction((items) => {
    for (const { id, embedding } of items) {
      stmt.run(embedding, id);
    }
  });
  tx(updates);
}

export function getAllHydeEmbeddings(product = null) {
  const db = getDb();
  if (product) {
    return db.prepare(
      'SELECT id, product, file_path, title, heading_hierarchy, content, url, pcx_content_type, hyde_embedding FROM chunks WHERE hyde_embedding IS NOT NULL AND product = ?'
    ).all(product);
  }
  return db.prepare(
    'SELECT id, product, file_path, title, heading_hierarchy, content, url, pcx_content_type, hyde_embedding FROM chunks WHERE hyde_embedding IS NOT NULL'
  ).all();
}

export function getHydeStats() {
  const db = getDb();
  const total = db.prepare('SELECT COUNT(*) as count FROM chunks').get().count;
  const enriched = db.prepare('SELECT COUNT(*) as count FROM chunks WHERE hyde_questions IS NOT NULL').get().count;
  const hydeEmbedded = db.prepare('SELECT COUNT(*) as count FROM chunks WHERE hyde_embedding IS NOT NULL').get().count;
  const browserEnriched = db.prepare('SELECT COUNT(*) as count FROM chunks WHERE hyde_questions_browser IS NOT NULL').get().count;
  return { total, enriched, hyde_embedded: hydeEmbedded, pending: total - enriched, browser_enriched: browserEnriched };
}

// --- Browser-specific HyDE functions ---

export function getChunksWithoutBrowserHyde(limit = 200, product = null) {
  const db = getDb();
  const filter = `
    hyde_questions_browser IS NULL
    AND (pcx_content_type IS NULL OR pcx_content_type != 'navigation')
    AND length(content) >= 100
    AND id IN (SELECT MIN(id) FROM chunks GROUP BY content_hash)
  `;
  if (product) {
    const products = product.split(',').map(p => p.trim());
    const placeholders = products.map(() => '?').join(',');
    return db.prepare(
      `SELECT id, content, heading_hierarchy, product, title, pcx_content_type FROM chunks WHERE ${filter} AND product IN (${placeholders}) LIMIT ?`
    ).all(...products, limit);
  }
  return db.prepare(
    `SELECT id, content, heading_hierarchy, product, title, pcx_content_type FROM chunks WHERE ${filter} LIMIT ?`
  ).all(limit);
}

export function updateBrowserHydeQuestions(updates) {
  const db = getDb();
  const stmt = db.prepare('UPDATE chunks SET hyde_questions_browser = ? WHERE id = ?');
  const tx = db.transaction((items) => {
    for (const { id, questions } of items) {
      stmt.run(questions, id);
    }
  });
  tx(updates);
}

export function mergeHydeQuestions() {
  const db = getDb();
  // Get all chunks that have browser questions
  const rows = db.prepare(
    'SELECT id, hyde_questions, hyde_questions_browser FROM chunks WHERE hyde_questions_browser IS NOT NULL'
  ).all();

  let merged = 0;
  const stmt = db.prepare('UPDATE chunks SET hyde_questions = ?, hyde_embedding = NULL WHERE id = ?');
  const tx = db.transaction((items) => {
    for (const row of items) {
      let codexQs = [];
      let browserQs = [];
      try { codexQs = JSON.parse(row.hyde_questions) || []; } catch {}
      try { browserQs = JSON.parse(row.hyde_questions_browser) || []; } catch {}

      // Sanitize: drop non-questions, JSON artifacts, short junk
      const isValidQuestion = (q) => {
        if (typeof q !== 'string') return false;
        if (q.length < 15) return false;
        if (!q.trim().endsWith('?')) return false;
        if (/\]\},\{|"questions"|"id"|^\[|^\{/.test(q)) return false;
        return true;
      };

      // Interleave sources for fair representation, then dedup
      const validCodex = codexQs.filter(isValidQuestion);
      const validBrowser = browserQs.filter(isValidQuestion);
      const interleaved = [];
      const maxLen = Math.max(validCodex.length, validBrowser.length);
      for (let i = 0; i < maxLen; i++) {
        if (i < validCodex.length) interleaved.push(validCodex[i]);
        if (i < validBrowser.length) interleaved.push(validBrowser[i]);
      }

      // Dedup by first 40 chars lowercase
      const seen = new Set();
      const all = [];
      for (const q of interleaved) {
        const key = q.toLowerCase().slice(0, 40);
        if (!seen.has(key)) {
          seen.add(key);
          all.push(q);
        }
      }

      stmt.run(JSON.stringify(all.slice(0, 7)), row.id);
      merged++;
    }
  });
  tx(rows);
  return merged;
}

export function deleteStaleChunks(filePaths) {
  if (!filePaths.length) return 0;
  const db = getDb();

  const txn = db.transaction(() => {
    db.exec('CREATE TEMP TABLE IF NOT EXISTS temp_valid_paths (path TEXT PRIMARY KEY)');
    db.exec('DELETE FROM temp_valid_paths');

    const insert = db.prepare('INSERT OR IGNORE INTO temp_valid_paths (path) VALUES (?)');
    for (const fp of filePaths) {
      insert.run(fp);
    }

    const result = db.prepare(
      'DELETE FROM chunks WHERE file_path NOT IN (SELECT path FROM temp_valid_paths)'
    ).run();

    db.exec('DROP TABLE IF EXISTS temp_valid_paths');

    return result.changes;
  });

  return txn();
}
