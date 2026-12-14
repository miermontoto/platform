// authorize y consent: validación sin redirigir nunca a un destino sin verificar, tope por ip, consents
// pendientes acotados por cliente y en total (un flood se pisa a sí mismo), la vista para la pantalla
// del host y una decisión ligada a la sesión (csrf, sec-fetch-site, json o form) de un solo uso.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { PendingConsents } from '../src/consent.js';
import { AUTHORIZE_PER_IP_PER_HOUR, CONSENT_MAX_PENDING, CONSENT_MAX_PENDING_PER_CLIENT, OAUTH_TTL_MS } from '../src/constants.js';
import {
  LOOPBACK,
  MCP_RESOURCE,
  OOB,
  authorizePath,
  approve,
  createHarness,
  decide,
  errorOf,
  pkce,
  postForm,
  postJson,
  registerClient,
  session,
  startConsent,
  tables,
} from './helpers.js';

test('authorize: tope por x-real-ip con retry-after, aunque el authorize sea inválido; otra ip sigue', async () => {
  const h = createHarness();
  const clientId = await registerClient(h);
  const path = authorizePath({ clientId, challenge: pkce().challenge });
  const from = (ip: string, spoofed = '198.51.100.1') => h.app.request(path, { headers: { 'x-real-ip': ip, 'x-forwarded-for': spoofed } });
  const burst = await Promise.all(Array.from({ length: AUTHORIZE_PER_IP_PER_HOUR }, (_, i) => from('203.0.113.7', `198.51.100.${i}`)));
  assert.ok(burst.every((res) => res.status === 200));
  const limited = await from('203.0.113.7', '198.51.100.250');
  assert.equal(limited.status, 429);
  assert.equal(await errorOf(limited), 'temporarily_unavailable');
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal((await h.app.request('/oauth/authorize?client_id=x', { headers: { 'x-real-ip': '203.0.113.7' } })).status, 429);
  assert.equal((await from('203.0.113.8')).status, 200);
});

const PER_CLIENT = CONSENT_MAX_PENDING_PER_CLIENT;
const live = (consents: PendingConsents, ids: string[]) => ids.filter((id) => consents.peek(id) !== null);

test('consents: sobre el tope de un cliente cae su propio más viejo, nunca el consent de otro', () => {
  const consents = new PendingConsents();
  const real = consents.create('ocl_real', 'q=real');
  const flood = Array.from({ length: PER_CLIENT * 3 }, (_, i) => consents.create('ocl_flood', `q=${i}`));
  assert.equal(consents.peek(real), 'q=real');
  assert.deepEqual(live(consents, flood), flood.slice(-PER_CLIENT), 'el flood conserva solo sus últimos');
});

test('consents: lleno el tope global cae el más viejo del cliente con más pendientes, no la vinculación de otro', () => {
  const consents = new PendingConsents();
  const real = consents.create('ocl_real', 'q=real');
  const flood = Array.from({ length: CONSENT_MAX_PENDING * 2 }, (_, i) => consents.create(`ocl_flood_${Math.floor(i / PER_CLIENT)}`, `q=${i}`));
  assert.equal(consents.peek(real), 'q=real');
  assert.equal(live(consents, flood).length, CONSENT_MAX_PENDING - 1, 'el tope global se respeta y todo lo que cae es del flood');
  assert.equal(live(consents, flood.slice(-1)).length, 1, 'el nuevo entra');
});

test('consents: lleno el tope global, antes que un consent vivo cae uno caducado', () => {
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    const consents = new PendingConsents();
    consents.create('ocl_stale', 'q=stale');
    mock.timers.tick(OAUTH_TTL_MS.consent);
    const fresh = Array.from({ length: CONSENT_MAX_PENDING - 1 }, (_, i) => consents.create(`ocl_${Math.floor(i / PER_CLIENT)}`, `q=${i}`));
    consents.create('ocl_new', 'q=new');
    assert.equal(live(consents, fresh).length, fresh.length);
  } finally {
    mock.timers.reset();
  }
});

test('authorize: el flood de un cliente no echa el consent pendiente de otro', async () => {
  const h = createHarness();
  const real = await registerClient(h);
  const flooder = await registerClient(h);
  const detail = await startConsent(h, { clientId: real, challenge: pkce().challenge }, h.userA);
  const flood = await Promise.all(
    Array.from({ length: PER_CLIENT + 1 }, () => h.app.request(authorizePath({ clientId: flooder, challenge: pkce().challenge }))),
  );
  assert.ok(flood.every((res) => res.status === 200));
  assert.equal((await h.app.request(`/oauth/authorize/requests/${detail.request}`)).status, 200);
});

