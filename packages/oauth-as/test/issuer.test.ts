// TokenIssuer: audiencias separadas (/mcp frente a /api/runner), tokens per-run ligados a (run, segmento)
// y revocables, desvinculación de un cliente, caducidad y el barrido.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { createHarness, pairDaemon, refresh, register, LOOPBACK, errorOf } from './helpers.js';

const DAY_MS = 24 * 60 * 60_000;

test('audiencias: el token de la máquina no vale en /mcp y el per-run de /mcp no vale en el runner', async () => {
  const h = createHarness();
  const { clientId, tokens } = await pairDaemon(h, h.userA);
  assert.ok(h.as.tokens.validate(tokens.access_token, 'runner'));
  assert.equal(h.as.tokens.validate(tokens.access_token, 'mcp'), null);

  const run = h.as.tokens.issueRunToken({ userId: h.userA, clientId, scope: 'run', grant: { approvedBy: h.userA } }, { runId: 7, segment: 2, audience: 'mcp', ttlMs: DAY_MS });
  assert.match(run.token, /^oat_/);
  const validated = h.as.tokens.validate(run.token, 'mcp');
  assert.deepEqual(
    { runId: validated?.runId, segment: validated?.segment, scope: validated?.scope, grant: validated?.grant, audience: validated?.audience },
    { runId: 7, segment: 2, scope: 'run', grant: { approvedBy: h.userA }, audience: 'mcp' },
  );
  assert.ok(Math.abs((validated?.expiresAt ?? 0) - (Date.now() + DAY_MS)) < 5_000);
  assert.equal(h.as.tokens.validate(run.token, 'runner'), null);
  assert.equal(h.as.tokens.validate('oat_inexistente', 'mcp'), null);
  assert.equal(h.as.tokens.validate('', 'mcp'), null);

  const subject = { userId: h.userA, clientId, grant: { approvedBy: h.userA } };
  assert.throws(() => h.as.tokens.issueRunToken(subject, { runId: 1, segment: 1, audience: 'otra', ttlMs: DAY_MS }), /audiencia desconocida/);
  assert.throws(() => h.as.tokens.issueRunToken(subject, { runId: 1, segment: 1, audience: 'mcp', ttlMs: 0 }), /ttlMs/);
});

test('revokeRun: cae el token de ese run, los de otros runs siguen', async () => {
  const h = createHarness();
  const { clientId } = await pairDaemon(h, h.userA);
  const subject = { userId: h.userA, clientId, grant: { approvedBy: h.userA } };
  const issue = (runId: number, segment: number) => h.as.tokens.issueRunToken(subject, { runId, segment, audience: 'mcp', ttlMs: DAY_MS }).token;
  const [s1, s2, other] = [issue(7, 1), issue(7, 2), issue(8, 1)];
  assert.equal(h.as.tokens.revokeRun(7), 2);
  assert.equal(h.as.tokens.validate(s1, 'mcp'), null);
  assert.equal(h.as.tokens.validate(s2, 'mcp'), null);
  assert.equal(h.as.tokens.validate(other, 'mcp')?.runId, 8);
  assert.equal(h.as.tokens.revokeRun(7), 0);
});

test('revokeClient: desvincula a un usuario de un cliente (refresh, access y per-run); los demás usuarios siguen', async () => {
  const h = createHarness();
  const a = await pairDaemon(h, h.userA);
  const b = await pairDaemon(h, h.userB, a.clientId);
  const run = h.as.tokens.issueRunToken({ userId: h.userA, clientId: a.clientId, grant: { approvedBy: h.userA } }, { runId: 9, segment: 1, audience: 'mcp', ttlMs: DAY_MS });
  assert.ok(h.as.tokens.revokeClient(h.userA, a.clientId) >= 3);
  assert.equal(h.as.tokens.validate(a.tokens.access_token, 'runner'), null);
  assert.equal(h.as.tokens.validate(run.token, 'mcp'), null);
  assert.equal(await errorOf(await refresh(h, a.tokens.refresh_token, a.clientId)), 'invalid_grant');
  assert.ok(h.as.tokens.validate(b.tokens.access_token, 'runner'));
  assert.equal((await refresh(h, b.tokens.refresh_token, a.clientId)).status, 200);
});

test('caducidad y barrido: access y per-run caducan, el refresh rotado vive hasta su fin y los clientes sin uso se van', async () => {
  const h = createHarness();
  const { clientId, tokens } = await pairDaemon(h, h.userA);
  const unused = (await (await register(h, [LOOPBACK])).json()) as { client_id: string };
  const run = h.as.tokens.issueRunToken({ userId: h.userA, clientId, grant: { approvedBy: h.userA } }, { runId: 1, segment: 1, audience: 'mcp', ttlMs: 1_000 });

  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    mock.timers.tick(1_001);
    assert.equal(h.as.tokens.validate(run.token, 'mcp'), null);
    assert.ok(h.as.tokens.validate(tokens.access_token, 'runner'));
    mock.timers.tick(60 * 60_000);
    assert.equal(h.as.tokens.validate(tokens.access_token, 'runner'), null);
    const early = h.as.sweep();
    assert.equal(early.accessTokens, 2);
    assert.equal(early.codes, 1, 'el code canjeado se va al caducar');
    assert.equal(early.refreshTokens, 0, 'el refresh sigue vivo 30 días');
    assert.equal(early.clients, 0);

    mock.timers.tick(31 * DAY_MS);
    const late = h.as.sweep();
    assert.equal(late.refreshTokens, 1);
    assert.equal(late.clients, 1, 'solo el cliente que nunca emitió nada');
    assert.ok(h.sqlite.prepare('select 1 from oauth_client where client_id = ?').get(clientId));
    assert.equal(h.sqlite.prepare('select 1 from oauth_client where client_id = ?').get(unused.client_id), undefined);
  } finally {
    mock.timers.reset();
  }
});
