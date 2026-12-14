// queries del servidor de autorización sobre las tablas de defineOAuthTables. lo largo vive hasheado.
// - codes: el canje es un claim condicional (consumed_at null y sin caducar); un segundo canje es un replay.
// - refresh: rotación por claim condicional (ni rotado ni revocado) con el sucesor pre-generado, en la
//   misma transacción que lo que emite: dos canjes del mismo token nunca ganan los dos, haya o no awaits.
// - replay (refresh rotado/revocado o code ya canjeado): se revocan TODOS los refresh de (cliente, usuario)
//   y se borran sus access de cadena. los per-run no se tocan: mueren con su run (revokeRun). los clientes
//   dcr se comparten entre usuarios, así que nunca por client_id solo.
import { and, eq, isNull, lt, gt, notInArray } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { OAUTH_ERROR, OAUTH_TTL_MS, TOKEN_PREFIX } from './constants.js';
import { randomSecret, sha256hex, verifyPkceS256 } from './crypto.js';
import type { OAuthTables } from './tables.js';
import type { ApprovedConsent, IssuedToken, RunTokenOptions, TokenIssuer, TokenSubject, ValidatedToken } from './types.js';

export interface RegisteredClient {
  clientId: string;
  name: string | null;
  redirectUris: string[];
  grantTypes: string[];
  createdAt: number;
}

/** lo que fluye del consent al code y de ahí a cada token de la cadena. */
export interface GrantContext<G> {
  userId: number;
  clientId: string;
  audience: string;
  scope: string;
  grant: G;
}

export interface CodeGrant<G> extends GrantContext<G> {
  redirectUri: string;
  codeChallenge: string;
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresInS: number;
  scope: string;
}

/** lo que presenta el /token para canjear un code; audience es la del resource pedido, si vino. */
export interface CodeProof {
  clientId: string;
  redirectUri: string;
  verifier: string;
  audience?: string;
}

export type Failure = { ok: false; error: string; description: string };
export type Exchange = { ok: true; pair: TokenPair } | Failure;

const MS_PER_S = 1000;
const toMs = (v: Date | number): number => (v instanceof Date ? v.getTime() : Number(v));
export const fail = (error: string, description: string): Failure => ({ ok: false, error, description });
const CODE_INVALID = 'code inválido o caducado';

interface GrantRow {
  userId: number;
  clientId: string;
  audience: string;
  scope: string;
  grantJson: string;
}

const contextOf = <G>(row: GrantRow): GrantContext<G> => ({
  userId: row.userId,
  clientId: row.clientId,
  audience: row.audience,
  scope: row.scope,
  grant: JSON.parse(row.grantJson) as G,
});

const grantColumns = <G>(ctx: GrantContext<G>, now: number) => ({
  userId: ctx.userId,
  clientId: ctx.clientId,
  audience: ctx.audience,
  scope: ctx.scope,
  grantJson: JSON.stringify(ctx.grant),
  createdAt: new Date(now),
});

export class OAuthStore<G, S extends Record<string, unknown>> implements TokenIssuer<G> {
  private readonly consentListeners = new Set<(consent: ApprovedConsent) => void>();

  constructor(
    private readonly getDb: () => BetterSQLite3Database<S>,
    private readonly t: OAuthTables,
    private readonly audiences: ReadonlySet<string>,
  ) {}

  // --- clientes (dcr) ---

  registerClient(input: { name: string | null; redirectUris: string[]; grantTypes: string[] }): RegisteredClient {
    const client = { clientId: randomSecret(TOKEN_PREFIX.client), ...input, createdAt: Date.now() };
    this.getDb()
      .insert(this.t.clients)
      .values({
        clientId: client.clientId,
        name: client.name,
        redirectUrisJson: JSON.stringify(client.redirectUris),
        grantTypesJson: JSON.stringify(client.grantTypes),
        createdAt: new Date(client.createdAt),
      })
      .run();
    return client;
  }

  getClient(clientId: string): RegisteredClient | null {
    const row = clientId ? this.getDb().select().from(this.t.clients).where(eq(this.t.clients.clientId, clientId)).get() : undefined;
    return row
      ? {
          clientId: row.clientId,
          name: row.name ?? null,
          redirectUris: JSON.parse(row.redirectUrisJson) as string[],
          grantTypes: JSON.parse(row.grantTypesJson) as string[],
          createdAt: toMs(row.createdAt),
        }
      : null;
  }

  // --- codes ---

  issueCode(input: CodeGrant<G>): string {
    const code = randomSecret(TOKEN_PREFIX.code);
    const now = Date.now();
    this.getDb()
      .insert(this.t.codes)
      .values({
        codeHash: sha256hex(code),
        ...grantColumns(input, now),
        redirectUri: input.redirectUri,
        codeChallenge: input.codeChallenge,
        expiresAt: new Date(now + OAUTH_TTL_MS.code),
      })
      .run();
    return code;
  }

