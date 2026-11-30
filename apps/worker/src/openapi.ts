// Route index for GET /openapi.json and GET /docs.
//
// /docs and /openapi.json were always on the public-path allowlist (auth.ts / rate-limit.ts) and in the
// 404 fallback, but nothing served them, so both returned 404. This builds a minimal OpenAPI 3.0 document
// from the routes Hono actually registered, so it cannot drift from the code. It lists method + path only
// (no request/response schemas, no credentials, no tenant data).
export type RegisteredRoute = { method: string; path: string };

const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);

export function buildOpenApi(routes: readonly RegisteredRoute[], version = '0.0.0') {
  const paths: Record<string, Record<string, { summary: string; responses: { default: { description: string } } }>> = {};
  for (const route of routes) {
    const method = route.method.toLowerCase();
    if (!METHODS.has(method) || !route.path.startsWith('/') || route.path.includes('*')) continue;
    const path = route.path.replace(/:([A-Za-z0-9_]+)(\{[^}]*\})?\??/g, '{$1}');
    paths[path] ??= {};
    paths[path][method] = { summary: `${method.toUpperCase()} ${path}`, responses: { default: { description: 'See the Instagram Harness documentation.' } } };
  }
  return {
    openapi: '3.0.3',
    info: { title: 'Instagram Harness API', version, description: 'Route index generated from the registered routes. Authentication: Bearer API key (see docs).' },
    paths: Object.fromEntries(Object.entries(paths).sort(([a], [b]) => a.localeCompare(b))),
  };
}

export function docsHtml(): string {
  return '<!doctype html><html lang="en"><meta charset="utf-8"><title>Instagram Harness API</title><body style="font:16px/1.7 system-ui;max-width:640px;margin:48px auto;padding:0 16px"><h1>Instagram Harness API</h1><p>Route index (method and path only): <a href="/openapi.json">/openapi.json</a></p><p>Every <code>/api/*</code> route requires <code>Authorization: Bearer &lt;API key&gt;</code>.</p></body></html>';
}
