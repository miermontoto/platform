// la conformidad de un host del cable agent-runner/0 (createRunnerHost o cualquier otro): un daemon sintético por http
// contra la app (en proceso, servida en loopback, o ya escuchando en baseUrl) y, si se da, el duckhunt-runner de verdad.
// lo estándar (discovery, metadata rfc 8414, dcr, pkce, token) lo hace la conformidad; lo de la app (su consent, crear
// un run, confirmar una máquina, retirar un consent) lo hace su ConformanceDriver.
// decisiones:
// - cada caso deja la app como la encontró: cierra por el cable los runs que crea y desvincula sus daemons. el perfil
//   necesita maxMachinesPerUser >= 2 y que un run en cola de un usuario solo lo reclame una máquina suya confirmada.
// - un caso que falla no para los demás: el informe trae cada uno con su motivo.
// - el daemon de verdad corre con un entorno hecho desde cero (HOME, XDG_*, DUCKHUNT_RUNNER_CONFIG/HOME en un tmp, PATH
//   con solo un `claude` falso que falla): nunca lee la config de la persona, ni un token de claude, ni sale de
//   loopback. se para con su pid exacto. el falso lista en --help --model y --effort (el daemon solo anuncia model y
//   effort así) y los flags que exige un run con prompt: un perfil que los pide en minFeatures llega a reclamar.

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, chmodSync, mkdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AGENT_RUNNER_PROTOCOL,
  AGENT_RUNNER_WELL_KNOWN,
  RUNNER_PROTOCOL_HEADER,
  RUNNER_PROTOCOL_V0,
  V0_BACKEND,
  V0_FEATURE,
  V0_OPTIONAL_ENDPOINT,
  v0RunPath,
  type V0Limits,
} from '@platform/runner-protocol';
import { RUNNER_HOST_MOUNT, RUNNER_HOST_TOOL } from '../constants.js';

type MaybePromise<T> = T | Promise<T>;

/** los dos usuarios de prueba de la app (distintos). */
export type ConformanceUser = 'a' | 'b';

/** lo de la app que la conformidad no puede hacer por http estándar. */
export interface ConformanceDriver {
  // aprueba como `user` el consent de esta url de /authorize; devuelve la url de vuelta (redirect_uri?code=…).
  approve(user: ConformanceUser, authorizeUrl: string): Promise<string>;
  // un run en cola de `user`; con attachment, su segmento lleva el adjunto 1. su id público.
  createRun(user: ConformanceUser, opts?: { requires?: readonly string[]; attachment?: boolean }): MaybePromise<string>;
  // «es mi ordenador» para la máquina de la credencial `clientId`; false si aún no existe (su primer claim la crea).
  confirmMachine(user: ConformanceUser, clientId: string): MaybePromise<boolean>;
  // lo que hace la pantalla de la app al retirar un consent (revokeClient).
  withdrawConsent(user: ConformanceUser, clientId: string): MaybePromise<void>;
  // estado y segmento de un run (para seguir al daemon de verdad).
  run(user: ConformanceUser, publicId: string): MaybePromise<{ status: string; segment: number | null } | null>;
  // una tool de la app que un token per-run no puede llamar; sin ella, ese caso se salta.
  deniedTool?: { name: string; arguments?: Record<string, unknown> };
  // false: la app no registra las tools de preguntas del kit (ask_user, get_answer); el caso mcp corre sin sus pasos.
  questionTools?: boolean;
}

/** un duckhunt-runner construido (`<dir>/dist/index.js`) y lo que debe hacer con el perfil de esta app. */
export interface ConformanceDaemon {
  dir: string;
  // claims: reclama un run y lo cierra por el cable (con el claude falso, failed); idle: no reclama (minFeatures).
  expect: 'claims' | 'idle';
  // cuánto esperar a cada paso (por defecto DAEMON_WAIT_MS).
  waitMs?: number;
}

