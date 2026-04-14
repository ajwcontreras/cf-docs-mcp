import { execSync, exec } from 'child_process';
import { readFileSync, writeFileSync, existsSync, mkdtempSync } from 'fs';
import { join } from 'path';
import {
  getChunksWithoutHyde, updateHydeQuestions, getHydeStats,
} from './db.mjs';

const BATCH_SIZE = 100;
const CODEX_HOME = '/tmp/locked-down';
const CODEX_SCHEMA = join(CODEX_HOME, 'hyde-schema.json');

// ── Shared utilities ──

function normalizeId(entry) {
  if (typeof entry.id === 'number') return entry.id;
  const raw = String(entry.id || entry.chunk_id || '');
  const m = raw.match(/(\d+)/);
  return m ? parseInt(m[1]) : null;
}

// Parse JSON results from a provider response
function parseProviderResponse(text, chunkIds) {
  const idSet = new Set(chunkIds);

  // Try to find JSON array in the response
  const jsonMatches = text.match(/\[[\s\S]*\]/g);
  if (!jsonMatches) return [];

  let best = [];
  for (const candidate of jsonMatches) {
    try {
      const cleaned = candidate
        .replace(/```json\s*/g, '').replace(/```\s*/g, '')
        .replace(/,\s*\]/g, ']').replace(/,\s*\}/g, '}');

      const parsed = JSON.parse(cleaned);
      if (!Array.isArray(parsed)) continue;

      const valid = [];
      for (const p of parsed) {
        if (!p) continue;
        const id = normalizeId(p);
        if (id === null || !idSet.has(id)) continue;
        if (!Array.isArray(p.questions) || p.questions.length === 0) continue;
        valid.push({ id, questions: p.questions });
      }

      if (valid.length > best.length) best = valid;
    } catch {}
  }

  return best;
}

// ── Codex CLI enrichment — schema-enforced structured output ──

function buildCodexPrompt(chunks) {
  const lines = [
    'For each Cloudflare documentation chunk below, generate 4-5 hypothetical questions a developer would actually type into a search bar that this chunk answers.',
    '',
    'RULES:',
    '- Each question MUST target a DIFFERENT fact, parameter, concept, or use-case from the chunk. If two questions would retrieve the same paragraph, merge them into one.',
    '- Never generate a question that merely rephrases the page title. Each question must reference a specific detail from the body text — a parameter name, function, error message, config key, API endpoint, or feature.',
    '- Mix Cloudflare-specific terms with generic terms a developer migrating from AWS/GCP would use',
    '- Match question style to content type: how-to → "How do I...", concept → "What is..." / "Why does...", reference → "What are the parameters for...", troubleshooting → "Why is X failing?"',
    '- Transform yes/no questions into "what/how/which" form. Instead of "Can I use X?" write "What are the requirements for using X?"',
    '- If the chunk is a thin stub or overview with less than 200 characters of real content, generate exactly 2 questions. Do not fabricate questions about content that is not present.',
    '- Generate 4-5 questions for substantive chunks, 2-3 for thin ones.',
    '',
    '=== CHUNKS ===',
    ''
  ];

  for (const c of chunks) {
    const content = c.content.slice(0, 800).replace(/\n{3,}/g, '\n');
    const type = c.pcx_content_type ? ` [${c.pcx_content_type}]` : '';
    lines.push(`---------------- CHUNK_${c.id} ----------------`);
    lines.push(`Product: ${c.product}${type} | Title: ${c.title}`);
    if (c.heading_hierarchy) lines.push(`Section: ${c.heading_hierarchy}`);
    lines.push('');
    lines.push(content);
  }

  return lines.join('\n');
}

function runCodexBatch(promptFile, outputFile, model = 'gpt-5.4') {
  return new Promise((resolve) => {
    const cmd = `CODEX_HOME="${CODEX_HOME}" codex exec ` +
      `-m ${model} ` +
      `-c "reasoning_effort='low'" ` +
      `--skip-git-repo-check ` +
      `--json ` +
      `--output-last-message "${outputFile}" ` +
      `--output-schema "${CODEX_SCHEMA}" ` +
      `--sandbox read-only ` +
      `--cd /tmp/nothinghere ` +
      `--ephemeral ` +
      `--dangerously-bypass-approvals-and-sandbox ` +
      `"$(cat ${promptFile})" </dev/null 2>/dev/null`;

    exec(cmd, { timeout: 300000, maxBuffer: 10 * 1024 * 1024, shell: '/bin/zsh' }, (err) => {
      if (err && !existsSync(outputFile)) { resolve(false); return; }
      try {
        const raw = readFileSync(outputFile, 'utf-8');
        const data = JSON.parse(raw);
        resolve(data.chunks || []);
      } catch { resolve(false); }
    });
  });
}

