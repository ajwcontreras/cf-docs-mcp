# cf-docs-mcp

A remote MCP server that provides semantic vector search over the entire Cloudflare developer documentation. Connect it to Claude Code, Cursor, Windsurf, or any MCP client and get instant, high-quality documentation search powered by HyDE (Hypothetical Document Embeddings).

## Hosted Server — Always Up to Date

The hosted instance at `cf-docs-mcp.frosty-butterfly-d821.workers.dev/mcp` is actively maintained. As Cloudflare updates their documentation, I re-run the enrichment pipeline to keep the search index current — re-ingesting changed pages, generating new HyDE questions, and re-embedding updated chunks. You don't need to deploy anything to benefit from this; just connect and search.

If you deploy your own instance, you'll need to re-run the pipeline yourself when docs change. See [Keeping Your Index Fresh](#keeping-your-index-fresh) below.

## What it does

Search 28,000+ Cloudflare documentation chunks using vector embeddings with score fusion:

- **search_docs** — Vector search with scored results, titles, URLs, and content snippets
- **ask_docs** — Clean markdown context for LLM consumption
- **related_products** — Find which Cloudflare products are relevant to your problem
- **glossary_lookup** — Look up Cloudflare terminology definitions

### How it works

```
Query → Synonym expansion → OpenAI embedding → Durable Object SQLite
  → Cosine similarity (content × 0.4 + HyDE × 0.6)
  → MMR diversity dedup → Ranked results
```

- **28,182 chunks** from 6,225 MDX files across 99 Cloudflare products
- **25,302 HyDE-enriched chunks** with hypothetical developer questions
- **416 glossary terms** with definitions
- **text-embedding-3-large** (3072 dimensions) for maximum retrieval quality
- **Adaptive fusion** — short queries weight content higher, long queries weight HyDE higher
- **41 synonym mappings** — "lambda" → Workers, "s3" → R2, "sqlite" → D1, etc.

## Architecture

```
┌─────────────────────┐     ┌──────────────────────────────────────┐
│   MCP Client        │     │   Cloudflare Worker                  │
│   (Claude, Cursor)  │────▶│   createMcpHandler (stateless)       │
│                     │     │     ↓                                │
│                     │◀────│   OpenAI embed (cached 30min)        │
│                     │     │     ↓                                │
│                     │     │   Durable Object (CfDocsMcp)         │
│                     │     │     └─ SQLite: 28k chunks + BLOBs   │
│                     │     │     └─ Brute-force cosine sim        │
│                     │     │     └─ Score fusion + MMR dedup      │
└─────────────────────┘     └──────────────────────────────────────┘
```

- **Durable Object with SQLite** — stores all chunks + 3072-dim embeddings as BLOBs (~727 MB, well within the 10 GB DO limit)
- **No Vectorize** — custom brute-force cosine similarity in JS, batched reads of 2000 rows. Full scan of 28k chunks in <2 seconds.
- **Embedding cache** — LRU cache in Worker isolate avoids repeat OpenAI API calls
- **Rate limiting** — 30 req/min per IP

## Quick Start

### 1. Connect to the hosted server

If you just want to use it, add to your MCP client:

**Claude Code:**
```bash
claude mcp add --transport http cf-docs https://cf-docs-mcp.frosty-butterfly-d821.workers.dev/mcp -s user
```

**Cursor / Windsurf:**
```json
{
  "mcpServers": {
    "cf-docs": {
      "serverUrl": "https://cf-docs-mcp.frosty-butterfly-d821.workers.dev/mcp"
    }
  }
}
```

That's it. You now have Cloudflare documentation search in your AI coding tool.

### 2. Deploy your own

#### Prerequisites