export interface ConformanceOptions {
  // la app en proceso (se sirve en 127.0.0.1) o el origen de una que ya escucha. la app saca su origen de la
  // petición (en loopback no hay otro).
  app?: { fetch(req: Request): MaybePromise<Response> };
  baseUrl?: string;
  driver: ConformanceDriver;
  // lo que anuncia el daemon sintético: el perfil del host (sus minFeatures y lo que sus runs exigen).
  features: readonly string[];
  daemon?: ConformanceDaemon;
}

export interface ConformanceCase {
  name: string;
  ok: boolean;
  skipped?: string;
  error?: string;
}

export interface ConformanceReport {
  ok: boolean;
  cases: ConformanceCase[];
}

const LOOPBACK_HOST = '127.0.0.1';
const LOOPBACK_REDIRECT = 'http://127.0.0.1:43123/callback';
const DAEMON_WAIT_MS = 30_000;
const DAEMON_POLL_MS = 250;
const DAEMON_STOP_MS = 10_000;
const DAEMON_PLATFORM_ID = 'conformance';
const DAEMON_CONFIG_VERSION = 2;
const PKCE_BYTES = 32;
// model y effort (anunciados solo si --help los lista) y los que exige un run con prompt (PROMPT_REQUIRED_FLAGS del daemon).
export const FAKE_CLAUDE_HELP_FLAGS = ['--model', '--effort', '--permission-mode', '--strict-mcp-config', '--disallowedTools', '--setting-sources'] as const;
const FAKE_CLAUDE = `#!/bin/sh\ncase "$1" in --version) echo "2.1.0 (Claude Code)";; --help) printf '%s\\n' ${FAKE_CLAUDE_HELP_FLAGS.join(' ')};; *) echo "claude falso de la conformidad" >&2; exit 1;; esac\n`;
const LIMIT_KEYS: (keyof V0Limits)[] = ['announceMax', 'eventBatchMax', 'eventBodyMaxChars', 'eventToolMaxChars', 'resultMaxChars', 'errorMaxChars', 'stderrTailMaxChars', 'requestBytesMax'];
const RUN_ENDPOINTS = ['lease', 'events', 'result'];
const ENDPOINT_PATH_RE = /^\/(?!\/)[A-Za-z0-9/_.{}-]*$/;
const HTTP_STATUS = { ok: 200, created: 201, badRequest: 400, unauthorized: 401, notFound: 404 } as const;

type Json = Record<string, unknown>;
interface Daemon {
  clientId: string;
  bearer: string;
  refreshToken: string;
}
interface Claimed {
  run: { id: string; segment: number; mcpServers: { url: string; token: string }[] } | null;
  runner: { id: string };
  state?: string;
}

class Check extends Error {}
const check = (cond: unknown, what: string): void => {
  if (!cond) throw new Check(what);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** sirve una app fetch en 127.0.0.1 con un puerto libre. */
async function serve(app: NonNullable<ConformanceOptions['app']>): Promise<{ base: string; server: Server }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      try {
        const headers = Object.entries(req.headers).flatMap(([k, v]) => (typeof v === 'string' ? [[k, v] as [string, string]] : []));
        const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks);
        const out = await app.fetch(new Request(`http://${req.headers.host}${req.url}`, { method: req.method, headers, body }));
        res.writeHead(out.status, Object.fromEntries(out.headers));
        res.end(Buffer.from(await out.arrayBuffer()));
      } catch (err) {
        res.writeHead(500).end((err as Error).message);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, LOOPBACK_HOST, r));
  const { port } = server.address() as { port: number };
  return { base: `http://${LOOPBACK_HOST}:${port}`, server };
}

