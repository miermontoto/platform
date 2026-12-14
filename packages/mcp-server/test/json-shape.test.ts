// la guarda estructural: cuenta todos los valores y el anidamiento, iterativa (no tumba la pila).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSON_SHAPE_ERROR, JSON_SHAPE_MAX_DEPTH, JSON_SHAPE_MAX_VALUES, jsonShapeError } from '../src/index.js';

// [0,0,…] con `values` valores json en total (el array cuenta)
const flat = (values: number) => JSON.stringify(Array(values - 1).fill(0));
// `depth` arrays anidados
const nested = (depth: number) => `${'['.repeat(depth)}${']'.repeat(depth)}`;

test('cuenta todos los valores y el anidamiento, y deja pasar lo que cabe', () => {
  assert.equal(jsonShapeError(JSON.parse(flat(JSON_SHAPE_MAX_VALUES))), null);
  assert.equal(jsonShapeError(JSON.parse(flat(JSON_SHAPE_MAX_VALUES + 1))), JSON_SHAPE_ERROR.tooManyValues);
  // las claves de un objeto cuentan como los elementos de un array
  const keyed = Object.fromEntries(Array.from({ length: JSON_SHAPE_MAX_VALUES }, (_, i) => [`k${i}`, 0]));
  assert.equal(jsonShapeError(keyed), JSON_SHAPE_ERROR.tooManyValues);
  assert.equal(jsonShapeError(JSON.parse(nested(JSON_SHAPE_MAX_DEPTH))), null);
  assert.equal(jsonShapeError(JSON.parse(nested(JSON_SHAPE_MAX_DEPTH + 1))), JSON_SHAPE_ERROR.tooDeep);
  [0, 'texto', null, true, {}, []].forEach((v) => assert.equal(jsonShapeError(v), null));
});

test('cientos de miles de niveles no tumban la pila', () => {
  assert.equal(jsonShapeError(JSON.parse(`{"data":${nested(300_000)}}`)), JSON_SHAPE_ERROR.tooDeep);
});