export async function enrichWithCodex({ onProgress, product = null, batchSize = 100, concurrency = 4, maxMinutes = 0 } = {}) {
  const report = (msg) => onProgress?.(msg);
  let totalEnriched = 0;
  let waveNum = 0;
  const startTime = Date.now();

  const stats = getHydeStats();
  report(`${stats.pending} chunks need enrichment (${stats.enriched} already done)`);
  report(`Codex mode: ${concurrency} parallel workers, ${batchSize} chunks each`);

  while (true) {
    if (maxMinutes && (Date.now() - startTime) > maxMinutes * 60 * 1000) {
      report(`Time limit reached (${maxMinutes}min). Stopping.`);
      break;
    }

    const allPending = getChunksWithoutHyde(batchSize * concurrency, product);
    if (!allPending.length) break;

    waveNum++;
    const batches = [];
    for (let i = 0; i < allPending.length; i += batchSize) {
      batches.push(allPending.slice(i, i + batchSize));
    }

    report(`Wave ${waveNum}: ${allPending.length} chunks → ${batches.length} parallel codex workers`);

    const tmpDir = mkdtempSync(join('/tmp', 'cf-codex-'));
    const promises = batches.map((batch, i) => {
      const promptFile = join(tmpDir, `prompt-${i}.txt`);
      const outputFile = join(tmpDir, `output-${i}.txt`);
      writeFileSync(promptFile, buildCodexPrompt(batch));
      return runCodexBatch(promptFile, outputFile).then(result => ({ batch, result, idx: i }));
    });

    const results = await Promise.all(promises);

    let waveEnriched = 0;
    for (const { batch, result, idx } of results) {
      if (!result || !Array.isArray(result)) {
        report(`  Worker ${idx}: failed`);
        continue;
      }

      const idSet = new Set(batch.map(c => c.id));
      const valid = result.filter(r => r && typeof r.id === 'number' && idSet.has(r.id) && Array.isArray(r.questions) && r.questions.length > 0);

      const updates = valid.map(r => ({
        id: r.id,
        questions: JSON.stringify(r.questions.slice(0, 5))
      }));

      if (updates.length) {
        updateHydeQuestions(updates);
        waveEnriched += updates.length;
      }
      report(`  Worker ${idx}: ${updates.length}/${batch.length} chunks`);
    }

    totalEnriched += waveEnriched;
    const elapsed = ((Date.now() - startTime) / 60000).toFixed(1);
    const rate = (totalEnriched / ((Date.now() - startTime) / 60000)).toFixed(0);
    report(`Wave ${waveNum} done: ${waveEnriched} enriched — ${totalEnriched} total (${rate}/min, ${elapsed}min elapsed)`);
  }

  return { total_enriched: totalEnriched, waves: waveNum };
}

// ── Codex Janitor: dedupe/cleanup existing questions via gpt-5.4 ──

function buildCodexJanitorPrompt(chunks) {
  const lines = [
    'For each chunk below, you have raw hypothetical search questions. Clean them up.',
    '',
    'RULES:',
    '- Remove near-duplicate questions (same intent, different wording). Keep the most specific version.',
    '- Remove questions that merely restate the page title with no added detail.',
    '- Remove vague questions like "What is X?" when X is just the product name.',
    '- Transform yes/no questions ("Can I use X?") into descriptive form ("What are the requirements for X?")',
    '- Remove dangling pronoun questions ("How do I configure it?")',
    '- Each surviving question must reference a concrete detail: parameter, function, endpoint, config key, or error.',
    '- Keep the 3-5 best, most diverse questions. If the content is thin, keep 2.',
    '- You may rewrite questions to make them more specific if needed.',
    '',
    '=== CHUNKS WITH RAW QUESTIONS ===',
    ''
  ];

  for (const c of chunks) {
    let questions;
    try { questions = JSON.parse(c.hyde_questions); } catch { continue; }
    lines.push(`---------------- CHUNK_${c.id} ----------------`);
    lines.push(`Product: ${c.product} | Title: ${c.title}`);
    lines.push(`Content (first 400 chars): ${c.content.slice(0, 400).replace(/\n/g, ' ')}`);
    lines.push(`Raw questions (${questions.length}):`);
    for (const q of questions) lines.push(`  - ${q}`);
    lines.push('');
  }

  return lines.join('\n');
}

