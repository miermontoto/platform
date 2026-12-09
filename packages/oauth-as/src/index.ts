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
export { OAUTH_PATH, OAUTH_TTL_MS, WELL_KNOWN_PATH } from './constants.js';
export type {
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
