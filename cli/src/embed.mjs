import OpenAI from 'openai';
import {
  getChunksWithoutEmbeddings, updateEmbeddings,
  getGlossaryWithoutEmbeddings, updateGlossaryEmbeddings,
  getChunksWithHydeNoEmbedding, updateHydeEmbeddings
} from './db.mjs';

const EMBEDDING_MODEL = 'text-embedding-3-large';
const EMBEDDING_DIMS = 3072;
const BATCH_SIZE = 500;   // Keep well under 300k token limit per request
const MAX_INPUT_CHARS = 6000; // ~1500 tokens per chunk — safe for text-embedding-3-small 8191 limit
const DB_FETCH_SIZE = 2000; // Fetch more from DB at once, sub-batch for API

function getClient() {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error(
      'OPENAI_API_KEY not set. Export it or add to ~/.cf-docs/.env\n' +
      '  export OPENAI_API_KEY=sk-...'
    );
  }
  return new OpenAI({ apiKey });
}

// Convert Float32Array to Buffer for SQLite storage
function float32ToBuffer(arr) {
  return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
}

// Convert Buffer back to Float32Array for search
export function bufferToFloat32(buf) {
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new Float32Array(ab);
}

// Prepare text for embedding — prefix with context for better retrieval
function prepareText(item) {
  // For glossary entries
  if (item.term) {
    return `Cloudflare ${item.product} glossary: ${item.term} — ${item.definition}`.slice(0, MAX_INPUT_CHARS);
  }
  // For doc chunks — include hierarchy for context
  const prefix = item.heading_hierarchy || item.product || '';
  return `${prefix}\n\n${item.content}`.slice(0, MAX_INPUT_CHARS);
}

// Embed a batch of texts
async function embedBatch(client, texts) {
  const response = await client.embeddings.create({
    model: EMBEDDING_MODEL,
    input: texts,
    dimensions: EMBEDDING_DIMS,
  });

  return response.data.map(d => new Float32Array(d.embedding));
}

// Main embedding pipeline
export async function embedAllChunks({ onProgress } = {}) {
  const client = getClient();
  const report = (msg) => onProgress?.(msg);

  let totalEmbedded = 0;

  // Embed doc chunks
  while (true) {
    const pending = getChunksWithoutEmbeddings(DB_FETCH_SIZE);
    if (!pending.length) break;

    const texts = pending.map(prepareText);

    // Process in sub-batches for API token limits
    const updates = [];
    for (let i = 0; i < texts.length; i += BATCH_SIZE) {
      const batchTexts = texts.slice(i, i + BATCH_SIZE);
      const batchItems = pending.slice(i, i + BATCH_SIZE);

      report(`Embedding chunk ${totalEmbedded + updates.length + 1}–${totalEmbedded + updates.length + batchTexts.length}...`);

      let retries = 3;
      while (retries > 0) {
        try {
          const embeddings = await embedBatch(client, batchTexts);
          for (let j = 0; j < embeddings.length; j++) {
            updates.push({
              id: batchItems[j].id,
              embedding: float32ToBuffer(embeddings[j])
            });
          }
          break;
        } catch (err) {
          retries--;
          if (retries === 0) throw err;
          const wait = (3 - retries) * 3000;
          report(`API error (${err.message}), retrying in ${wait / 1000}s...`);
          await new Promise(r => setTimeout(r, wait));
        }
      }
    }

    updateEmbeddings(updates);
    totalEmbedded += updates.length;
    report(`Embedded ${totalEmbedded} chunks total`);
  }

  // Embed glossary entries
  while (true) {
    const pending = getGlossaryWithoutEmbeddings(BATCH_SIZE);
    if (!pending.length) break;

    const texts = pending.map(prepareText);
    report(`Embedding ${pending.length} glossary terms...`);

    let retries = 3;
    while (retries > 0) {
      try {
        const embeddings = await embedBatch(client, texts);
        const updates = embeddings.map((emb, i) => ({
          id: pending[i].id,
          embedding: float32ToBuffer(emb)
        }));
        updateGlossaryEmbeddings(updates);
        totalEmbedded += updates.length;
        break;
      } catch (err) {
        retries--;
        if (retries === 0) throw err;
        await new Promise(r => setTimeout(r, 3000));
      }
    }
    report(`Embedded ${totalEmbedded} items total (including glossary)`);
  }

  return { total_embedded: totalEmbedded };
}

// Embed HyDE questions
export async function embedHydeQuestions({ onProgress } = {}) {
  const client = getClient();
  const report = (msg) => onProgress?.(msg);
  let totalEmbedded = 0;

  while (true) {
    const pending = getChunksWithHydeNoEmbedding(DB_FETCH_SIZE);
    if (!pending.length) break;

    const updates = [];
    for (let i = 0; i < pending.length; i += BATCH_SIZE) {
      const batch = pending.slice(i, i + BATCH_SIZE);

      // Prepare: join questions with product context
      const texts = batch.map(item => {
        let questions;
        try { questions = JSON.parse(item.hyde_questions); } catch { questions = []; }
        const prefix = item.heading_hierarchy || item.product || '';
        return `${prefix}\n${questions.join('\n')}`.slice(0, MAX_INPUT_CHARS);
      });

      report(`Embedding HyDE batch ${totalEmbedded + updates.length + 1}–${totalEmbedded + updates.length + texts.length}...`);

      let retries = 3;
      while (retries > 0) {
        try {
          const embeddings = await embedBatch(client, texts);
          for (let j = 0; j < embeddings.length; j++) {
            updates.push({
              id: batch[j].id,
              embedding: float32ToBuffer(embeddings[j])
            });
          }
          break;
        } catch (err) {
          retries--;
          if (retries === 0) throw err;
          await new Promise(r => setTimeout(r, 3000));
        }
      }
    }

    updateHydeEmbeddings(updates);
    totalEmbedded += updates.length;
    report(`Embedded ${totalEmbedded} HyDE vectors total`);
  }

  return { total_embedded: totalEmbedded };
}

export { EMBEDDING_DIMS, EMBEDDING_MODEL };
