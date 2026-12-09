// candado de los fixtures propios de platform (P2): lo que comparten el test del manifiesto y los generadores de cada
// conjunto. el hash del conjunto es el mismo cálculo que el contentHash del shim de duckhunt y del script de vendorizar
// del daemon. un generador reescribe sus fixtures y el manifiesto, nunca versions.json: subir la versión es de una persona.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

export interface FixtureManifest {
  version: string;
  files: Record<string, string>;
}

export const FIXTURES = new URL('../fixtures/', import.meta.url);
export const MANIFEST = new URL('manifest.json', FIXTURES);
export const VERSIONS = new URL('versions.json', FIXTURES);
const PACKAGE = new URL('../package.json', import.meta.url);
const JSON_INDENT = 2;
// el flag con el que se regenera cada conjunto.
export const UPDATE_FLAG = { v0Ext: 'UPDATE_V0_EXT_FIXTURES' } as const;
/** ¿esta pasada regenera algún conjunto? (los tests corren en procesos aparte: el candado se mira en la siguiente). */
export const REGENERATING = Object.values(UPDATE_FLAG).some((flag) => process.env[flag] === '1');

export const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
export const readJson = <T>(url: URL): T => JSON.parse(readFileSync(url, 'utf8')) as T;
/** un fixture en disco: json con dos espacios y salto final, como los de duckhunt. */
export const fixtureText = (body: unknown): string => `${JSON.stringify(body, null, JSON_INDENT)}\n`;
export const contentHash = (files: Readonly<Record<string, string>>): string =>
  sha256(JSON.stringify(Object.keys(files).sort().map((file) => [file, files[file]])));
export const protocolVersion = (): string => readJson<{ version: string }>(PACKAGE).version;

/** sha256 de cada fixture que hay AHORA en disco (`<conjunto>/<fichero>`), en orden estable. */
export const fixtureHashes = (): Record<string, string> =>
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

/** reescribe el manifiesto con los fixtures de AHORA y la versión del package. escritura atómica. */
export function writeManifest(): void {
  const manifest: FixtureManifest = { version: protocolVersion(), files: fixtureHashes() };
  const tmp = new URL(`manifest.json.${process.pid}.tmp`, FIXTURES);
  writeFileSync(tmp, fixtureText(manifest));
  renameSync(tmp, MANIFEST);
}
