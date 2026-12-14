// el transporte: 405 sin auth, 401 con www-authenticate, tope de llamadas y de bytes tras autenticar, json-rpc a mano.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono } from 'hono';
import { z } from 'zod';
import { createMcpEndpoint, defineTool, JSON_SHAPE_ERROR, JSON_SHAPE_MAX_DEPTH, JSONRPC_ERROR, MCP_PROTOCOL_VERSIONS, TOOL_ACCESS, type McpEndpointOptions, type McpTool } from '../src/index.js';

interface Principal {
  userId: number;
  scopes: string[];
}
const TOKENS: Record<string, Principal> = { 'tok-a': { userId: 1, scopes: ['read'] }, 'tok-b': { userId: 2, scopes: ['read', 'meal'] } };
const METADATA = 'https://app.test/.well-known/oauth-protected-resource/mcp';
const BODY_LIMIT = 4096;
const RATE = { windowMs: 60_000, max: 100 };
const TIGHT = 5;

const search = defineTool<Principal, { q: string }>({
  name: 'food_search',
  description: 'busca alimentos',
  input: z.object({ q: z.string().min(1) }),
  inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
  access: TOOL_ACCESS.read,
  handler: ({ input, principal }) => ({ q: input.q, userId: principal.userId }),
});
const propose = defineTool<Principal, object>({
  name: 'propose_meal',
  description: 'propone una comida',
  input: z.object({}),
  inputSchema: { type: 'object' },
  access: TOOL_ACCESS.write,
  scope: 'meal',
  handler: () => {
    throw new Error('sin items');
  },
});

function server(over: Partial<McpEndpointOptions<Principal>> = {}) {
  const endpoint = createMcpEndpoint<Principal>({
    name: 'app',
    version: '1.0.0',
    tools: [search, propose] as McpTool<Principal>[],
    allow: (p, scope) => p.scopes.includes(scope),
    authenticate: (c) => TOKENS[(c.req.header('Authorization') ?? '').replace(/^Bearer /, '')] ?? null,
    resourceMetadataUrl: () => METADATA,
    bodyLimitBytes: BODY_LIMIT,
    rateLimit: { ...RATE, key: (p) => String(p.userId) },
    instructions: (p) => `hola ${p.userId}`,
    ...over,
  });
  const app = new Hono();
  app.route('/mcp', endpoint.router);
  return async (body: unknown, { token = 'tok-a', headers = {} as Record<string, string>, raw = false } = {}) =>
    app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
      body: raw ? (body as string) : JSON.stringify(body),
    });
}
const rpc = (method: string, params?: object, id: number | string = 1) => ({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });

test('GET y DELETE: 405 con Allow: POST, sin pedir token', async () => {
  const endpoint = createMcpEndpoint<Principal>({
    name: 'app',
    version: '1',
    tools: [],
    allow: () => true,
    authenticate: () => {
      throw new Error('no debería autenticar');
    },
    resourceMetadataUrl: () => METADATA,
    bodyLimitBytes: BODY_LIMIT,
    rateLimit: { ...RATE, key: () => 'k' },
  });
  const app = new Hono().route('/mcp', endpoint.router);
  for (const method of ['GET', 'DELETE']) {
    const res = await app.request('/mcp', { method });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('Allow'), 'POST');
  }
});

test('sin token o con uno que no vale: 401 con resource_metadata (rfc 9728) y error solo si se presentó', async () => {
  const post = server();
  const none = await post(rpc('ping'), { token: '' });
  assert.equal(none.status, 401);
  assert.equal(none.headers.get('WWW-Authenticate'), `Bearer resource_metadata="${METADATA}"`);
  const bad = await post(rpc('ping'), { token: 'nope' });
  assert.equal(bad.status, 401);
  assert.equal(bad.headers.get('WWW-Authenticate'), `Bearer resource_metadata="${METADATA}", error="invalid_token"`);
});

test('initialize negocia la versión, ping, notificaciones a 202 y método desconocido', async () => {
  const post = server();
  const init = (await (await post(rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '1' } }))).json()) as {
    result: Record<string, unknown>;
  };
  assert.deepEqual(init.result, { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'app', version: '1.0.0' }, instructions: 'hola 1' });
  const future = (await (await post(rpc('initialize', { protocolVersion: '2099-01-01' }))).json()) as { result: { protocolVersion: string } };
  assert.equal(future.result.protocolVersion, MCP_PROTOCOL_VERSIONS[0]);
  assert.deepEqual(await (await post(rpc('ping', undefined, 'p'))).json(), { jsonrpc: '2.0', id: 'p', result: {} });
  const note = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(note.status, 202);
  assert.equal(await note.text(), '');
  assert.deepEqual(await (await post(rpc('resources/list'))).json(), { jsonrpc: '2.0', id: 1, error: { code: JSONRPC_ERROR.methodNotFound, message: 'Method not found: resources/list' } });
  assert.equal(((await (await post(rpc('toString'))).json()) as { error: { code: number } }).error.code, JSONRPC_ERROR.methodNotFound);
});

