// servidor de autorización oauth 2.1 de una app (rfc 6749 + 7591 + 7636 + 8414 + 8707 + 9728) para sus
// clientes públicos: el daemon del runner y, si la app quiere, clientes mcp. flujo: dcr → authorize con
// el consent del host → token (pkce s256 + resource) → refresh con rotación. la superficie es la de
// duckhunt (dcr abierto con tope por ip, resource por audiencia, página out-of-band, consent ligado a la
// sesión) y los algoritmos los de mier id (claim condicional, revocación de la cadena). de la app solo
// entran hooks: quién tiene sesión, cómo se pinta la pantalla y qué concede una aprobación (grant_json).
// - nunca se redirige a una redirect_uri sin validar: los errores del authorize son json.
// - la audiencia de un token sale del consent (code) y viaja por su cadena; /token no la cambia.
// - la decisión exige sesión, csrf ligado a (consent, usuario), sec-fetch-site same-origin si llega, y
//   json o form; con form responde 303 (pantalla sin js), con json { redirectTo }. una aprobada avisa a
//   tokens.onConsent antes de emitir su code (runner-host desvincula ahí la máquina de ese cliente).
// - va en la raíz, fuera del tope de /api de core-api: register, token y la decisión ponen el suyo
//   (OAUTH_BODY_MAX_BYTES), tras el tope por ip de su ruta.
import { Hono, type Context, type Env, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import {
  AUTHORIZE_PER_IP_PER_HOUR,
  AUTH_METHOD_NONE,
  CONTENT_TYPE,
  DCR_LIMITS,
  DECISION,
  GRANT_TYPE,
  HTTP,
  NO_STORE,
  OAUTH_BODY_MAX_BYTES,
  OAUTH_ERROR,
  OAUTH_PATH,
  OOB_LIMITS,
  PKCE_CHALLENGE_RE,
  PKCE_METHOD,
  PKCE_VERIFIER_RE,
  RESPONSE_TYPE_CODE,
  SEC_FETCH_SITE,
  TOKEN_PER_IP_PER_HOUR,
  TOKEN_TYPE,
  WELL_KNOWN_PATH,
} from './constants.js';
import { PendingConsents } from './consent.js';
import { WindowLimiter, rateLimitKey } from './rate-limit.js';
import { REDIRECT_POLICY, isAllowedRedirectUri, matchesRegisteredUri, oobRedirectUri, type RedirectPolicy } from './redirects.js';
import { OAuthStore, fail, type Exchange, type Failure, type RegisteredClient, type TokenPair } from './store.js';
import type { ConsentDetail, OAuthAs, OAuthAsOptions, ScopeOptions } from './types.js';

const TRAILING_SLASHES = /\/+$/;
const AUDIENCE_PATH_RE = /^\/[^\s?#]*[^\s?#/]$/;
const OOB_CODE_RE = new RegExp(`^[A-Za-z0-9_-]{1,${OOB_LIMITS.codeChars}}$`);
const OOB_ERROR_RE = new RegExp(`^[a-z_]{1,${OOB_LIMITS.errorChars}}$`);
const CONNECTED_FLAG = '1';
const LOCAL_IP_KEY = 'local';
const MS_PER_S = 1000;
const NO_SCOPES: ScopeOptions = { supported: [], default: '' };
const HEADER = { cacheControl: 'Cache-Control', retryAfter: 'Retry-After', realIp: 'x-real-ip' } as const;
const BEARER_METHOD_HEADER = 'header';

type Parsed<T> = { ok: true; value: T } | Failure;

interface AuthorizeRequest {
  client: RegisteredClient;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  audience: string;
  scope: string;
}

interface DecisionBody {
  form: boolean;
  request: string;
  action: string;
  csrf: string;
  choice: unknown;
}

const oauthError = (error: string, description?: string) => (description ? { error, error_description: description } : { error });
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string');

const withParams = (uri: string, params: Record<string, string | null>): string => {
  const url = new URL(uri);
  Object.entries(params).forEach(([k, v]) => v !== null && url.searchParams.set(k, v));
  return url.toString();
};

// siempre access + refresh + expires_in, también al refrescar: el daemon deja de funcionar sin ellos.
const tokenBody = (p: TokenPair) => ({
  access_token: p.accessToken,
  token_type: TOKEN_TYPE,
  expires_in: p.expiresInS,
  refresh_token: p.refreshToken,
  ...(p.scope ? { scope: p.scope } : {}),
});

// dedupe + orden; sin pedir nada, el de por defecto. null = algo fuera de los soportados.
function normalizeScope(raw: string | null, scopes: ScopeOptions): string | null {
  const items = [...new Set((raw ?? '').split(/\s+/).filter(Boolean))].sort();
  if (!items.length) return scopes.default;
  return items.every((s) => scopes.supported.includes(s)) ? items.join(' ') : null;
}

// rfc 7591, solo clientes públicos con redirect_uris dentro de la política.
function readClientMetadata(body: unknown, policy: RedirectPolicy, base: string): Parsed<{ name: string | null; redirectUris: string[]; grantTypes: string[] }> {
  if (!body || typeof body !== 'object') return fail(OAUTH_ERROR.invalidClientMetadata, 'body json requerido');
  const meta = body as Record<string, unknown>;
  const uris = meta.redirect_uris;
  const grantTypes = meta.grant_types ?? Object.values(GRANT_TYPE);
  const supportedGrants: readonly unknown[] = Object.values(GRANT_TYPE);
  if (!isStringArray(uris) || !uris.length || uris.length > DCR_LIMITS.redirectUris || uris.some((u) => u.length > DCR_LIMITS.uriChars)) {
    return fail(OAUTH_ERROR.invalidRedirectUri, 'redirect_uris requerido');
  }
  if (!uris.every((u) => isAllowedRedirectUri(u, policy, base))) {
    return fail(OAUTH_ERROR.invalidRedirectUri, `redirect_uri fuera de la política ${policy}`);
  }
  if (meta.client_name !== undefined && (typeof meta.client_name !== 'string' || meta.client_name.length > DCR_LIMITS.nameChars)) {
    return fail(OAUTH_ERROR.invalidClientMetadata, 'client_name inválido');
  }
  if ((meta.token_endpoint_auth_method ?? AUTH_METHOD_NONE) !== AUTH_METHOD_NONE) {
    return fail(OAUTH_ERROR.invalidClientMetadata, 'solo clientes públicos (token_endpoint_auth_method=none)');
  }
  if (!isStringArray(grantTypes) || !grantTypes.length || !grantTypes.every((g) => supportedGrants.includes(g))) {
    return fail(OAUTH_ERROR.invalidClientMetadata, 'grant_types no soportados');
  }
  const responseTypes = meta.response_types ?? [RESPONSE_TYPE_CODE];
  if (!isStringArray(responseTypes) || !responseTypes.every((r) => r === RESPONSE_TYPE_CODE)) {
    return fail(OAUTH_ERROR.invalidClientMetadata, 'solo response_types=code');
  }
  return { ok: true, value: { name: (meta.client_name as string | undefined) ?? null, redirectUris: uris, grantTypes: [...new Set(grantTypes)] } };
}

async function readDecision(c: Context): Promise<DecisionBody | null> {
  const type = c.req.header('content-type') ?? '';
  if (type.startsWith(CONTENT_TYPE.json)) {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    return { form: false, request: str(body?.request), action: str(body?.action), csrf: str(body?.csrf), choice: body?.choice };
  }
  if (type.startsWith(CONTENT_TYPE.form)) {
    const body = await c.req.parseBody();
    return { form: true, request: str(body.request), action: str(body.action), csrf: str(body.csrf), choice: undefined };
  }
  return null;
}

// ip real tras nginx-proxy, que sobrescribe x-real-ip con $remote_addr. x-forwarded-for no: su primer
// salto lo pone el cliente y cambiarlo daría un tope nuevo por petición.
const proxiedIp = <X extends Env>(c: Context<X>): string => c.req.header(HEADER.realIp) || LOCAL_IP_KEY;

function assertConfig<G, E extends Env, S extends Record<string, unknown>>(opts: OAuthAsOptions<G, E, S>, scopes: ScopeOptions): void {
  const paths = Object.values(opts.audiences);
  if (!paths.length || !paths.every((p) => AUDIENCE_PATH_RE.test(p))) throw new Error('oauth-as: audiences con paths absolutos sin barra final');
  if (!opts.authorizeAudiences.length || !opts.authorizeAudiences.every((a) => Object.hasOwn(opts.audiences, a))) {
    throw new Error('oauth-as: authorizeAudiences debe nombrar audiencias configuradas');
  }
  if (!Number.isInteger(opts.registration.perIpPerHour) || opts.registration.perIpPerHour < 1) throw new Error('oauth-as: perIpPerHour entero positivo');
  if (!Object.values(REDIRECT_POLICY).includes(opts.registration.redirects)) throw new Error('oauth-as: política de redirects desconocida');
  if (normalizeScope(scopes.default, scopes) !== scopes.default) throw new Error('oauth-as: el scope por defecto va normalizado (orden, sin repetir) y entre los soportados');
}

export function createOAuthAs<G, E extends Env = Env, S extends Record<string, unknown> = Record<string, unknown>>(
  opts: OAuthAsOptions<G, E, S>,
): OAuthAs<G, E> {
  const scopes = opts.scopes ?? NO_SCOPES;
  assertConfig(opts, scopes);
  const { audiences, authorizeAudiences, consent } = opts;
  const policy = opts.registration.redirects;
  const allAudiences = Object.keys(audiences);
  const store = new OAuthStore<G, S>(opts.getDb, opts.tables, new Set(allAudiences));
  const consents = new PendingConsents();
  const registerLimiter = new WindowLimiter(opts.registration.perIpPerHour);
  // el authorize crea consents sin sesión: su propio tope por ip, aparte del de dcr.
  const authorizeLimiter = new WindowLimiter(AUTHORIZE_PER_IP_PER_HOUR);
  const tokenLimiter = new WindowLimiter(TOKEN_PER_IP_PER_HOUR);
  const limiters = [registerLimiter, authorizeLimiter, tokenLimiter];
  const clientIp = opts.clientIp ?? proxiedIp;
  const baseOf = (c: Context<E>): string => opts.baseUrl(c).replace(TRAILING_SLASHES, '');
  // ninguna respuesta del servidor se cachea, tampoco un 429 o un 413.
  const noStore: MiddlewareHandler<E> = async (c, next) => {
    c.header(HEADER.cacheControl, NO_STORE);
    await next();
  };
  // gasta un intento del tope de la ip (su /64 si es ipv6) antes de leer nada; agotado, el 429 con retry-after.
  const throttle =
    (limiter: WindowLimiter, what: string): MiddlewareHandler<E> =>
    async (c, next) => {
      const waitMs = limiter.take(rateLimitKey(clientIp(c)));
      if (waitMs <= 0) return next();
      c.header(HEADER.retryAfter, String(Math.ceil(waitMs / MS_PER_S)));
      return c.json(oauthError(OAUTH_ERROR.temporarilyUnavailable, `demasiados ${what}; reintenta más tarde`), HTTP.tooMany);
    };
  const capped = bodyLimit({
    maxSize: OAUTH_BODY_MAX_BYTES,
    onError: (c) => c.json(oauthError(OAUTH_ERROR.invalidRequest, `cuerpo de más de ${OAUTH_BODY_MAX_BYTES} bytes`), HTTP.payloadTooLarge),
  });

  // audiencia (entre `names`) cuyo recurso canónico es `resource`; null si ninguna.
  const audienceOf = (base: string, resource: string, names: readonly string[]): string | null =>
    names.find((name) => `${base}${audiences[name]}` === resource.replace(TRAILING_SLASHES, '')) ?? null;

  // validación del authorize: la del GET, la del detalle y la de la decisión (sobre la query guardada).
  function parseAuthorize(c: Context<E>, query: string): Parsed<AuthorizeRequest> {
    const q = new URLSearchParams(query);
    const base = baseOf(c);
    const client = store.getClient(q.get('client_id') ?? '');
    if (!client) return fail(OAUTH_ERROR.invalidClient, 'client_id no registrado');
    const redirectUri = q.get('redirect_uri') ?? '';
    // también aquí: un cliente registrado antes de la política no vuelve a otro scheme.
    if (!isAllowedRedirectUri(redirectUri, policy, base)) return fail(OAUTH_ERROR.invalidRequest, 'redirect_uri fuera de la política');
    if (!matchesRegisteredUri(redirectUri, client.redirectUris)) return fail(OAUTH_ERROR.invalidRequest, 'redirect_uri no registrada');
    if (q.get('response_type') !== RESPONSE_TYPE_CODE) return fail(OAUTH_ERROR.unsupportedResponseType, 'solo response_type=code');
    const codeChallenge = q.get('code_challenge') ?? '';
    if (q.get('code_challenge_method') !== PKCE_METHOD || !PKCE_CHALLENGE_RE.test(codeChallenge)) {
      return fail(OAUTH_ERROR.invalidRequest, 'pkce S256 requerido');
    }
    const resources = q.getAll('resource');
    const audience = resources.length === 0 ? authorizeAudiences[0]! : resources.length === 1 ? audienceOf(base, resources[0]!, authorizeAudiences) : null;
    if (!audience) return fail(OAUTH_ERROR.invalidTarget, 'resource no admitido en este servidor');
    const scope = normalizeScope(q.get('scope'), scopes);
    if (scope === null) return fail(OAUTH_ERROR.invalidScope, 'scope no soportado');
    return { ok: true, value: { client, redirectUri, state: q.get('state'), codeChallenge, audience, scope } };
  }

  async function detailOf(c: Context<E>, id: string, req: AuthorizeRequest): Promise<ConsentDetail> {
    const user = await consent.user(c);
    return {
      request: id,
      client: { id: req.client.clientId, name: req.client.name, registeredAt: req.client.createdAt },
      redirect: { origin: new URL(req.redirectUri).origin, oob: req.redirectUri === oobRedirectUri(baseOf(c)) },
      audience: req.audience,
      scopes: req.scope.split(' ').filter(Boolean),
      user,
      csrf: user ? consents.csrf(id, user.id) : null,
    };
  }

  function exchangeCode(c: Context<E>, get: (key: string) => string): Exchange {
    const [code, verifier, redirectUri, clientId, resource] = [get('code'), get('code_verifier'), get('redirect_uri'), get('client_id'), get('resource')];
    if (!code || !redirectUri || !clientId || !PKCE_VERIFIER_RE.test(verifier)) {
      return fail(OAUTH_ERROR.invalidRequest, 'code, code_verifier, redirect_uri y client_id requeridos');
    }
    const audience = resource ? audienceOf(baseOf(c), resource, allAudiences) : undefined;
    if (audience === null) return fail(OAUTH_ERROR.invalidTarget, 'resource no admitido en este servidor');
    return store.redeemCode(code, { clientId, redirectUri, verifier, audience });
  }

  function exchangeRefresh(c: Context<E>, get: (key: string) => string): Exchange {
    const [raw, clientId, resource] = [get('refresh_token'), get('client_id'), get('resource')];
    if (!raw || !clientId) return fail(OAUTH_ERROR.invalidRequest, 'refresh_token y client_id requeridos');
    const audience = resource ? audienceOf(baseOf(c), resource, allAudiences) : undefined;
    if (audience === null) return fail(OAUTH_ERROR.invalidTarget, 'resource no admitido en este servidor');
    return store.refresh(raw, clientId, audience);
  }

  const router = new Hono<E>();

  router.use(OAUTH_PATH.register, noStore, throttle(registerLimiter, 'registros'), capped);
  router.post(OAUTH_PATH.register, async (c) => {
    const meta = readClientMetadata(await c.req.json().catch(() => null), policy, baseOf(c));
    if (!meta.ok) return c.json(oauthError(meta.error, meta.description), HTTP.badRequest);
    const client = store.registerClient(meta.value);
    return c.json(
      {
        client_id: client.clientId,
        client_id_issued_at: Math.floor(client.createdAt / MS_PER_S),
        ...(client.name ? { client_name: client.name } : {}),
        redirect_uris: client.redirectUris,
        grant_types: client.grantTypes,
        response_types: [RESPONSE_TYPE_CODE],
        token_endpoint_auth_method: AUTH_METHOD_NONE,
      },
      HTTP.created,
    );
  });

  router.use(OAUTH_PATH.authorize, noStore, throttle(authorizeLimiter, 'authorize'));
  router.get(OAUTH_PATH.authorize, async (c) => {
    const query = new URL(c.req.url).search.slice(1);
    const parsed = parseAuthorize(c, query);
    if (!parsed.ok) return c.json(oauthError(parsed.error, parsed.description), HTTP.badRequest);
    const id = consents.create(parsed.value.client.clientId, query);
    return consent.page(c, { kind: 'consent', detail: await detailOf(c, id, parsed.value) });
  });

  // detalle para una pantalla spa: no consume el consent; sin sesión, user y csrf null.
  router.use(OAUTH_PATH.request, noStore);
  router.get(OAUTH_PATH.request, async (c) => {
    const id = c.req.param('id');
    const query = consents.peek(id);
    if (query === null) return c.json(oauthError(OAUTH_ERROR.invalidRequest, 'consent inválido o caducado; reinicia el flujo'), HTTP.notFound);
    const parsed = parseAuthorize(c, query);
    if (!parsed.ok) return c.json(oauthError(parsed.error, parsed.description), HTTP.badRequest);
    return c.json(await detailOf(c, id, parsed.value));
  });

  router.use(OAUTH_PATH.decision, noStore, capped);
  router.post(OAUTH_PATH.decision, async (c) => {
    const site = c.req.header(SEC_FETCH_SITE.header);
    if (site && site !== SEC_FETCH_SITE.sameOrigin) return c.json(oauthError(OAUTH_ERROR.invalidRequest, 'decisión desde otro origen'), HTTP.forbidden);
    const body = await readDecision(c);
    if (!body) return c.json(oauthError(OAUTH_ERROR.invalidRequest, 'body json o form requerido'), HTTP.unsupportedMedia);
    const user = await consent.user(c);
    if (!user) return c.json(oauthError(OAUTH_ERROR.invalidRequest, 'sesión requerida'), HTTP.unauthorized);
    if (!body.request || (body.action !== DECISION.approve && body.action !== DECISION.deny)) {
      return c.json(oauthError(OAUTH_ERROR.invalidRequest, 'request y action requeridos'), HTTP.badRequest);
    }
    // ligado a la sesión que leyó el detalle: otra cuenta (o un cambio de sesión) recarga la pantalla.
    if (!consents.checkCsrf(body.request, user.id, body.csrf)) {
      return c.json(oauthError(OAUTH_ERROR.invalidRequest, 'csrf inválido o la sesión cambió; recarga la página'), HTTP.forbidden);
    }
    const query = consents.peek(body.request);
    if (query === null) return c.json(oauthError(OAUTH_ERROR.invalidRequest, 'consent inválido o caducado; reinicia el flujo'), HTTP.notFound);
    // re-validado al decidir: el cliente pudo borrarse o la política cambiar desde que se pintó.
    const parsed = parseAuthorize(c, query);
    if (!parsed.ok) return c.json(oauthError(parsed.error, parsed.description), HTTP.badRequest);
    const req = parsed.value;
    const respond = (redirectTo: string) => (body.form ? c.redirect(redirectTo, HTTP.seeOther) : c.json({ redirectTo }));
    const resolved = () => c.json(oauthError(OAUTH_ERROR.invalidRequest, 'consent ya resuelto'), HTTP.notFound);

    if (body.action === DECISION.deny) {
      if (!consents.consume(body.request)) return resolved();
      return respond(withParams(req.redirectUri, { error: OAUTH_ERROR.accessDenied, state: req.state }));
    }
    const decided = await consent.grant(c, { user, clientId: req.client.clientId, audience: req.audience, scope: req.scope, choice: body.choice });
    // sin consumir: corregida la causa, la misma pantalla reintenta.
    if ('error' in decided) return c.json({ error: decided.error }, HTTP.forbidden);
    if (!consents.consume(body.request)) return resolved();
    // antes del code: quien escucha (runner-host) revoca lo emitido antes a (usuario, cliente) sin tocar la cadena nueva.
    store.consentApproved({ userId: user.id, clientId: req.client.clientId, audience: req.audience });
    const code = store.issueCode({
      userId: user.id,
      clientId: req.client.clientId,
      audience: req.audience,
      scope: decided.scope ?? req.scope,
      grant: decided.grant,
      redirectUri: req.redirectUri,
      codeChallenge: req.codeChallenge,
    });
    console.info(`[oauth-as] consent aprobado user=${user.id} client=${req.client.clientId} audience=${req.audience}`);
    return respond(withParams(req.redirectUri, { code, state: req.state }));
  });

  // out-of-band del daemon: el host pinta el code (o el error, o «vinculada» tras la vuelta por loopback).
  router.use(OAUTH_PATH.oob, noStore);
  router.get(OAUTH_PATH.oob, (c) => {
    const [code, error] = [c.req.query('code') ?? '', c.req.query('error') ?? ''];
    return consent.page(c, {
      kind: 'code',
      code: OOB_CODE_RE.test(code) ? code : null,
      error: OOB_ERROR_RE.test(error) ? error : null,
      connected: c.req.query('connected') === CONNECTED_FLAG,
    });
  });

  router.use(OAUTH_PATH.token, noStore, throttle(tokenLimiter, 'canjes de token'), capped);
  router.post(OAUTH_PATH.token, async (c) => {
    const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    const get = (key: string): string => str(form[key]);
    const grantType = get('grant_type');
    const result =
      grantType === GRANT_TYPE.code
        ? exchangeCode(c, get)
        : grantType === GRANT_TYPE.refresh
          ? exchangeRefresh(c, get)
          : fail(OAUTH_ERROR.unsupportedGrantType, 'solo authorization_code y refresh_token');
    return result.ok ? c.json(tokenBody(result.pair)) : c.json(oauthError(result.error, result.description), HTTP.badRequest);
  });

  const wellKnown = new Hono<E>();

  // rfc 8414: todo en el propio origen, que es lo que exige el daemon.
  wellKnown.get(WELL_KNOWN_PATH.authorizationServer, (c) => {
    const base = baseOf(c);
    return c.json({
      issuer: base,
      authorization_endpoint: `${base}${OAUTH_PATH.authorize}`,
      token_endpoint: `${base}${OAUTH_PATH.token}`,
      registration_endpoint: `${base}${OAUTH_PATH.register}`,
      response_types_supported: [RESPONSE_TYPE_CODE],
      grant_types_supported: Object.values(GRANT_TYPE),
      code_challenge_methods_supported: [PKCE_METHOD],
      token_endpoint_auth_methods_supported: [AUTH_METHOD_NONE],
      ...(scopes.supported.length ? { scopes_supported: scopes.supported } : {}),
    });
  });

  // rfc 9728, una por audiencia. las que solo acuña issueRunToken (el mcp de un run) no anuncian este servidor, que no
  // las da por /authorize, pero el 401 de su recurso (createMcpEndpoint) necesita a qué apuntar.
  Object.entries(audiences).forEach(([name, path]) => {
    const requestable = authorizeAudiences.includes(name);
    wellKnown.get(`${WELL_KNOWN_PATH.protectedResource}${path}`, (c) => {
      const base = baseOf(c);
      return c.json({
        resource: `${base}${path}`,
        ...(requestable ? { authorization_servers: [base] } : {}),
        bearer_methods_supported: [BEARER_METHOD_HEADER],
        ...(requestable && scopes.supported.length ? { scopes_supported: scopes.supported } : {}),
      });
    });
  });

  return {
    router,
    wellKnown,
    tokens: store,
    sweep: () => ({ ...store.sweep(), consents: consents.sweep(), rateLimitKeys: limiters.reduce((sum, limiter) => sum + limiter.sweep(), 0) }),
  };
}