export async function janitorCodex({ onProgress, batchSize = 100, concurrency = 4, maxMinutes = 0 } = {}) {
  const report = (msg) => onProgress?.(msg);
  let totalCleaned = 0;
  let waveNum = 0;
  const startTime = Date.now();
  const db = (await import('./db.mjs')).getDb();

  const total = db.prepare('SELECT COUNT(*) as c FROM chunks WHERE hyde_questions IS NOT NULL').get().c;
  report(`${total} enriched chunks to clean up`);
  report(`Codex janitor: ${concurrency} parallel workers, ${batchSize} chunks each`);

  db.exec('CREATE TABLE IF NOT EXISTS janitor_done (chunk_id INTEGER PRIMARY KEY)');

  while (true) {
    if (maxMinutes && (Date.now() - startTime) > maxMinutes * 60 * 1000) {
      report(`Time limit reached (${maxMinutes}min). Stopping.`);
      break;
    }

    const batch = db.prepare(`
      SELECT id, product, title, content, hyde_questions
      FROM chunks
      WHERE hyde_questions IS NOT NULL
      AND id NOT IN (SELECT chunk_id FROM janitor_done)
      LIMIT ?
    `).all(batchSize * concurrency);

    if (!batch.length) break;

    waveNum++;
    const subBatches = [];
    for (let i = 0; i < batch.length; i += batchSize) {
      subBatches.push(batch.slice(i, i + batchSize));
    }

    report(`Wave ${waveNum}: ${batch.length} chunks → ${subBatches.length} codex janitor workers`);

    const tmpDir = mkdtempSync(join('/tmp', 'cf-janitor-codex-'));
    const promises = subBatches.map((sub, i) => {
      const promptFile = join(tmpDir, `prompt-${i}.txt`);
      const outputFile = join(tmpDir, `output-${i}.txt`);
      writeFileSync(promptFile, buildCodexJanitorPrompt(sub));
      return runCodexBatch(promptFile, outputFile, 'gpt-5.4-mini').then(result => ({ sub, result, idx: i }));
    });

    const results = await Promise.all(promises);

    let waveCleaned = 0;
    const markDone = db.prepare('INSERT OR IGNORE INTO janitor_done (chunk_id) VALUES (?)');
    const markMany = db.transaction((ids) => { for (const id of ids) markDone.run(id); });

    for (const { sub, result, idx } of results) {
      markMany(sub.map(c => c.id));

      if (!result || !Array.isArray(result)) {
        report(`  Janitor ${idx}: failed`);
        continue;
      }

      const idSet = new Set(sub.map(c => c.id));
      const valid = result.filter(r => r && typeof r.id === 'number' && idSet.has(r.id) && Array.isArray(r.questions) && r.questions.length > 0);

      const updates = valid.map(r => ({
        id: r.id,
        questions: JSON.stringify(r.questions.slice(0, 5))
      }));

      if (updates.length) {
        updateHydeQuestions(updates);
        waveCleaned += updates.length;
      }
      report(`  Janitor ${idx}: ${updates.length}/${sub.length} chunks cleaned`);
    }

    totalCleaned += waveCleaned;
    const elapsed = ((Date.now() - startTime) / 60000).toFixed(1);
    const rate = (totalCleaned / ((Date.now() - startTime) / 60000)).toFixed(0);
    report(`Wave ${waveNum} done: ${waveCleaned} cleaned — ${totalCleaned} total (${rate}/min, ${elapsed}min elapsed)`);
  }

  return { total_cleaned: totalCleaned, waves: waveNum };
}

// ── DeepSeek API enrichment — direct API, no browser needed ──

async function callDeepSeekAPI(prompt, apiKey, model = 'deepseek-chat') {
  const resp = await fetch('https://api.deepseek.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.3,
      max_tokens: 8192,
    }),
  });
  if (!resp.ok) throw new Error(`DeepSeek API ${resp.status}: ${await resp.text()}`);
  const data = await resp.json();
  return data.choices?.[0]?.message?.content || '';
}

