// arnés de las pruebas: sqlite en memoria con el ddl sacado de las tablas de drizzle, una app hono con
// el servidor montado en la raíz, una sesión de host por cookie (sid=<userId>) y la pantalla de consent
// devolviendo su vista en json.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { getTableConfig, integer, sqliteTable, text, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { createOAuthAs, defineOAuthTables, type ConsentDetail, type ConsentOptions, type OAuthAs, type RedirectPolicy, type ScopeOptions } from '../src/index.js';

export const BASE = 'https://app.test';
export const AUDIENCES = { runner: '/api/runner', mcp: '/mcp' };
export const RUNNER_RESOURCE = `${BASE}${AUDIENCES.runner}`;
export const MCP_RESOURCE = `${BASE}${AUDIENCES.mcp}`;
export const OOB = `${BASE}/oauth/authorized`;
export const LOOPBACK = 'http://127.0.0.1:43123/callback';
const SESSION_COOKIE = 'sid';

export interface TestGrant {
  approvedBy: number;
}

export const users = sqliteTable('users', { id: integer('id').primaryKey(), email: text('email').notNull() });
export const tables = defineOAuthTables(() => users.id);

const sqlValue = (v: unknown): string => (typeof v === 'string' ? `'${v.replace(/'/g, "''")}'` : String(v));
const quoted = (cols: { name: string }[]): string => cols.map((c) => `"${c.name}"`).join(', ');

// ddl desde la definición de drizzle: las pruebas corren sobre las columnas que verá drizzle-kit.
function ddl(table: SQLiteTable): string[] {
  const { name, columns, foreignKeys, indexes } = getTableConfig(table);
  const cols = columns.map((c) =>
    [`"${c.name}"`, c.getSQLType(), c.primary && 'PRIMARY KEY', c.notNull && !c.primary && 'NOT NULL', c.default !== undefined && `DEFAULT ${sqlValue(c.default)}`]
      .filter(Boolean)
      .join(' '),
  );
  const fks = foreignKeys.map((fk) => {
    const ref = fk.reference();
    return `FOREIGN KEY (${quoted(ref.columns)}) REFERENCES "${getTableConfig(ref.foreignTable).name}" (${quoted(ref.foreignColumns)}) ON DELETE ${fk.onDelete ?? 'no action'}`;
  });
  return [
    `CREATE TABLE "${name}" (${[...cols, ...fks].join(', ')})`,
    ...indexes.map((i) => `CREATE INDEX "${i.config.name}" ON "${name}" (${quoted(i.config.columns as { name: string }[])})`),
  ];
}

type HostEnv = { Bindings: object };

export interface HarnessOptions {
  redirects?: RedirectPolicy;
  perIpPerHour?: number;
  scopes?: ScopeOptions;
  grant?: ConsentOptions<TestGrant, HostEnv>['grant'];
}

export interface Harness {
  app: Hono<HostEnv>;
  as: OAuthAs<TestGrant, HostEnv>;
  db: BetterSQLite3Database;
  sqlite: Database.Database;
  userA: number;
  userB: number;
  state: { base: string };
}

export function createHarness(opts: HarnessOptions = {}): Harness {
  const sqlite: Database.Database = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  [users, tables.clients, tables.codes, tables.accessTokens, tables.refreshTokens].flatMap(ddl).forEach((sql) => sqlite.exec(sql));
  const db: BetterSQLite3Database = drizzle(sqlite);
  const [userA, userB] = ['a@test.local', 'b@test.local'].map((email) => db.insert(users).values({ email }).returning({ id: users.id }).get().id) as [number, number];
  const state = { base: BASE };
  const as = createOAuthAs<TestGrant, HostEnv>({
    getDb: () => db,
    tables,
    baseUrl: () => state.base,
    audiences: AUDIENCES,
    authorizeAudiences: ['runner'],
    registration: { perIpPerHour: opts.perIpPerHour ?? 100, redirects: opts.redirects ?? 'runner' },
    scopes: opts.scopes,
    consent: {
      user: (c) => {
        const id = Number(getCookie(c, SESSION_COOKIE));
        return [userA, userB].includes(id) ? { id, label: `user ${id}` } : null;
      },
      page: (c, view) => c.json(view),
      grant: opts.grant ?? ((_c, req) => ({ grant: { approvedBy: req.user.id } })),
    },
  });
  const app = new Hono<HostEnv>().route('/', as.router).route('/', as.wellKnown);
  return { app, as, db, sqlite, userA, userB, state };
}

