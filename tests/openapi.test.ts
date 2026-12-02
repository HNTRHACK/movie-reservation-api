import fs from 'node:fs';
import path from 'node:path';
import SwaggerParser from '@apidevtools/swagger-parser';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { pool } from '../src/db/pool';
import { buildOpenApi, openApiOperations } from '../src/openapi';

const app = createApp();
afterAll(() => pool.end());

const src = (f: string) => fs.readFileSync(path.join(__dirname, '..', 'src', f), 'utf8');

/** Every `xRouter.<method>('<path>'` in src/routes, resolved to its full path via the `.use()` mounts. */
function routesFromSource() {
  const mounts = (file: string, base = '') =>
    Object.fromEntries([...src(file).matchAll(/\.use\('([^']+)', (\w+Router)\)/g)].map(([, p, r]) => [r, base + p]));
  const top = mounts('app.ts');
  const prefix: Record<string, string> = { ...top, ...mounts('routes/admin/index.ts', top.adminRouter) };
  const files = ['routes', 'routes/admin'].flatMap((d) =>
    fs.readdirSync(path.join(__dirname, '..', 'src', d)).filter((f) => f.endsWith('.ts')).map((f) => `${d}/${f}`),
  );
  const ops = new Set<string>();
  for (const f of files) {
    for (const [, router, method, p] of src(f).matchAll(/(\w+Router)\.(get|post|patch|delete)\('([^']*)'/g)) {
      expect(prefix[router], `mount for ${router}`).toBeDefined();
      const full = (prefix[router] + p).replace(/\/$/, '').replace(/:(\w+)/g, '{$1}');
      ops.add(`${method.toUpperCase()} ${full}`);
    }
  }
  return ops;
}

describe('OpenAPI document', () => {
  it('documents exactly the routes the app defines (no drift either way)', () => {
    const documented = new Set(openApiOperations());
    const defined = routesFromSource();
    defined.add('GET /health'); // defined in app.ts directly
    expect([...defined].filter((o) => !documented.has(o))).toEqual([]);
    expect([...documented].filter((o) => !defined.has(o))).toEqual([]);
  });

  it('is a valid OpenAPI 3.1 document', async () => {
    const spec = buildOpenApi();
    await expect(SwaggerParser.validate(structuredClone(spec) as never)).resolves.toBeTruthy();
    expect(spec.openapi).toBe('3.1.0');
  });

  it('request schemas come from the zod validators', () => {
    const spec = buildOpenApi() as any;
    const reserve = spec.paths['/reservations'].post;
    const body = reserve.requestBody.content['application/json'].schema;
    const variants = body.anyOf.map((v: any) => Object.keys(v.properties).sort().join(','));
    expect(variants).toEqual(['seatIds,showtimeId', 'holdId']);
    expect(body.anyOf[0].properties.seatIds).toMatchObject({ type: 'array', minItems: 1, maxItems: 10 });
    expect(reserve.parameters.map((p: any) => p.name)).toContain('Idempotency-Key');
    expect(reserve.security).toEqual([{ bearerAuth: [] }]);

    const movies = spec.paths['/movies'].get.parameters.map((p: any) => `${p.in}:${p.name}`);
    expect(movies).toEqual(expect.arrayContaining(['query:genre', 'query:search', 'query:page', 'query:limit']));
    const limit = spec.paths['/movies'].get.parameters.find((p: any) => p.name === 'limit');
    expect(limit.schema).toMatchObject({ maximum: 100, default: 20 });

    const hall = spec.paths['/admin/halls'].post.requestBody.content['application/json'].schema;
    expect(hall.properties.totalRows).toMatchObject({ type: 'integer', minimum: 1, maximum: 26 });
    expect(hall.required).toEqual(expect.arrayContaining(['name', 'totalRows', 'seatsPerRow']));
  });
});

describe('/docs', () => {
  it('serves the JSON spec and Swagger UI', async () => {
    const json = await request(app).get('/docs/openapi.json');
    expect(json.status).toBe(200);
    expect(json.body.paths['/auth/refresh']).toBeDefined();

    const ui = await request(app).get('/docs/').redirects(1);
    expect(ui.status).toBe(200);
    expect(ui.text).toContain('swagger-ui');
  });
});
