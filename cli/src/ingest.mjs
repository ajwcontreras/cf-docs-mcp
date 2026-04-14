import { readFileSync, readdirSync, statSync, existsSync } from 'fs';
import { join, relative, extname, basename, dirname } from 'path';
import { createHash } from 'crypto';
import { parse as parseYaml } from 'yaml';
import {
  bulkInsertChunks, bulkInsertGlossary, setMeta, clearAll, deleteStaleChunks, getDb
} from './db.mjs';

const MAX_CHUNK_TOKENS = 800;   // ~3200 chars — fits well in embedding window
const MIN_CHUNK_CHARS = 80;     // skip trivially small chunks
const OVERLAP_CHARS = 200;      // context overlap between chunks

// Strip MDX/JSX components, imports, and noise to get clean searchable text
function stripMdx(content) {
  let text = content;

  // Remove import statements
  text = text.replace(/^import\s+.*$/gm, '');

  // Remove self-closing JSX tags like <Plan type="all" />
  text = text.replace(/<\w+[^>]*\/>/g, '');

  // Extract text content from JSX wrapper components
  // e.g., <Description>text</Description> → text
  text = text.replace(/<(\w+)[^>]*>([\s\S]*?)<\/\1>/g, (_, tag, inner) => {
    // Keep the inner content for content-bearing components
    const contentTags = ['Description', 'Aside', 'Note', 'Warning', 'Details',
      'Summary', 'TabItem', 'p', 'div', 'span', 'li', 'td', 'th'];
    if (contentTags.some(t => tag.startsWith(t) || tag === t)) {
      return inner;
    }
    // For layout/navigation components, drop entirely
    const dropTags = ['LinkButton', 'LinkTitleCard', 'CardGrid', 'Card',
      'RelatedProduct', 'Feature', 'Render', 'InlineBadge', 'Badge',
      'GlossaryTooltip', 'GlossaryDefinition'];
    if (dropTags.includes(tag)) return '';
    // Default: keep inner text
    return inner;
  });

  // Remove remaining HTML tags but keep content
  text = text.replace(/<[^>]+>/g, '');

  // Clean up frontmatter (already parsed separately)
  text = text.replace(/^---[\s\S]*?---\n*/m, '');

  // Remove excessive whitespace
  text = text.replace(/\n{3,}/g, '\n\n');
  text = text.trim();

  return text;
}

// Parse YAML frontmatter from MDX
function parseFrontmatter(content) {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return {};
  try {
    return parseYaml(match[1]) || {};
  } catch {
    return {};
  }
}

// Build URL from file path
function fileToUrl(filePath, docsRoot) {
  let rel = relative(docsRoot, filePath);
  // Remove extension
  rel = rel.replace(/\.(mdx?|md)$/, '');
  // Remove trailing /index
  rel = rel.replace(/\/index$/, '/');
  if (!rel.endsWith('/')) rel += '/';
  return `https://developers.cloudflare.com/${rel}`;
}

// Extract product name from file path
function extractProduct(filePath, docsRoot) {
  const rel = relative(docsRoot, filePath);
  const parts = rel.split('/');
  return parts[0] || 'unknown';
}

// Smart chunking by headings with overlap
function chunkByHeadings(text, maxChars = MAX_CHUNK_TOKENS * 4) {
  const lines = text.split('\n');
  const chunks = [];
  let current = [];
  let currentHeading = '';
  let headingStack = [];

  for (const line of lines) {
    const headingMatch = line.match(/^(#{1,4})\s+(.+)/);

    if (headingMatch) {
      // Flush current chunk
      const content = current.join('\n').trim();
      if (content.length >= MIN_CHUNK_CHARS) {
        chunks.push({
          content,
          heading: currentHeading,
          hierarchy: [...headingStack].join(' > ')
        });
      }

      const level = headingMatch[1].length;
      const title = headingMatch[2].trim();

      // Update heading stack
      while (headingStack.length >= level) headingStack.pop();
      headingStack.push(title);
      currentHeading = title;
      current = [line];
    } else {
      current.push(line);
    }

    // Split long chunks at paragraph boundaries
    const currentText = current.join('\n');
    if (currentText.length > maxChars) {
      const splitPoint = currentText.lastIndexOf('\n\n', maxChars);
      if (splitPoint > maxChars * 0.3) {
        const first = currentText.slice(0, splitPoint).trim();
        const rest = currentText.slice(splitPoint).trim();
        if (first.length >= MIN_CHUNK_CHARS) {
          chunks.push({
            content: first,
            heading: currentHeading,
            hierarchy: headingStack.join(' > ')
          });
        }
        // Add overlap: last OVERLAP_CHARS of first chunk prepended to rest
        const overlap = first.slice(-OVERLAP_CHARS);
        current = [(overlap ? `...${overlap}\n\n` : '') + rest];
      }
    }
  }

  // Final chunk
  const finalContent = current.join('\n').trim();
  if (finalContent.length >= MIN_CHUNK_CHARS) {
    chunks.push({
      content: finalContent,
      heading: currentHeading,
      hierarchy: headingStack.join(' > ')
    });
  }

  return chunks;
}

// Walk directory for docs files
function walkDocs(dir, extensions = ['.mdx', '.md']) {
  const files = [];
  function walk(d) {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) {
        // Skip hidden dirs, node_modules, etc
        if (!entry.name.startsWith('.') && entry.name !== 'node_modules') {
          walk(full);
        }
      } else if (extensions.includes(extname(entry.name).toLowerCase())) {
        files.push(full);
      }
    }
  }
  walk(dir);
  return files;
}

