// códigos de un solo uso: peek no consume, redeem sí, y ninguno devuelve uno caducado.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOneTimeCodeStore } from '../src/one-time-codes.ts';

test('peek deja el código vivo; redeem lo consume', () => {
  const store = createOneTimeCodeStore<{ id: number }>();
  const code = store.issue({ id: 1 });
  assert.deepEqual(store.peek(code), { id: 1 });
  assert.deepEqual(store.peek(code), { id: 1 });
  assert.deepEqual(store.redeem(code), { id: 1 });
  assert.equal(store.peek(code), null);
  assert.equal(store.redeem(code), null);
  assert.equal(store.peek('desconocido'), null);
});

test('un código caducado no se ve ni se canjea', (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const store = createOneTimeCodeStore<string>({ ttlMs: 1_000 });
  const code = store.issue('x');
  t.mock.timers.tick(1_001);
  assert.equal(store.peek(code), null);
  assert.equal(store.redeem(code), null);
});