function buildDeepSeekPrompt(chunks) {
  const lines = [
    `TASK: For each Cloudflare documentation chunk below, generate 3-5 hypothetical questions a developer would actually type into a search bar that this chunk answers. Complete ALL ${chunks.length} chunks.`,
    '',
    'RULES:',
    '- Questions must be specific to what THIS chunk covers, not the whole product',
    '- Mix Cloudflare-specific terms with generic terms a developer migrating from AWS/GCP would use',
    '- Match question style to content type: how-to → "How do I...", concept → "What is...", reference → "What are the parameters for...", troubleshooting → "Why is X failing?"',
    '- Each question should target a DIFFERENT aspect of the chunk',
    '',
    'OUTPUT FORMAT: Valid JSON array only. No markdown fences, no explanation.',
    '[{"id":123,"questions":["...","...","..."]},{"id":456,"questions":["...","..."]}]',
    '',
    '=== CHUNKS ===',
    ''
  ];
  for (const c of chunks) {
    const content = c.content.slice(0, 600).replace(/\n{3,}/g, '\n');
    const type = c.pcx_content_type ? ` [${c.pcx_content_type}]` : '';
    lines.push(`---- CHUNK_${c.id} ----`);
    lines.push(`Product: ${c.product}${type} | Title: ${c.title}`);
    if (c.heading_hierarchy) lines.push(`Section: ${c.heading_hierarchy}`);
    lines.push(content);
    lines.push('');
  }
  return lines.join('\n');
}

export async function enrichWithDeepSeek({ onProgress, batchSize = 20, concurrency = 5, maxMinutes = 0, apiKey } = {}) {
  if (!apiKey) throw new Error('DeepSeek API key required');
  const report = (msg) => onProgress?.(msg);
  let totalEnriched = 0;
  let waveNum = 0;
  const startTime = Date.now();

  const stats = getHydeStats();
  report(`${stats.pending} chunks need enrichment (${stats.enriched} already done)`);
  report(`DeepSeek API mode: ${concurrency} concurrent requests × ${batchSize} chunks`);

  while (true) {
    if (maxMinutes && (Date.now() - startTime) > maxMinutes * 60 * 1000) {
      report(`Time limit reached (${maxMinutes}min). Stopping.`);
      break;
    }

    const allPending = getChunksWithoutHyde(batchSize * concurrency);
    if (!allPending.length) break;

    waveNum++;
    const batches = [];
    for (let i = 0; i < allPending.length; i += batchSize) {
      batches.push(allPending.slice(i, i + batchSize));
    }

    report(`Wave ${waveNum}: ${allPending.length} chunks → ${batches.length} API calls`);

    const promises = batches.map(async (batch, idx) => {
      const prompt = buildDeepSeekPrompt(batch);
      const chunkIds = batch.map(c => c.id);
      try {
        const text = await callDeepSeekAPI(prompt, apiKey);
        const parsed = parseProviderResponse(text, chunkIds);
        return { batch, parsed, idx };
      } catch (err) {
        report(`  API call ${idx}: ${err.message}`);
        return { batch, parsed: [], idx };
      }
    });

    const results = await Promise.all(promises);

    let waveEnriched = 0;
    for (const { batch, parsed, idx } of results) {
      if (!parsed.length) {
        report(`  Call ${idx}: failed`);
        continue;
      }

      const updates = parsed.map(r => ({
        id: r.id,
        questions: JSON.stringify(r.questions.slice(0, 5))
      }));

      if (updates.length) {
        updateHydeQuestions(updates);
        waveEnriched += updates.length;
      }
      report(`  Call ${idx}: ${updates.length}/${batch.length} chunks`);
    }

    totalEnriched += waveEnriched;
    const elapsed = ((Date.now() - startTime) / 60000).toFixed(1);
    const rate = totalEnriched > 0 ? (totalEnriched / ((Date.now() - startTime) / 60000)).toFixed(0) : '0';
    report(`Wave ${waveNum}: ${waveEnriched} enriched — ${totalEnriched} total (${rate}/min, ${elapsed}min)`);
  }

  return { total_enriched: totalEnriched, waves: waveNum };
}

// ── OpenAI Responses API enrichment — structured output, zero parse failures ──

const HYDE_SCHEMA = {
  type: 'object',
  properties: {
    chunks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: 'Chunk ID from the input' },
          questions: {
            type: 'array',
            items: { type: 'string' },
            description: '3-5 hypothetical search questions for this chunk'
          }
        },
        required: ['id', 'questions'],
        additionalProperties: false
      }
    }
  },
  required: ['chunks'],
  additionalProperties: false
};

