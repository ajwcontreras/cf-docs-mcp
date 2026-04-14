import { DurableObject } from 'cloudflare:workers';
import { createMcpHandler } from 'agents/mcp';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { search, findRelatedProducts, embedQuery, type SqlStorage } from './search';
import { expandQuery } from './synonyms';
import { type Env } from './types';

// Single DO instance name for our search index
const DO_ID = 'cf-docs-search-index';

// In-memory embedding cache (lives in Worker isolate, shared across requests)
const embeddingCache = new Map<string, { embedding: Float32Array; ts: number }>();
const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MAX_CACHE_SIZE = 200;

async function getCachedEmbedding(query: string, apiKey: string): Promise<Float32Array> {
  const key = query.toLowerCase().trim();
  const cached = embeddingCache.get(key);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return cached.embedding;
  }

  const embedding = await embedQuery(query, apiKey);
  embeddingCache.set(key, { embedding, ts: Date.now() });

  // Evict oldest if cache is full
  if (embeddingCache.size > MAX_CACHE_SIZE) {
    let oldestKey = '';
    let oldestTs = Infinity;
    for (const [k, v] of embeddingCache) {
      if (v.ts < oldestTs) { oldestTs = v.ts; oldestKey = k; }
    }
    if (oldestKey) embeddingCache.delete(oldestKey);
  }

  return embedding;
}

// Simple rate limiter (per Worker isolate)
const rateLimits = new Map<string, { count: number; resetTime: number }>();
const RATE_LIMIT_RPM = 30; // requests per minute per IP

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const entry = rateLimits.get(ip);
  if (!entry || now > entry.resetTime) {
    rateLimits.set(ip, { count: 1, resetTime: now + 60_000 });
    return true;
  }
  if (entry.count >= RATE_LIMIT_RPM) return false;
  entry.count++;
  return true;
}

/**
 * Durable Object that holds the vector search index in SQLite.
 */
