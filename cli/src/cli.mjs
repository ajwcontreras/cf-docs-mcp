import { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { getStats, getProductChunkCounts, searchGlossaryByTerm, closeDb, clearAll, clearProduct, getDbPath, getHydeStats, mergeHydeQuestions } from './db.mjs';
import { formatSearchResults, formatStatus, formatProducts, formatGlossary, formatRelatedProducts } from './format.mjs';

export function createCLI() {
  const program = new Command();

  program
    .name('cf-docs')
    .description('Cloudflare documentation search powered by vector embeddings')
    .version('1.0.0');

  // ── ingest ──────────────────────────────────────────────
  program
    .command('ingest')
    .description('Ingest Cloudflare docs into the vector store')
    .argument('[path]', 'Path to cloudflare-docs root directory', '.')
    .option('-p, --product <products...>', 'Only ingest specific products')
    .option('-f, --force', 'Clear existing data and re-ingest from scratch')
    .option('--no-embed', 'Skip embedding after ingestion (run cf-docs embed later)')
    .action(async (docsPath, opts) => {
      const { resolve } = await import('path');
      const absPath = resolve(docsPath);

      const spinner = ora('Starting ingestion...').start();

      try {
        const { ingestDocs } = await import('./ingest.mjs');
        const result = await ingestDocs(absPath, {
          products: opts.product,
          force: opts.force,
          onProgress: (msg) => { spinner.text = msg; },
        });

        spinner.succeed(
          `Ingested ${result.files} files → ${result.chunks} chunks + ${result.glossary} glossary terms ` +
          `across ${result.products.length} products`
        );

        if (opts.embed !== false) {
          spinner.start('Generating embeddings (this may take a few minutes)...');
          const { embedAllChunks } = await import('./embed.mjs');
          const embedResult = await embedAllChunks({
            onProgress: (msg) => { spinner.text = msg; },
          });
          spinner.succeed(`Embedded ${embedResult.total_embedded} items. Ready to search!`);
        } else {
          console.log(chalk.yellow('\n  Skipped embedding. Run `cf-docs embed` when ready.\n'));
        }
      } catch (err) {
        spinner.fail(err.message);
        process.exit(1);
      } finally {
        closeDb();
      }
    });

  // ── embed ───────────────────────────────────────────────
  program
    .command('embed')
    .description('Generate embeddings for un-embedded chunks')
    .action(async () => {
      const spinner = ora('Checking for un-embedded chunks...').start();

      try {
        const { embedAllChunks } = await import('./embed.mjs');
        const result = await embedAllChunks({
          onProgress: (msg) => { spinner.text = msg; },
        });

        if (result.total_embedded === 0) {
          spinner.info('All chunks already embedded.');
        } else {
          spinner.succeed(`Embedded ${result.total_embedded} items.`);
        }
      } catch (err) {
        spinner.fail(err.message);
        process.exit(1);
      } finally {
        closeDb();
      }
    });

  // ── janitor ─────────────────────────────────────────────
  program
    .command('janitor')
    .alias('j')
    .description('Send enriched questions to Gemini for dedup/quality cleanup')
    .option('-b, --batch <n>', 'Chunks per batch', '80')
    .action(async (opts) => {
      const spinner = ora('Starting janitor pass...').start();

      try {
        const { runJanitor } = await import('./enrich.mjs');
        const result = await runJanitor({
          batchSize: parseInt(opts.batch),
          onProgress: (msg) => { spinner.text = msg; },
        });

        if (result.total_cleaned === 0) {
          spinner.info('Nothing to clean.');
        } else {
          spinner.succeed(`Cleaned ${result.total_cleaned} chunks across ${result.batches} batches.`);
        }
      } catch (err) {
        spinner.fail(err.message);
        process.exit(1);
      } finally {
        closeDb();
      }
    });

  // ── enrich ──────────────────────────────────────────────
  program
    .command('enrich')
    .alias('e')
    .description('Generate HyDE questions for chunks via parallel LLMs (improves search quality)')
    .option('-p, --product <product>', 'Only enrich a specific product')
    .option('-b, --batch <n>', 'Chunks per batch', '40')
    .option('--providers <list>', 'Comma-separated provider list (e.g., gemini,grok,chatgpt)')
    .option('--minutes <n>', 'Stop after N minutes')
    .option('--embed-after', 'Run hyde embedding after enrichment')
    .action(async (opts) => {
      const spinner = ora('Starting HyDE enrichment...').start();

      try {
        const { enrichChunks } = await import('./enrich.mjs');
        const result = await enrichChunks({
          product: opts.product,
          batchSize: parseInt(opts.batch),
          providers: opts.providers || null,
          maxMinutes: opts.minutes ? parseInt(opts.minutes) : 0,
          onProgress: (msg) => { spinner.text = msg; },
        });

        if (result.total_enriched === 0) {
          spinner.info('All chunks already enriched.');
        } else {
          spinner.succeed(`Enriched ${result.total_enriched} chunks across ${result.batches} batches.`);
        }

        if (opts.embedAfter) {
          spinner.start('Embedding HyDE questions...');
          const { embedHydeQuestions } = await import('./embed.mjs');
          const embedResult = await embedHydeQuestions({
            onProgress: (msg) => { spinner.text = msg; },
          });
          spinner.succeed(`Embedded ${embedResult.total_embedded} HyDE vectors.`);
        } else {
          const stats = getHydeStats();
          if (stats.enriched > stats.hyde_embedded) {
            console.log(chalk.yellow(`\n  ${stats.enriched - stats.hyde_embedded} enriched chunks need embedding.`));
            console.log(chalk.gray('  Run: cf-docs embed-hyde\n'));
          }
        }
      } catch (err) {
        spinner.fail(err.message);
        process.exit(1);
      } finally {
        closeDb();
      }
    });

  // ── janitor-codex ─────────────────────────────────────
  program
    .command('janitor-codex')
    .alias('jc')
    .description('Dedupe/cleanup existing HyDE questions via Codex gpt-5.4')
    .option('-b, --batch <n>', 'Chunks per worker', '100')
    .option('-c, --concurrency <n>', 'Parallel workers', '4')
    .option('--minutes <n>', 'Stop after N minutes')
    .action(async (opts) => {
      const spinner = ora('Starting Codex janitor...').start();

      try {
        const { janitorCodex } = await import('./enrich.mjs');
        const result = await janitorCodex({
          batchSize: parseInt(opts.batch),
          concurrency: parseInt(opts.concurrency),
          maxMinutes: opts.minutes ? parseInt(opts.minutes) : 0,
          onProgress: (msg) => { spinner.text = msg; },
        });

        if (result.total_cleaned === 0) {
          spinner.info('Nothing to clean.');
        } else {
          spinner.succeed(`Cleaned ${result.total_cleaned} chunks across ${result.waves} waves.`);
        }
      } catch (err) {
        spinner.fail(err.message);
        process.exit(1);
      } finally {
        closeDb();
      }
    });

  // ── enrich-codex ──────────────────────────────────────
  program
    .command('enrich-codex')
    .alias('ec')
    .description('Generate HyDE questions via OpenAI Codex CLI (fast, schema-enforced, parallelizable)')
    .option('-p, --product <product>', 'Only enrich specific product(s), comma-separated')
    .option('-b, --batch <n>', 'Chunks per codex worker', '100')
    .option('-c, --concurrency <n>', 'Parallel codex workers', '4')
    .option('--minutes <n>', 'Stop after N minutes')
    .action(async (opts) => {
      const spinner = ora('Starting Codex enrichment...').start();

      try {
        const { enrichWithCodex } = await import('./enrich.mjs');
        const result = await enrichWithCodex({
          product: opts.product || null,
          batchSize: parseInt(opts.batch),
          concurrency: parseInt(opts.concurrency),
          maxMinutes: opts.minutes ? parseInt(opts.minutes) : 0,
          onProgress: (msg) => { spinner.text = msg; },
        });

        if (result.total_enriched === 0) {
          spinner.info('All chunks already enriched.');
        } else {
          spinner.succeed(`Enriched ${result.total_enriched} chunks across ${result.waves} waves.`);
        }

        const stats = getHydeStats();
        if (stats.pending > 0) {
          console.log(chalk.yellow(`\n  ${stats.pending} chunks still pending.`));
        }
      } catch (err) {
        spinner.fail(err.message);
        process.exit(1);
      } finally {
        closeDb();
      }
    });

  // ── enrich-deepseek ───────────────────────────────────
  program
    .command('enrich-deepseek')
    .alias('ed')
    .description('Generate HyDE questions via DeepSeek API (fast, cheap, 20M token budget)')
    .option('-b, --batch <n>', 'Chunks per API call', '20')
    .option('-c, --concurrency <n>', 'Parallel API calls', '5')
    .option('--minutes <n>', 'Stop after N minutes')
    .option('--api-key <key>', 'DeepSeek API key (or set DEEPSEEK_API_KEY env)')
    .action(async (opts) => {
      const spinner = ora('Starting DeepSeek API enrichment...').start();
      const apiKey = opts.apiKey || process.env.DEEPSEEK_API_KEY;
      if (!apiKey) { spinner.fail('No API key. Use --api-key or set DEEPSEEK_API_KEY'); process.exit(1); }

      try {
        const { enrichWithDeepSeek } = await import('./enrich.mjs');
        const result = await enrichWithDeepSeek({
          batchSize: parseInt(opts.batch),
          concurrency: parseInt(opts.concurrency),
          maxMinutes: opts.minutes ? parseInt(opts.minutes) : 0,
          apiKey,
          onProgress: (msg) => { spinner.text = msg; },
        });

        if (result.total_enriched === 0) {
          spinner.info('All chunks already enriched.');
        } else {
          spinner.succeed(`Enriched ${result.total_enriched} chunks across ${result.waves} waves.`);
        }
      } catch (err) {
        spinner.fail(err.message);
        process.exit(1);
      } finally {
        closeDb();
      }
    });

  // ── janitor-openai ────────────────────────────────────
  program
    .command('janitor-openai')
    .alias('jo')
    .description('Clean/dedupe HyDE questions via OpenAI Responses API (structured output, zero parse failures)')
    .option('-b, --batch <n>', 'Chunks per API call', '30')
    .option('-c, --concurrency <n>', 'Parallel API calls', '10')
    .option('--minutes <n>', 'Stop after N minutes')
    .option('--api-key <key>', 'OpenAI API key (or set OPENAI_API_KEY env)')
    .action(async (opts) => {
      const spinner = ora('Starting OpenAI janitor...').start();
      const apiKey = opts.apiKey || process.env.OPENAI_API_KEY;
      if (!apiKey) { spinner.fail('No API key. Use --api-key or set OPENAI_API_KEY'); process.exit(1); }

      try {
        const { janitorOpenAI } = await import('./enrich.mjs');
        const result = await janitorOpenAI({
          batchSize: parseInt(opts.batch),
          concurrency: parseInt(opts.concurrency),
          maxMinutes: opts.minutes ? parseInt(opts.minutes) : 0,
          apiKey,
          onProgress: (msg) => { spinner.text = msg; },
        });

        if (result.total_cleaned === 0) {
          spinner.info('Nothing to clean.');
        } else {
          spinner.succeed(`Cleaned ${result.total_cleaned} chunks across ${result.waves} waves.`);
        }
      } catch (err) {
        spinner.fail(err.message);
        process.exit(1);
      } finally {
        closeDb();
      }
    });

  // ── merge-hyde ──────────────────────────────────────────
  program
    .command('merge-hyde')
    .alias('mh')
    .description('Merge browser + codex HyDE questions into hyde_questions, deduped, max 7 per chunk')
    .action(() => {
      try {
        const merged = mergeHydeQuestions();
        if (merged === 0) {
          console.log(chalk.gray('\n  Nothing to merge.\n'));
        } else {
          console.log(chalk.green(`\n  Merged browser questions into ${merged} chunks.\n`));
          console.log(chalk.yellow('  HyDE embeddings invalidated — run: cf-docs embed-hyde\n'));
        }
      } catch (err) {
        console.error(chalk.red(err.message));
        process.exit(1);
      } finally {
        closeDb();
      }
    });

  // ── embed-hyde ──────────────────────────────────────────
  program
    .command('embed-hyde')
    .description('Generate embeddings for HyDE-enriched questions')
    .action(async () => {
      const spinner = ora('Embedding HyDE questions...').start();

      try {
        const { embedHydeQuestions } = await import('./embed.mjs');
        const result = await embedHydeQuestions({
          onProgress: (msg) => { spinner.text = msg; },
        });

        if (result.total_embedded === 0) {
          spinner.info('All HyDE questions already embedded.');
        } else {
          spinner.succeed(`Embedded ${result.total_embedded} HyDE vectors.`);
        }
      } catch (err) {
        spinner.fail(err.message);
        process.exit(1);
      } finally {
        closeDb();
      }
    });

  // ── search ──────────────────────────────────────────────
  program
    .command('search')
    .alias('s')
    .description('Semantic search across Cloudflare docs')
    .argument('<query...>', 'Search query')
    .option('-p, --product <product>', 'Filter by product (e.g., workers, d1, r2)')
    .option('-n, --limit <n>', 'Max results', (v) => { const n = parseInt(v); return n > 0 ? n : 10; }, 10)
    .option('-t, --threshold <t>', 'Minimum similarity threshold (0-1)', (v) => { const n = parseFloat(v); return n >= 0 ? n : 0.25; }, 0.25)
    .option('--no-glossary', 'Exclude glossary results')
    .option('--json', 'Output raw JSON')
    .action(async (queryParts, opts) => {
      const query = queryParts.join(' ');
      const spinner = ora('Searching...').start();

      try {
        const { search } = await import('./search.mjs');
        const results = await search(query, {
          product: opts.product,
          limit: opts.limit,
          threshold: opts.threshold,
          includeGlossary: opts.glossary !== false,
        });

        spinner.stop();

        if (opts.json) {
          console.log(JSON.stringify(results, null, 2));
        } else {
          console.log(formatSearchResults(results));
        }
      } catch (err) {
        spinner.fail(err.message);
        process.exit(1);
      } finally {
        closeDb();
      }
    });

  // ── ask ─────────────────────────────────────────────────
  program
    .command('ask')
    .alias('a')
    .description('Search and format results for LLM context (pipe-friendly)')
    .argument('<query...>', 'Search query')
    .option('-p, --product <product>', 'Filter by product')
    .option('-n, --limit <n>', 'Max results', '8')
    .action(async (queryParts, opts) => {
      const query = queryParts.join(' ');

      try {
        const { search } = await import('./search.mjs');
        const results = await search(query, {
          product: opts.product,
          limit: parseInt(opts.limit),
          threshold: 0.3,
          includeGlossary: true,
        });

        // Output clean markdown context suitable for LLM consumption
        const lines = [];
        lines.push(`# Cloudflare Docs: ${query}\n`);

        if (results.glossary.length > 0) {
          lines.push('## Glossary\n');
          for (const g of results.glossary) {
            lines.push(`**${g.term}** (${g.product}): ${g.definition}\n`);
          }
        }

        for (const r of results.docs) {
          lines.push(`## ${r.title} [${r.product}]`);
          lines.push(`Source: ${r.url}`);
          if (r.heading) lines.push(`Section: ${r.heading}`);
          lines.push('');
          lines.push(r.content);
          lines.push('\n---\n');
        }

        process.stdout.write(lines.join('\n'));
      } catch (err) {
        process.stderr.write(`Error: ${err.message}\n`);
        process.exit(1);
      } finally {
        closeDb();
      }
    });

  // ── products ────────────────────────────────────────────
  program
    .command('products')
    .alias('p')
    .description('List all indexed Cloudflare products')
    .action(() => {
      try {
        const stats = getProductChunkCounts();
        console.log(formatProducts(stats));
      } catch (err) {
        console.error(chalk.red(err.message));
        process.exit(1);
      } finally {
        closeDb();
      }
    });

  // ── glossary ────────────────────────────────────────────
  program
    .command('glossary')
    .alias('g')
    .description('Look up Cloudflare glossary terms')
    .argument('<term>', 'Term to look up (supports partial match)')
    .action((term) => {
      try {
        const entries = searchGlossaryByTerm(term);
        console.log(formatGlossary(entries));
      } catch (err) {
        console.error(chalk.red(err.message));
        process.exit(1);
      } finally {
        closeDb();
      }
    });

  // ── related ─────────────────────────────────────────────
  program
    .command('related')
    .alias('r')
    .description('Find which CF products are most relevant to a query')
    .argument('<query...>', 'Query to find related products for')
    .action(async (queryParts) => {
      const query = queryParts.join(' ');
      const spinner = ora('Finding related products...').start();

      try {
        const { findRelatedProducts } = await import('./search.mjs');
        const products = await findRelatedProducts(query);
        spinner.stop();
        console.log(formatRelatedProducts(products));
      } catch (err) {
        spinner.fail(err.message);
        process.exit(1);
      } finally {
        closeDb();
      }
    });

  // ── status ──────────────────────────────────────────────
  program
    .command('status')
    .description('Show index status and statistics')
    .action(() => {
      try {
        const stats = getStats();
        stats.db_path = getDbPath();
        const hyde = getHydeStats();
        stats.hyde_enriched = hyde.enriched;
        stats.hyde_embedded = hyde.hyde_embedded;
        stats.hyde_pending = hyde.pending;
        console.log(formatStatus(stats));
      } catch (err) {
        console.error(chalk.red(err.message));
        process.exit(1);
      } finally {
        closeDb();
      }
    });

  // ── clear ───────────────────────────────────────────────
  program
    .command('clear')
    .description('Clear the vector store')
    .option('-p, --product <product>', 'Only clear a specific product')
    .option('--yes', 'Skip confirmation')
    .action(async (opts) => {
      if (!opts.yes) {
        const target = opts.product ? `product "${opts.product}"` : 'ALL data';
        console.log(chalk.yellow(`\n  This will delete ${target} from the vector store.`));
        console.log(chalk.gray('  Re-run with --yes to confirm.\n'));
        closeDb();
        return;
      }

      try {
        if (opts.product) {
          clearProduct(opts.product);
          console.log(chalk.green(`\n  Cleared product: ${opts.product}\n`));
        } else {
          clearAll();
          console.log(chalk.green('\n  Vector store cleared.\n'));
        }
      } catch (err) {
        console.error(chalk.red(err.message));
        process.exit(1);
      } finally {
        closeDb();
      }
    });

  program.parse();
}