export const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

export const session = (userId: number): Record<string, string> => ({ cookie: `${SESSION_COOKIE}=${userId}` });

export const postJson = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

export const postForm = (body: Record<string, string>, headers: Record<string, string> = {}): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
  body: new URLSearchParams(body).toString(),
});

export const register = (h: Harness, redirectUris: unknown, headers: Record<string, string> = {}) =>
  h.app.request('/oauth/register', postJson({ client_name: 'duckhunt-runner (test)', redirect_uris: redirectUris }, headers));

export async function registerClient(h: Harness, redirectUris: string[] = [OOB, LOOPBACK]): Promise<string> {
  const res = await register(h, redirectUris);
  assert.equal(res.status, 201);
  return ((await res.json()) as { client_id: string }).client_id;
}

export interface AuthorizeParams {
  clientId: string;
  challenge: string;
  redirectUri?: string;
  resource?: string | null;
  scope?: string;
  state?: string;
  method?: string;
}

export function authorizePath(p: AuthorizeParams): string {
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: p.clientId,
    redirect_uri: p.redirectUri ?? LOOPBACK,
    code_challenge: p.challenge,
    code_challenge_method: p.method ?? 'S256',
    state: p.state ?? 'st-1',
  });
  if (p.resource !== null) q.set('resource', p.resource ?? RUNNER_RESOURCE);
  if (p.scope) q.set('scope', p.scope);
  return `/oauth/authorize?${q.toString()}`;
}

/** el authorize con sesión: la vista de consent que recibe la pantalla del host. */
export async function startConsent(h: Harness, p: AuthorizeParams, userId: number): Promise<ConsentDetail> {
  const res = await h.app.request(authorizePath(p), { headers: session(userId) });
  assert.equal(res.status, 200);
  const view = (await res.json()) as { kind: string; detail: ConsentDetail };
  assert.equal(view.kind, 'consent');
  return view.detail;
}

export const decide = (h: Harness, detail: ConsentDetail, userId: number, extra: Record<string, unknown> = {}) =>
  h.app.request(
    '/oauth/authorize/decision',
    postJson({ request: detail.request, action: 'approve', csrf: detail.csrf, ...extra }, { ...session(userId), 'sec-fetch-site': 'same-origin' }),
  );

/** approve → url de vuelta con el code. */
export async function approve(h: Harness, detail: ConsentDetail, userId: number): Promise<URL> {
  const res = await decide(h, detail, userId);
  assert.equal(res.status, 200);
  return new URL(((await res.json()) as { redirectTo: string }).redirectTo);
}

export const token = (h: Harness, params: Record<string, string>) => h.app.request('/oauth/token', postForm(params));

export interface TokenBody {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: string;
  scope?: string;
  error?: string;
}

/** vinculación completa como el daemon (sin scope, con resource y loopback): el par de tokens. */
export async function pairDaemon(h: Harness, userId: number, clientId?: string) {
  const id = clientId ?? (await registerClient(h));
  const { verifier, challenge } = pkce();
  const detail = await startConsent(h, { clientId: id, challenge }, userId);
  const code = (await approve(h, detail, userId)).searchParams.get('code') ?? '';
  const res = await token(h, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: LOOPBACK, client_id: id, resource: RUNNER_RESOURCE });
  assert.equal(res.status, 200);
  return { clientId: id, code, verifier, tokens: (await res.json()) as TokenBody };
}

export const refresh = (h: Harness, refreshToken: string, clientId: string, extra: Record<string, string> = {}) =>
  token(h, { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId, ...extra });

export const errorOf = async (res: Response): Promise<string | undefined> => ((await res.json()) as { error?: string }).error;
