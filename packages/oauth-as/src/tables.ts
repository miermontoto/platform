// tablas del servidor de autorización. cada app las instancia en su schema (drizzle-kit las ve allí)
// referenciando su tabla de users (user id integer). codes y tokens se guardan hasheados (sha-256).
// grant_json es lo que la app decidió en el consent (opaco para el paquete: un espacio, nada…) y fluye
// code → access/refresh. audience es el nombre de la audiencia (claves de `audiences`), nunca el host:
// un token de una no vale en otra. run_id/run_segment ligan un token per-run (issueRunToken) a su run.
import { index, integer, sqliteTable, text, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core';

const EMPTY_GRANT = '{}';

export function defineOAuthTables(userIdRef: () => AnySQLiteColumn, prefix = 'oauth') {
  const clients = sqliteTable(`${prefix}_client`, {
    clientId: text('client_id').primaryKey(),
    // autodeclarado en el dcr: la pantalla de consent lo marca así.
    name: text('name'),
    redirectUrisJson: text('redirect_uris_json').notNull(),
    grantTypesJson: text('grant_types_json').notNull(),
    tokenEndpointAuthMethod: text('token_endpoint_auth_method').notNull().default('none'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    lastUsedAt: integer('last_used_at', { mode: 'timestamp_ms' }),
  });

  const userId = () => integer('user_id').notNull().references(userIdRef, { onDelete: 'cascade' });
  const clientId = () => text('client_id').notNull().references(() => clients.clientId, { onDelete: 'cascade' });

  const codes = sqliteTable(
    `${prefix}_code`,
    {
      codeHash: text('code_hash').primaryKey(),
      userId: userId(),
      clientId: clientId(),
      redirectUri: text('redirect_uri').notNull(),
      codeChallenge: text('code_challenge').notNull(),
      audience: text('audience').notNull(),
      scope: text('scope').notNull(),
      grantJson: text('grant_json').notNull().default(EMPTY_GRANT),
      expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
      // canjeado: un segundo canje es un replay y revoca lo emitido a (cliente, usuario).
      consumedAt: integer('consumed_at', { mode: 'timestamp_ms' }),
      createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    },
    (t) => [index(`idx_${prefix}_code_expires`).on(t.expiresAt)],
  );

  const accessTokens = sqliteTable(
    `${prefix}_access_token`,
    {
      tokenHash: text('token_hash').primaryKey(),
      userId: userId(),
      clientId: clientId(),
      audience: text('audience').notNull(),
      scope: text('scope').notNull(),
      grantJson: text('grant_json').notNull().default(EMPTY_GRANT),
      // token per-run: null = de la cadena del cliente.
      runId: integer('run_id'),
      runSegment: integer('run_segment'),
      expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
      createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    },
    (t) => [index(`idx_${prefix}_access_expires`).on(t.expiresAt), index(`idx_${prefix}_access_run`).on(t.runId)],
  );

  // rotación: cada canje marca el viejo con replaced_by_hash. uno rotado o revocado que reaparece es un
  // replay. se guardan hasta su caducidad natural para poder detectarlo.
  const refreshTokens = sqliteTable(
    `${prefix}_refresh_token`,
    {
      tokenHash: text('token_hash').primaryKey(),
      userId: userId(),
      clientId: clientId(),
      audience: text('audience').notNull(),
      scope: text('scope').notNull(),
      grantJson: text('grant_json').notNull().default(EMPTY_GRANT),
      expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
      replacedByHash: text('replaced_by_hash'),
      revokedAt: integer('revoked_at', { mode: 'timestamp_ms' }),
      createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    },
    (t) => [index(`idx_${prefix}_refresh_expires`).on(t.expiresAt)],
  );

  return { clients, codes, accessTokens, refreshTokens };
}

export type OAuthTables = ReturnType<typeof defineOAuthTables>;
