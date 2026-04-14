import { expandQuery } from './synonyms';

const EMBEDDING_MODEL = 'text-embedding-3-large';
const EMBEDDING_DIMS = 3072;
const BATCH_SIZE = 2000;

// Cosine similarity between two Float32Arrays
// If vectors are pre-normalized, this is just dot product
function cosineSim(a: Float32Array, b: Float32Array): number {
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

// Embed query text via OpenAI API (raw fetch, no npm package)
export async function embedQuery(query: string, apiKey: string): Promise<Float32Array> {
  const resp = await fetch('https://api.openai.com/v1/embeddings', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: EMBEDDING_MODEL,
      input: query,
      dimensions: EMBEDDING_DIMS,
    }),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`OpenAI embedding failed (${resp.status}): ${text}`);
  }

  const json = await resp.json() as { data: Array<{ embedding: number[] }> };
  return new Float32Array(json.data[0].embedding);
}

// Convert ArrayBuffer (from DO SQLite BLOB) to Float32Array
function blobToFloat32(blob: ArrayBuffer): Float32Array {
  return new Float32Array(blob);
}

export interface SearchResult {
  type: 'doc';
  score: number;
  product: string;
  title: string | null;
  heading: string | null;
  content: string;
  url: string | null;
  file_path: string;
  pcx_content_type: string | null;
}

export interface GlossaryResult {
  type: 'glossary';
  score: number;
  product: string;
  term: string;
  definition: string;
  associated_products: string | null;
}

export interface SearchResponse {
  docs: SearchResult[];
  glossary: GlossaryResult[];
  total_searched: number;
  hyde_available: boolean;
  query: string;
  latency_ms: number;
}

// Combined row type — single scan for both embeddings
interface CombinedRow {
  id: number;
  product: string;
  file_path: string;
  title: string | null;
  heading_hierarchy: string | null;
  content: string;
  url: string | null;
  pcx_content_type: string | null;
  embedding: ArrayBuffer;
  hyde_embedding: ArrayBuffer | null;
}

interface GlossaryRow {
  id: number;
  product: string;
  term: string;
  definition: string;
  associated_products: string | null;
  embedding: ArrayBuffer;
}

export interface SqlStorage {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): {
    toArray(): T[];
    one(): T;
  };
}