export async function runConformance(opts: ConformanceOptions): Promise<ConformanceReport> {
  if (!opts.app === !opts.baseUrl) throw new Error('runConformance: app o baseUrl, uno de los dos');
  const served = opts.app ? await serve(opts.app) : null;
  const base = (served?.base ?? opts.baseUrl!).replace(/\/+$/, '');
  const { driver, features } = opts;
  const questions = driver.questionTools !== false;
  const cases: ConformanceCase[] = [];

  const http = (url: string, init: RequestInit = {}) => fetch(url.startsWith('http') ? url : `${base}${url}`, { redirect: 'manual', ...init });
  const json = async (res: Response): Promise<Json> => (await res.json()) as Json;
  const errorCode = async (res: Response) => ((await json(res)).error as Json | undefined)?.code;

  // --- lo estándar: discovery, metadata, dcr, pkce, token ---
  let discovery: Json & { endpoints: Record<string, string>; limits: Json };
  let meta: Record<string, string>;
  try {
    discovery = (await json(await http(`/.well-known/${AGENT_RUNNER_WELL_KNOWN}`))) as typeof discovery;
    meta = (await json(await http(String(discovery.authorization_server_metadata ?? '')))) as typeof meta;
  } catch (err) {
    served?.server.close();
    return { ok: false, cases: [{ name: 'discovery', ok: false, error: `discovery o metadata ilegibles: ${(err as Error).message}` }] };
  }
  const runnerResource = `${base}${RUNNER_HOST_MOUNT}`;

  const register = (redirectUris: unknown) =>
    http(meta.registration_endpoint!, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'conformance', redirect_uris: redirectUris }) });

  // con clientId, un consent nuevo de un cliente ya registrado (su client_id es público).
  async function pair(user: ConformanceUser, resource = runnerResource, registered?: string): Promise<Daemon> {
    const reg = registered ? null : await register([LOOPBACK_REDIRECT]);
    check(!reg || reg.status === HTTP_STATUS.created, `dcr: ${reg?.status}`);
    const clientId = registered ?? String((await json(reg!)).client_id);
    const verifier = randomBytes(PKCE_BYTES).toString('base64url');
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: LOOPBACK_REDIRECT,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      state: randomBytes(8).toString('hex'),
      resource,
    });
    const back = new URL(await driver.approve(user, `${meta.authorization_endpoint}?${q}`));
    check(back.searchParams.get('state') === q.get('state'), 'el state no vuelve');
    const token = await http(meta.token_endpoint!, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: back.searchParams.get('code') ?? '', code_verifier: verifier, redirect_uri: LOOPBACK_REDIRECT, client_id: clientId, resource }).toString(),
    });
    check(token.status === HTTP_STATUS.ok, `token: ${token.status}`);
    const body = await json(token);
    return { clientId, bearer: String(body.access_token), refreshToken: String(body.refresh_token) };
  }

  // --- el cable como un daemon ---
  const wire = (path: string, bearer: string, body?: unknown, headers: Record<string, string> = {}) =>
    http(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${bearer}`, [RUNNER_PROTOCOL_HEADER]: RUNNER_PROTOCOL_V0, 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const announce = { runner: { version: '0.0.0-conformance', slots: 1, label: 'conformance' }, backend: { id: V0_BACKEND.claudeCode }, features, attestations: [], resources: [] };
  async function claim(d: Daemon): Promise<Claimed> {
    const res = await wire(discovery.endpoints.claim!, d.bearer, announce);
    check(res.status === HTTP_STATUS.ok, `claim: ${res.status}`);
    return (await json(res)) as unknown as Claimed;
  }
  const runPath = (endpoint: string, id: string) => v0RunPath(discovery.endpoints[endpoint]!, id);
  const close = (d: Daemon, c: Claimed) => wire(runPath('result', c.run!.id), d.bearer, { segment: c.run!.segment, status: 'canceled' });
  const unpair = (d: Daemon) => wire(discovery.endpoints.unpair!, d.bearer, {});
  async function confirmed(user: ConformanceUser): Promise<Daemon> {
    const d = await pair(user);
    await claim(d);
    check(await driver.confirmMachine(user, d.clientId), 'confirmMachine no encontró la máquina tras su claim');
    return d;
  }
  async function claimRun(d: Daemon, user: ConformanceUser, opts?: Parameters<ConformanceDriver['createRun']>[1]): Promise<Claimed> {
    const id = await driver.createRun(user, opts);
    const got = await claim(d);
    check(got.run?.id === id, `el claim no trajo el run ${id} (trajo ${got.run?.id ?? `nada, state ${got.state}`})`);
    return got;
  }

  // --- el mcp con un token ---
  const rpc = async (url: string, token: string, method: string, params: Json = {}) => {
    const res = await http(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const body = res.status === HTTP_STATUS.ok ? await json(res) : null;
    const result = body?.result as { isError?: boolean; content?: { text: string }[] } | undefined;
    return { status: res.status, error: body?.error, result, denied: res.status !== HTTP_STATUS.ok || body?.error !== undefined || result?.isError === true };
  };
  const mcpOf = (c: Claimed) => {
    const server = c.run?.mcpServers[0];
    check(server, 'el run no trae servidor mcp');
    return server!;
  };

  async function run(name: string, fn: () => Promise<void | string>): Promise<void> {
    try {
      const skipped = await fn();
      cases.push(typeof skipped === 'string' ? { name, ok: true, skipped } : { name, ok: true });
    } catch (err) {
      cases.push({ name, ok: false, error: err instanceof Check ? err.message : `${(err as Error).name}: ${(err as Error).message}` });
    }
  }

  try {
    await run('discovery', async () => {
      check(discovery.protocol === AGENT_RUNNER_PROTOCOL, 'protocol');
      check(Array.isArray(discovery.protocol_versions) && discovery.protocol_versions.includes(RUNNER_PROTOCOL_V0), 'protocol_versions sin 0');
      check(discovery.resource === runnerResource, `resource ${String(discovery.resource)} no es ${runnerResource}`);
      ['issuer', 'authorization_server_metadata', 'oob_redirect_uri'].forEach((k) => check(new URL(String(discovery[k])).origin === base, `${k} fuera del origen`));
      Object.entries(discovery.endpoints).forEach(([n, p]) => check(ENDPOINT_PATH_RE.test(p) && (!RUN_ENDPOINTS.includes(n) || p.includes('{id}')), `endpoint ${n}`));
      LIMIT_KEYS.forEach((k) => check(Number.isSafeInteger(discovery.limits[k]) && (discovery.limits[k] as number) > 0, `limits.${k}`));
      check([meta.authorization_endpoint, meta.token_endpoint, meta.registration_endpoint].every((u) => u && new URL(u).origin === base), 'metadata fuera del origen');
    });

    await run('dcr: redirect javascript: es 400', async () => {
      check((await register(['javascript:alert(1)'])).status === HTTP_STATUS.badRequest, 'javascript: aceptado');
    });

    await run('puerta: cabecera de versión y bearer', async () => {
      const d = await pair('a');
      try {
        const noHeader = await wire(discovery.endpoints.claim!, d.bearer, announce, { [RUNNER_PROTOCOL_HEADER]: '' });
        check(noHeader.status === HTTP_STATUS.badRequest && (await errorCode(noHeader)) !== undefined, `sin cabecera: ${noHeader.status}`);
        const noBearer = await wire(discovery.endpoints.claim!, '', announce);
        check(noBearer.status === HTTP_STATUS.unauthorized && (await errorCode(noBearer)) !== undefined, `sin bearer: ${noBearer.status}`);
        const ok = await wire(discovery.endpoints.claim!, d.bearer, announce);
        check(ok.headers.get(RUNNER_PROTOCOL_HEADER) === RUNNER_PROTOCOL_V0, 'la respuesta no lleva la cabecera de versión');
      } finally {
        await unpair(d);
      }
    });

    await run('pending: una máquina sin confirmar no reclama (paused)', async () => {
      const d = await pair('a');
      try {
        const id = await driver.createRun('a');
        const first = await claim(d);
        check(first.run === null && first.state === 'paused', `pending: run ${first.run?.id ?? null}, state ${first.state}`);
        check(await driver.confirmMachine('a', d.clientId), 'confirmMachine');
        const got = await claim(d);
        check(got.run?.id === id, 'confirmada, no reclamó su run');
        await close(d, got);
      } finally {
        await unpair(d);
      }
    });

    await run('aislamiento: otro usuario no reclama, ni late, ni informa, ni lee el feed de un run ajeno', async () => {
      const [a, b] = [await confirmed('a'), await confirmed('b')];
      try {
        const id = await driver.createRun('a');
        check((await claim(b)).run === null, 'b reclamó un run de a');
        const got = await claim(a);
        check(got.run?.id === id, 'a no reclamó su run');
        const seg = got.run!.segment;
        for (const [endpoint, body] of [
          ['lease', { segment: seg }],
          ['events', { segment: seg, events: [{ seq: 1, kind: 'text', body: 'ajeno' }] }],
          ['result', { segment: seg, status: 'done' }],
        ] as const) {
          const res = await wire(runPath(endpoint, id), b.bearer, body);
          check(res.status === HTTP_STATUS.notFound, `${endpoint} de b sobre un run de a: ${res.status}`);
        }
        await close(a, got);
      } finally {
        await Promise.all([unpair(a), unpair(b)]);
      }
    });

    await run('cable: events idempotentes por seq y result duplicado', async () => {
      const d = await confirmed('a');
      try {
        const got = await claimRun(d, 'a');
        const events = [1, 2].map((seq) => ({ seq, kind: 'text', body: `e${seq}` }));
        const send = async () => json(await wire(runPath('events', got.run!.id), d.bearer, { segment: got.run!.segment, events }));
        const first = await send();
        const again = await send();
        check(first.accepted === 2 && again.accepted === 0 && again.lastSeq === 2, `events: ${JSON.stringify([first, again])}`);
        const lease = await json(await wire(runPath('lease', got.run!.id), d.bearer, { segment: got.run!.segment }));
        check(lease.cancel === false, `lease: ${JSON.stringify(lease)}`);
        await close(d, got);
        const dup = await json(await close(d, got));
        check(dup.duplicate === true, `result repetido sin duplicate: ${JSON.stringify(dup)}`);
      } finally {
        await unpair(d);
      }
    });

    await run('mcp: token per-run, uno sin run, uno ajeno y uno de otra audiencia', async () => {
      const [a, b] = [await confirmed('a'), await confirmed('b')];
      try {
        const got = await claimRun(a, 'a');
        const { url, token } = mcpOf(got);
        check(new URL(url).origin === base, 'el mcp del run fuera del origen');
        check((await rpc(url, token, 'tools/list')).status === HTTP_STATUS.ok, 'el token per-run no lista');
        const asked = questions ? await rpc(url, token, 'tools/call', { name: RUNNER_HOST_TOOL.ask, arguments: { kind: 'yes_no', text: '¿conformidad?' } }) : null;
        check(!asked?.denied, `ask_user con su token: ${JSON.stringify(asked?.result ?? asked?.error ?? asked?.status)}`);
        const questionId = (JSON.parse(asked?.result?.content?.[0]?.text ?? '{}') as Json).questionId;
        check((await rpc(url, a.bearer, 'tools/list')).status === HTTP_STATUS.unauthorized, 'el bearer del daemon entra al mcp');
        // un cliente de la persona (sin run), si la app deja pedir la audiencia del mcp.
        const person = questions ? await pair('a', new URL(url).href).catch(() => null) : null;
        if (person) {
          check((await rpc(url, person.bearer, 'tools/call', { name: RUNNER_HOST_TOOL.ask, arguments: { kind: 'yes_no', text: '¿sin run?' } })).denied, 'un token sin run pregunta');
          await driver.withdrawConsent('a', person.clientId);
        }
        const other = await claimRun(b, 'b');
        if (questions) {
          const foreign = await rpc(mcpOf(other).url, mcpOf(other).token, 'tools/call', { name: RUNNER_HOST_TOOL.answer, arguments: { questionId } });
          check(foreign.denied, 'el token de b lee una pregunta de a');
        }
        await Promise.all([close(a, got), close(b, other)]);
        check((await rpc(url, token, 'tools/list')).status === HTTP_STATUS.unauthorized, 'el token per-run sigue vivo tras su result');
      } finally {
        await Promise.all([unpair(a), unpair(b)]);
      }
    });

    await run('mcp: una tool fuera del scope del run se deniega', async () => {
      if (!driver.deniedTool) return 'sin deniedTool en el driver';
      const d = await confirmed('a');
      try {
        const got = await claimRun(d, 'a');
        const { url, token } = mcpOf(got);
        check((await rpc(url, token, 'tools/call', { name: driver.deniedTool.name, arguments: driver.deniedTool.arguments ?? {} })).denied, `${driver.deniedTool.name} permitida`);
        await close(d, got);
      } finally {
        await unpair(d);
      }
    });

    await run('adjuntos: solo la máquina del run baja el suyo', async () => {
      if (!features.includes(V0_FEATURE.attachments) || !discovery.endpoints.attachment) return 'el perfil no sirve adjuntos';
      const [a1, a2, b] = [await confirmed('a'), await confirmed('a'), await confirmed('b')];
      try {
        const got = await claimRun(a1, 'a', { requires: [V0_FEATURE.attachments], attachment: true });
        const path = v0RunPath(V0_OPTIONAL_ENDPOINT.attachment, got.run!.id).replace('{n}', '1');
        check((await wire(path, a1.bearer)).status === HTTP_STATUS.ok, 'la máquina del run no baja su adjunto');
        for (const [who, d] of [['otra máquina suya', a2], ['otro usuario', b]] as const) check((await wire(path, d.bearer)).status === HTTP_STATUS.notFound, `${who} baja el adjunto`);
        await close(a1, got);
        check((await wire(path, a1.bearer)).status === HTTP_STATUS.notFound, 'baja el adjunto de un segmento cerrado');
      } finally {
        await Promise.all([unpair(a1), unpair(a2), unpair(b)]);
      }
    });

    await run('consent repetido: un cliente ya vinculado vuelve a pending y su cadena vieja cae', async () => {
      const d = await confirmed('a');
      let again: Daemon | null = null;
      try {
        again = await pair('a', runnerResource, d.clientId);
        check((await wire(discovery.endpoints.claim!, d.bearer, announce)).status === HTTP_STATUS.unauthorized, 'la cadena vieja sigue reclamando');
        const id = await driver.createRun('a');
        const first = await claim(again);
        check(first.run === null && first.state === 'paused', `hereda el «es mi ordenador»: run ${first.run?.id ?? null}, state ${first.state}`);
        check(await driver.confirmMachine('a', again.clientId), 'confirmMachine');
        const got = await claim(again);
        check(got.run?.id === id, 'confirmada otra vez, no reclamó su run');
        await close(again, got);
      } finally {
        await unpair(again ?? d);
      }
    });

    await run('consent retirado: ni el daemon ni el token per-run vuelven a entrar', async () => {
      const d = await confirmed('a');
      const got = await claimRun(d, 'a');
      const { url, token } = mcpOf(got);
      await driver.withdrawConsent('a', d.clientId);
      check((await wire(discovery.endpoints.claim!, d.bearer, announce)).status === HTTP_STATUS.unauthorized, 'el daemon reclama tras retirar el consent');
      check((await rpc(url, token, 'tools/list')).status === HTTP_STATUS.unauthorized, 'el token per-run llama tras retirar el consent');
    });

    if (opts.daemon) await run(`daemon de verdad (${opts.daemon.expect})`, () => realDaemon(opts.daemon!));
  } finally {
    served?.server.close();
  }
  return { ok: cases.every((c) => c.ok), cases };

  // el duckhunt-runner construido, con la credencial de un baile de verdad y un entorno aislado (ver cabecera).
  async function realDaemon(daemon: ConformanceDaemon): Promise<void> {
    const waitMs = daemon.waitMs ?? DAEMON_WAIT_MS;
    const d = await pair('a');
    const root = mkdtempSync(join(tmpdir(), 'rh-conformance-'));
    let child: ChildProcess | null = null;
    try {
      const dirs = Object.fromEntries(['home', 'config', 'state', 'runtime', 'cache', 'data', 'runner', 'bin', 'tmp'].map((k) => [k, join(root, k)]));
      Object.values(dirs).forEach((dir) => mkdirSync(dir, { mode: 0o700 }));
      writeFileSync(join(dirs.bin!, 'claude'), FAKE_CLAUDE);
      chmodSync(join(dirs.bin!, 'claude'), 0o755);
      const config = join(root, 'duckhunt-runner.json');
      const platform = { protocol: 'agent-runner/0', credential: { baseUrl: base, clientId: d.clientId, refreshToken: d.refreshToken } };
      writeFileSync(config, JSON.stringify({ version: DAEMON_CONFIG_VERSION, label: 'conformance', platforms: { [DAEMON_PLATFORM_ID]: platform } }), { mode: 0o600 });
      const env = {
        HOME: dirs.home!,
        XDG_CONFIG_HOME: dirs.config!,
        XDG_STATE_HOME: dirs.state!,
        XDG_RUNTIME_DIR: dirs.runtime!,
        XDG_CACHE_HOME: dirs.cache!,
        XDG_DATA_HOME: dirs.data!,
        TMPDIR: dirs.tmp!,
        DUCKHUNT_RUNNER_CONFIG: config,
        DUCKHUNT_RUNNER_HOME: dirs.runner!,
        PATH: dirs.bin!,
      };
      const id = await driver.createRun('a');
      const log: string[] = [];
      child = spawn(process.execPath, [join(daemon.dir, 'dist', 'index.js'), 'start'], { cwd: dirs.home, env, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout?.on('data', (b: Buffer) => log.push(b.toString()));
      child.stderr?.on('data', (b: Buffer) => log.push(b.toString()));
      const until = async (what: string, ok: () => MaybePromise<boolean>) => {
        const deadline = Date.now() + waitMs;
        while (!(await ok())) {
          check(child!.exitCode === null, `el daemon salió (${child!.exitCode}) esperando ${what}: ${log.join('').slice(-500)}`);
          check(Date.now() < deadline, `${what} tras ${waitMs} ms: ${log.join('').slice(-500)}`);
          await wait(DAEMON_POLL_MS);
        }
      };
      await until('su primer claim (la máquina)', () => driver.confirmMachine('a', d.clientId));
      if (daemon.expect === 'claims') {
        await until('el run reclamado y cerrado por el cable', async () => {
          const r = await driver.run('a', id);
          // reclamado y cerrado por su result (failed con el claude falso, o re-encolado por la app).
          return r !== null && (r.segment ?? 0) >= 1 && r.status !== 'running';
        });
      } else {
        await wait(waitMs);
        const r = await driver.run('a', id);
        check(r?.status === 'queued' && r.segment === null, `idle: el run quedó ${JSON.stringify(r)}`);
      }
    } finally {
      await stop(child);
      await driver.withdrawConsent('a', d.clientId);
      rmSync(root, { recursive: true, force: true });
    }
  }
}

// para el daemon por su pid exacto: SIGTERM, y SIGKILL si no sale a tiempo.
async function stop(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.pid === undefined) return;
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), DAEMON_STOP_MS);
  await exited;
  clearTimeout(timer);
}