export class CfDocsMcp extends DurableObject<Env> {
  sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql as unknown as SqlStorage;
    this.ensureTables();
  }

  private ensureTables() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS chunks (
        id INTEGER PRIMARY KEY,
        product TEXT NOT NULL,
        file_path TEXT NOT NULL,
        title TEXT,
        heading_hierarchy TEXT,
        content TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        url TEXT,
        pcx_content_type TEXT,
        embedding BLOB,
        hyde_questions TEXT,
        hyde_embedding BLOB
      )
    `);
    this.sql.exec('CREATE INDEX IF NOT EXISTS idx_chunks_product ON chunks(product)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS idx_chunks_file_path ON chunks(file_path)');

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS glossary (
        id INTEGER PRIMARY KEY,
        product TEXT NOT NULL,
        term TEXT NOT NULL,
        definition TEXT NOT NULL,
        associated_products TEXT,
        embedding BLOB
      )
    `);
    this.sql.exec('CREATE INDEX IF NOT EXISTS idx_glossary_term ON glossary(term)');
  }

  // IMPROVEMENT: Accept pre-computed embedding from Worker (saves network hop from DO → OpenAI)
  async searchDocs(queryEmbedding: Float32Array, query: string, product?: string | null, limit?: number, threshold?: number) {
    return search(this.sql, queryEmbedding, query, {
      product: product || null,
      limit: limit || 10,
      threshold: threshold || 0.25,
      includeGlossary: true,
    });
  }

  async getRelatedProducts(queryEmbedding: Float32Array, query: string) {
    return findRelatedProducts(this.sql, queryEmbedding, query);
  }

  async lookupGlossary(term: string) {
    return this.sql.exec<{
      id: number;
      product: string;
      term: string;
      definition: string;
      associated_products: string | null;
    }>(
      'SELECT id, product, term, definition, associated_products FROM glossary WHERE term LIKE ? COLLATE NOCASE LIMIT 5',
      `%${term}%`
    ).toArray();
  }

  async seedChunks(chunks: Array<{
    id: number;
    product: string;
    file_path: string;
    title: string | null;
    heading_hierarchy: string | null;
    content: string;
    chunk_index: number;
    url: string | null;
    pcx_content_type: string | null;
    embedding: string | null;
    hyde_questions: string | null;
    hyde_embedding: string | null;
  }>): Promise<number> {
    let inserted = 0;
    for (const chunk of chunks) {
      const embeddingBuf = chunk.embedding ? base64ToArrayBuffer(chunk.embedding) : null;
      const hydeEmbeddingBuf = chunk.hyde_embedding ? base64ToArrayBuffer(chunk.hyde_embedding) : null;
      this.sql.exec(
        `INSERT OR REPLACE INTO chunks (id, product, file_path, title, heading_hierarchy, content, chunk_index, url, pcx_content_type, embedding, hyde_questions, hyde_embedding)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        chunk.id, chunk.product, chunk.file_path, chunk.title, chunk.heading_hierarchy,
        chunk.content, chunk.chunk_index, chunk.url, chunk.pcx_content_type,
        embeddingBuf, chunk.hyde_questions, hydeEmbeddingBuf,
      );
      inserted++;
    }
    return inserted;
  }

  async seedGlossary(entries: Array<{
    id: number;
    product: string;
    term: string;
    definition: string;
    associated_products: string | null;
    embedding: string | null;
  }>): Promise<number> {
    let inserted = 0;
    for (const entry of entries) {
      const embeddingBuf = entry.embedding ? base64ToArrayBuffer(entry.embedding) : null;
      this.sql.exec(
        `INSERT OR REPLACE INTO glossary (id, product, term, definition, associated_products, embedding)
         VALUES (?, ?, ?, ?, ?, ?)`,
        entry.id, entry.product, entry.term, entry.definition,
        entry.associated_products, embeddingBuf,
      );
      inserted++;
    }
    return inserted;
  }

  async getStatus() {
    const chunks = this.sql.exec<{ count: number }>('SELECT COUNT(*) as count FROM chunks').one().count;
    const embedded = this.sql.exec<{ count: number }>('SELECT COUNT(*) as count FROM chunks WHERE embedding IS NOT NULL').one().count;
    const hyde = this.sql.exec<{ count: number }>('SELECT COUNT(*) as count FROM chunks WHERE hyde_embedding IS NOT NULL').one().count;
    const glossary = this.sql.exec<{ count: number }>('SELECT COUNT(*) as count FROM glossary').one().count;
    return { chunks, embedded, hyde, glossary };
  }
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function getSearchIndex(env: Env) {
  const id = env.MCP_OBJECT.idFromName(DO_ID);
  return env.MCP_OBJECT.get(id);
}

function createServer(env: Env) {
  const server = new McpServer({ name: 'cf-docs', version: '2.0.0' });
  const stub = getSearchIndex(env);

  // --- search_docs ---
  server.tool(
    'search_docs',
    'Search Cloudflare documentation using vector embeddings with HyDE score fusion. Returns ranked doc chunks with scores, titles, URLs, and content snippets.',
    {
      query: z.string().max(500).describe('Search query (natural language)'),
      product: z.string().optional().describe('Filter by Cloudflare product (e.g. "workers", "r2", "d1")'),
      limit: z.number().optional().default(10).describe('Max results to return (default 10)'),
      threshold: z.number().optional().default(0.25).describe('Minimum similarity threshold 0-1 (default 0.25)'),
    },
    async ({ query, product, limit, threshold }) => {
      // Embed in Worker (cached), pass vector to DO
      const expandedQuery = expandQuery(query);
      const queryEmbedding = await getCachedEmbedding(expandedQuery, env.OPENAI_API_KEY);
      const results = await stub.searchDocs(queryEmbedding, query, product || null, limit, threshold);

      const lines: string[] = [];
      lines.push(`Found ${results.docs.length} results (searched ${results.total_searched} chunks, HyDE: ${results.hyde_available ? 'yes' : 'no'}, ${results.latency_ms}ms)\n`);

      if (results.glossary.length > 0) {
        lines.push('## Glossary Matches\n');
        for (const g of results.glossary) {
          lines.push(`**${g.term}** (${g.product}) — score: ${g.score.toFixed(3)}`);
          lines.push(`${g.definition}\n`);
        }
      }

      if (results.docs.length > 0) {
        lines.push('## Documentation Results\n');
        for (const d of results.docs) {
          const pct = (d.score * 100).toFixed(1);
          lines.push(`### [${pct}%] ${d.title || d.product}`);
          if (d.heading && d.heading !== d.title) {
            lines.push(`Section: ${d.heading}`);
          }
          lines.push(`Product: ${d.product} | URL: ${d.url || 'N/A'}`);
          lines.push(`${d.content.slice(0, 300)}${d.content.length > 300 ? '...' : ''}\n`);
        }
      }

      return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
    }
  );

  // --- ask_docs ---
  server.tool(
    'ask_docs',
    'Search Cloudflare docs and return clean markdown context for LLM consumption. Use this when you need documentation context to answer a question.',
    {
      query: z.string().max(500).describe('Search query (natural language)'),
      product: z.string().optional().describe('Filter by Cloudflare product'),
      limit: z.number().optional().default(8).describe('Max results (default 8)'),
    },
    async ({ query, product, limit }) => {
      const expandedQuery = expandQuery(query);
      const queryEmbedding = await getCachedEmbedding(expandedQuery, env.OPENAI_API_KEY);
      const results = await stub.searchDocs(queryEmbedding, query, product || null, limit, 0.25);

      const lines: string[] = [];
      lines.push(`# Cloudflare Docs: ${query}\n`);

      if (results.glossary.length > 0) {
        lines.push('## Glossary\n');
        for (const g of results.glossary) {
          lines.push(`**${g.term}** (${g.product}): ${g.definition}\n`);
        }
      }

      for (const d of results.docs) {
        lines.push(`## ${d.title || d.product} [${d.product}]`);
        lines.push(`Source: ${d.url || 'N/A'}`);
        if (d.heading && d.heading !== d.title) {
          lines.push(`Section: ${d.heading}`);
        }
        lines.push('');
        lines.push(d.content);
        lines.push('\n---\n');
      }

      return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
    }
  );

  // --- related_products ---
  server.tool(
    'related_products',
    'Find Cloudflare products relevant to a query, ranked by relevance score.',
    {
      query: z.string().max(500).describe('Describe what you want to build or the problem to solve'),
    },
    async ({ query }) => {
      const expandedQuery = expandQuery(query);
      const queryEmbedding = await getCachedEmbedding(expandedQuery, env.OPENAI_API_KEY);
      const products = await stub.getRelatedProducts(queryEmbedding, query);

      const lines: string[] = [];
      lines.push(`# Related Cloudflare Products for: ${query}\n`);
      for (const p of products) {
        const pct = (p.relevance * 100).toFixed(1);
        lines.push(`- **${p.product}** — ${pct}% relevance (${p.hits} matching chunks)`);
      }

      return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
    }
  );

  // --- glossary_lookup ---
  server.tool(
    'glossary_lookup',
    'Look up Cloudflare terminology definitions.',
    {
      term: z.string().max(100).describe('Term to look up (e.g. "Workers", "D1", "Durable Objects")'),
    },
    async ({ term }) => {
      const sqlResults = await stub.lookupGlossary(term);

      const lines: string[] = [];
      if (sqlResults.length > 0) {
        lines.push(`# Glossary: ${term}\n`);
        for (const entry of sqlResults) {
          lines.push(`## ${entry.term} (${entry.product})\n`);
          lines.push(entry.definition);
          if (entry.associated_products) {
            lines.push(`\nRelated products: ${entry.associated_products}`);
          }
          lines.push('');
        }
      } else {
        lines.push(`No glossary entries found for "${term}".`);
      }

      return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
    }
  );

  return server;
}

