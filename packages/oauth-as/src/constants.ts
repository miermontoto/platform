// constantes del servidor de autorización: rutas, vidas, prefijos y topes.

// rutas absolutas: el router y wellKnown se montan en la raíz de la app ('/').
export const OAUTH_PATH = {
  register: '/oauth/register',
  authorize: '/oauth/authorize',
  request: '/oauth/authorize/requests/:id',
  decision: '/oauth/authorize/decision',
  // redirect out-of-band del daemon: el code aterriza aquí y la página del host lo muestra.
  oob: '/oauth/authorized',
  token: '/oauth/token',
} as const;

export const WELL_KNOWN_PATH = {
  authorizationServer: '/.well-known/oauth-authorization-server',
  // rfc 9728: el path de la audiencia va detrás (/.well-known/oauth-protected-resource/mcp).
  protectedResource: '/.well-known/oauth-protected-resource',
} as const;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

export const OAUTH_TTL_MS = {
  code: MINUTE_MS,
  access: 60 * MINUTE_MS,
  refresh: 30 * DAY_MS,
  consent: 10 * MINUTE_MS,
  // un cliente dcr que nunca emitió un token y no tiene filas se borra tras este tiempo.
  unusedClient: 30 * DAY_MS,
} as const;

export const RATE_LIMIT_WINDOW_MS = 60 * MINUTE_MS;
export const RATE_LIMIT_MAX_KEYS = 10_000;
export const CONSENT_MAX_PENDING = 1_000;
// un cliente dcr es la instalación de un daemon o un cliente mcp: vincular deja 1 en vuelo; 5 cubre pestañas y reintentos.
export const CONSENT_MAX_PENDING_PER_CLIENT = 5;
// vincular pide 1–2: sobra para recargas o una nat compartida, y una ip ocupa ≤ 120 de los 1000 consents vivos.
export const AUTHORIZE_PER_IP_PER_HOUR = 60;
// cada daemon canjea una vez al vincular y refresca su access una vez por hora (OAUTH_TTL_MS.access): sobra para una nat
// con decenas de máquinas y frena a quien prueba codes o refresh a ciegas.
export const TOKEN_PER_IP_PER_HOUR = 120;
// cuerpo de register, token y la decisión: el dcr válido más grande (DCR_LIMITS) ronda 21 KiB; el resto, mucho menos.
// van en la raíz, fuera del tope de /api de core-api: sin el suyo, un body chunked se leería entero.
export const OAUTH_BODY_MAX_BYTES = 32 * 1024;

// prefijos legibles para el escaneo de secretos; el resto son 32 bytes aleatorios.
export const TOKEN_PREFIX = { client: 'ocl_', code: 'oac_', access: 'oat_', refresh: 'ort_' } as const;
export const SECRET_BYTES = 32;

export const GRANT_TYPE = { code: 'authorization_code', refresh: 'refresh_token' } as const;
export const RESPONSE_TYPE_CODE = 'code';
export const PKCE_METHOD = 'S256';
// rfc 7636: un challenge s256 es base64url(sha256) = 43 caracteres.
export const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
export const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
export const AUTH_METHOD_NONE = 'none';
export const TOKEN_TYPE = 'Bearer';

export const DCR_LIMITS = { redirectUris: 10, uriChars: 2048, nameChars: 200 } as const;
export const OOB_LIMITS = { codeChars: 256, errorChars: 64 } as const;

export const DECISION = { approve: 'approve', deny: 'deny' } as const;
export type Decision = (typeof DECISION)[keyof typeof DECISION];

export const CONTENT_TYPE = { json: 'application/json', form: 'application/x-www-form-urlencoded' } as const;
export const NO_STORE = 'no-store';
export const SEC_FETCH_SITE = { header: 'sec-fetch-site', sameOrigin: 'same-origin' } as const;

export const HTTP = {
  ok: 200,
  created: 201,
  seeOther: 303,
  badRequest: 400,
  unauthorized: 401,
  forbidden: 403,
  notFound: 404,
  payloadTooLarge: 413,
  unsupportedMedia: 415,
  tooMany: 429,
} as const;

// códigos de error de rfc 6749 / 7591 / 8707.
export const OAUTH_ERROR = {
  invalidRequest: 'invalid_request',
  invalidClient: 'invalid_client',
  invalidGrant: 'invalid_grant',
  invalidScope: 'invalid_scope',
  invalidTarget: 'invalid_target',
  unsupportedGrantType: 'unsupported_grant_type',
  unsupportedResponseType: 'unsupported_response_type',
  invalidRedirectUri: 'invalid_redirect_uri',
  invalidClientMetadata: 'invalid_client_metadata',
  accessDenied: 'access_denied',
  temporarilyUnavailable: 'temporarily_unavailable',
} as const;