test('tools/list y tools/call con allow por quien llama; todo fallo de una tool es isError a 200', async () => {
  const post = server();
  const listed = (await (await post(rpc('tools/list'))).json()) as { result: { tools: { name: string }[] } };
  assert.deepEqual(listed.result.tools.map((t) => t.name), ['food_search']);
  const both = (await (await post(rpc('tools/list'), { token: 'tok-b' })).json()) as { result: { tools: { name: string }[] } };
  assert.deepEqual(both.result.tools.map((t) => t.name), ['food_search', 'propose_meal']);
  const ok = await post(rpc('tools/call', { name: 'food_search', arguments: { q: 'arroz' } }));
  assert.equal(ok.status, 200);
  assert.deepEqual(((await ok.json()) as { result: unknown }).result, { content: [{ type: 'text', text: JSON.stringify({ q: 'arroz', userId: 1 }, null, 2) }] });
  const denied = (await (await post(rpc('tools/call', { name: 'propose_meal', arguments: {} }))).json()) as { result: unknown };
  assert.deepEqual(denied.result, { content: [{ type: 'text', text: 'tool desconocida: propose_meal' }], isError: true });
  const thrown = (await (await post(rpc('tools/call', { name: 'propose_meal', arguments: {} }), { token: 'tok-b' })).json()) as { result: unknown };
  assert.deepEqual(thrown.result, { content: [{ type: 'text', text: 'sin items' }], isError: true });
  const invalid = (await (await post(rpc('tools/call', { name: 'food_search', arguments: { q: '' } }))).json()) as { result: { isError: boolean } };
  assert.equal(invalid.result.isError, true);
  assert.deepEqual(await (await post(rpc('tools/call', { arguments: {} }))).json(), { jsonrpc: '2.0', id: 1, error: { code: JSONRPC_ERROR.invalidParams, message: 'Invalid params: name requerido' } });
  assert.deepEqual(await (await post(rpc('tools/list', ['x'] as unknown as object))).json(), { jsonrpc: '2.0', id: 1, error: { code: JSONRPC_ERROR.invalidParams, message: 'Invalid params' } });
});

test('lotes: un array es 400 -32600 sin despachar ningún mensaje; uno suelto sigue valiendo', async () => {
  let calls = 0;
  const spy = defineTool<Principal, object>({
    name: 'spy',
    description: '',
    input: z.object({}),
    inputSchema: { type: 'object' },
    access: TOOL_ACCESS.read,
    handler: () => ++calls,
  });
  const post = server({ tools: [spy] as McpTool<Principal>[] });
  const call = (id: number) => rpc('tools/call', { name: 'spy', arguments: {} }, id);
  for (const batch of [[call(1), call(2), call(3)], [{ jsonrpc: '2.0', method: 'notifications/initialized' }], []]) {
    const res = await post(batch);
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { jsonrpc: '2.0', id: null, error: { code: JSONRPC_ERROR.invalidRequest, message: 'Invalid Request: batch not supported' } });
  }
  assert.equal(calls, 0);
  const one = (await (await post(call(4))).json()) as { id: number; result: unknown };
  assert.deepEqual([one.id, one.result], [4, { content: [{ type: 'text', text: '1' }] }]);
  assert.equal(calls, 1);
});

test('cuerpo ilegible, demasiado hondo o con una versión de protocolo desconocida: 400 antes de despachar', async () => {
  const post = server();
  const garbled = await post('{"jsonrpc":', { raw: true });
  assert.equal(garbled.status, 400);
  assert.equal(((await garbled.json()) as { error: { code: number } }).error.code, JSONRPC_ERROR.parse);
  const deep = await post(`{"jsonrpc":"2.0","id":1,"method":"ping","params":{"x":${'['.repeat(JSON_SHAPE_MAX_DEPTH)}${']'.repeat(JSON_SHAPE_MAX_DEPTH)}}}`, { raw: true });
  assert.equal(deep.status, 400);
  assert.deepEqual(await deep.json(), { jsonrpc: '2.0', id: null, error: { code: JSONRPC_ERROR.invalidRequest, message: `Invalid Request: ${JSON_SHAPE_ERROR.tooDeep}` } });
  const header = { 'mcp-protocol-version': '1999-01-01' };
  assert.equal((await post(rpc('ping'), { headers: header })).status, 400);
  assert.equal((await post(rpc('initialize', { protocolVersion: '2025-06-18' }), { headers: header })).status, 200);
  assert.equal((await post(rpc('ping'), { headers: { 'mcp-protocol-version': '2025-06-18' } })).status, 200);
});

test('el tope de bytes va tras autenticar: sin token 401 sin leer el cuerpo, con token 413', async () => {
  const post = server();
  const big = rpc('tools/call', { name: 'food_search', arguments: { q: 'x'.repeat(BODY_LIMIT) } });
  assert.equal((await post(big, { token: '' })).status, 401);
  const res = await post(big);
  assert.equal(res.status, 413);
  assert.equal(((await res.json()) as { error: { code: number } }).error.code, JSONRPC_ERROR.server);
});

test('tope de llamadas por la clave de quien llama: 429 con Retry-After, sin tocar a otro usuario', async () => {
  const post = server({ rateLimit: { windowMs: RATE.windowMs, max: TIGHT, key: (p) => String(p.userId) } });
  const statuses = await Promise.all(Array.from({ length: TIGHT + 1 }, () => post(rpc('ping')).then((r) => r.status)));
  assert.deepEqual(statuses.sort(), [...Array(TIGHT).fill(200), 429]);
  const limited = await post(rpc('ping'));
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('Retry-After')) > 0);
  assert.equal((await post(rpc('ping'), { token: 'tok-b' })).status, 200);
});

test('al crearlo: topes que no son enteros positivos lanzan', () => {
  const base = { name: 'a', version: '1', tools: [], allow: () => true, authenticate: () => null, resourceMetadataUrl: () => METADATA };
  assert.throws(() => createMcpEndpoint<Principal>({ ...base, bodyLimitBytes: 0, rateLimit: { ...RATE, key: () => 'k' } }), /bodyLimitBytes/);
  assert.throws(() => createMcpEndpoint<Principal>({ ...base, bodyLimitBytes: 1, rateLimit: { windowMs: 1, max: 0.5, key: () => 'k' } }), /rateLimit/);
});
