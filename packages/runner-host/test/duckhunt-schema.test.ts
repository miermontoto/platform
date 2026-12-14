// las columnas del núcleo contra el esquema de duckhunt migrado (PRAGMA table_info): D3 renombra sus tablas sin
// recrearlas, así que el contrato tiene que ser lo que ya hay allí. fixtures/duckhunt/schema.json guarda solo las
// columnas del núcleo de cada tabla, sacadas de sus migraciones en un commit fijado (nunca de una db suya).
// regenerarlo: DUCKHUNT_MIGRATIONS=<carpeta de migraciones de ese commit> DUCKHUNT_COMMIT=<sha> UPDATE_DUCKHUNT_SCHEMA=1.
// con DUCKHUNT_MIGRATIONS solo, compara además el fixture con lo que dan las migraciones.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { RH_CORE_COLUMNS, RH_TABLE, type RhColumnSpec, type RhTable } from '../src/index.js';
import { physical, pragmaColumns } from './helpers.js';

const SCHEMA = new URL('../fixtures/duckhunt/schema.json', import.meta.url);
const MIGRATIONS = process.env.DUCKHUNT_MIGRATIONS;
const UPDATE = process.env.UPDATE_DUCKHUNT_SCHEMA === '1';
const JSON_INDENT = 2;

// el nombre de cada tabla en duckhunt (el ALTER TABLE … RENAME de D3).
const DUCKHUNT_TABLE: Record<RhTable, string> = {
  run: 'agent_run',
  runner: 'runner',
  question: 'agent_question',
  segment: 'agent_run_segment',
  event: 'agent_run_event',
  message: 'agent_run_message',
};
// lo que duckhunt tiene y el paquete no: kind nació con default (migración 0110); el kit siempre lo escribe.
const KNOWN_DEFAULTS: Partial<Record<RhTable, Record<string, string>>> = { run: { kind: "'investigate'" } };

interface DuckhuntSchema {
  source: { commit: string; migrations: number };
  tables: Record<RhTable, RhColumnSpec[]>;
}

const TABLES = Object.keys(RH_TABLE) as RhTable[];
const inDuckhunt = (t: RhTable) => RH_CORE_COLUMNS[t].filter((c) => !c.addedIn);

/** las tablas del núcleo tras aplicar las migraciones de duckhunt en memoria (sus funciones sql, de mentira). */
function migrated(dir: string): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.function('unaccent', (s: unknown) => s);
  db.function('regexp', () => 0);
  migrate(drizzle(db), { migrationsFolder: dir });
  return db;
}

if (MIGRATIONS) {
  test('el esquema de duckhunt migrado: el fixture es lo que dan sus migraciones y no tiene las columnas de D3', () => {
    const db = migrated(MIGRATIONS);
    const live = (t: RhTable) => pragmaColumns(db, DUCKHUNT_TABLE[t]);
    const tables = Object.fromEntries(TABLES.map((t) => [t, live(t).filter((c) => inDuckhunt(t).some((s) => s.name === c.name))])) as DuckhuntSchema['tables'];
    TABLES.forEach((t) =>
      RH_CORE_COLUMNS[t].filter((c) => c.addedIn).forEach((c) => assert.ok(!live(t).some((l) => l.name === c.name), `${DUCKHUNT_TABLE[t]}.${c.name} ya existe: D3 no puede añadirla`)),
    );
    const migrations = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).length;
    if (UPDATE) {
      const commit = process.env.DUCKHUNT_COMMIT;
      assert.ok(commit, 'DUCKHUNT_COMMIT: el commit de las migraciones');
      writeFileSync(SCHEMA, `${JSON.stringify({ source: { commit, migrations }, tables } satisfies DuckhuntSchema, null, JSON_INDENT)}\n`);
      return;
    }
    const fixture = JSON.parse(readFileSync(SCHEMA, 'utf8')) as DuckhuntSchema;
    assert.equal(fixture.source.migrations, migrations, 'otras migraciones que las del fixture');
    assert.deepEqual(fixture.tables, tables);
  });
}

test('cada columna del núcleo que duckhunt ya tiene es igual en su esquema migrado (nombre, tipo, NOT NULL, clave, default)', () => {
  const { tables } = JSON.parse(readFileSync(SCHEMA, 'utf8')) as DuckhuntSchema;
  TABLES.forEach((t) => {
    const theirs = new Map(tables[t].map((c) => [c.name, c]));
    inDuckhunt(t).forEach((spec) => {
      const col = theirs.get(spec.name);
      assert.ok(col, `${DUCKHUNT_TABLE[t]}.${spec.name} no existe en duckhunt`);
      const known = KNOWN_DEFAULTS[t]?.[spec.name];
      assert.deepEqual({ ...col, ...(known !== undefined ? { default: undefined } : {}) }, { ...physical(spec), ...(known !== undefined ? { default: undefined } : {}) }, `${DUCKHUNT_TABLE[t]}.${spec.name}`);
      if (known !== undefined) assert.equal(col.default, known, `${DUCKHUNT_TABLE[t]}.${spec.name}: su default conocido cambió`);
    });
    assert.equal(theirs.size, inDuckhunt(t).length, `${DUCKHUNT_TABLE[t]}: el fixture lleva columnas que no son del núcleo`);
  });
});
