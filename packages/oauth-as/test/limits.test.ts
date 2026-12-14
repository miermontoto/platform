// los topes propios del servidor (va en la raíz, fuera del de /api de core-api): el cuerpo de register, token y la
// decisión, con content-length o chunked, y el tope por ip de /token, que corre antes de leer el cuerpo.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OAUTH_BODY_MAX_BYTES, TOKEN_PER_IP_PER_HOUR } from '../src/index.js';
import { DCR_LIMITS } from '../src/constants.js';
import { LOOPBACK, createHarness, errorOf, postForm, postJson, register, session } from './helpers.js';

const OVER = 'x'.repeat(OAUTH_BODY_MAX_BYTES);
// el mismo cuerpo sin content-length: un stream que el tope tiene que cortar leyendo.
const chunked = (body: string, headers: Record<string, string>): RequestInit =>
  ({
    method: 'POST',
    headers,
    body: new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode(body));
        ctrl.close();
      },
    }),
    duplex: 'half',
  }) as RequestInit;
const sized = (init: RequestInit): RequestInit => ({ ...init, headers: { ...(init.headers as Record<string, string>), 'content-length': String(Buffer.byteLength(String(init.body))) } });

test('cuerpo: register, token y la decisión cortan pasado OAUTH_BODY_MAX_BYTES (con content-length o chunked); el dcr válido más grande cabe', async () => {
  const h = createHarness({ redirects: 'https' });
  const decision = { ...session(h.userA), 'sec-fetch-site': 'same-origin' };
  const cases: [string, RequestInit][] = [
    ['/oauth/register', postJson({ client_name: OVER, redirect_uris: [LOOPBACK] })],
    ['/oauth/token', postForm({ grant_type: 'refresh_token', refresh_token: OVER, client_id: 'x' })],
    ['/oauth/authorize/decision', postJson({ request: OVER, action: 'approve', csrf: 'x' }, decision)],
  ];
  for (const [path, init] of cases) {
    for (const [how, req] of [
      ['content-length', sized(init)],
      ['chunked', chunked(String(init.body), init.headers as Record<string, string>)],
    ] as const) {
      const res = await h.app.request(path, req);
      assert.equal(res.status, 413, `${path} ${how}`);
      assert.equal(await errorOf(res), 'invalid_request', `${path} ${how}`);
      assert.equal(res.headers.get('cache-control'), 'no-store', `${path} ${how}`);
    }
  }
  const uris = Array.from({ length: DCR_LIMITS.redirectUris }, (_, i) => `https://app${i}.example/${'a'.repeat(DCR_LIMITS.uriChars - 30)}`);
  const largest = { client_name: 'n'.repeat(DCR_LIMITS.nameChars), redirect_uris: uris };
  assert.ok(JSON.stringify(largest).length > 20 * 1024);
  assert.equal((await h.app.request('/oauth/register', postJson(largest))).status, 201);
});

test('/token: tope por ip (un ipv6 por su /64) con retry-after, antes de leer el cuerpo; el barrido lo cuenta', async () => {
  const h = createHarness();
  const from = (ip: string, body: Record<string, string> = { grant_type: 'nope' }) => h.app.request('/oauth/token', postForm(body, { 'x-real-ip': ip }));
  for (let i = 0; i < TOKEN_PER_IP_PER_HOUR; i++) assert.equal((await from(i % 2 ? '2001:db8:1:2::1' : '2001:db8:1:2:ffff::9')).status, 400);
  const limited = await from('2001:0db8:0001:0002::abcd');
  assert.equal(limited.status, 429, 'mismo /64');
  assert.equal(await errorOf(limited), 'temporarily_unavailable');
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal((await from('2001:db8:1:2::1', { grant_type: 'nope', pad: OVER })).status, 429, 'el tope antes que el cuerpo');
  assert.equal((await from('2001:db8:1:3::1')).status, 400, 'otro /64');
  assert.equal((await register(h, [LOOPBACK], { 'x-real-ip': '2001:db8:1:2::1' })).status, 201, 'el de /token no gasta el del dcr');
  assert.equal(h.as.sweep().rateLimitKeys, 0, 'ventanas aún abiertas');
});
