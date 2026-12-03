import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { app } from '../index.js';
import { buildOpenApi } from '../openapi.js';

// Regression for T-728: the SDK/MCP once carried LINE-only resources (rich menus, ad platforms, per-friend rich
// menu) that this worker never served, so the matching MCP tools always failed with 404. Every static /api path
// the SDK calls must exist on the worker, and /openapi.json + /docs must be served.
const norm = (p: string) => p.replace(/\$\{[^}]*\}/g, '*').replace(/:[A-Za-z0-9_]+(\{[^}]*\})?\??/g, '*').replace(/\/+$/, '');
const registered = new Set(app.routes.filter((r) => r.path.startsWith('/api/')).map((r) => norm(r.path)));
const env = { ADMIN_ORIGIN: 'https://admin.example', DB: {} } as never;
const sdkDir = join(__dirname, '../../../../packages/sdk/src/resources');

describe('SDK ⇄ worker route contract', () => {
  it('every /api path called by an SDK resource is served by the worker', () => {
    const missing: string[] = [];
    for (const file of readdirSync(sdkDir).filter((f) => f.endsWith('.ts'))) {
      // Interpolations (`${encodeURIComponent(id)}`) become `*`; query-string suffix interpolations are dropped.
      const src = readFileSync(join(sdkDir, file), 'utf8').replace(/\$\{(?:qs|suffix|options\.refresh[^}]*)\}/g, '').replace(/\$\{[^}]*\}/g, '*');
      for (const m of src.matchAll(/['`](\/api\/[A-Za-z0-9_\/.*\-:]+)/g)) {
        const path = norm(m[1].replace(/([A-Za-z0-9_-])\*$/, '$1')); // "/api/x${qs}" is a query suffix
        if (path && !registered.has(path) && ![...registered].some((r) => r === path || r.startsWith(path + '/'))) missing.push(`${file}: ${m[1]}`);
      }
    }
    expect(missing).toEqual([]);
  });
  it('does not ship the LINE-only tools again', () => {
    const tools = readdirSync(join(sdkDir, '../../../mcp-server/src/tools'));
    for (const name of ['create-rich-menu.ts', 'manage-rich-menus.ts', 'manage-ad-platforms.ts', 'get-conversion-logs.ts']) expect(tools).not.toContain(name);
  });
});

describe('/openapi.json and /docs', () => {
  it('serve a route index without auth', async () => {
    const ok = await app.request('/openapi.json', {}, env);
    expect(ok.status).toBe(200);
    const doc = (await ok.json()) as { openapi: string; paths: Record<string, unknown> };
    expect(doc.openapi).toBe('3.0.3');
    expect(Object.keys(doc.paths)).toContain('/api/media-posts');
    expect(JSON.stringify(doc)).not.toMatch(/rich-menus|ad-platforms/);
    const docs = await app.request('/docs', {}, env);
    expect(docs.status).toBe(200);
    expect(await docs.text()).toContain('/openapi.json');
  });
  it('turns :params into {params} and skips wildcards', () => {
    const doc = buildOpenApi([{ method: 'GET', path: '/api/a/:id' }, { method: 'ALL', path: '/x' }, { method: 'GET', path: '/api/*' }]);
    expect(Object.keys(doc.paths)).toEqual(['/api/a/{id}']);
  });
});