  /** todo se comprueba contra la fila antes de gastarla: un code interceptado sin su verifier no se quema. */
  redeemCode(raw: string, proof: CodeProof): Exchange {
    const { codes } = this.t;
    const db = this.getDb();
    const hash = sha256hex(raw);
    const row = db.select().from(codes).where(eq(codes.codeHash, hash)).get();
    if (!row) return fail(OAUTH_ERROR.invalidGrant, CODE_INVALID);
    const holder = row.clientId === proof.clientId && verifyPkceS256(proof.verifier, row.codeChallenge);
    if (row.consumedAt) {
      // replay: solo revoca quien prueba ser el titular (client + verifier); así nadie tumba una cadena ajena.
      if (!holder) return fail(OAUTH_ERROR.invalidGrant, CODE_INVALID);
      this.revokeChain(row.clientId, row.userId);
      console.warn(`[oauth-as] replay de code: cadena revocada user=${row.userId} client=${row.clientId}`);
      return fail(OAUTH_ERROR.invalidGrant, 'code ya canjeado; se revoca lo emitido');
    }
    if (toMs(row.expiresAt) <= Date.now()) return fail(OAUTH_ERROR.invalidGrant, CODE_INVALID);
    if (row.clientId !== proof.clientId) return fail(OAUTH_ERROR.invalidGrant, 'client_id no coincide con el code');
    if (row.redirectUri !== proof.redirectUri) return fail(OAUTH_ERROR.invalidGrant, 'redirect_uri no coincide con el code');
    if (!holder) return fail(OAUTH_ERROR.invalidGrant, 'code_verifier no satisface el challenge');
    if (proof.audience !== undefined && proof.audience !== row.audience) return fail(OAUTH_ERROR.invalidTarget, 'resource distinto del autorizado');
    const refreshToken = randomSecret(TOKEN_PREFIX.refresh);
    return db.transaction((): Exchange => {
      const now = new Date();
      const claimed = db
        .update(codes)
        .set({ consumedAt: now })
        .where(and(eq(codes.codeHash, hash), isNull(codes.consumedAt), gt(codes.expiresAt, now)))
        .run().changes;
      // otro canje lo ganó entre la lectura y el claim: como en refresh, no se revoca nada.
      if (claimed !== 1) return fail(OAUTH_ERROR.invalidGrant, CODE_INVALID);
      return { ok: true, pair: this.mint(contextOf<G>(row), refreshToken) };
    });
  }

  // --- tokens de cadena ---

  refresh(raw: string, clientId: string, audience?: string): Exchange {
    const { refreshTokens: rt } = this.t;
    const db = this.getDb();
    const hash = sha256hex(raw);
    const row = db.select().from(rt).where(eq(rt.tokenHash, hash)).get();
    if (!row) return fail(OAUTH_ERROR.invalidGrant, 'refresh_token inválido');
    if (row.revokedAt || row.replacedByHash) {
      this.revokeChain(row.clientId, row.userId);
      console.warn(`[oauth-as] replay de refresh: cadena revocada user=${row.userId} client=${row.clientId}`);
      return fail(OAUTH_ERROR.invalidGrant, 'refresh_token ya rotado; cadena revocada');
    }
    // antes de rotar: rotar quema el token, y un client_id ajeno no puede gastarlo al titular.
    if (row.clientId !== clientId) return fail(OAUTH_ERROR.invalidGrant, 'client_id no coincide con el refresh_token');
    if (toMs(row.expiresAt) <= Date.now()) return fail(OAUTH_ERROR.invalidGrant, 'refresh_token caducado');
    if (audience !== undefined && audience !== row.audience) return fail(OAUTH_ERROR.invalidTarget, 'resource distinto del de la cadena');
    const successor = randomSecret(TOKEN_PREFIX.refresh);
    return db.transaction((): Exchange => {
      const claimed = db
        .update(rt)
        .set({ replacedByHash: sha256hex(successor) })
        .where(and(eq(rt.tokenHash, hash), isNull(rt.revokedAt), isNull(rt.replacedByHash)))
        .run().changes;
      // otra petición lo rotó entre la lectura y el claim: su sucesor ya vive, no se revoca nada.
      if (claimed !== 1) return fail(OAUTH_ERROR.invalidGrant, 'refresh_token ya rotado');
      return { ok: true, pair: this.mint(contextOf<G>(row), successor) };
    });
  }