test('authorize: params inválidos dan error json, nunca redirect', async () => {
  const h = createHarness();
  const clientId = await registerClient(h);
  const { challenge } = pkce();
  const cases: [Parameters<typeof authorizePath>[0], string][] = [
    [{ clientId: 'ocl_nope', challenge }, 'invalid_client'],
    [{ clientId, challenge, redirectUri: 'http://127.0.0.1:1/otra' }, 'invalid_request'],
    [{ clientId, challenge, redirectUri: 'https://evil.example/callback' }, 'invalid_request'],
    [{ clientId, challenge, method: 'plain' }, 'invalid_request'],
    [{ clientId, challenge: 'corto' }, 'invalid_request'],
    [{ clientId, challenge, resource: MCP_RESOURCE }, 'invalid_target'],
    [{ clientId, challenge, resource: 'https://otro.test/api/runner' }, 'invalid_target'],
    [{ clientId, challenge, scope: 'mcp:write' }, 'invalid_scope'],
  ];
  for (const [params, error] of cases) {
    const res = await h.app.request(authorizePath(params), { headers: session(h.userA) });
    assert.equal(res.status, 400, JSON.stringify(params));
    assert.equal(res.headers.get('location'), null);
    assert.equal(await errorOf(res), error, JSON.stringify(params));
  }
  const token = await h.app.request(authorizePath({ clientId, challenge }).replace('response_type=code', 'response_type=token'));
  assert.equal(await errorOf(token), 'unsupported_response_type');
});

test('authorize: un redirect guardado fuera de la política (cliente anterior a la regla) da 400', async () => {
  const h = createHarness();
  const { challenge } = pkce();
  for (const uri of ['javascript:alert(1)//', 'data:text/html,x', 'http://evil.example/callback']) {
    const clientId = `ocl_legacy_${uri.length}`;
    h.db.insert(tables.clients).values({ clientId, name: 'legacy', redirectUrisJson: JSON.stringify([uri]), grantTypesJson: '[]', createdAt: new Date() }).run();
    const res = await h.app.request(authorizePath({ clientId, challenge, redirectUri: uri }), { headers: session(h.userA) });
    assert.equal(res.status, 400, uri);
    assert.equal(res.headers.get('location'), null);
  }
});

test('la vista del consent: cliente, antigüedad del dcr, destino, audiencia y csrf solo con sesión', async () => {
  const h = createHarness();
  const clientId = await registerClient(h);
  const { challenge } = pkce();
  const detail = await startConsent(h, { clientId, challenge, resource: null }, h.userA);
  assert.equal(detail.client.id, clientId);
  assert.equal(detail.client.name, 'duckhunt-runner (test)');
  assert.ok(Date.now() - detail.client.registeredAt < 60_000);
  assert.deepEqual(detail.redirect, { origin: 'http://127.0.0.1:43123', oob: false });
  assert.equal(detail.audience, 'runner', 'sin resource, la primera audiencia pedible');
  assert.deepEqual(detail.scopes, []);
  assert.deepEqual(detail.user, { id: h.userA, label: `user ${h.userA}` });
  assert.ok(detail.csrf);

  const anon = (await (await h.app.request(`/oauth/authorize/requests/${detail.request}`)).json()) as typeof detail;
  assert.equal(anon.user, null);
  assert.equal(anon.csrf, null);
  const signed = (await (await h.app.request(`/oauth/authorize/requests/${detail.request}`, { headers: session(h.userA) })).json()) as typeof detail;
  assert.equal(signed.csrf, detail.csrf, 'el detalle no consume ni cambia el csrf');
  assert.equal((await h.app.request('/oauth/authorize/requests/nope')).status, 404);

  const oob = await startConsent(h, { clientId, challenge, redirectUri: OOB }, h.userA);
  assert.equal(oob.redirect.oob, true);
});

test('decisión: json o form, sesión, csrf de esa sesión y mismo origen; de un solo uso', async () => {
  const h = createHarness();
  const clientId = await registerClient(h);
  const { challenge } = pkce();
  const detail = await startConsent(h, { clientId, challenge }, h.userA);
  const url = '/oauth/authorize/decision';
  const body = { request: detail.request, action: 'approve', csrf: detail.csrf };

  const text = await h.app.request(url, { method: 'POST', headers: { ...session(h.userA), 'content-type': 'text/plain' }, body: JSON.stringify(body) });
  assert.equal(text.status, 415);
  assert.equal((await h.app.request(url, postJson(body))).status, 401, 'sin sesión');
  assert.equal((await h.app.request(url, postJson({ ...body, csrf: 'x' }, session(h.userA)))).status, 403, 'csrf ajeno');
  assert.equal((await h.app.request(url, postJson(body, session(h.userB)))).status, 403, 'el csrf es de la sesión que leyó el detalle');
  assert.equal((await h.app.request(url, postJson(body, { ...session(h.userA), 'sec-fetch-site': 'cross-site' }))).status, 403);
  assert.equal((await h.app.request(url, postJson({ ...body, action: 'maybe' }, session(h.userA)))).status, 400);

  const back = await approve(h, detail, h.userA);
  assert.equal(`${back.origin}${back.pathname}`, LOOPBACK);
  assert.match(back.searchParams.get('code') ?? '', /^oac_/);
  assert.equal(back.searchParams.get('state'), 'st-1');
  assert.equal((await decide(h, detail, h.userA)).status, 404, 'single-use');

  const denied = await startConsent(h, { clientId, challenge, state: 'st-2' }, h.userA);
  const deny = await decide(h, denied, h.userA, { action: 'deny' });
  const to = new URL(((await deny.json()) as { redirectTo: string }).redirectTo);
  assert.equal(to.searchParams.get('error'), 'access_denied');
  assert.equal(to.searchParams.get('state'), 'st-2');
  assert.equal(to.searchParams.get('code'), null);

  const viaForm = await startConsent(h, { clientId, challenge, redirectUri: OOB }, h.userA);
  const form = await h.app.request(url, postForm({ request: viaForm.request, action: 'approve', csrf: viaForm.csrf ?? '' }, session(h.userA)));
  assert.equal(form.status, 303, 'una pantalla sin js decide con un form');
  assert.ok(form.headers.get('location')?.startsWith(`${OOB}?code=oac_`));
});

