// el almacén por contenido: put devuelve el sha256 y escribe root/ab/cd/<sha> (0600, directorios 0700) una sola vez;
// get/has/delete por sha validado (nada de rutas); list() para que la app barra lo que ya no cita.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBlobStore } from '../src/index.js';

const PERMISSION_BITS = 0o777;
const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

async function withRoot(fn: (root: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'platform-media-'));
  try {
    await fn(join(dir, 'blobs'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const collect = async (it: AsyncIterable<string>): Promise<string[]> => {
  const out: string[] = [];
  for await (const sha of it) out.push(sha);
  return out.sort();
};

test('put: devuelve el sha256 y escribe root/ab/cd/<sha> con 0600 en directorios 0700', () =>
  withRoot(async (root) => {
    const store = createBlobStore({ root });
    const bytes = Buffer.from('una foto de una tortilla');
    const sha = await store.put(bytes);
    assert.equal(sha, sha256(bytes));
    const path = join(root, sha.slice(0, 2), sha.slice(2, 4), sha);
    assert.equal((await stat(path)).mode & PERMISSION_BITS, 0o600);
    assert.equal((await stat(join(root, sha.slice(0, 2)))).mode & PERMISSION_BITS, 0o700);
    assert.equal((await stat(join(root, sha.slice(0, 2), sha.slice(2, 4)))).mode & PERMISSION_BITS, 0o700);
    assert.deepEqual(await store.get(sha), bytes);
    assert.deepEqual(await readdir(join(root, sha.slice(0, 2), sha.slice(2, 4))), [sha], 'sin temporales');
  }));

test('put de un blob que ya existe no escribe nada (mismo inodo y mtime); dos puts a la vez dejan uno', () =>
  withRoot(async (root) => {
    const store = createBlobStore({ root });
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const sha = await store.put(bytes);
    const path = join(root, sha.slice(0, 2), sha.slice(2, 4), sha);
    const before = await stat(path);
    assert.equal(await store.put(Buffer.from(bytes)), sha);
    const after = await stat(path);
    assert.deepEqual([after.ino, after.mtimeMs], [before.ino, before.mtimeMs]);
    const other = Buffer.from('concurrente');
    const shas = await Promise.all(Array.from({ length: 8 }, () => store.put(other)));
    assert.ok(shas.every((s) => s === sha256(other)));
    assert.deepEqual(await readdir(join(root, shas[0]!.slice(0, 2), shas[0]!.slice(2, 4))), [shas[0]]);
  }));

test('get, has y delete: null/false si no existe; delete dice si borró', () =>
  withRoot(async (root) => {
    const store = createBlobStore({ root });
    const absent = sha256(Buffer.from('nunca guardado'));
    assert.equal(await store.get(absent), null);
    assert.equal(await store.has(absent), false);
    assert.equal(await store.delete(absent), false);
    const sha = await store.put(Buffer.from('x'));
    assert.equal(await store.has(sha), true);
    assert.equal(await store.delete(sha), true);
    assert.equal(await store.has(sha), false);
    assert.equal(await store.get(sha), null);
    assert.equal(await store.delete(sha), false);
  }));

test('un nombre que no es sha256 hex minúsculas lanza antes de tocar el disco (sin path traversal)', () =>
  withRoot(async (root) => {
    const store = createBlobStore({ root });
    const valid = sha256(Buffer.from('v'));
    const bad = ['../../etc/passwd', `../${valid.slice(3)}`, valid.toUpperCase(), valid.slice(1), `${valid}0`, `${valid.slice(0, 63)}/`, '', `ab/cd/${valid}`];
    for (const name of bad) {
      await assert.rejects(store.get(name), RangeError, name);
      await assert.rejects(store.has(name), RangeError, name);
      await assert.rejects(store.delete(name), RangeError, name);
    }
    await assert.rejects(stat(root), { code: 'ENOENT' }, 'la raíz ni se creó');
  }));

test('list: todos los sha guardados, sin temporales ni ficheros ajenos; nada se borra solo', () =>
  withRoot(async (root) => {
    const store = createBlobStore({ root });
    assert.deepEqual(await collect(store.list()), [], 'raíz inexistente = vacío');
    const shas = await Promise.all(Array.from({ length: 20 }, (_, i) => store.put(Buffer.from(`blob ${i}`))));
    const first = shas[0]!;
    const shard = join(root, first.slice(0, 2), first.slice(2, 4));
    await writeFile(join(shard, `${first}.0011223344556677.tmp`), 'a medias');
    await writeFile(join(shard, 'notas.txt'), 'ajeno');
    await writeFile(join(root, 'README'), 'ajeno');
    // un sha bien formado en el shard equivocado tampoco es un blob.
    await writeFile(join(shard, sha256(Buffer.from('fuera de sitio'))), 'x');
    assert.deepEqual(await collect(store.list()), [...shas].sort());
    // la app barre lo que no cita: aquí, la mitad.
    await Promise.all(shas.slice(10).map((s) => store.delete(s)));
    assert.deepEqual(await collect(store.list()), shas.slice(0, 10).sort());
  }));
