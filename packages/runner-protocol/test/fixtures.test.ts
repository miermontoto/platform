// candado de los fixtures propios de platform (t#495, P1): los conjuntos que define este paquete (v0-ext,
// conformance…), cada uno en su subdirectorio de fixtures/. los que genera duckhunt (claim-kits, v0…) siguen en su
// shim con su propio candado. cada fixture en disco tiene su sha256 en el manifiesto (ni uno más ni uno menos), el
// manifiesto lleva la versión del package y el conjunto es el que versions.json fijó para ella: cambiar un fixture
// obliga a subir la versión del protocolo. mientras un generador regenera (fixture-lock.ts) esto se mira en la
// siguiente pasada.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contentHash, fixtureHashes, MANIFEST, protocolVersion, readJson, REGENERATING, VERSIONS, type FixtureManifest } from './fixture-lock.js';

const SKIP_WHILE_REGENERATING = { skip: REGENERATING ? 'regenerando fixtures: se comprueba en la siguiente pasada' : false };
const manifest = readJson<FixtureManifest>(MANIFEST);
const versions = readJson<Record<string, string>>(VERSIONS);
const version = protocolVersion();

test('el manifiesto lleva el sha256 de cada fixture en disco, ni uno más ni uno menos', SKIP_WHILE_REGENERATING, () => {
  assert.deepEqual(manifest.files, fixtureHashes());
});

test('la versión del manifiesto es la del package', SKIP_WHILE_REGENERATING, () => {
  assert.equal(manifest.version, version);
});

test('un cambio de los fixtures exige subir la versión del protocolo', SKIP_WHILE_REGENERATING, () => {
  const hash = contentHash(manifest.files);
  assert.equal(versions[version], hash, `sube la versión del package y añade "<versión nueva>": "${hash}" a fixtures/versions.json`);
});