  // access + refresh de una cadena; se llama dentro de una transacción (better-sqlite3: una conexión).
  private mint(ctx: GrantContext<G>, refreshToken: string): TokenPair {
    const db = this.getDb();
    const now = Date.now();
    const accessToken = randomSecret(TOKEN_PREFIX.access);
    db.insert(this.t.accessTokens)
      .values({ tokenHash: sha256hex(accessToken), ...grantColumns(ctx, now), expiresAt: new Date(now + OAUTH_TTL_MS.access) })
      .run();
    db.insert(this.t.refreshTokens)
      .values({ tokenHash: sha256hex(refreshToken), ...grantColumns(ctx, now), expiresAt: new Date(now + OAUTH_TTL_MS.refresh) })
      .run();
    db.update(this.t.clients).set({ lastUsedAt: new Date(now) }).where(eq(this.t.clients.clientId, ctx.clientId)).run();
    return { accessToken, refreshToken, expiresInS: Math.floor(OAUTH_TTL_MS.access / MS_PER_S), scope: ctx.scope };
  }

  revokeChain(clientId: string, userId: number): void {
    const { refreshTokens: rt, accessTokens: at } = this.t;
    const db = this.getDb();
    db.transaction(() => {
      db.update(rt)
        .set({ revokedAt: new Date() })
        .where(and(eq(rt.clientId, clientId), eq(rt.userId, userId), isNull(rt.revokedAt)))
        .run();
      db.delete(at)
        .where(and(eq(at.clientId, clientId), eq(at.userId, userId), isNull(at.runId)))
        .run();
    });
  }

  // --- TokenIssuer ---

  validate(raw: string, audience: string): ValidatedToken<G> | null {
    const { accessTokens: at } = this.t;
    const row = raw ? this.getDb().select().from(at).where(eq(at.tokenHash, sha256hex(raw))).get() : undefined;
    if (!row || row.audience !== audience || toMs(row.expiresAt) <= Date.now()) return null;
    return { ...contextOf<G>(row), runId: row.runId ?? null, segment: row.runSegment ?? null, expiresAt: toMs(row.expiresAt) };
  }

  issueRunToken(subject: TokenSubject<G>, opts: RunTokenOptions): IssuedToken {
    if (!this.audiences.has(opts.audience)) throw new Error(`oauth-as: audiencia desconocida "${opts.audience}"`);
    if (!(opts.ttlMs > 0)) throw new Error('oauth-as: ttlMs debe ser positivo');
    const token = randomSecret(TOKEN_PREFIX.access);
    const now = Date.now();
    const expiresAt = now + opts.ttlMs;
    const ctx = { ...subject, scope: subject.scope ?? '', audience: opts.audience };
    this.getDb()
      .insert(this.t.accessTokens)
      .values({
        tokenHash: sha256hex(token),
        ...grantColumns(ctx, now),
        runId: opts.runId,
        runSegment: opts.segment,
        expiresAt: new Date(expiresAt),
      })
      .run();
    return { token, expiresAt };
  }

  revokeRun(runId: number): number {
    return this.getDb().delete(this.t.accessTokens).where(eq(this.t.accessTokens.runId, runId)).run().changes;
  }

  onConsent(listener: (consent: ApprovedConsent) => void): () => void {
    this.consentListeners.add(listener);
    return () => void this.consentListeners.delete(listener);
  }

  /** la decisión, con el consent ya consumido y antes de su code: si un listener lanza, no sale code. */
  consentApproved(consent: ApprovedConsent): void {
    this.consentListeners.forEach((listener) => listener(consent));
  }

  revokeClient(userId: number, clientId: string): number {
    const { codes, refreshTokens: rt, accessTokens: at } = this.t;
    const db = this.getDb();
    return db.transaction(() =>
      [
        db.delete(codes).where(and(eq(codes.userId, userId), eq(codes.clientId, clientId))),
        db.delete(rt).where(and(eq(rt.userId, userId), eq(rt.clientId, clientId))),
        db.delete(at).where(and(eq(at.userId, userId), eq(at.clientId, clientId))),
      ].reduce((sum, statement) => sum + statement.run().changes, 0),
    );
  }

  // --- gc ---

  // caducados fuera (un refresh rotado vive hasta su caducidad para detectar su replay) y clientes dcr que
  // nunca emitieron nada ni tienen filas pasada la gracia.
  sweep(): { codes: number; accessTokens: number; refreshTokens: number; clients: number } {
    const { clients, codes, accessTokens: at, refreshTokens: rt } = this.t;
    const db = this.getDb();
    const now = new Date();
    return {
      codes: db.delete(codes).where(lt(codes.expiresAt, now)).run().changes,
      accessTokens: db.delete(at).where(lt(at.expiresAt, now)).run().changes,
      refreshTokens: db.delete(rt).where(lt(rt.expiresAt, now)).run().changes,
      clients: db
        .delete(clients)
        .where(
          and(
            isNull(clients.lastUsedAt),
            lt(clients.createdAt, new Date(now.getTime() - OAUTH_TTL_MS.unusedClient)),
            notInArray(clients.clientId, db.select({ id: codes.clientId }).from(codes)),
            notInArray(clients.clientId, db.select({ id: at.clientId }).from(at)),
            notInArray(clients.clientId, db.select({ id: rt.clientId }).from(rt)),
          ),
        )
        .run().changes,
    };
  }
}