- [Node.js](https://nodejs.org/) v20+
- [Wrangler](https://developers.cloudflare.com/workers/wrangler/) CLI
- An [OpenAI API key](https://platform.openai.com/api-keys) (for embeddings)
- A Cloudflare account (Workers Paid plan recommended for DO storage)

#### Step 1: Clone and install

```bash
git clone https://github.com/YOUR_USERNAME/cf-docs-mcp.git
cd cf-docs-mcp/worker
npm install
```

#### Step 2: Deploy the Worker

```bash
npx wrangler deploy
```

This creates the Worker and Durable Object. Note the URL it prints (e.g., `https://cf-docs-mcp.YOUR.workers.dev`).

#### Step 3: Set your OpenAI API key

```bash
npx wrangler secret put OPENAI_API_KEY
# Paste your key when prompted
```

#### Step 4: Seed with pre-built data (recommended)

The entire enriched dataset (28,182 chunks with embeddings + HyDE questions) is available as pre-built data shards. No need to run the enrichment pipeline yourself.

```bash
cd cf-docs-mcp/worker
npm install
node scripts/download-data.mjs --url https://cf-docs-mcp.YOUR.workers.dev
```

This downloads ~450MB of compressed data shards and seeds them into your Worker. Takes ~10 minutes.

> The data shards are attached to [GitHub Releases](https://github.com/AdrianWilliamsGH/cf-docs-mcp/releases). Each release includes a `manifest.json` describing the contents.

<details>
<summary><b>Alternative: Build the index from scratch (~$3.27, ~47 min)</b></summary>

If you want to build your own index from the raw Cloudflare docs:

```bash
# Install the CLI
cd ../cli
npm install
npm link

# Clone Cloudflare docs (sparse checkout for just the content)
git clone --depth 1 --filter=blob:none --sparse \
  https://github.com/cloudflare/cloudflare-docs.git /tmp/cloudflare-docs
cd /tmp/cloudflare-docs
git sparse-checkout set src/content/docs

# Set your OpenAI key
mkdir -p ~/.cf-docs
echo "OPENAI_API_KEY=sk-your-key-here" > ~/.cf-docs/.env

# Ingest docs into local SQLite
cf-docs ingest /tmp/cloudflare-docs/src/content/docs

# Generate embeddings (~$1.40 for full corpus)
cf-docs embed

# Generate HyDE questions via DeepSeek API (cheapest: ~$0.57 for full corpus)
cf-docs enrich-deepseek --api-key YOUR_DEEPSEEK_KEY

# Embed HyDE questions
cf-docs embed-hyde

# Check status
cf-docs status

# Seed the Worker
cd ../../worker
node scripts/seed.mjs --url https://cf-docs-mcp.YOUR.workers.dev
```

</details>

#### Step 5: Test

```bash
curl -s https://cf-docs-mcp.YOUR.workers.dev/health
# {"status":"ok","service":"cf-docs-mcp","version":"2.0.0"}

curl -s https://cf-docs-mcp.YOUR.workers.dev/admin/status
# {"chunks":28182,"embedded":28182,"hyde":25302,"glossary":416,"cache_size":0}
```

#### Step 7: Connect your MCP client

```bash
claude mcp add --transport http cf-docs https://cf-docs-mcp.YOUR.workers.dev/mcp -s user
```

## CLI Reference

The CLI (`cf-docs`) is used to build and maintain the search index locally before seeding to the Worker.

| Command | Alias | Description |
|---------|-------|-------------|
| `cf-docs ingest <path>` | | Parse MDX files, chunk by headings, store to SQLite |
| `cf-docs embed` | | Generate OpenAI embeddings for all chunks |
| `cf-docs enrich-deepseek` | `ed` | Generate HyDE questions via DeepSeek API |
| `cf-docs enrich-codex` | `ec` | Generate HyDE questions via Codex CLI |
| `cf-docs janitor-openai` | `jo` | Clean/dedupe HyDE questions via OpenAI |
| `cf-docs merge-hyde` | `mh` | Merge browser + codex HyDE sources |
| `cf-docs embed-hyde` | | Embed HyDE questions |
| `cf-docs search <query>` | `s` | Search locally (for testing) |
| `cf-docs ask <query>` | `a` | Search + format as LLM context |
| `cf-docs related <query>` | `r` | Find related Cloudflare products |
| `cf-docs glossary <term>` | `g` | Look up glossary terms |
| `cf-docs products` | `p` | List all indexed products |
| `cf-docs status` | | Show index stats |

## Enrichment Pipeline

The enrichment pipeline generates hypothetical developer questions for each documentation chunk. This improves search by 10-20% by matching question-to-question instead of question-to-answer.

### Engines (pick one or more)

| Engine | Speed | Cost | Quality |
|--------|-------|------|---------|
| `enrich-deepseek` | ~1000 chunks/min | $0.57 for 28k chunks | Good |
| `enrich-codex` | ~200 chunks/min | ~$2 for 28k chunks | Excellent |
| `enrich` (browser) | ~100 chunks/min | Free (uses browser LLMs) | Good |

### Janitor (cleanup)

After enrichment, run a janitor to dedupe and clean questions:

```bash
cf-docs janitor-openai    # Uses gpt-5.4-nano (fastest, cheapest)
```

### Full pipeline cost estimate

| Step | Cost | Time |
|------|------|------|
| Ingest | Free | ~2 min |
| Embed (content) | ~$1.40 | ~5 min |
| Enrich (DeepSeek) | ~$0.57 | ~30 min |
| Janitor (nano) | ~$0.10 | ~5 min |
| Embed (HyDE) | ~$1.20 | ~5 min |
| **Total** | **~$3.27** | **~47 min** |

## Worker API

### MCP Endpoint

`POST /mcp` — Streamable HTTP MCP transport. Connect any MCP client.

### Admin Endpoints

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/health` | GET | Health check |
| `/admin/status` | GET | Chunk/embedding counts + cache size |
| `/admin/seed-chunks` | POST | Upload chunks with base64 embeddings |
| `/admin/seed-glossary` | POST | Upload glossary entries |

Admin endpoints can be protected with a `SEED_SECRET`:

```bash
npx wrangler secret put SEED_SECRET
# Then use: --secret YOUR_SECRET with the seed script
```

## Search Quality

Battle-tested against 36+ queries:

- **95% effective relevance** (exact + partial matches)
- **Beats Cloudflare's official MCP server 9-0-1** for documentation search
- Synonym expansion handles non-Cloudflare terminology ("lambda" → Workers, "s3" → R2)
- Typo-resilient (embeddings handle misspellings gracefully)
- Adaptive HyDE weighting based on query length

## Project Structure

```
cf-docs-mcp/
├── cli/                    # Local CLI for building the search index
│   ├── bin/cf-docs.mjs     # Entry point
│   ├── src/
│   │   ├── cli.mjs         # Command routing (commander)
│   │   ├── db.mjs          # SQLite storage (better-sqlite3)
│   │   ├── embed.mjs       # OpenAI embedding pipeline
│   │   ├── enrich.mjs      # HyDE enrichment (DeepSeek, OpenAI, Codex + janitors)
│   │   ├── ingest.mjs      # MDX parsing + chunking
│   │   ├── search.mjs      # Local vector search
│   │   └── format.mjs      # Terminal output formatting
│   └── package.json
├── worker/                 # Cloudflare Worker MCP server
│   ├── src/
│   │   ├── index.ts        # DO class + MCP tools + admin endpoints
│   │   ├── search.ts       # Vector search (cosine sim + score fusion)
│   │   ├── synonyms.ts     # 41-entry CF synonym map
│   │   └── types.ts        # Env interface
│   ├── scripts/
│   │   └── seed.mjs        # Migrate local SQLite → Worker DO
│   ├── wrangler.jsonc
│   ├── tsconfig.json
│   └── package.json
├── LICENSE
└── README.md
```

## Keeping Your Index Fresh

Cloudflare updates their documentation frequently. If you're running your own instance, here's how to refresh:

```bash
# Pull latest docs
cd /tmp/cloudflare-docs && git pull

# Re-ingest (only changed files get updated)
cf-docs ingest /tmp/cloudflare-docs/src/content/docs

# Embed new/changed chunks
cf-docs embed

# Enrich new chunks with HyDE questions (~$0.02 per 1000 chunks)
cf-docs enrich-deepseek --api-key YOUR_KEY

# Embed the new HyDE questions
cf-docs embed-hyde

# Re-seed the Worker
cd cf-docs-mcp/worker
node scripts/seed.mjs --url https://your-worker.workers.dev
```

The hosted server at `cf-docs-mcp.frosty-butterfly-d821.workers.dev/mcp` is refreshed regularly so you don't have to do this yourself.

## License

MIT
