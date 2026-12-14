// arnés de createRunnerHost: sqlite en memoria con las tablas de oauth-as y las rh_* en la misma conexión, oauth-as de
// verdad (vincular un daemon es el baile dcr + pkce + consent), el mcp de la app en /mcp, una app de juguete con la forma
// de jevi (máquina pending hasta confirmarla, columnas propias) y un reloj que avanza a mano.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { Hono, type Context } from 'hono';
import { getCookie } from 'hono/cookie';
import { createMcpEndpoint, type McpAllow, type McpTool } from '@platform/mcp-server';
import { createOAuthAs, defineOAuthTables, OAUTH_PATH, type GrantRequest } from '@platform/oauth-as';
import { RUNNER_PROTOCOL_HEADER, RUNNER_PROTOCOL_V0, V0_BACKEND, V0_FEATURE, type ToolsetV1 } from '@platform/runner-protocol';
import {
  createRunnerHost,
  defineRunnerHostTables,
  MACHINE_STATE,
  RUNNER_HOST_MOUNT,
  type HostPolicy,
  type PromptComposer,
  type RunnerHostExtOf,
  type RunnerHostOptions,
  type RunPrincipal,
} from '../src/index.js';
import { memoryDb } from './helpers.js';

export const BASE = 'https://app.test';
export const AUDIENCE = { runner: 'runner', mcp: 'mcp' } as const;
export const MCP_PATH = '/mcp';
const LOOPBACK = 'http://127.0.0.1:43123/callback';
const SESSION_COOKIE = 'sid';
const MCP_BODY_LIMIT = 64 * 1024;
const MCP_RATE = { max: 1000, windowMs: 60_000 };
export const MIN = [V0_FEATURE.toolsetV1, V0_FEATURE.model, V0_FEATURE.toolsetFsRead];

export type Kind = 'meal' | 'ping';
export type Grant = { approvedBy: number };
export type Host = { attempt: number };

const users = sqliteTable('users', { id: integer('id').primaryKey(), email: text('email').notNull() });
const oauthTables = defineOAuthTables(() => users.id);
export const rhTables = defineRunnerHostTables({
  userId: () => users.id,
  extend: { run: { subjectId: integer('subject_id') }, runner: { firstSeenIp: text('first_seen_ip') } },
});
export type X = RunnerHostExtOf<typeof rhTables>;
export type Principal = RunPrincipal<Kind, X, Grant>;
type Env = { Bindings: object };
type Opts = RunnerHostOptions<Kind, X, Host, Grant, Env>;

// readsFiles: sin `fsRead: false` (el daemon no necesita toolset.fs_read para obedecerlo).
export const toolset = (platformTools: string[], readsFiles = false): ToolsetV1 => ({ v: 1, shell: 'none', fsWrite: false, memory: false, web: false, vcsPush: false, ...(readsFiles ? {} : { fsRead: false as const }), grants: [], platformTools });

export const SEGMENT_TIMEOUT_MS = 300_000;
export const segmentPolicy =
  (timeoutMs: number): HostPolicy<Kind, X, Host>['segment'] =>
  (run) => ({ profile: 'read', isolation: 'worktree', model: 'sonnet', toolset: toolset(['ask_user', 'get_answer']), timeoutMs, host: { attempt: run.segment! } });

export const policy: HostPolicy<Kind, X, Host> = {
  machine: (m) => (m.confirmedAt ? MACHINE_STATE.ok : MACHINE_STATE.pending),
  segment: segmentPolicy(SEGMENT_TIMEOUT_MS),
};

export const prompts: PromptComposer<Kind, X, Host> = {
  segment: (run, ctx) => ({
    first: () => `first ${run.kind}`,
    resume: () => `resume ${run.inputText}${ctx.question ? ` (q${ctx.question.id})` : ''}`,
    retry: () => `retry ${run.kind}`,
    fallback: () => `fallback ${run.kind} ${run.inputText}`,
  }),
};

export interface Paired {
  clientId: string;
  bearer: string;
}