export async function search(
  sql: SqlStorage,
  queryEmbedding: Float32Array,
  query: string,
  options: {
    product?: string | null;
    limit?: number;
    threshold?: number;
    includeGlossary?: boolean;
  } = {}
): Promise<SearchResponse> {
  const startTime = Date.now();
  const { product = null, limit = 10, threshold = 0.25, includeGlossary = true } = options;

  // Adaptive HyDE weighting based on query length
  const wordCount = query.split(/\s+/).length;
  const isShortQuery = wordCount < 5;

  // Single scan: fetch both content + HyDE embeddings together
  const scoreMap = new Map<number, {
    chunk: Omit<CombinedRow, 'embedding' | 'hyde_embedding'>;
    contentScore: number;
    hydeScore: number;
  }>();

  let totalSearched = 0;
  let hasHyde = false;
  let lastId = 0;

  while (true) {
    const productFilter = product ? 'AND product = ?' : '';
    const bindings: unknown[] = product
      ? [lastId, product, BATCH_SIZE]
      : [lastId, BATCH_SIZE];

    // IMPROVEMENT: Single query for both embeddings + cursor-based pagination
    const rows = sql.exec<CombinedRow>(
      `SELECT id, product, file_path, title, heading_hierarchy, content, url, pcx_content_type, embedding, hyde_embedding
       FROM chunks WHERE embedding IS NOT NULL AND id > ? ${productFilter}
       ORDER BY id LIMIT ?`,
      ...bindings
    ).toArray();

    if (rows.length === 0) break;
    totalSearched += rows.length;

    for (const row of rows) {
      const contentEmbedding = blobToFloat32(row.embedding);
      const contentScore = cosineSim(queryEmbedding, contentEmbedding);

      let hydeScore = 0;
      if (row.hyde_embedding) {
        if (!hasHyde) hasHyde = true;
        const hydeEmbedding = blobToFloat32(row.hyde_embedding);
        hydeScore = cosineSim(queryEmbedding, hydeEmbedding);
      }

      scoreMap.set(row.id, {
        chunk: {
          id: row.id,
          product: row.product,
          file_path: row.file_path,
          title: row.title,
          heading_hierarchy: row.heading_hierarchy,
          content: row.content,
          url: row.url,
          pcx_content_type: row.pcx_content_type,
        },
        contentScore,
        hydeScore,
      });

      lastId = row.id;
    }

    if (rows.length < BATCH_SIZE) break;
  }

  // IMPROVEMENT: Adaptive fusion weights based on query length
  const contentWeight = hasHyde ? (isShortQuery ? 0.6 : 0.4) : 1.0;
  const hydeWeight = hasHyde ? (isShortQuery ? 0.4 : 0.6) : 0.0;

  const results: SearchResult[] = [];
  const lowerQuery = query.toLowerCase();

  for (const { chunk, contentScore, hydeScore } of scoreMap.values()) {
    let fusedScore = (contentScore * contentWeight) + (hydeScore * hydeWeight);

    // IMPROVEMENT: Title/heading match boost
    if (chunk.title && chunk.title.toLowerCase().includes(lowerQuery)) {
      fusedScore += 0.05;
    } else if (chunk.heading_hierarchy) {
      const headingLower = chunk.heading_hierarchy.toLowerCase();
      // Check individual query terms for partial heading matches
      const queryTerms = lowerQuery.split(/\s+/).filter(t => t.length > 3);
      const matchCount = queryTerms.filter(t => headingLower.includes(t)).length;
      if (matchCount >= 2) fusedScore += 0.03;
    }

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

  // Search glossary — keyword first, vector only as fallback
  let glossaryResults: GlossaryResult[] = [];
  if (includeGlossary) {
    // IMPROVEMENT: Try keyword match first (cheap), vector only if needed
    const queryTerms = query.split(/\s+/).filter(t => t.length > 2);
    const keywordGlossary = queryTerms.length > 0
      ? sql.exec<{ id: number; product: string; term: string; definition: string; associated_products: string | null }>(
          'SELECT id, product, term, definition, associated_products FROM glossary WHERE term LIKE ? COLLATE NOCASE LIMIT 5',
          `%${queryTerms[0]}%`
        ).toArray()
      : [];

    if (keywordGlossary.length > 0) {
      for (const entry of keywordGlossary) {
        glossaryResults.push({
          type: 'glossary',
          score: 0.6, // keyword match gets a reasonable base score
          product: entry.product,
          term: entry.term,
          definition: entry.definition,
          associated_products: entry.associated_products,
        });
      }
    } else {
      // Fall back to vector search on glossary
      const glossaryRows = sql.exec<GlossaryRow>(
        'SELECT id, product, term, definition, associated_products, embedding FROM glossary WHERE embedding IS NOT NULL'
      ).toArray();

      for (const entry of glossaryRows) {
        if (!entry.embedding) continue;
        const embedding = blobToFloat32(entry.embedding);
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
  }

  // Sort by score descending
  results.sort((a, b) => b.score - a.score);
  glossaryResults.sort((a, b) => b.score - a.score);

  // IMPROVEMENT: MMR-style dedup — penalizes same-file redundancy instead of hard cutoff
  const deduped = mmrDedupe(results, limit);

  return {
    docs: deduped,
    glossary: glossaryResults.slice(0, 3),
    total_searched: totalSearched,
    hyde_available: hasHyde,
    query,
    latency_ms: Date.now() - startTime,
  };
}

/**
 * Maximum Marginal Relevance dedup.
 * Balances relevance with diversity — penalizes chunks from same file
 * instead of hard-capping at 2 per file.
 */
function mmrDedupe(results: SearchResult[], maxResults: number, lambda = 0.7): SearchResult[] {
  const selected: SearchResult[] = [];
  const remaining = [...results];

  while (selected.length < maxResults && remaining.length > 0) {
    let bestIdx = 0;
    let bestScore = -Infinity;

    for (let i = 0; i < remaining.length; i++) {
      const relevance = remaining[i].score;
      let redundancy = 0;

      for (const sel of selected) {
        if (sel.file_path === remaining[i].file_path) {
          // Higher redundancy penalty for same-file results
          redundancy = Math.max(redundancy, 0.5);
        }
      }

      const mmr = lambda * relevance - (1 - lambda) * redundancy;
      if (mmr > bestScore) {
        bestScore = mmr;
        bestIdx = i;
      }
    }

    selected.push(remaining[bestIdx]);
    remaining.splice(bestIdx, 1);
  }

  return selected;
}

export async function findRelatedProducts(
  sql: SqlStorage,
  queryEmbedding: Float32Array,
  query: string
): Promise<Array<{ product: string; relevance: number; hits: number }>> {
  const results = await search(sql, queryEmbedding, query, { limit: 50, threshold: 0.3, includeGlossary: false });

  const productScores = new Map<string, { score: number; count: number }>();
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
      hits: count,
    }))
    .sort((a, b) => b.relevance - a.relevance)
    .slice(0, 10);
}
