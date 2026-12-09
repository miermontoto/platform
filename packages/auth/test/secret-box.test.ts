// caja de secretos: ida y vuelta, manipulación, aad y rotación de claves por kid.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { createSecretBox } from '../src/secret-box.ts';

const K1 = randomBytes(32);
const K2 = randomBytes(32).toString('base64url');

// cambia un carácter del cuerpo base64url sin tocar el kid.
const tamper = (sealed: string, at: number): string => {
  const chars = [...sealed];
  chars[at] = chars[at] === 'A' ? 'B' : 'A';
  return chars.join('');
};

test('ida y vuelta: el texto sale igual y cada sellado es distinto (iv aleatorio)', () => {
  const box = createSecretBox({ k1: K1 }, 'k1');
  for (const plain of ['', 'token-de-hevy', 'ñandú · 🦆 · ünïcödé']) assert.equal(box.open(box.seal(plain)), plain);
  const [a, b] = [box.seal('igual'), box.seal('igual')];
  assert.notEqual(a, b);
  assert.ok(a.startsWith('k1.'));
});

test('manipulación: cualquier byte cambiado, el kid cambiado o un truncado no abren', () => {
  const box = createSecretBox({ k1: K1, k2: K2 }, 'k1');
  const sealed = box.seal('secreto');
  [3, 10, sealed.length - 2].forEach((at) => assert.throws(() => box.open(tamper(sealed, at)), Error, `byte ${at}`));
  assert.throws(() => box.open(`k2${sealed.slice(2)}`), 'otro kid no autentica');
  assert.throws(() => box.open('k1.AAAA'), /truncado/);
  assert.throws(() => box.open('sin-separador'), /kid desconocido/);
});

test('aad: lo sellado para un contexto no abre en otro ni sin él', () => {
  const box = createSecretBox({ k1: K1 }, 'k1');
  const sealed = box.seal('secreto', 'hevy:access:1');
  assert.equal(box.open(sealed, 'hevy:access:1'), 'secreto');
  assert.throws(() => box.open(sealed, 'hevy:access:2'));
  assert.throws(() => box.open(sealed));
});

test('rotación: la clave nueva sella, la vieja sigue abriendo hasta retirarla', () => {
  const old = createSecretBox({ k1: K1 }, 'k1').seal('antiguo');
  const rotated = createSecretBox({ k1: K1, k2: K2 }, 'k2');
  assert.equal(rotated.open(old), 'antiguo');
  assert.equal(rotated.isCurrent(old), false);
  const resealed = rotated.seal(rotated.open(old));
  assert.ok(rotated.isCurrent(resealed));
  const retired = createSecretBox({ k2: K2 }, 'k2');
  assert.equal(retired.open(resealed), 'antiguo');
  assert.throws(() => retired.open(old), /kid desconocido/);
});

test('configuración inválida: clave corta, kid con punto o clave actual ausente', () => {
  assert.throws(() => createSecretBox({ k1: randomBytes(16) }, 'k1'), /32 bytes/);
  assert.throws(() => createSecretBox({ 'k.1': K1 }, 'k.1'), /kid inválido/);
  assert.throws(() => createSecretBox({ k1: K1 }, 'k2'), /clave actual/);
});