export interface HarnessExtra {
  tools?: McpTool<Principal>[];
  allow?: McpAllow<Principal>;
  // el origen público; por defecto BASE (en loopback, el de la petición).
  base?: (c: Context) => string;
  // lo que la app hace además al aprobar un consent (el desvincular previo de jevi).
  onGrant?: (req: GrantRequest) => void;
  // false: el mcp sin las tools de preguntas del kit (como jevi).
  kitTools?: false;
}

export function harness(over: Partial<Opts> = {}, extra: HarnessExtra = {}) {
  const base = extra.base ?? (() => BASE);
  const sqlite = memoryDb([users, ...Object.values(oauthTables), ...Object.values(rhTables)]);
  const db = drizzle(sqlite);
  const [userA, userB] = ['a@app.test', 'b@app.test'].map((email) => db.insert(users).values({ email }).returning({ id: users.id }).get().id) as [number, number];
  const clock = { t: Date.now() };
  const as = createOAuthAs<Grant, Env>({
    getDb: () => db,
    tables: oauthTables,
    baseUrl: base,
    audiences: { [AUDIENCE.runner]: RUNNER_HOST_MOUNT, [AUDIENCE.mcp]: MCP_PATH },
    authorizeAudiences: [AUDIENCE.runner, AUDIENCE.mcp],
    registration: { perIpPerHour: 1000, redirects: 'runner' },
    consent: {
      user: (c) => {
        const id = Number(getCookie(c, SESSION_COOKIE));
        return [userA, userB].includes(id) ? { id } : null;
      },
      page: (c, view) => c.json(view),
      grant: (_c, req) => {
        extra.onGrant?.(req);
        return { grant: { approvedBy: req.user.id } };
      },
    },
  });
  const host = createRunnerHost<Kind, X, Host, Grant, Env>({
    getDb: () => db,
    tables: rhTables,
    tokens: as.tokens,
    runnerAudience: AUDIENCE.runner,
    policy,
    prompts,
    minFeatures: MIN,
    maxMachinesPerUser: 2,
    mcp: { serverName: 'app', audience: AUDIENCE.mcp, url: (c) => `${base(c)}${MCP_PATH}`, scope: 'run' },
    now: () => clock.t,
    ...over,
  });
  const mcp = createMcpEndpoint<Principal, Env>({
    name: 'app',
    version: '0.0.0',
    tools: [...(extra.kitTools === false ? [] : host.tools), ...(extra.tools ?? [])],
    allow: extra.allow ?? (() => true),
    authenticate: (c) => host.principal(c),
    resourceMetadataUrl: (c) => `${base(c)}/.well-known/oauth-protected-resource${MCP_PATH}`,
    bodyLimitBytes: MCP_BODY_LIMIT,
    rateLimit: { ...MCP_RATE, key: (p) => String(p.userId) },
  });
  const app = new Hono<Env>()
    .route('/', as.router)
    .route('/', as.wellKnown)
    .route(RUNNER_HOST_MOUNT, host.router)
    .route(MCP_PATH, mcp.router)
    .get('/.well-known/agent-runner', (c) => c.json(host.discovery(c)));

  const request = (path: string, init: RequestInit = {}) => Promise.resolve(app.request(`${BASE}${path}`, init));
  const form = (body: Record<string, string>) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() });
  const json = (body: unknown, headers: Record<string, string> = {}) => ({ method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

  /** el consent de `userId` para una url de /authorize (la pantalla de la app devuelve su vista en json): la url de vuelta. */
  async function approve(userId: number, authorizeUrl: string): Promise<string> {
    const cookie = { cookie: `${SESSION_COOKIE}=${userId}` };
    const view = (await (await app.request(authorizeUrl, { headers: cookie })).json()) as { detail: { request: string; csrf: string } };
    const decided = await app.request(new URL(OAUTH_PATH.decision, authorizeUrl).href, json({ request: view.detail.request, action: 'approve', csrf: view.detail.csrf }, { ...cookie, 'sec-fetch-site': 'same-origin' }));
    return ((await decided.json()) as { redirectTo: string }).redirectTo;
  }

  /** el baile del daemon contra oauth-as: dcr, authorize con sesión, consent, code → bearer de la audiencia `resource`. */
  async function pair(userId: number, resource = `${BASE}${RUNNER_HOST_MOUNT}`, clientId?: string): Promise<Paired> {
    const id =
      clientId ??
      (((await (await request('/oauth/register', json({ client_name: 'duckhunt-runner (test)', redirect_uris: [LOOPBACK] }))).json()) as { client_id: string }).client_id);
    const verifier = randomBytes(32).toString('base64url');
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: id,
      redirect_uri: LOOPBACK,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      state: 'st',
      resource,
    });
    const code = new URL(await approve(userId, `${BASE}${OAUTH_PATH.authorize}?${q}`)).searchParams.get('code') ?? '';
    const res = await request('/oauth/token', form({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: LOOPBACK, client_id: id, resource }));
    assert.equal(res.status, 200);
    return { clientId: id, bearer: ((await res.json()) as { access_token: string }).access_token };
  }

  /** una petición del cable v0 con la cabecera de versión y el bearer del daemon. */
  const v0 = (path: string, bearer: string, body?: unknown, headers: Record<string, string> = {}) =>
    request(`${RUNNER_HOST_MOUNT}/v0${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${bearer}`, [RUNNER_PROTOCOL_HEADER]: RUNNER_PROTOCOL_V0, 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });

  /** una llamada json-rpc al mcp de la app con un bearer. */
  const rpc = async (bearer: string, method: string, params: object = {}) => {
    const res = await request(MCP_PATH, json({ jsonrpc: '2.0', id: 1, method, params }, { authorization: `Bearer ${bearer}` }));
    return { status: res.status, body: res.status === 200 ? ((await res.json()) as { result?: { isError?: boolean; content: { text: string }[]; tools?: { name: string }[] }; error?: { code: number } }) : null };
  };

  return { app, host, as, db, clock, userA, userB, approve, pair, v0, rpc, request };
}

