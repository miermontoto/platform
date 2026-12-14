// arnés de las pruebas: sqlite en memoria con el ddl sacado de las tablas de drizzle (las columnas que verá drizzle-kit)
// y PRAGMA table_info en la forma de RhColumnSpec.
import Database from 'better-sqlite3';
import { SQLiteSyncDialect, getTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { RhColumnSpec } from '../src/index.js';

const dialect = new SQLiteSyncDialect();
const sqlValue = (v: unknown): string => (typeof v === 'string' ? `'${v.replace(/'/g, "''")}'` : String(v));
const quoted = (cols: { name: string }[]): string => cols.map((c) => `"${c.name}"`).join(', ');

// como drizzle-kit: `integer PRIMARY KEY AUTOINCREMENT NOT NULL` (PRAGMA da notnull 1 en la clave, como en duckhunt).
export function ddl(table: SQLiteTable): string[] {
  const { name, columns, foreignKeys, indexes } = getTableConfig(table);
  const cols = columns.map((c) =>
    [
      `"${c.name}"`,
      c.getSQLType(),
      c.primary && 'PRIMARY KEY',
      c.primary && (c as { autoIncrement?: boolean }).autoIncrement && 'AUTOINCREMENT',
      c.notNull && 'NOT NULL',
      c.default !== undefined && `DEFAULT ${sqlValue(c.default)}`,
    ]
      .filter(Boolean)
      .join(' '),
  );
  const fks = foreignKeys.map((fk) => {
    const ref = fk.reference();
    return `FOREIGN KEY (${quoted(ref.columns)}) REFERENCES "${getTableConfig(ref.foreignTable).name}" (${quoted(ref.foreignColumns)}) ON DELETE ${fk.onDelete ?? 'no action'}`;
  });
  return [
    `CREATE TABLE "${name}" (${[...cols, ...fks].join(', ')})`,
    ...indexes.map(
      (i) =>
        `CREATE ${i.config.unique ? 'UNIQUE ' : ''}INDEX "${i.config.name}" ON "${name}" (${quoted(i.config.columns as { name: string }[])})${i.config.where ? ` WHERE ${dialect.sqlToQuery(i.config.where).sql}` : ''}`,
    ),
  ];
}

export function memoryDb(tables: readonly SQLiteTable[]): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  tables.flatMap(ddl).forEach((stmt) => db.exec(stmt));
  return db;
}

interface PragmaRow {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

/** PRAGMA table_info de `table` como RhColumnSpec (sin addedIn), en su orden. */
export const pragmaColumns = (db: Database.Database, table: string): RhColumnSpec[] =>
  (db.prepare(`PRAGMA table_info("${table}")`).all() as PragmaRow[]).map((r) => ({
    name: r.name,
    type: r.type.toLowerCase() as RhColumnSpec['type'],
    notNull: r.notnull === 1,
    ...(r.pk ? { primaryKey: true as const } : {}),
    ...(r.dflt_value !== null ? { default: r.dflt_value } : {}),
  }));

/** el spec sin la marca del paquete: lo que se compara con un PRAGMA. */
export const physical = ({ addedIn: _, ...spec }: RhColumnSpec): RhColumnSpec => spec;
