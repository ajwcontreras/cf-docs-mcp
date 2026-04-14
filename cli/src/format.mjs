import chalk from 'chalk';

const SCORE_COLORS = [
  [0.7, chalk.green],
  [0.5, chalk.yellow],
  [0.3, chalk.red],
  [0, chalk.gray],
];

function scoreColor(score) {
  for (const [threshold, color] of SCORE_COLORS) {
    if (score >= threshold) return color;
  }
  return chalk.gray;
}

function scoreBar(score, width = 20) {
  const filled = Math.round(score * width);
  const empty = width - filled;
  const color = scoreColor(score);
  return color('█'.repeat(filled)) + chalk.gray('░'.repeat(empty));
}

function truncate(str, max = 200) {
  if (!str || str.length <= max) return str || '';
  return str.slice(0, max) + '…';
}

export function formatSearchResults(results) {
  const lines = [];

  // Header
  lines.push('');
  lines.push(chalk.bold.cyan(`  Search: "${results.query}"`));
  lines.push(chalk.gray(`  Searched ${results.total_searched.toLocaleString()} chunks`));
  lines.push('');

  // Glossary matches (show first if relevant)
  if (results.glossary.length > 0) {
    lines.push(chalk.bold.magenta('  📖 Glossary'));
    lines.push('');
    for (const g of results.glossary) {
      const sc = scoreColor(g.score);
      lines.push(`  ${sc(`${(g.score * 100).toFixed(0)}%`)} ${chalk.bold(g.term)} ${chalk.gray(`[${g.product}]`)}`);
      lines.push(`       ${chalk.dim(truncate(g.definition, 160))}`);
      lines.push('');
    }
  }

  // Doc results
  if (results.docs.length === 0) {
    lines.push(chalk.yellow('  No matching documentation found.'));
    lines.push('');
    return lines.join('\n');
  }

  lines.push(chalk.bold.blue(`  📄 Documentation (${results.docs.length} results)`));
  lines.push('');

  for (let i = 0; i < results.docs.length; i++) {
    const r = results.docs[i];
    const num = chalk.gray(`${String(i + 1).padStart(2)}.`);
    const score = scoreColor(r.score)(`${(r.score * 100).toFixed(0)}%`);
    const bar = scoreBar(r.score, 15);
    const product = chalk.cyan(`[${r.product}]`);
    const title = chalk.bold.white(r.title);
    const type = r.pcx_content_type ? chalk.gray(` (${r.pcx_content_type})`) : '';

    lines.push(`  ${num} ${bar} ${score} ${product} ${title}${type}`);

    if (r.heading && r.heading !== r.title) {
      lines.push(`       ${chalk.gray('Section:')} ${chalk.dim(truncate(r.heading, 100))}`);
    }

    // Show content snippet
    const snippet = truncate(r.content.replace(/\n+/g, ' ').trim(), 180);
    lines.push(`       ${chalk.dim(snippet)}`);

    // URL
    lines.push(`       ${chalk.blue.underline(r.url)}`);
    lines.push('');
  }

  return lines.join('\n');
}

export function formatStatus(stats) {
  const lines = [];
  lines.push('');
  lines.push(chalk.bold.cyan('  cf-docs status'));
  lines.push(chalk.gray('  ─'.repeat(30)));
  lines.push('');

  const val = (label, value, color = chalk.white) =>
    lines.push(`  ${chalk.gray(label.padEnd(22))} ${color(value)}`);

  val('Chunks', `${stats.embedded_chunks.toLocaleString()} / ${stats.total_chunks.toLocaleString()} embedded`,
    stats.pending_chunks > 0 ? chalk.yellow : chalk.green);
  val('Products', stats.product_count.toString(), chalk.cyan);
  val('Glossary terms', `${stats.glossary_embedded} / ${stats.glossary_terms} embedded`,
    stats.glossary_terms > stats.glossary_embedded ? chalk.yellow : chalk.green);

  if (stats.hyde_enriched !== undefined) {
    val('HyDE enriched', `${stats.hyde_enriched} / ${stats.total_chunks} chunks`,
      stats.hyde_pending > 0 ? chalk.yellow : chalk.green);
    val('HyDE embedded', `${stats.hyde_embedded} / ${stats.hyde_enriched}`,
      stats.hyde_enriched > stats.hyde_embedded ? chalk.yellow : chalk.green);
  }

  val('DB path', stats.db_path, chalk.dim);

  if (stats.docs_path) val('Docs source', stats.docs_path, chalk.dim);
  if (stats.last_ingest) val('Last ingestion', stats.last_ingest, chalk.dim);

  if (stats.pending_chunks > 0) {
    lines.push('');
    lines.push(chalk.yellow(`  ⚠  ${stats.pending_chunks} chunks need embedding. Run: cf-docs embed`));
  }

  lines.push('');
  return lines.join('\n');
}

export function formatProducts(productStats) {
  const lines = [];
  lines.push('');
  lines.push(chalk.bold.cyan('  Cloudflare Products'));
  lines.push(chalk.gray('  ─'.repeat(30)));
  lines.push('');

  const maxName = Math.max(...productStats.map(p => p.product.length));

  for (const p of productStats) {
    const name = chalk.white(p.product.padEnd(maxName + 2));
    const chunks = chalk.gray(`${String(p.chunks).padStart(5)} chunks`);
    const pct = p.chunks > 0 ? (p.embedded / p.chunks * 100) : 0;
    const status = pct >= 100
      ? chalk.green('✓')
      : pct > 0
        ? chalk.yellow(`${pct.toFixed(0)}%`)
        : chalk.red('✗');
    lines.push(`  ${status} ${name} ${chunks}`);
  }

  lines.push('');
  lines.push(chalk.gray(`  ${productStats.length} products total`));
  lines.push('');
  return lines.join('\n');
}

export function formatGlossary(entries) {
  const lines = [];
  lines.push('');

  if (!entries.length) {
    lines.push(chalk.yellow('  No matching glossary terms found.'));
    lines.push('');
    return lines.join('\n');
  }

  for (const e of entries) {
    lines.push(`  ${chalk.bold.white(e.term)} ${chalk.cyan(`[${e.product}]`)}`);
    lines.push(`  ${chalk.dim(e.definition)}`);
    if (e.associated_products) {
      try {
        const prods = JSON.parse(e.associated_products);
        lines.push(`  ${chalk.gray('Related:')} ${prods.join(', ')}`);
      } catch {}
    }
    lines.push('');
  }

  return lines.join('\n');
}

export function formatRelatedProducts(products) {
  const lines = [];
  lines.push('');
  lines.push(chalk.bold.cyan('  Related Products'));
  lines.push('');

  for (const p of products) {
    const bar = scoreBar(p.relevance, 15);
    const pct = scoreColor(p.relevance)(`${(p.relevance * 100).toFixed(0)}%`);
    lines.push(`  ${bar} ${pct} ${chalk.white(p.product)} ${chalk.gray(`(${p.hits} hits)`)}`);
  }

  lines.push('');
  return lines.join('\n');
}
