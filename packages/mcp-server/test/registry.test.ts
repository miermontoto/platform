// el núcleo del endpoint: allow en cada list y en cada call, y todo fallo como isError (status 200 en el transporte).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { createToolRegistry, defineTool, imageContent, rawContent, textContent, toolError, TOOL_ACCESS, type McpInput, type McpTool } from '../src/index.js';

interface Principal {
  userId: number;
  scopes: string[];
}
const SCHEMA = { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] };
const search = defineTool<Principal, { q: string }>({
  name: 'food_search',
  description: 'busca alimentos',
  input: z.object({ q: z.string().min(1) }),
  inputSchema: SCHEMA,
  access: TOOL_ACCESS.read,
  handler: ({ input, principal }) => ({ q: input.q, userId: principal.userId }),
});
const propose = defineTool<Principal, { items: { grams: number }[] }>({
  name: 'propose_meal',
  description: 'propone una comida',
  input: z.object({ items: z.array(z.object({ grams: z.number().positive() })).max(30) }),
  access: TOOL_ACCESS.write,
  scope: 'meal',
  annotations: { idempotentHint: false },
  handler: ({ input }) => {
    if (input.items.length === 0) throw new Error('sin items');
    return rawContent([textContent('ok'), imageContent(new Uint8Array([1, 2, 3]), 'image/png')]);
  },
});
const derived: Record<string, unknown> = { type: 'object', derived: true };
const inputSchemaOf = (_: McpInput<unknown>) => derived as never;
const tools = [search, propose] as McpTool<Principal>[];

test('list: solo lo que allow permite, con su descriptor y readOnlyHint de access', () => {
  const calls: [number, string, string][] = [];
  const reg = createToolRegistry<Principal>({ tools, inputSchemaOf, allow: (p, scope, tool) => (calls.push([p.userId, scope, tool]), p.scopes.includes(scope)) });
  assert.deepEqual(reg.list({ userId: 1, scopes: ['read'] }), [{ name: 'food_search', description: 'busca alimentos', inputSchema: SCHEMA, annotations: { readOnlyHint: true } }]);
  assert.deepEqual(
    reg.list({ userId: 2, scopes: ['read', 'meal'] }).map((t) => [t.name, t.inputSchema, t.annotations]),
    [
      ['food_search', SCHEMA, { readOnlyHint: true }],
      ['propose_meal', derived, { idempotentHint: false, readOnlyHint: false }],
    ],
  );
  assert.deepEqual(calls, [
    [1, 'read', 'food_search'],
    [1, 'meal', 'propose_meal'],
    [2, 'read', 'food_search'],
    [2, 'meal', 'propose_meal'],
  ]);
});

test('call: allow en cada llamada; una tool no permitida es «desconocida» como una que no existe', async () => {
  let open = true;
  const reg = createToolRegistry<Principal>({ tools, inputSchemaOf, allow: () => open });
  const p = { userId: 1, scopes: [] };
  assert.deepEqual(await reg.call(p, 'food_search', { q: 'arroz' }), { content: [{ type: 'text', text: JSON.stringify({ q: 'arroz', userId: 1 }, null, 2) }] });
  open = false;
  assert.deepEqual(await reg.call(p, 'food_search', { q: 'arroz' }), { content: [{ type: 'text', text: 'tool desconocida: food_search' }], isError: true });
  assert.deepEqual(await reg.call(p, 'nope', {}), { content: [{ type: 'text', text: 'tool desconocida: nope' }], isError: true });
});

test('call: entrada inválida, handler que lanza y resultados ya formados', async () => {
  const reg = createToolRegistry<Principal>({ tools, inputSchemaOf, allow: () => true });
  const p = { userId: 1, scopes: [] };
  const invalid = await reg.call(p, 'food_search', { q: '' });
  assert.equal(invalid.isError, true);
  assert.match((invalid.content[0] as { text: string }).text, /^invalid arguments: q: /);
  const many = await reg.call(p, 'propose_meal', { items: Array.from({ length: 25 }, () => ({ grams: -1 })) });
  assert.match((many.content[0] as { text: string }).text, /^invalid arguments: items\.0\.grams: .*; …and 5 more$/);
  assert.deepEqual(await reg.call(p, 'food_search', undefined), { content: [{ type: 'text', text: 'invalid arguments: q: Required' }], isError: true });
  assert.deepEqual(await reg.call(p, 'propose_meal', { items: [] }), { content: [{ type: 'text', text: 'sin items' }], isError: true });
  assert.deepEqual(await reg.call(p, 'propose_meal', { items: [{ grams: 100 }] }), {
    content: [
      { type: 'text', text: 'ok' },
      { type: 'image', data: 'AQID', mimeType: 'image/png' },
    ],
  });
  const errTool = defineTool<Principal, object>({ name: 'reply', description: '', input: z.object({}), inputSchema: {}, access: TOOL_ACCESS.write, handler: () => toolError('fuera de turno') });
  const reg2 = createToolRegistry<Principal>({ tools: [errTool as McpTool<Principal>], allow: () => true });
  assert.deepEqual(await reg2.call(p, 'reply', {}), { content: [{ type: 'text', text: 'fuera de turno' }], isError: true });
});

test('al crearlo: nombres repetidos o una tool sin esquema que derivar lanzan', () => {
  assert.throws(() => createToolRegistry<Principal>({ tools: [search, search] as McpTool<Principal>[], allow: () => true }), /repetidos/);
  assert.throws(() => createToolRegistry<Principal>({ tools, allow: () => true }), /propose_meal no trae inputSchema/);
});

test('errorText decide el texto de un handler que lanza; por defecto, el message', async () => {
  class Known extends Error {}
  const boom = defineTool<Principal, { known: boolean }>({
    name: 'boom',
    description: '',
    input: z.object({ known: z.boolean() }),
    inputSchema: {},
    access: TOOL_ACCESS.write,
    handler: ({ input }) => {
      throw input.known ? new Known('cuota agotada') : new Error('SQLITE_BUSY: database is locked');
    },
  });
  const p = { userId: 1, scopes: [] };
  const plain = createToolRegistry<Principal>({ tools: [boom as McpTool<Principal>], allow: () => true });
  assert.deepEqual(await plain.call(p, 'boom', { known: false }), { content: [{ type: 'text', text: 'SQLITE_BUSY: database is locked' }], isError: true });
  const seen: unknown[] = [];
  const mapped = createToolRegistry<Principal>({
    tools: [boom as McpTool<Principal>],
    allow: () => true,
    errorText: (err) => (seen.push(err), err instanceof Known ? err.message : 'error interno'),
  });
  assert.deepEqual(await mapped.call(p, 'boom', { known: true }), { content: [{ type: 'text', text: 'cuota agotada' }], isError: true });
  assert.deepEqual(await mapped.call(p, 'boom', { known: false }), { content: [{ type: 'text', text: 'error interno' }], isError: true });
  assert.equal(seen.length, 2);
  assert.ok(seen.every((e) => e instanceof Error));
});
