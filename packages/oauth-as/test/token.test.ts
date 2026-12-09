// /token: el flujo del daemon sin scope, pkce, code de un solo uso (un canje fallido no lo gasta; su replay
// solo revoca lo emitido si llega con el client_id y el verifier del titular), rotación
// del refresh con revocación de la cadena de (cliente, usuario) en un replay, client_id ajeno sin rotar y
// resource ligado a la audiencia del consent.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { sha256hex } from '../src/crypto.js';
import {
  LOOPBACK,
  MCP_RESOURCE,
  OOB,
  RUNNER_RESOURCE,
  approve,
  createHarness,
  errorOf,
  pairDaemon,
  pkce,
  refresh,
  registerClient,
  startConsent,
  tables,
  token,
  type Harness,
  type TokenBody,
} from './helpers.js';

const DAY_MS = 24 * 60 * 60_000;

async function issueCode(h: Harness, clientId: string, redirectUri = LOOPBACK) {
  const { verifier, challenge } = pkce();
  const detail = await startConsent(h, { clientId, challenge, redirectUri }, h.userA);
  return { verifier, code: (await approve(h, detail, h.userA)).searchParams.get('code') ?? '' };
}

const exchange = (h: Harness, clientId: string, code: string, verifier: string, extra: Record<string, string> = {}) =>
  token(h, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: LOOPBACK, client_id: clientId, ...extra });

const assertFullPair = (body: TokenBody) => {
  assert.match(body.access_token, /^oat_/);
  assert.match(body.refresh_token, /^ort_/);
  assert.equal(body.token_type, 'Bearer');
  assert.ok(Number.isInteger(body.expires_in) && body.expires_in > 0);
};

test('flujo del daemon sin scope: dcr → consent → code por loopback → access+refresh+expires_in, también al refrescar', async () => {
  const h = createHarness();
  const { clientId, tokens } = await pairDaemon(h, h.userA);
  assertFullPair(tokens);
  assert.equal(tokens.scope, undefined, 'sin scope pedido ni por defecto no se devuelve');

  const validated = h.as.tokens.validate(tokens.access_token, 'runner');
  assert.equal(validated?.userId, h.userA);
  assert.equal(validated?.clientId, clientId);
  assert.deepEqual(validated?.grant, { approvedBy: h.userA });
  assert.equal(validated?.runId, null);

  // el daemon refresca solo con refresh_token y client_id: sin resource ni scope.
  const rotated = await refresh(h, tokens.refresh_token, clientId);
  assert.equal(rotated.status, 200);
  const next = (await rotated.json()) as TokenBody;
  assertFullPair(next);
  assert.notEqual(next.refresh_token, tokens.refresh_token);
  assert.equal(h.as.tokens.validate(next.access_token, 'runner')?.userId, h.userA);
});

test('flujo out-of-band: el code aterriza en la página del propio origen y se canjea con esa redirect_uri', async () => {
  const h = createHarness();
  const clientId = await registerClient(h);
  const { verifier, code } = await issueCode(h, clientId, OOB);
  const page = (await (await h.app.request(`/oauth/authorized?code=${code}`)).json()) as { code: string };
  assert.equal(page.code, code);
  const res = await token(h, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: OOB, client_id: clientId, resource: RUNNER_RESOURCE });
  assert.equal(res.status, 200);
  assertFullPair((await res.json()) as TokenBody);
});

test('pkce: un verifier ajeno da invalid_grant sin gastar el code; el titular lo canjea después', async () => {
  const h = createHarness();
  const clientId = await registerClient(h);
  const { verifier, code } = await issueCode(h, clientId);
  const wrong = await exchange(h, clientId, code, pkce().verifier);
  assert.equal(wrong.status, 400);
  assert.equal(await errorOf(wrong), 'invalid_grant');
  assert.equal(await errorOf(await exchange(h, clientId, code, 'corto')), 'invalid_request', 'verifier mal formado');
  const legit = await exchange(h, clientId, code, verifier);
  assert.equal(legit.status, 200, 'quien interceptó el code sin el verifier no lo quema');
  assertFullPair((await legit.json()) as TokenBody);
});

test('code de un solo uso: un replay sin client_id y verifier del titular no revoca; con ellos cae lo emitido', async () => {
  const h = createHarness();
  const clientId = await registerClient(h);
  const other = await registerClient(h);
  const { verifier, code } = await issueCode(h, clientId);
  const first = (await (await exchange(h, clientId, code, verifier)).json()) as TokenBody;
  assert.ok(h.as.tokens.validate(first.access_token, 'runner'));
  const refreshRow = () =>
    h.db.select().from(tables.refreshTokens).where(eq(tables.refreshTokens.tokenHash, sha256hex(first.refresh_token))).get();

  for (const [client, proof] of [[clientId, pkce().verifier], [other, verifier]]) {
    assert.equal(await errorOf(await exchange(h, client, code, proof)), 'invalid_grant');
  }
  assert.ok(h.as.tokens.validate(first.access_token, 'runner'), 'un replay sin la prueba del titular no revoca');
  assert.equal(refreshRow()?.revokedAt, null);

  const replay = await exchange(h, clientId, code, verifier);
  assert.equal(replay.status, 400);
  assert.equal(await errorOf(replay), 'invalid_grant');
  assert.equal(h.as.tokens.validate(first.access_token, 'runner'), null);
  assert.notEqual(refreshRow()?.revokedAt, null);
  assert.equal(await errorOf(await refresh(h, first.refresh_token, clientId)), 'invalid_grant');
});

