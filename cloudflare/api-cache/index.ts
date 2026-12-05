/**
 * Cloudflare Worker in front of the `api` Supabase Edge Function.
 *
 * Supabase bills every Edge Function invocation (free plan: 500k/month), and
 * its gateway does not cache function responses, so a `Cache-Control` header
 * alone only helps a browser's own repeat visits. This Worker answers the
 * high-volume public GETs from Cloudflare's cache and the CORS preflights
 * directly, so neither reaches Supabase. Team form is also kept in KV, because
 * the Cache API is per data centre, and page views are inserted through
 * Supabase's REST API, which is not a metered function. Everything else is
 * proxied as-is.
 */

const ORIGIN = 'https://dmytkubjxwwwkroutvdu.supabase.co/functions/v1/api';

const PAGE_VIEWS_URL = 'https://dmytkubjxwwwkroutvdu.supabase.co/rest/v1/page_views';

/** Seconds KV holds a team's form. At most 8 writes per team per day, which
 *  keeps all ~96 teams under the free plan's 1,000 writes. */
const FORM_KV_TTL = 3 * 3600;

const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, PATCH, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization, idempotency-key',
  'access-control-max-age': '86400',
};

/** Seconds a cached copy is served before the origin is asked again. */
export function ttlFor(pathname: string, search: URLSearchParams): number | null {
  // A league's current gameweek with a pseudo is player-specific.
  if (/^\/v1\/leagues\/[^/]+\/current$/.test(pathname)) return search.has('pseudo') ? null : 300;
  // Last-5 results only change when a match ends.
  if (pathname === '/v1/teams/form') return 3600;
  if (pathname === '/v1/teams' || pathname === '/v1/leagues') return 300;
  if (/^\/v1\/leagues\/[^/]+\/seasons\/[^/]+\/standings\/overall$/.test(pathname)) return 60;
  return null;
}

export type CacheLike = {
  match(req: Request): Promise<Response | undefined>;
  put(req: Request, res: Response): Promise<void>;
};

export type KvLike = {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options: { expirationTtl: number }): Promise<void>;
};

export type Deps = {
  formKv?: KvLike;
  /** Supabase secret (or service_role) key; without it page views are proxied. */
  supabaseKey?: string;
  cache: CacheLike;
  fetchOrigin: (req: Request) => Promise<Response>;
  waitUntil: (p: Promise<unknown>) => void;
};

function withCors(res: Response, extra: Record<string, string>): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries({ ...CORS_HEADERS, ...extra })) out.headers.set(k, v);
  return out;
}

/** Same rules as src/api/recordPageView.ts. */
function parsePageView(text: string): { project: string; view: string | null } | null {
  let body: { project?: unknown; view?: unknown } | null;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof body?.project !== 'string') return null;
  const project = body.project.trim();
  if (project.length < 1 || project.length > 60) return null;
  if (body.view !== undefined && typeof body.view !== 'string') return null;
  const view = body.view?.trim() || null;
  if (view && view.length > 60) return null;
  return { project, view };
}

async function recordPageView(req: Request, key: string, deps: Deps): Promise<Response> {
  const row = parsePageView(await req.text());
  if (!row) {
    return Response.json(
      { error: { code: 'VALIDATION_FAILED', message: 'Request failed validation.' } },
      { status: 400, headers: CORS_HEADERS },
    );
  }
  const headers: Record<string, string> = { apikey: key, 'content-type': 'application/json', prefer: 'return=minimal' };
  // Legacy JWT keys must also be a bearer token; sb_secret_ keys must not be.
  if (key.startsWith('eyJ')) headers.authorization = `Bearer ${key}`;
  const res = await deps.fetchOrigin(
    new Request(PAGE_VIEWS_URL, { method: 'POST', headers, body: JSON.stringify(row) }),
  );
  if (!res.ok) {
    console.error('page_views insert failed', res.status);
    return Response.json({}, { status: 502, headers: CORS_HEADERS });
  }
  return Response.json({}, { headers: CORS_HEADERS });
}

export async function handle(req: Request, deps: Deps): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });

  const url = new URL(req.url);
  if (req.method === 'POST' && url.pathname === '/v1/page-view' && deps.supabaseKey) {
    return recordPageView(req, deps.supabaseKey, deps);
  }
  const originReq = (): Request => new Request(ORIGIN + url.pathname + url.search, req);

  const ttl = req.method === 'GET' ? ttlFor(url.pathname, url.searchParams) : null;
  if (ttl === null) return deps.fetchOrigin(originReq());

  // Sorted params so `?a=1&b=2` and `?b=2&a=1` share an entry.
  const params = [...url.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b));
  const key = new Request(url.origin + url.pathname + '?' + new URLSearchParams(params).toString());

  const hit = await deps.cache.match(key);
  // The zone's Browser Cache TTL rewrites a stored entry's max-age up to 4h on
  // the way out; restate the intended browser TTL so /current isn't held stale.
  if (hit) return withCors(hit, { 'cache-control': `public, max-age=${ttl}`, 'x-edge-cache': 'HIT' });

  const kv = url.pathname === '/v1/teams/form' ? deps.formKv : undefined;
  if (kv) {
    // A KV failure must only cost an origin call, never the request.
    const stored = await kv.get(key.url).catch(() => null);
    if (stored !== null) {
      const res = new Response(stored, {
        headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${ttl}, s-maxage=${ttl}` },
      });
      deps.waitUntil(deps.cache.put(key, res.clone()));
      return withCors(res, { 'x-edge-cache': 'KV' });
    }
  }

  const res = await deps.fetchOrigin(new Request(ORIGIN + url.pathname + '?' + new URLSearchParams(params), { method: 'GET' }));
  // Never cache errors (404 for an unknown team, 503 when the DB is busy).
  if (res.status !== 200) return res;

  if (kv) {
    deps.waitUntil(
      res
        .clone()
        .text()
        .then((body) => kv.put(key.url, body, { expirationTtl: FORM_KV_TTL }))
        .catch((err) => console.error('form KV write failed', err)),
    );
  }

  // Supabase's gateway adds a Cloudflare `__cf_bm` Set-Cookie, and the Cache
  // API refuses to store any response carrying one. These routes are public
  // and cookie-free, so drop it from both the stored and returned copy.
  const cacheable = new Response(res.clone().body, res);
  cacheable.headers.delete('set-cookie');
  cacheable.headers.set('cache-control', `public, max-age=${ttl}, s-maxage=${ttl}`);
  deps.waitUntil(deps.cache.put(key, cacheable));
  const out = withCors(res, { 'cache-control': `public, max-age=${ttl}`, 'x-edge-cache': 'MISS' });
  out.headers.delete('set-cookie');
  return out;
}

export default {
  async fetch(req: Request, env: { FORM_KV?: KvLike; SUPABASE_SECRET_KEY?: string }, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<Response> {
    return handle(req, {
      formKv: env.FORM_KV,
      supabaseKey: env.SUPABASE_SECRET_KEY,
      // deno-lint-ignore no-explicit-any
      cache: (globalThis as any).caches.default as CacheLike,
      fetchOrigin: (r) => fetch(r),
      waitUntil: (p) => ctx.waitUntil(p),
    });
  },
};
