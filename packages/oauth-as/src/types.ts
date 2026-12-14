// tipos públicos de @platform/oauth-as.
import type { Context, Env, Hono } from 'hono';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type { RedirectPolicy } from './redirects.js';
import type { OAuthTables } from './tables.js';

type MaybePromise<T> = T | Promise<T>;

/** quién recibe un token: usuario, cliente, scope y lo que la app decidió en el consent (grant_json). */
export interface TokenSubject<G> {
  userId: number;
  clientId: string;
  scope?: string;
  grant: G;
}

export interface RunTokenOptions {
  runId: number;
  segment: number;
  // nombre de la audiencia (clave de `audiences`), p. ej. 'mcp'.
  audience: string;
  ttlMs: number;
}

export interface IssuedToken {
  token: string;
  expiresAt: number;
}

export interface ValidatedToken<G> {
  userId: number;
  clientId: string;
  scope: string;
  grant: G;
  audience: string;
  // token per-run (issueRunToken); null = de la cadena de un cliente.
  runId: number | null;
  segment: number | null;
  expiresAt: number;
}

/** un consent aprobado: la cadena nueva de (usuario, cliente) en `audience` que abrirá su code. */
export interface ApprovedConsent {
  userId: number;
  clientId: string;
  audience: string;
}

/** las credenciales que leen y emiten los demás paquetes (runner-host, mcp-server). */
export interface TokenIssuer<G> {
  // null si no existe, caducó o es de otra audiencia.
  validate(raw: string, audience: string): ValidatedToken<G> | null;
  issueRunToken(subject: TokenSubject<G>, opts: RunTokenOptions): IssuedToken;
  // revoca los tokens de un run; devuelve cuántos.
  revokeRun(runId: number): number;
  // borra todo lo de un usuario en un cliente (codes, refresh, access y per-run); devuelve cuántas filas.
  revokeClient(userId: number, clientId: string): number;
  // cada consent aprobado, antes de emitir su code: lo emitido antes a ese usuario en ese cliente se puede revocar sin
  // tocar la cadena nueva. un listener que lanza deja el consent sin code (500). devuelve la baja.
  onConsent(listener: (consent: ApprovedConsent) => void): () => void;
}

/** cuenta con sesión del host en este navegador; `label` la nombra en la pantalla (email, nombre). */
export interface ConsentUser {
  id: number;
  label?: string;
}

/** lo que la pantalla de consent pinta para decidir. `csrf` solo con sesión: va en la decisión. */
export interface ConsentDetail {
  request: string;
  client: { id: string; name: string | null; registeredAt: number };
  redirect: { origin: string; oob: boolean };
  audience: string;
  scopes: string[];
  user: ConsentUser | null;
  csrf: string | null;
}

/** lo que el host renderiza: el consent pendiente o la página out-of-band con el code del daemon. */
export type ConsentPageView =
  | { kind: 'consent'; detail: ConsentDetail }
  | { kind: 'code'; code: string | null; error: string | null; connected: boolean };

export interface GrantRequest {
  user: ConsentUser;
  clientId: string;
  audience: string;
  scope: string;
  // elección extra de la pantalla (`choice` del body json), opaca para el paquete.
  choice: unknown;
}

/** lo que concede una aprobación (y su scope si lo estrecha) o por qué se rechaza (403, sin consumir). */
export type GrantDecision<G> = { grant: G; scope?: string } | { error: string };

export interface ConsentOptions<G, E extends Env> {
  user(c: Context<E>): MaybePromise<ConsentUser | null>;
  page(c: Context<E>, view: ConsentPageView): MaybePromise<Response>;
  grant(c: Context<E>, request: GrantRequest): MaybePromise<GrantDecision<G>>;
}

export interface RegistrationOptions {
  perIpPerHour: number;
  redirects: RedirectPolicy;
}

export interface ScopeOptions {
  supported: readonly string[];
  // el que se concede cuando el cliente no pide ninguno (el daemon nunca pide).
  default: string;
}

export interface OAuthAsOptions<G, E extends Env, S extends Record<string, unknown>> {
  getDb: () => BetterSQLite3Database<S>;
  tables: OAuthTables;
  // origen público (scheme + host [+ path]) sin barra final.
  baseUrl(c: Context<E>): string;
  // nombre → path del recurso, p. ej. { runner: '/api/runner', mcp: '/mcp' }.
  audiences: Record<string, string>;
  // las que se pueden pedir en /authorize; la primera es la de por defecto sin `resource`. el resto solo
  // se acuñan con issueRunToken.
  authorizeAudiences: readonly string[];
  registration: RegistrationOptions;
  // ip del cliente para los topes (dcr y authorize); por defecto x-real-ip, que nginx-proxy sobrescribe
  // con $remote_addr. un host sin un proxy delante que la sobrescriba DEBE pasarla (si no, el cliente
  // elige su propio tope).
  clientIp?(c: Context<E>): string;
  consent: ConsentOptions<G, E>;
  scopes?: ScopeOptions;
}

export interface SweepResult {
  codes: number;
  accessTokens: number;
  refreshTokens: number;
  clients: number;
  consents: number;
  rateLimitKeys: number;
}

export interface OAuthAs<G, E extends Env> {
  router: Hono<E>;
  wellKnown: Hono<E>;
  tokens: TokenIssuer<G>;
  sweep(): SweepResult;
}
