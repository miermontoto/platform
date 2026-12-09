// políticas de redirect_uri. sin dependencias de node: la pantalla de consent del host también las usa
// (safeRedirectTarget) antes de navegar, así que un destino fuera de la política nunca se visita.
// - 'runner': la página out-of-band exacta del propio origen + http loopback en /callback (el daemon).
// - 'https': cualquier https + http loopback (clientes mcp genéricos).
// todo lo demás (javascript:, data:, http no loopback, fragmentos, credenciales) se rechaza en el registro,
// el authorize y la decisión.
import { OAUTH_PATH } from './constants.js';

export const REDIRECT_POLICY = { runner: 'runner', https: 'https' } as const;
export type RedirectPolicy = (typeof REDIRECT_POLICY)[keyof typeof REDIRECT_POLICY];

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);
const RUNNER_CALLBACK_PATH = '/callback';
const PROTOCOL = { http: 'http:', https: 'https:' } as const;

const parse = (uri: string): URL | null => {
  try {
    return new URL(uri);
  } catch {
    return null;
  }
};

const isLoopback = (u: URL): boolean => u.protocol === PROTOCOL.http && LOOPBACK_HOSTS.has(u.hostname);

/** redirect out-of-band del daemon en este origen. */
export const oobRedirectUri = (base: string): string => `${base}${OAUTH_PATH.oob}`;

/** si una redirect_uri cabe en la política (base = origen público del servidor, sin barra final). */
export function isAllowedRedirectUri(uri: string, policy: RedirectPolicy, base: string): boolean {
  const u = parse(uri);
  if (!u || uri.includes('#') || u.username || u.password) return false;
  if (policy === REDIRECT_POLICY.runner) {
    return uri === oobRedirectUri(base) || (isLoopback(u) && u.pathname === RUNNER_CALLBACK_PATH && !u.search);
  }
  return u.protocol === PROTOCOL.https || isLoopback(u);
}

/** exacta contra una registrada; en loopback el puerto es libre (rfc 8252 §7.3). */
export function matchesRegisteredUri(candidate: string, registered: readonly string[]): boolean {
  if (registered.includes(candidate)) return true;
  const c = parse(candidate);
  return (
    c !== null &&
    isLoopback(c) &&
    registered.some((uri) => {
      const r = parse(uri);
      return r !== null && isLoopback(r) && r.hostname === c.hostname && r.pathname === c.pathname && r.search === c.search;
    })
  );
}

/** destino al que puede navegar la pantalla de consent tras decidir (null = no navegar). */
export function safeRedirectTarget(redirectTo: string, policy: RedirectPolicy, base: string): string | null {
  const u = parse(redirectTo);
  if (!u) return null;
  const bare = `${u.origin}${u.pathname}`;
  return isAllowedRedirectUri(policy === REDIRECT_POLICY.runner ? bare : redirectTo, policy, base) ? u.toString() : null;
}
