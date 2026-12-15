// el cliente oidc contra un emisor de juguete en 127.0.0.1 (discovery, jwks y token por http, id_token firmado con
// jose): los claims de siempre, auth_time cuando lo trae y max_age opt-in (oidc core §3.1.2.1 y §3.1.3.7).
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import { after, before, test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload, type KeyLike } from 'jose';
import { createOidcClient, type OidcClient } from '../src/index.ts';

const CLIENT = { clientId: 'app', clientSecret: 's3cret', redirectUri: 'https://app.test/api/auth/oidc/callback' };
const ALG = 'ES256';
const KID = 'k1';
const NONCE = 'n0nce';
const STATE = 'st4te';
const SUB = 'u-1';
const MINUTE_S = 60;
const SKEW_S = 60;

let base = '';
let key: KeyLike;
let jwks: object = {};
// el id_token que devuelve el siguiente /token, y lo que recibió cada uno.
let idToken = '';
const tokenRequests: URLSearchParams[] = [];
const body = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c)).on('end', () => resolve(Buffer.concat(chunks).toString()));
  });
const server = createServer(async (req, res) => {
  const json = (data: object) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));
  if (req.url === '/.well-known/openid-configuration') return json({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, jwks_uri: `${base}/jwks` });
  if (req.url === '/jwks') return json(jwks);
  if (req.url === '/token' && req.method === 'POST') {
    tokenRequests.push(new URLSearchParams(await body(req)));
    return json({ access_token: 'at', token_type: 'Bearer', id_token: idToken });
  }
  res.writeHead(404).end();
});

let client: OidcClient;
before(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const pair = await generateKeyPair(ALG);
  key = pair.privateKey;
  jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: KID, alg: ALG, use: 'sig' }] };
  client = createOidcClient({ issuer: `${base}/`, ...CLIENT });
});
after(() => {
  server.closeAllConnections();
  server.close();
});

const nowS = () => Math.floor(Date.now() / 1000);
const sign = (claims: JWTPayload) =>
  new SignJWT({ nonce: NONCE, email: 'Ana@Mier.test', email_verified: true, name: 'Ana', ...claims })
    .setProtectedHeader({ alg: ALG, kid: KID })
    .setIssuer(base)
    .setAudience(CLIENT.clientId)
    .setSubject(SUB)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(key);

/** el callback con el id_token que firma el emisor para `claims`. */
async function login(claims: JWTPayload, maxAge?: number) {
  idToken = await sign(claims);
  return client.completeLogin({ code: 'c0de', state: STATE, expectedState: STATE, codeVerifier: 'v', nonce: NONCE, ...(maxAge !== undefined ? { maxAge } : {}) });
}

test('sin max_age: los claims de siempre; authTime solo si el id_token trae un auth_time numérico, sea de cuando sea', async () => {
  const plain = await login({});
  assert.deepEqual(plain, { sub: SUB, email: 'ana@mier.test', emailVerified: true, name: 'Ana', picture: null, idToken });
  assert.ok(!('authTime' in plain));
  const old = nowS() - 30 * 24 * 60 * MINUTE_S;
  assert.equal((await login({ auth_time: old })).authTime, old);
  assert.ok(!('authTime' in (await login({ auth_time: 'ayer' }))));
  const sent = tokenRequests.at(-1)!;
  assert.deepEqual([sent.get('grant_type'), sent.get('code'), sent.get('code_verifier')], ['authorization_code', 'c0de', 'v']);
});

test('beginLogin: max_age solo si se pide; LoginStart no lo lleva (lo que guarda el navegador no decide la frescura)', async () => {
  const plain = await client.beginLogin();
  assert.equal(new URL(plain.url).searchParams.get('max_age'), null);
  for (const maxAge of [0, 5 * MINUTE_S]) {
    const start = await client.beginLogin({ maxAge });
    assert.equal(new URL(start.url).searchParams.get('max_age'), String(maxAge));
    assert.deepEqual(Object.keys(start).sort(), ['codeVerifier', 'nonce', 'state', 'url']);
  }
});

test('el maxAge del servidor manda: un auth_time viejo no pasa aunque el login arrancara sin max_age (url editada)', async () => {
  const SERVER_MAX_AGE = 5 * MINUTE_S;
  const start = await client.beginLogin();
  idToken = await sign({ auth_time: nowS() - 2 * SERVER_MAX_AGE });
  const back = { code: 'c0de', state: start.state, expectedState: start.state, codeVerifier: start.codeVerifier, nonce: NONCE };
  await assert.rejects(client.completeLogin({ ...back, maxAge: SERVER_MAX_AGE }), /max_age/);
  assert.equal((await client.completeLogin(back)).sub, SUB, 'sin maxAge del servidor, el login de siempre');
});

test('con max_age: auth_time obligatorio y dentro de max_age con su margen, nunca del futuro', async () => {
  const MAX_AGE = 5 * MINUTE_S;
  await assert.rejects(login({}, MAX_AGE), /auth_time/);
  await assert.rejects(login({ auth_time: String(nowS()) }, MAX_AGE), /auth_time/);
  const fresh = nowS() - 2 * MINUTE_S;
  assert.equal((await login({ auth_time: fresh }, MAX_AGE)).authTime, fresh);
  assert.equal((await login({ auth_time: nowS() - MAX_AGE - SKEW_S + 5 }, MAX_AGE)).sub, SUB, 'dentro del margen');
  await assert.rejects(login({ auth_time: nowS() - MAX_AGE - SKEW_S - 5 }, MAX_AGE), /max_age/);
  assert.equal((await login({ auth_time: nowS() - 5 }, 0)).sub, SUB, 'max_age=0: el login de hace un momento');
  await assert.rejects(login({ auth_time: nowS() + 10 * MINUTE_S }, MAX_AGE), /max_age/);
});

test('maxAge que no es un entero ≥ 0 (NaN, "300", -1, 1.5, Infinity): beginLogin y completeLogin lanzan', async () => {
  const tokensBefore = tokenRequests.length;
  for (const maxAge of [NaN, '300' as unknown as number, -1, 1.5, Infinity]) {
    await assert.rejects(client.beginLogin({ maxAge }), /maxAge/);
    await assert.rejects(login({ auth_time: nowS() - 30 * 24 * 60 * MINUTE_S }, maxAge), /maxAge/);
  }
  assert.equal(tokenRequests.length, tokensBefore, 'ni llega a canjear el code');
});

test('lo de siempre sigue: state y nonce que no coinciden', async () => {
  await assert.rejects(client.completeLogin({ code: 'c', state: 'otro', expectedState: STATE, codeVerifier: 'v', nonce: NONCE }), /state/);
  idToken = await sign({ nonce: 'otro' });
  await assert.rejects(client.completeLogin({ code: 'c', state: STATE, expectedState: STATE, codeVerifier: 'v', nonce: NONCE }), /nonce/);
});
