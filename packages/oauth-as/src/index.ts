// barrel de @platform/oauth-as: servidor de autorización oauth 2.1 (dcr + pkce + resource + refresh con
// rotación) con sus tablas, el emisor de tokens per-run y las políticas de redirect.
export { createOAuthAs } from './server.js';
export { defineOAuthTables, type OAuthTables } from './tables.js';
export {
  REDIRECT_POLICY,
  isAllowedRedirectUri,
  matchesRegisteredUri,
  oobRedirectUri,
  safeRedirectTarget,
  type RedirectPolicy,
} from './redirects.js';
export { OAUTH_BODY_MAX_BYTES, OAUTH_PATH, OAUTH_TTL_MS, TOKEN_PER_IP_PER_HOUR, WELL_KNOWN_PATH } from './constants.js';
// la clave de los topes por ip (ipv6 por su /64, ipv4-mapped como su ipv4): la de las apps que ponen los suyos.
export { rateLimitKey } from './rate-limit.js';
export type {
  ApprovedConsent,
  ConsentDetail,
  ConsentOptions,
  ConsentPageView,
  ConsentUser,
  GrantDecision,
  GrantRequest,
  IssuedToken,
  OAuthAs,
  OAuthAsOptions,
  RegistrationOptions,
  RunTokenOptions,
  ScopeOptions,
  SweepResult,
  TokenIssuer,
  TokenSubject,
  ValidatedToken,
} from './types.js';
