// candado de los fixtures propios de platform (t#495, P1): los conjuntos que define este paquete (v0-ext,
// conformance…), cada uno en su subdirectorio de fixtures/. los que genera duckhunt (claim-kits, v0…) siguen en su
// shim con su propio candado. cada fixture en disco tiene su sha256 en el manifiesto (ni uno más ni uno menos), el
// manifiesto lleva la versión del package y el conjunto es el que versions.json fijó para ella: cambiar un fixture
// obliga a subir la versión del protocolo.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

interface FixtureManifest {
  version: string;
  files: Record<string, string>;
}

const FIXTURES = new URL('../fixtures/', import.meta.url);
const PACKAGE = new URL('../package.json', import.meta.url);

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
const readJson = <T>(url: URL): T => JSON.parse(readFileSync(url, 'utf8')) as T;
// el mismo cálculo que el contentHash del shim de duckhunt y del script de vendorizar del daemon.
const contentHash = (files: Readonly<Record<string, string>>): string =>
  sha256(JSON.stringify(Object.keys(files).sort().map((file) => [file, files[file]])));
const fixtureHashes = (): Record<string, string> =>
  Object.fromEntries(
    readdirSync(FIXTURES, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .flatMap((dir) =>
        readdirSync(new URL(`${dir}/`, FIXTURES))
          .sort()
          .map((file) => [`${dir}/${file}`, sha256(readFileSync(new URL(`${dir}/${file}`, FIXTURES)))]),
      ),
  );

const manifest = readJson<FixtureManifest>(new URL('manifest.json', FIXTURES));
const versions = readJson<Record<string, string>>(new URL('versions.json', FIXTURES));
const { version } = readJson<{ version: string }>(PACKAGE);

test('el manifiesto lleva el sha256 de cada fixture en disco, ni uno más ni uno menos', () => {
  assert.deepEqual(manifest.files, fixtureHashes());
});

test('la versión del manifiesto es la del package', () => {
  assert.equal(manifest.version, version);
});

test('un cambio de los fixtures exige subir la versión del protocolo', () => {
  const hash = contentHash(manifest.files);
  assert.equal(versions[version], hash, `sube la versión del package y añade "<versión nueva>": "${hash}" a fixtures/versions.json`);
});