// Process a single doc file into chunks
function processDocFile(filePath, docsRoot) {
  const raw = readFileSync(filePath, 'utf-8');
  const frontmatter = parseFrontmatter(raw);
  const cleanText = stripMdx(raw);

  if (cleanText.length < MIN_CHUNK_CHARS) return [];

  const product = extractProduct(filePath, docsRoot);
  const url = fileToUrl(filePath, docsRoot);
  const title = frontmatter.title || basename(filePath, extname(filePath));
  const pcxType = frontmatter.pcx_content_type || '';

  const rawChunks = chunkByHeadings(cleanText);

  return rawChunks.map((chunk, i) => {
    // Prefix with product + title context for better embeddings
    const contextPrefix = `[${product}] ${title}`;
    const fullHierarchy = chunk.hierarchy
      ? `${contextPrefix} > ${chunk.hierarchy}`
      : contextPrefix;

    return {
      product,
      file_path: relative(docsRoot, filePath),
      title,
      heading_hierarchy: fullHierarchy,
      content: chunk.content,
      chunk_index: i,
      content_hash: createHash('md5').update(chunk.content).digest('hex'),
      url,
      pcx_content_type: pcxType
    };
  });
}

// Process glossary YAML files
function processGlossary(glossaryDir) {
  if (!existsSync(glossaryDir)) return [];

  const entries = [];
  const files = readdirSync(glossaryDir).filter(f => f.endsWith('.yaml') || f.endsWith('.yml'));

  for (const file of files) {
    try {
      const raw = readFileSync(join(glossaryDir, file), 'utf-8');
      const data = parseYaml(raw);
      if (!data?.entries) continue;

      const product = data.productName || basename(file, extname(file));

      for (const entry of data.entries) {
        entries.push({
          product,
          term: entry.term,
          definition: entry.general_definition || '',
          associated_products: entry.associated_products
            ? JSON.stringify(entry.associated_products)
            : null
        });
      }
    } catch {
      // Skip malformed glossary files
    }
  }
  return entries;
}

// Main ingestion pipeline
export async function ingestDocs(docsRoot, { onProgress, products = null, force = false } = {}) {
  const docsDir = join(docsRoot, 'docs');
  const glossaryDir = join(docsRoot, 'glossary');

  if (!existsSync(docsDir)) {
    throw new Error(`Docs directory not found: ${docsDir}`);
  }

  if (force) {
    clearAll();
  }

  const report = (msg) => onProgress?.(msg);

  // Discover files
  report('Scanning documentation files...');
  let docFiles = walkDocs(docsDir);

  // Filter by products if specified
  if (products?.length) {
    const productSet = new Set(products.map(p => p.toLowerCase()));
    docFiles = docFiles.filter(f => {
      const product = extractProduct(f, docsDir);
      return productSet.has(product.toLowerCase());
    });
  }

  report(`Found ${docFiles.length} documentation files`);

  // Process all files into chunks
  report('Chunking documents...');
  const allChunks = [];
  let processed = 0;

  for (const file of docFiles) {
    const chunks = processDocFile(file, docsDir);
    allChunks.push(...chunks);
    processed++;
    if (processed % 500 === 0) {
      report(`Processed ${processed}/${docFiles.length} files (${allChunks.length} chunks)`);
    }
  }

  report(`Generated ${allChunks.length} chunks from ${processed} files`);

  // Clear existing and insert
  if (!force) {
    // Delete chunks for files that no longer exist
    const currentPaths = docFiles.map(f => relative(docsDir, f));
    const stale = deleteStaleChunks(currentPaths);
    if (stale > 0) report(`Removed ${stale} stale chunks`);

    // Clear existing chunks for files we're re-processing
    const db = getDb();
    const clearStmt = db.prepare('DELETE FROM chunks WHERE file_path = ?');
    const clearTx = db.transaction((paths) => {
      for (const p of paths) clearStmt.run(p);
    });
    clearTx(allChunks.map(c => c.file_path).filter((v, i, a) => a.indexOf(v) === i));
  }

  // Bulk insert chunks
  report('Storing chunks...');
  const batchSize = 5000;
  for (let i = 0; i < allChunks.length; i += batchSize) {
    bulkInsertChunks(allChunks.slice(i, i + batchSize));
    report(`Stored ${Math.min(i + batchSize, allChunks.length)}/${allChunks.length} chunks`);
  }

  // Process glossary
  report('Processing glossary...');
  const glossaryEntries = processGlossary(glossaryDir);
  if (glossaryEntries.length) {
    bulkInsertGlossary(glossaryEntries);
    report(`Stored ${glossaryEntries.length} glossary terms`);
  }

  // Save metadata
  setMeta('last_ingest', new Date().toISOString());
  setMeta('docs_path', docsRoot);
  setMeta('total_files', String(docFiles.length));
  setMeta('total_chunks', String(allChunks.length));

  return {
    files: docFiles.length,
    chunks: allChunks.length,
    glossary: glossaryEntries.length,
    products: [...new Set(allChunks.map(c => c.product))].sort()
  };
}

export { walkDocs, processDocFile, stripMdx, parseFrontmatter };
