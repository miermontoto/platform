// una tool: descriptor y handler tipados juntos, con un nombre que la spec de mcp admite.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { defineTool, TOOL_ACCESS } from '../src/index.js';

test('la entrada que valida `input` es la que recibe el handler', () => {
  const tool = defineTool<{ userId: number }, { q: string }>({
    name: 'food_search',
    description: 'busca alimentos',
    input: z.object({ q: z.string() }),
    access: TOOL_ACCESS.read,
    handler: ({ input, principal }) => ({ q: input.q, by: principal.userId }),
  });
  assert.equal(tool.name, 'food_search');
  assert.deepEqual(tool.handler({ principal: { userId: 1 }, input: { q: 'arroz' }, name: tool.name }), { q: 'arroz', by: 1 });
});

test('un nombre que la spec no admite lanza al definirla', () => {
  ['', 'con espacio', 'a/b', 'x'.repeat(65)].forEach((name) =>
    assert.throws(() => defineTool({ name, description: '', input: z.object({}), access: TOOL_ACCESS.read, handler: () => null }), /nombre de tool inválido/),
  );
});
