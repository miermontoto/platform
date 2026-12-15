// cliente oidc (relying party) compartido por las apps de la plataforma. flujo
// authorization code + pkce contra un emisor oidc (mier.info); verifica el id_token
// contra el jwks del emisor con jose. es agnóstico al transporte: beginLogin devuelve
// el state/verifier/nonce y cada app decide dónde guardarlos (cookie httpOnly corta),
// y completeLogin los recibe de vuelta. las apps mantienen su propia sesión local.
// frescura (oidc core §3.1.2.1 y §3.1.3.7), opt-in: con maxAge en beginLogin el emisor
// re-autentica si su sesión es más vieja, y con el mismo maxAge en completeLogin el id_token
// tiene que traer un auth_time dentro de él. ese maxAge de completeLogin sale de la política del
// servidor (una constante del flujo o estado del servidor), nunca de lo que guarda el navegador:
// quien edita la url quita max_age y el emisor emite en silencio con el auth_time viejo.
import { createHash, randomBytes } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';

// margen del auth_time: el reloj del emisor y lo que tarda el callback tras el login
const AUTH_TIME_SKEW_S = 60;
const MS_PER_S = 1000;

export interface OidcConfig {
  // emisor, p.ej. https://id.mier.info (sin barra final; se normaliza igual)
  issuer: string;
  clientId: string;
  clientSecret: string;
  // callback registrado en el cliente, p.ej. https://app/api/auth/oidc/callback
  redirectUri: string;
  // scopes solicitados; por defecto identidad + perfil + email
  scopes?: string;
}

export interface OidcClaims {
  sub: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  picture: string | null;
  // id_token crudo, por si la app quiere guardarlo para el end_session (logout global)
  idToken: string;
  // auth_time del id_token (segundos unix) si lo trae: cuándo se autenticó en el emisor
  authTime?: number;
}

// datos que la app persiste entre beginLogin y el callback (cookie corta httpOnly)
export interface LoginStart {
  url: string;
  state: string;
  codeVerifier: string;
  nonce: string;
}

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  end_session_endpoint?: string;
}

export interface OidcClient {
  /** maxAge (segundos, entero ≥ 0; si no, lanza) pide max_age al emisor. */
  beginLogin(opts?: { prompt?: string; maxAge?: number }): Promise<LoginStart>;
  completeLogin(params: {
    code: string;
    state: string;
    expectedState: string;
    codeVerifier: string;
    nonce: string;
    /** segundos (entero ≥ 0; si no, lanza): exige un auth_time no más viejo. de la política del servidor, nunca de LoginStart ni de nada que
     *  guarde o mande el cliente. */
    maxAge?: number;
  }): Promise<OidcClaims>;
  endSessionUrl(opts: {
    idTokenHint?: string;
    postLogoutRedirectUri?: string;
    state?: string;
  }): Promise<string | null>;
}

const b64url = (buf: Buffer): string => buf.toString('base64url');
// un NaN apagaría la comprobación y un '300' haría de la ventana '30060'
const checkMaxAge = (maxAge: number | undefined): void => {
  if (maxAge !== undefined && !(Number.isSafeInteger(maxAge) && maxAge >= 0)) {
    throw new Error('oidc: maxAge no es un entero ≥ 0');
  }
};

export function createOidcClient(cfg: OidcConfig): OidcClient {
  const scopes = cfg.scopes ?? 'openid profile email';
  const issuer = cfg.issuer.replace(/\/$/, '');
  // discovery + jwks se cachean tras la primera llamada (jose refresca el jwks solo)
  let discovery: Discovery | null = null;
  let jwks: ReturnType<typeof createRemoteJWKSet> | null = null;

  async function discover(): Promise<Discovery> {
    if (discovery && jwks) return discovery;
    const res = await fetch(`${issuer}/.well-known/openid-configuration`);
    if (!res.ok) throw new Error(`oidc discovery: ${res.status}`);
    discovery = (await res.json()) as Discovery;
    jwks = createRemoteJWKSet(new URL(discovery.jwks_uri));
    return discovery;
  }

  return {
    async beginLogin(opts = {}) {
      checkMaxAge(opts.maxAge);
      const d = await discover();
      const state = b64url(randomBytes(32));
      const nonce = b64url(randomBytes(32));
      const codeVerifier = b64url(randomBytes(32));
      const codeChallenge = b64url(createHash('sha256').update(codeVerifier).digest());
      const params = new URLSearchParams({
        client_id: cfg.clientId,
        redirect_uri: cfg.redirectUri,
        response_type: 'code',
        scope: scopes,
        state,
        nonce,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      });
      // prompt=login / max_age para re-autenticación forzada (step-up)
      if (opts.prompt) params.set('prompt', opts.prompt);
      if (opts.maxAge !== undefined) params.set('max_age', String(opts.maxAge));
      return { url: `${d.authorization_endpoint}?${params.toString()}`, state, codeVerifier, nonce };
    },

    async completeLogin({ code, state, expectedState, codeVerifier, nonce, maxAge }) {
      // binding de navegador: el state de la url debe igualar el que guardó la app
      if (!state || state !== expectedState) throw new Error('oidc: state no coincide');
      checkMaxAge(maxAge);
      const d = await discover();
      const auth = Buffer.from(
        `${encodeURIComponent(cfg.clientId)}:${encodeURIComponent(cfg.clientSecret)}`,
      ).toString('base64');
      const res = await fetch(d.token_endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${auth}`,
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: cfg.redirectUri,
          code_verifier: codeVerifier,
        }),
      });
      if (!res.ok) throw new Error(`oidc token: ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
      const tokens = (await res.json()) as { id_token?: string };
      if (!tokens.id_token) throw new Error('oidc: respuesta sin id_token');
      const { payload } = await jwtVerify(tokens.id_token, jwks!, { issuer: d.issuer, audience: cfg.clientId });
      if (nonce && payload.nonce !== nonce) throw new Error('oidc: nonce no coincide');
      if (!payload.sub) throw new Error('oidc: id_token sin sub');
      const authTime =
        typeof payload.auth_time === 'number' && Number.isFinite(payload.auth_time) ? payload.auth_time : undefined;
      if (maxAge !== undefined) {
        // con max_age, auth_time es obligatorio y no más viejo que él (ni del futuro)
        if (authTime === undefined) throw new Error('oidc: id_token sin auth_time y se pidió max_age');
        const now = Date.now() / MS_PER_S;
        if (authTime > now + AUTH_TIME_SKEW_S || now - authTime > maxAge + AUTH_TIME_SKEW_S) {
          throw new Error('oidc: auth_time fuera de max_age');
        }
      }
      return {
        sub: String(payload.sub),
        email: typeof payload.email === 'string' ? payload.email.toLowerCase() : null,
        emailVerified: payload.email_verified === true,
        name: typeof payload.name === 'string' ? payload.name : null,
        picture: typeof payload.picture === 'string' ? payload.picture : null,
        idToken: tokens.id_token,
        ...(authTime !== undefined ? { authTime } : {}),
      };
    },

    async endSessionUrl({ idTokenHint, postLogoutRedirectUri, state }) {
      const d = await discover();
      if (!d.end_session_endpoint) return null;
      const params = new URLSearchParams();
      if (idTokenHint) params.set('id_token_hint', idTokenHint);
      if (postLogoutRedirectUri) params.set('post_logout_redirect_uri', postLogoutRedirectUri);
      if (state) params.set('state', state);
      const q = params.toString();
      return q ? `${d.end_session_endpoint}?${q}` : d.end_session_endpoint;
    },
  };
}
