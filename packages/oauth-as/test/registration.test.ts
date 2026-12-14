// metadata (rfc 8414 / 9728) en el propio origen, dcr con las dos políticas de redirect y su tope por ip (ipv6 por /64),
// y el helper con el que la pantalla de consent decide si navegar.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rateLimitKey } from '../src/index.js';
import { safeRedirectTarget } from '../src/redirects.js';
import { BASE, LOOPBACK, MCP_RESOURCE, OOB, RUNNER_RESOURCE, createHarness, errorOf, register } from './helpers.js';

test('metadata: endpoints en el propio origen, s256, clientes públicos y 9728 de cada audiencia (el servidor, solo en la pedible)', async () => {
  const h = createHarness();
  const as = (await (await h.app.request('/.well-known/oauth-authorization-server')).json()) as Record<string, unknown>;
  assert.equal(as.issuer, BASE);
  assert.equal(as.registration_endpoint, `${BASE}/oauth/register`);
  assert.equal(as.authorization_endpoint, `${BASE}/oauth/authorize`);
  assert.equal(as.token_endpoint, `${BASE}/oauth/token`);
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(as.token_endpoint_auth_methods_supported, ['none']);
  assert.deepEqual(as.grant_types_supported, ['authorization_code', 'refresh_token']);

  const prm = (await (await h.app.request('/.well-known/oauth-protected-resource/api/runner')).json()) as Record<string, unknown>;
  assert.equal(prm.resource, RUNNER_RESOURCE);
  assert.deepEqual(prm.authorization_servers, [BASE]);
  assert.deepEqual(prm.bearer_methods_supported, ['header']);
  // /mcp solo se acuña por run: su metadata existe (el 401 del mcp apunta a ella) sin anunciar este servidor.
  const runOnly = await h.app.request('/.well-known/oauth-protected-resource/mcp');
  assert.equal(runOnly.status, 200);
  assert.deepEqual(await runOnly.json(), { resource: MCP_RESOURCE, bearer_methods_supported: ['header'] });
});

test("dcr 'runner': solo la página oob exacta del origen y http loopback en /callback", async () => {
  const h = createHarness();
  const rejected = [
    'javascript:alert(document.domain)//',
    'data:text/html,<script>alert(1)</script>',
    'http://evil.example/callback',
    'https://claude.ai/api/mcp/auth_callback',
    'https://evil.example/oauth/authorized',
    `${OOB}?x=1`,
    `${OOB}#frag`,
    'http://127.0.0.1:9/other',
    'http://user:pw@127.0.0.1:9/callback',
  ];
  for (const uri of rejected) {
    const res = await register(h, [LOOPBACK, uri]);
    assert.equal(res.status, 400, uri);
    assert.equal(await errorOf(res), 'invalid_redirect_uri', uri);
  }
  for (const uris of [[OOB, LOOPBACK], ['http://localhost:1/callback'], ['http://[::1]:1/callback']]) {
    const res = await register(h, uris);
    assert.equal(res.status, 201, uris.join());
    const body = (await res.json()) as Record<string, unknown>;
    assert.match(String(body.client_id), /^ocl_/);
    assert.equal(body.token_endpoint_auth_method, 'none');
    assert.deepEqual(body.redirect_uris, uris);
  }
});

test("dcr 'https': https y loopback; javascript:, data: y http no loopback fuera", async () => {
  const h = createHarness({ redirects: 'https' });
  for (const uri of ['javascript:alert(1)//', 'data:text/html,x', 'http://evil.example/cb', 'https://ok.example/cb#f', 'ftp://x/cb']) {
    const res = await register(h, [uri]);
    assert.equal(res.status, 400, uri);
    assert.equal(await errorOf(res), 'invalid_redirect_uri', uri);
  }
  for (const uri of ['https://claude.ai/api/mcp/auth_callback', 'http://localhost:3118/callback', 'http://127.0.0.1:9/any/path']) {
    assert.equal((await register(h, [uri])).status, 201, uri);
  }
});