test('code: client_id, redirect_uri y resource deben ser los del authorize, sin gastarlo al fallar; caduca a los 60 s', async () => {
  const h = createHarness();
  const clientId = await registerClient(h);
  const other = await registerClient(h);
  const a = await issueCode(h, clientId);
  assert.equal(await errorOf(await exchange(h, other, a.code, a.verifier)), 'invalid_grant');
  assert.equal(await errorOf(await exchange(h, clientId, a.code, a.verifier, { redirect_uri: OOB })), 'invalid_grant');
  assert.equal(await errorOf(await exchange(h, clientId, a.code, a.verifier, { resource: MCP_RESOURCE })), 'invalid_target');
  assert.equal(await errorOf(await exchange(h, clientId, a.code, a.verifier, { resource: 'https://otro.test/x' })), 'invalid_target');
  assert.equal((await exchange(h, clientId, a.code, a.verifier, { resource: RUNNER_RESOURCE })).status, 200, 'ningún fallo lo gastó');
  assert.equal(await errorOf(await token(h, { grant_type: 'password' })), 'unsupported_grant_type');

  const d = await issueCode(h, clientId);
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    mock.timers.tick(61_000);
    assert.equal(await errorOf(await exchange(h, clientId, d.code, d.verifier)), 'invalid_grant');
  } finally {
    mock.timers.reset();
  }
});

test('refresh: rotación y, en un replay, cae la cadena de ese usuario en el cliente; los per-run y los demás usuarios no', async () => {
  const h = createHarness();
  const a = await pairDaemon(h, h.userA);
  const b = await pairDaemon(h, h.userB, a.clientId);
  const run = h.as.tokens.issueRunToken({ userId: h.userA, clientId: a.clientId, grant: { approvedBy: h.userA } }, { runId: 42, segment: 1, audience: 'mcp', ttlMs: DAY_MS });

  const rotated = (await (await refresh(h, a.tokens.refresh_token, a.clientId)).json()) as TokenBody;
  assertFullPair(rotated);
  const replay = await refresh(h, a.tokens.refresh_token, a.clientId);
  assert.equal(replay.status, 400);
  assert.equal(await errorOf(replay), 'invalid_grant');

  assert.equal(await errorOf(await refresh(h, rotated.refresh_token, a.clientId)), 'invalid_grant', 'el sucesor también cae');
  assert.equal(h.as.tokens.validate(a.tokens.access_token, 'runner'), null);
  assert.equal(h.as.tokens.validate(rotated.access_token, 'runner'), null);
  assert.ok(h.as.tokens.validate(run.token, 'mcp'), 'el per-run muere con su run');
  assert.ok(h.as.tokens.validate(b.tokens.access_token, 'runner'), 'otro usuario del mismo cliente dcr no se entera');
  assert.equal((await refresh(h, b.tokens.refresh_token, a.clientId)).status, 200);
});

test('refresh con un client_id ajeno: se rechaza sin rotar y el titular sigue refrescando sin parecer un replay', async () => {
  const h = createHarness();
  const owner = await pairDaemon(h, h.userA);
  const other = await registerClient(h);
  const foreign = await refresh(h, owner.tokens.refresh_token, other);
  assert.equal(foreign.status, 400);
  assert.equal(await errorOf(foreign), 'invalid_grant');
  const row = h.db.select().from(tables.refreshTokens).where(eq(tables.refreshTokens.tokenHash, sha256hex(owner.tokens.refresh_token))).get();
  assert.equal(row?.replacedByHash, null, 'sin rotar');
  assert.equal(row?.revokedAt, null);

  assert.equal(await errorOf(await refresh(h, owner.tokens.refresh_token, owner.clientId, { resource: MCP_RESOURCE })), 'invalid_target');
  assert.equal(await errorOf(await refresh(h, owner.tokens.refresh_token, owner.clientId, { resource: 'https://otro.test/x' })), 'invalid_target');

  const ok = await refresh(h, owner.tokens.refresh_token, owner.clientId, { resource: RUNNER_RESOURCE });
  assert.equal(ok.status, 200);
  assert.ok(h.as.tokens.validate(owner.tokens.access_token, 'runner'), 'su cadena no se revocó');
});