// Worker entry point
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // Rate limiting on MCP endpoint
    if (url.pathname === '/mcp') {
      const ip = request.headers.get('cf-connecting-ip') || 'unknown';
      if (!checkRateLimit(ip)) {
        return new Response('Rate limit exceeded', { status: 429 });
      }
    }

    // Admin endpoints
    if (url.pathname.startsWith('/admin/')) {
      if (env.SEED_SECRET) {
        const auth = request.headers.get('Authorization');
        if (auth !== `Bearer ${env.SEED_SECRET}`) {
          return new Response('Unauthorized', { status: 401 });
        }
      }

      const stub = getSearchIndex(env);

      if (url.pathname === '/admin/seed-chunks' && request.method === 'POST') {
        const body = await request.json() as { chunks: any[] };
        const inserted = await stub.seedChunks(body.chunks);
        return Response.json({ ok: true, inserted });
      }

      if (url.pathname === '/admin/seed-glossary' && request.method === 'POST') {
        const body = await request.json() as { entries: any[] };
        const inserted = await stub.seedGlossary(body.entries);
        return Response.json({ ok: true, inserted });
      }

      if (url.pathname === '/admin/status') {
        const status = await stub.getStatus();
        return Response.json({ ...status, cache_size: embeddingCache.size });
      }

      return new Response('Not found', { status: 404 });
    }

    // Health check
    if (url.pathname === '/health') {
      return Response.json({ status: 'ok', service: 'cf-docs-mcp', version: '2.0.0' });
    }

    // MCP handler
    const server = createServer(env);
    return createMcpHandler(server)(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