export type Harness = ReturnType<typeof harness>;

/** el anuncio de un claim (el de un daemon con minFeatures). */
export const announce = (over: { features?: string[]; machineId?: string; replacesClientId?: string; slots?: number; label?: string } = {}) => ({
  runner: { version: '0.50.0', slots: over.slots ?? 1, label: over.label ?? 'portátil', ...(over.machineId ? { machineId: over.machineId } : {}), ...(over.replacesClientId ? { replacesClientId: over.replacesClientId } : {}) },
  backend: { id: V0_BACKEND.claudeCode, version: '2.1.0' },
  features: over.features ?? MIN,
  attestations: [],
  resources: [],
});

export interface ClaimBody {
  run: { id: string; segment: number; prompt: string; session?: { handle: string }; mcpServers: { name: string; url: string; token: string; expiresAt: number }[] } | null;
  runner: { id: string; name: string | null; paused: boolean };
  state?: string;
}

/** un claim por el cable; con confirm, confirma antes la máquina (la del primer claim). */
export async function claim(h: Harness, d: Paired, over: Parameters<typeof announce>[0] = {}): Promise<ClaimBody> {
  const res = await h.v0('/claim', d.bearer, announce(over));
  assert.equal(res.status, 200, await res.clone().text());
  return (await res.json()) as ClaimBody;
}

/** vincula y confirma una máquina de `userId` (su primer claim crea la fila). */
export async function machine(h: Harness, userId: number, over: Parameters<typeof announce>[0] = {}) {
  const d = await h.pair(userId);
  const first = await claim(h, d, over);
  h.host.machines.confirm(userId, Number(first.runner.id));
  return { ...d, id: Number(first.runner.id) };
}

/** el token per-run del mcp de un run reclamado. */
export const runToken = (body: ClaimBody): string => body.run?.mcpServers[0]?.token ?? assert.fail('el claim no trae token mcp');