test('dcr: solo clientes públicos, metadata válida y sin redirect_uris no hay registro', async () => {
  const h = createHarness();
  const post = (body: unknown) => h.app.request('/oauth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal(await errorOf(await post({ redirect_uris: [LOOPBACK], token_endpoint_auth_method: 'client_secret_basic' })), 'invalid_client_metadata');
  assert.equal(await errorOf(await post({ redirect_uris: [LOOPBACK], grant_types: ['implicit'] })), 'invalid_client_metadata');
  assert.equal(await errorOf(await post({ redirect_uris: [LOOPBACK], response_types: ['token'] })), 'invalid_client_metadata');
  assert.equal(await errorOf(await post({ redirect_uris: [] })), 'invalid_redirect_uri');
  assert.equal(await errorOf(await post({ client_name: 'x' })), 'invalid_redirect_uri');
  assert.equal((await h.app.request('/oauth/register', { method: 'POST', body: 'nope' })).status, 400);
});

test('clave del tope: ipv4 tal cual, ipv4-mapped como su ipv4, ipv6 por su /64 y lo ilegible crudo', () => {
  const cases: [string, string][] = [
    ['203.0.113.9', '203.0.113.9'],
    ['::ffff:203.0.113.9', '203.0.113.9'],
    ['::FFFF:cb00:7109', '203.0.113.9'],
    ['2001:db8:1:2::1', '2001:db8:1:2::/64'],
    ['2001:0DB8:0001:0002:ffff:ffff:ffff:ffff', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['fe80::1%eth0', 'fe80:0:0:0::/64'],
    ['::ffff:203.0.113.9%eth0', '203.0.113.9'],
    ['1:2:3::4.5.6.7', '1:2:3:0::/64'],
    ['::1', '0:0:0:0::/64'],
    ['local', 'local'],
    ['2001:db8::/64', '2001:db8::/64'],
  ];
  cases.forEach(([ip, key]) => assert.equal(rateLimitKey(ip), key, ip));
});

test('dcr: el tope ipv6 es por /64 (con zona o sin ceros) y un ipv4-mapped cuenta como su ipv4', async () => {
  const h = createHarness({ perIpPerHour: 2 });
  const from = (ip: string) => register(h, [LOOPBACK], { 'x-real-ip': ip });
  assert.equal((await from('2001:db8:1:2::1')).status, 201);
  assert.equal((await from('2001:db8:1:2:ffff:ffff:ffff:ffff')).status, 201);
  assert.equal((await from('2001:0db8:0001:0002::abcd%eth0')).status, 429, 'mismo /64');
  assert.equal((await from('2001:db8:1:3::1')).status, 201, 'otro /64');
  assert.equal((await from('::ffff:203.0.113.9')).status, 201);
  assert.equal((await from('203.0.113.9')).status, 201);
  assert.equal((await from('::ffff:cb00:7109')).status, 429, 'el mapped es su ipv4');
});

test('dcr: tope por x-real-ip con retry-after; un x-forwarded-for falseado no abre otro', async () => {
  const h = createHarness({ perIpPerHour: 2 });
  const from = (ip: string, spoofed: string) => register(h, [LOOPBACK], { 'x-real-ip': ip, 'x-forwarded-for': `${spoofed}, 10.0.0.1` });
  assert.equal((await from('203.0.113.5', '198.51.100.1')).status, 201);
  assert.equal((await from('203.0.113.5', '198.51.100.2')).status, 201);
  const limited = await from('203.0.113.5', '198.51.100.3');
  assert.equal(limited.status, 429, 'el mismo x-real-ip comparte tope aunque cambie el x-forwarded-for');
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal((await from('203.0.113.6', '198.51.100.3')).status, 201);
});

test('safeRedirectTarget: la pantalla solo navega a destinos de la política', () => {
  assert.equal(safeRedirectTarget(`${OOB}?code=abc`, 'runner', BASE), `${OOB}?code=abc`);
  assert.ok(safeRedirectTarget(`${LOOPBACK}?code=abc&state=s`, 'runner', BASE));
  for (const to of ['javascript:alert(1)//', 'data:text/html,x', 'https://evil.example/oauth/authorized?code=x', 'http://evil.example/callback?code=x', 'nope']) {
    assert.equal(safeRedirectTarget(to, 'runner', BASE), null, to);
  }
  assert.ok(safeRedirectTarget('https://claude.ai/cb?code=x', 'https', BASE));
  assert.equal(safeRedirectTarget('javascript:alert(1)//', 'https', BASE), null);
  assert.equal(safeRedirectTarget('http://evil.example/cb?code=x', 'https', BASE), null);
});
