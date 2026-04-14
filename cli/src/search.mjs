import OpenAI from 'openai';
import { getAllEmbeddings, getAllGlossaryEmbeddings, getAllHydeEmbeddings } from './db.mjs';
import { bufferToFloat32, EMBEDDING_MODEL, EMBEDDING_DIMS } from './embed.mjs';

// Cloudflare synonym map — inject before embedding
const SYNONYMS = {
  'serverless functions': 'Workers',
  'serverless function': 'Workers',
  'lambda': 'Workers',
  'edge functions': 'Workers',
  'cdn storage': 'R2 object storage',
  'object storage': 'R2',
  's3': 'R2',
  'nosql': 'Workers KV',
  'key value': 'Workers KV',
  'key-value': 'Workers KV',
  'sql database': 'D1',
  'sqlite': 'D1',
  'relational database': 'D1',
  'reverse proxy': 'Cloudflare Tunnel',
  'cron job': 'Cron Triggers Workers',
  'cron jobs': 'Cron Triggers Workers',
  'scheduled task': 'Cron Triggers Workers',
  'cdn': 'Cache Cloudflare CDN',
  'cloudfront': 'Cloudflare CDN Cache',
  'api gateway': 'API Shield Workers',
  'static site': 'Cloudflare Pages',
  'static hosting': 'Cloudflare Pages',
  'websocket': 'WebSockets Durable Objects',
  'websockets': 'WebSockets Durable Objects',
  'queue': 'Cloudflare Queues',
  'message queue': 'Cloudflare Queues',
  'vector database': 'Vectorize',
  'dns': 'Cloudflare DNS',
  'firewall': 'WAF Web Application Firewall',
  'rate limit': 'Rate Limiting WAF',
  'rate limiting': 'Rate Limiting WAF',
  'bot detection': 'Bot Management',
  'zero trust': 'Cloudflare One Access',
  'vpn': 'Cloudflare WARP Tunnel',
};

function expandQuery(query) {
  const lower = query.toLowerCase();
  const expansions = [];
  for (const [term, alias] of Object.entries(SYNONYMS)) {
    if (lower.includes(term)) expansions.push(alias);
  }
  return expansions.length ? `${query} ${expansions.join(' ')}` : query;
}


// Cosine similarity between two Float32Arrays
function cosineSim(a, b) {
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

// Embed query text
async function embedQuery(query) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error('OPENAI_API_KEY not set');

  const client = new OpenAI({ apiKey });
  const response = await client.embeddings.create({
    model: EMBEDDING_MODEL,
    input: query,
    dimensions: EMBEDDING_DIMS,
  });

  return new Float32Array(response.data[0].embedding);
}

// Main search function — fuses content + HyDE + FTS5 with synonym expansion
export async function search(query, {
  product = null,
  limit = 10,
  threshold = 0.25,
  includeGlossary = true,
} = {}) {
  // Expand query with Cloudflare synonyms before embedding
  const expandedQuery = expandQuery(query);
  const queryEmbedding = await embedQuery(expandedQuery);

  // Score content embeddings
  const chunks = getAllEmbeddings(product);
  const scoreMap = new Map(); // id → { chunk, contentScore, hydeScore }

  for (const chunk of chunks) {
    if (!chunk.embedding) continue;
    const embedding = bufferToFloat32(chunk.embedding);
    const score = cosineSim(queryEmbedding, embedding);

    scoreMap.set(chunk.id, {
      chunk,
      contentScore: score,
      hydeScore: 0,
    });
  }

  // Score HyDE embeddings and fuse
  const hydeChunks = getAllHydeEmbeddings(product);
  for (const hc of hydeChunks) {
    if (!hc.hyde_embedding) continue;
    const embedding = bufferToFloat32(hc.hyde_embedding);
    const score = cosineSim(queryEmbedding, embedding);

    const existing = scoreMap.get(hc.id);
    if (existing) {
      existing.hydeScore = score;
    } else {
      // Chunk has hyde but wasn't in content results (shouldn't happen, but handle it)
      scoreMap.set(hc.id, {
        chunk: hc,
        contentScore: 0,
        hydeScore: score,
      });
    }
  }

  // Fuse scores: weighted combination (content 0.4, hyde 0.6 — hyde is the point)
  const hasHyde = hydeChunks.length > 0;
  const contentWeight = hasHyde ? 0.4 : 1.0;
  const hydeWeight = hasHyde ? 0.6 : 0.0;

  const results = [];
  for (const { chunk, contentScore, hydeScore } of scoreMap.values()) {
    const fusedScore = (contentScore * contentWeight) + (hydeScore * hydeWeight);

    if (fusedScore >= threshold) {
      results.push({
        type: 'doc',
        score: fusedScore,
        product: chunk.product,
        title: chunk.title,
        heading: chunk.heading_hierarchy,
        content: chunk.content,
        url: chunk.url,
        file_path: chunk.file_path,
        pcx_content_type: chunk.pcx_content_type,
      });
    }
  }

  // Search glossary
  let glossaryResults = [];
  if (includeGlossary) {
    const glossaryEntries = getAllGlossaryEmbeddings();
    for (const entry of glossaryEntries) {
      if (!entry.embedding) continue;
      const embedding = bufferToFloat32(entry.embedding);
      const score = cosineSim(queryEmbedding, embedding);

      if (score >= threshold) {
        glossaryResults.push({
          type: 'glossary',
          score,
          product: entry.product,
          term: entry.term,
          definition: entry.definition,
          associated_products: entry.associated_products,
        });
      }
    }
  }

  // Sort by score descending
  results.sort((a, b) => b.score - a.score);
  glossaryResults.sort((a, b) => b.score - a.score);

  // Deduplicate: if multiple chunks from same file, keep top 2
  const fileHits = new Map();
  const deduped = [];
  for (const r of results) {
    const key = r.file_path;
    const count = fileHits.get(key) || 0;
    if (count < 2) {
      deduped.push(r);
      fileHits.set(key, count + 1);
    }
  }

  return {
    docs: deduped.slice(0, limit),
    glossary: glossaryResults.slice(0, 3),
    total_searched: chunks.length,
    hyde_available: hasHyde,
    query,
  };
}

// Find related products for a query
export async function findRelatedProducts(query) {
  const results = await search(query, { limit: 50, threshold: 0.3, includeGlossary: false });

  const productScores = new Map();
  for (const r of results.docs) {
    const existing = productScores.get(r.product) || { score: 0, count: 0 };
    existing.score += r.score;
    existing.count++;
    productScores.set(r.product, existing);
  }

  return [...productScores.entries()]
    .map(([product, { score, count }]) => ({
      product,
      relevance: score / count,
      hits: count
    }))
    .sort((a, b) => b.relevance - a.relevance)
    .slice(0, 10);
}
