const SYNONYMS: Record<string, string> = {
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

export function expandQuery(query: string): string {
  const lower = query.toLowerCase();
  const expansions: string[] = [];
  for (const [term, alias] of Object.entries(SYNONYMS)) {
    if (lower.includes(term)) expansions.push(alias);
  }
  return expansions.length ? `${query} ${expansions.join(' ')}` : query;
}