test('decisión: re-valida la política (el origen cambió desde el consent) y el grant del host puede rechazar sin consumir', async () => {
  let refuse = true;
  const h = createHarness({ grant: (_c, req) => (refuse ? { error: 'step_up_required' } : { grant: { approvedBy: req.user.id }, scope: '' }) });
  const clientId = await registerClient(h);
  const { challenge } = pkce();

  // sin resource: lo único que depende del origen es la página oob.
  const oob = await startConsent(h, { clientId, challenge, redirectUri: OOB, resource: null }, h.userA);
  h.state.base = 'https://otro.test';
  const moved = await decide(h, oob, h.userA);
  assert.equal(moved.status, 400, 'la página oob ya no es del propio origen');
  assert.match(((await moved.json()) as { error_description: string }).error_description, /política/);
  h.state.base = 'https://app.test';

  const detail = await startConsent(h, { clientId, challenge }, h.userA);
  const refused = await decide(h, detail, h.userA);
  assert.equal(refused.status, 403);
  assert.equal(await errorOf(refused), 'step_up_required');
  refuse = false;
  assert.equal((await decide(h, detail, h.userA)).status, 200, 'el rechazo del host no consumió el consent');
});

test('onConsent: cada consent aprobado avisa antes de su code (también al grant del host que rechaza, no); denegar no avisa; un listener que lanza deja el consent sin code', async () => {
  let refuse = false;
  const h = createHarness({ grant: (_c, req) => (refuse ? { error: 'step_up_required' } : { grant: { approvedBy: req.user.id } }) });
  const codesOf = (userId: number) => h.db.select().from(tables.codes).all().filter((c) => c.userId === userId).length;
  const seen: { userId: number; clientId: string; audience: string; codes: number }[] = [];
  const off = h.as.tokens.onConsent((c) => seen.push({ ...c, codes: codesOf(c.userId) }));
  const clientId = await registerClient(h);
  const { challenge } = pkce();
  const consent = (userId: number, resource?: string) => startConsent(h, { clientId, challenge, ...(resource ? { resource } : {}) }, userId);

  await approve(h, await consent(h.userA), h.userA);
  assert.deepEqual(seen, [{ userId: h.userA, clientId, audience: 'runner', codes: 0 }], 'antes de emitir el code');
  assert.equal(codesOf(h.userA), 1);
  await decide(h, await consent(h.userA), h.userA, { action: 'deny' });
  refuse = true;
  assert.equal((await decide(h, await consent(h.userA), h.userA)).status, 403);
  assert.equal(seen.length, 1, 'ni denegar ni un grant rechazado avisan');

  refuse = false;
  off();
  h.as.tokens.onConsent(() => {
    throw new Error('caída');
  });
  const failing = await consent(h.userB);
  assert.equal((await decide(h, failing, h.userB)).status, 500);
  assert.equal(codesOf(h.userB), 0, 'sin code');
  assert.equal((await decide(h, failing, h.userB)).status, 404, 'consumido: se repite el flujo');
  assert.equal(seen.length, 1, 'la baja quita el listener');
});

test('página out-of-band: el host recibe el code saneado, el error o connected', async () => {
  const h = createHarness();
  const view = async (qs: string) => (await (await h.app.request(`/oauth/authorized?${qs}`)).json()) as Record<string, unknown>;
  assert.deepEqual(await view('code=oac_abc-123'), { kind: 'code', code: 'oac_abc-123', error: null, connected: false });
  assert.deepEqual(await view('error=access_denied'), { kind: 'code', code: null, error: 'access_denied', connected: false });
  assert.deepEqual(await view('connected=1'), { kind: 'code', code: null, error: null, connected: true });
  assert.deepEqual(await view('code=<script>&error=x"y'), { kind: 'code', code: null, error: null, connected: false });
});