function buildOpenAIPrompt(chunks) {
  const lines = [
    `For each Cloudflare documentation chunk below, generate 3-5 hypothetical questions a developer would search for. Complete ALL ${chunks.length} chunks.`,
    '',
    'Rules: specific to chunk content, mix CF terms with generic dev terms, different aspect per question, match content type style.',
    ''
  ];
  for (const c of chunks) {
    const content = c.content.slice(0, 600).replace(/\n{3,}/g, '\n');
    const type = c.pcx_content_type ? ` [${c.pcx_content_type}]` : '';
    lines.push(`---- CHUNK_${c.id} ----`);
    lines.push(`Product: ${c.product}${type} | Title: ${c.title}`);
    if (c.heading_hierarchy) lines.push(`Section: ${c.heading_hierarchy}`);
    lines.push(content);
    lines.push('');
  }
  return lines.join('\n');
}

async function callOpenAIResponses(prompt, apiKey, model = 'gpt-5.4-mini') {
  const resp = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      input: [{ role: 'user', content: prompt }],
      text: {
        format: {
          type: 'json_schema',
          name: 'hyde_questions',
          strict: true,
          schema: HYDE_SCHEMA
        }
      },
      reasoning: { effort: 'none' },
      store: false,
    }),
  });
  if (!resp.ok) throw new Error(`OpenAI API ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const data = await resp.json();
  const text = data.output?.find(o => o.type === 'message')?.content?.find(c => c.type === 'output_text')?.text || '';
  return JSON.parse(text);
}

export async function enrichWithOpenAI({ onProgress, batchSize = 30, concurrency = 10, maxMinutes = 0, apiKey, model = 'gpt-5.4-mini' } = {}) {
  if (!apiKey) throw new Error('OpenAI API key required');
  const report = (msg) => onProgress?.(msg);
  let totalEnriched = 0;
  let waveNum = 0;
  const startTime = Date.now();

  const stats = getHydeStats();
  report(`${stats.pending} chunks need enrichment (${stats.enriched} already done)`);
  report(`OpenAI Responses API: ${concurrency} concurrent × ${batchSize} chunks (${model}, structured output)`);

  while (true) {
    if (maxMinutes && (Date.now() - startTime) > maxMinutes * 60 * 1000) {
      report(`Time limit reached (${maxMinutes}min). Stopping.`);
      break;
    }

    const allPending = getChunksWithoutHyde(batchSize * concurrency);
    if (!allPending.length) break;

    waveNum++;
    const batches = [];
    for (let i = 0; i < allPending.length; i += batchSize) {
      batches.push(allPending.slice(i, i + batchSize));
    }

    report(`Wave ${waveNum}: ${allPending.length} chunks → ${batches.length} API calls`);

    const promises = batches.map(async (batch, idx) => {
      const prompt = buildOpenAIPrompt(batch);
      const chunkIds = new Set(batch.map(c => c.id));
      try {
        const result = await callOpenAIResponses(prompt, apiKey, model);
        const valid = (result.chunks || []).filter(c => chunkIds.has(c.id) && c.questions?.length > 0);
        return { batch, valid, idx };
      } catch (err) {
        report(`  API ${idx}: ${err.message}`);
        return { batch, valid: [], idx };
      }
    });

    const results = await Promise.all(promises);

    let waveEnriched = 0;
    for (const { batch, valid, idx } of results) {
      if (!valid.length) { report(`  Call ${idx}: failed`); continue; }

      const updates = valid.map(r => ({
        id: r.id,
        questions: JSON.stringify(r.questions.slice(0, 5))
      }));

      updateHydeQuestions(updates);
      waveEnriched += updates.length;
      report(`  Call ${idx}: ${updates.length}/${batch.length} chunks`);
    }

    totalEnriched += waveEnriched;
    const elapsed = ((Date.now() - startTime) / 60000).toFixed(1);
    const rate = totalEnriched > 0 ? (totalEnriched / ((Date.now() - startTime) / 60000)).toFixed(0) : '0';
    report(`Wave ${waveNum}: ${waveEnriched} enriched — ${totalEnriched} total (${rate}/min, ${elapsed}min)`);
  }

  return { total_enriched: totalEnriched, waves: waveNum };
}

// ── OpenAI Janitor — clean/dedupe existing questions via structured output ──

const JANITOR_SCHEMA = {
  type: 'object',
  properties: {
    chunks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          questions: {
            type: 'array',
            items: { type: 'string' },
            description: 'Cleaned 3-5 best questions, each ending with ?'
          }
        },
        required: ['id', 'questions'],
        additionalProperties: false
      }
    }
  },
  required: ['chunks'],
  additionalProperties: false
};

export async function janitorOpenAI({ onProgress, batchSize = 30, concurrency = 10, maxMinutes = 0, apiKey } = {}) {
  if (!apiKey) throw new Error('OpenAI API key required');
  const report = (msg) => onProgress?.(msg);
  let totalCleaned = 0;
  let waveNum = 0;
  const startTime = Date.now();
  const db = (await import('./db.mjs')).getDb();

  db.exec('CREATE TABLE IF NOT EXISTS janitor_openai_done (chunk_id INTEGER PRIMARY KEY)');

  const totalToClean = db.prepare('SELECT COUNT(*) as c FROM chunks WHERE hyde_questions IS NOT NULL AND id NOT IN (SELECT chunk_id FROM janitor_openai_done)').get().c;
  report(`${totalToClean} chunks to clean`);

  while (true) {
    if (maxMinutes && (Date.now() - startTime) > maxMinutes * 60 * 1000) {
      report(`Time limit reached (${maxMinutes}min). Stopping.`);
      break;
    }

    const batch = db.prepare(`
      SELECT id, product, title, content, hyde_questions
      FROM chunks WHERE hyde_questions IS NOT NULL
      AND id NOT IN (SELECT chunk_id FROM janitor_openai_done) LIMIT ?
    `).all(batchSize * concurrency);

    if (!batch.length) break;

    waveNum++;
    const subBatches = [];
    for (let i = 0; i < batch.length; i += batchSize) subBatches.push(batch.slice(i, i + batchSize));

    report(`Wave ${waveNum}: ${batch.length} chunks → ${subBatches.length} API calls`);

    const promises = subBatches.map(async (sub, idx) => {
      const prompt = sub.map(c => {
        let qs; try { qs = JSON.parse(c.hyde_questions); } catch { qs = []; }
        return `---- CHUNK_${c.id} ----\nProduct: ${c.product} | Title: ${c.title}\nContent: ${c.content.slice(0, 200).replace(/\n/g, ' ')}\nRaw questions (${qs.length}): ${qs.map(q => '\u2022 ' + q).join(' ')}`;
      }).join('\n\n');

      try {
        const resp = await fetch('https://api.openai.com/v1/responses', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
          body: JSON.stringify({
            model: 'gpt-5.4-nano',
            input: [{ role: 'user', content: `Clean these HyDE questions. For each chunk: remove duplicates (same intent), remove vague/title-restating questions, remove non-questions (no ?), keep 3-5 best diverse questions. You may rewrite to be more specific.\n\n${prompt}` }],
            text: { format: { type: 'json_schema', name: 'janitor_output', strict: true, schema: JANITOR_SCHEMA } },
            reasoning: { effort: 'none' },
            store: false,
          }),
        });
        if (!resp.ok) throw new Error(`${resp.status}`);
        const data = await resp.json();
        const text = data.output?.find(o => o.type === 'message')?.content?.find(c => c.type === 'output_text')?.text || '{"chunks":[]}';
        return { sub, result: JSON.parse(text), idx };
      } catch (err) {
        report(`  API ${idx}: ${err.message}`);
        return { sub, result: { chunks: [] }, idx };
      }
    });

    const results = await Promise.all(promises);
    const markDone = db.prepare('INSERT OR IGNORE INTO janitor_openai_done (chunk_id) VALUES (?)');
    const markMany = db.transaction((ids) => { for (const id of ids) markDone.run(id); });
    let waveCleaned = 0;

    for (const { sub, result, idx } of results) {
      markMany(sub.map(c => c.id));
      const idSet = new Set(sub.map(c => c.id));
      const valid = (result.chunks || []).filter(c => idSet.has(c.id) && c.questions?.length > 0);
      const updates = valid.map(r => ({ id: r.id, questions: JSON.stringify(r.questions.slice(0, 5)) }));
      if (updates.length) { updateHydeQuestions(updates); waveCleaned += updates.length; }
      report(`  Call ${idx}: ${updates.length}/${sub.length} cleaned`);
    }

    totalCleaned += waveCleaned;
    const elapsed = ((Date.now() - startTime) / 60000).toFixed(1);
    const rate = totalCleaned > 0 ? (totalCleaned / ((Date.now() - startTime) / 60000)).toFixed(0) : '0';
    report(`Wave ${waveNum}: ${waveCleaned} cleaned — ${totalCleaned} total (${rate}/min, ${elapsed}min)`);
  }

  return { total_cleaned: totalCleaned, waves: waveNum };
}
