// almacén de blobs por contenido en disco: cada blob se llama por su sha256 y vive en root/ab/cd/<sha> (dos niveles
// de 256 directorios: ninguno crece sin tope). escribir es atómico: un temporal en el mismo directorio, fsync y rename
// (nunca hay medio blob con un nombre válido, que put daría por bueno para siempre), y luego fsync de los directorios
// para que el rename sobreviva a un corte. ficheros 0600 y directorios 0700. un sha que no es hex de 64 lanza antes de
// tocar el disco (sin path traversal). nada se borra si la app no lo pide: list() le da los sha para barrer los que ya
// no cita ninguna fila. un temporal que dejó un corte (`<sha>.<rand>.tmp`) no sale en list().

import { createHash, randomBytes } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { SHA256_HEX_RE } from './constants.js';
import type { BlobStore, BlobStoreOptions } from './types.js';

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const SHARD_CHARS = 2;
const SHARD_RE = /^[0-9a-f]{2}$/;
const TEMP_ID_BYTES = 8;
const TEMP_SUFFIX = '.tmp';
const ENOENT = 'ENOENT';

const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === ENOENT;

async function syncDir(dir: string): Promise<void> {
  const handle = await open(dir, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// subdirectorios de shard de `dir` (ab, cd); [] si no existe.
async function shards(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory() && SHARD_RE.test(e.name)).map((e) => e.name);
  } catch (err) {
    if (isMissing(err)) return [];
    throw err;
  }
}

export function createBlobStore({ root }: BlobStoreOptions): BlobStore {
  const base = resolve(root);
  const dirOf = (sha: string): string => join(base, sha.slice(0, SHARD_CHARS), sha.slice(SHARD_CHARS, 2 * SHARD_CHARS));
  const pathOf = (sha: string): string => {
    if (!SHA256_HEX_RE.test(sha)) throw new RangeError('blob-store: the name is not a lowercase sha256 hex');
    return join(dirOf(sha), sha);
  };

  async function has(sha: string): Promise<boolean> {
    try {
      return (await stat(pathOf(sha))).isFile();
    } catch (err) {
      if (isMissing(err)) return false;
      throw err;
    }
  }

  return {
    has,

    async put(bytes) {
      const sha = createHash('sha256').update(bytes).digest('hex');
      if (await has(sha)) return sha;
      const dir = dirOf(sha);
      const target = join(dir, sha);
      const created = await mkdir(dir, { recursive: true, mode: DIR_MODE });
      const temp = `${target}.${randomBytes(TEMP_ID_BYTES).toString('hex')}${TEMP_SUFFIX}`;
      try {
        const file = await open(temp, 'wx', FILE_MODE);
        try {
          await file.writeFile(bytes);
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(temp, target);
      } catch (err) {
        // el temporal a medias no se queda; el error que sube es el de la escritura.
        await unlink(temp).catch(() => undefined);
        throw err;
      }
      // el rename y, si mkdir creó shards, sus entradas en los padres.
      await Promise.all((created ? [dir, dirname(dir), base] : [dir]).map(syncDir));
      return sha;
    },

    async get(sha) {
      try {
        return await readFile(pathOf(sha));
      } catch (err) {
        if (isMissing(err)) return null;
        throw err;
      }
    },

    async delete(sha) {
      try {
        await unlink(pathOf(sha));
        return true;
      } catch (err) {
        if (isMissing(err)) return false;
        throw err;
      }
    },

    async *list() {
      // cursor por los dos niveles de shards: un generador, para no cargar todos los nombres a la vez.
      for (const a of await shards(base)) {
        for (const b of await shards(join(base, a))) {
          const names = await readdir(join(base, a, b));
          yield* names.filter((n) => SHA256_HEX_RE.test(n) && n.startsWith(a + b));
        }
      }
    },
  };
}
