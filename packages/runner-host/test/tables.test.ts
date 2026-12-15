// las tablas rh_* son su contrato: lo que crea drizzle (PRAGMA table_info) es RH_CORE_COLUMNS, columna a columna y en
// su orden; una app suma las suyas con extend y user_id lleva FK solo si la pide.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getTableConfig, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { RH_CORE_COLUMNS, RH_TABLE, defineRunnerHostTables, newRunPublicId, questionOptions, type RhTable } from '../src/index.js';
import { memoryDb, physical, pragmaColumns } from './helpers.js';

const users = sqliteTable('users', { id: integer('id').primaryKey() });
const KEY_OF: Record<RhTable, 'runs' | 'runners' | 'questions' | 'segments' | 'events' | 'messages'> = {
  run: 'runs',
  runner: 'runners',
  question: 'questions',
  segment: 'segments',
  event: 'events',
  message: 'messages',
};
const TABLES = Object.keys(RH_TABLE) as RhTable[];

test('lo que crea drizzle es RH_CORE_COLUMNS, en su orden', () => {
  const tables = defineRunnerHostTables();
  const db = memoryDb(Object.values(tables));
  TABLES.forEach((t) => assert.deepEqual(pragmaColumns(db, RH_TABLE[t]), RH_CORE_COLUMNS[t].map(physical), RH_TABLE[t]));
});

test('la nulabilidad física de duckhunt: public_id, profile, segment e isolation nullable; kind sin default', () => {
  const run = Object.fromEntries(RH_CORE_COLUMNS.run.map((c) => [c.name, c]));
  ['public_id', 'profile', 'segment', 'isolation'].forEach((name) => assert.equal(run[name]!.notNull, false, name));
  assert.equal(run.kind!.notNull, true);
  assert.equal(run.kind!.default, undefined, 'kind sin default: el kit siempre lo escribe');
});

test('extend suma columnas al final de cada tabla; userId pone la FK con cascade', () => {
  const tables = defineRunnerHostTables({
    userId: () => users.id,
    extend: { run: { subjectKind: text('subject_kind'), hevyDerived: integer('hevy_derived', { mode: 'boolean' }).notNull().default(false) }, runner: { firstSeenIp: text('first_seen_ip') } },
  });
  const db = memoryDb([users, ...Object.values(tables)]);
  const names = (t: string) => pragmaColumns(db, t).map((c) => c.name);
  assert.deepEqual(names(RH_TABLE.run).slice(-2), ['subject_kind', 'hevy_derived']);
  assert.deepEqual(names(RH_TABLE.runner).slice(-1), ['first_seen_ip']);
  TABLES.forEach((t) => {
    const fk = getTableConfig(tables[KEY_OF[t]]).foreignKeys.find((f) => f.reference().columns[0]!.name === 'user_id');
    assert.equal(fk?.onDelete, 'cascade', `${RH_TABLE[t]}.user_id`);
  });
  const bare = defineRunnerHostTables();
  TABLES.forEach((t) => assert.ok(!getTableConfig(bare[KEY_OF[t]]).foreignKeys.some((f) => f.reference().columns[0]!.name === 'user_id'), RH_TABLE[t]));
});

test('el id público del cable: r_ + 24 hex, opaco', () => {
  const ids = new Set(Array.from({ length: 50 }, newRunPublicId));
  assert.equal(ids.size, 50);
  ids.forEach((id) => assert.match(id, /^r_[0-9a-f]{24}$/));
});

test('las opciones guardadas de una pregunta: solo las que tienen id y label de texto; sin ellas o ilegibles, ninguna', () => {
  assert.deepEqual(questionOptions({ optionsJson: '[{"id":"a","label":"Una"},{"id":2,"label":"x"},{"id":"c"},null]' }), [{ id: 'a', label: 'Una' }]);
  ['{', '{"id":"a"}', '"a"'].forEach((json) => assert.deepEqual(questionOptions({ optionsJson: json }), [], json));
  assert.deepEqual(questionOptions({ optionsJson: null }), []);
});
