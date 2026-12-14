// createRunnerHost por el cable v0 sobre sqlite y oauth-as de verdad: la puerta de cada ruta, el discovery, el orden del
// claim (pending → paused, minFeatures, tope de máquinas, slots, requires), lease, events, result, unpair y adjuntos.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eq } from 'drizzle-orm';
import { RUNNER_PROTOCOL_HEADER, V0_ATTACHMENTS_DIR_TOKEN, V0_ENDPOINT, V0_FEATURE, V0_OPTIONAL_ENDPOINT, V0_REQUEST_BYTES_MAX } from '@platform/runner-protocol';
import { MESSAGE_KIND, RESULT_ACTION, RUN_STATUS, RUNNER_HOST_ERROR, RUNNER_HOST_MOUNT, V0_HOST_LIMITS } from '../src/index.js';
import { announce, BASE, claim, harness, machine, MIN, policy, prompts, rhTables, runToken, type Harness } from './host-harness.js';

const errorOf = async (res: Response) => ((await res.json()) as { error: { code: string; message: string } }).error;

test('puerta: cabecera de versión, bearer de la audiencia del runner, tope tras el bearer y forma antes del esquema', async () => {
  const h = harness();
  const d = await h.pair(h.userA);
  const noHeader = await h.v0('/claim', d.bearer, announce(), { [RUNNER_PROTOCOL_HEADER]: '1' });
  assert.equal(noHeader.status, 400);
  assert.equal(noHeader.headers.get(RUNNER_PROTOCOL_HEADER), '0');
  assert.equal((await errorOf(noHeader)).code, 'protocol_version_unsupported');
  for (const bearer of ['', 'nope', (await h.pair(h.userA, `${BASE}/mcp`)).bearer]) {
    const res = await h.v0('/claim', bearer, announce());
    assert.equal(res.status, 401, bearer);
    assert.equal((await errorOf(res)).code, 'unauthorized');
  }
  const huge = JSON.stringify({ pad: 'x'.repeat(V0_REQUEST_BYTES_MAX) });
  assert.equal((await h.v0('/claim', 'nope', huge)).status, 401, 'sin token no se lee el cuerpo');
  const big = await h.v0('/claim', d.bearer, huge);
  assert.equal(big.status, 413);
  assert.equal((await errorOf(big)).code, 'payload_too_large');
  assert.equal((await errorOf(await h.v0('/claim', d.bearer, '{nope'))).code, 'invalid_request');
  const deep = await h.v0('/claim', d.bearer, '['.repeat(40) + ']'.repeat(40));
  assert.match((await errorOf(deep)).message, /anidado/);
  const bad = await h.v0('/claim', d.bearer, { ...announce(), runner: { slots: 0 } });
  assert.match((await errorOf(bad)).message, /^runner\./);
  assert.equal((await h.v0('/runs/no.pe/lease', d.bearer, { segment: 1 })).status, 400);
  assert.equal((await errorOf(await h.v0('/runs/r_nope/lease', d.bearer, { segment: 1 }))).code, 'run_not_found');
  const missing = await h.v0('/nada', d.bearer, {});
  assert.deepEqual([missing.status, (await errorOf(missing)).code], [404, 'invalid_request']);
});

test('discovery: lo que el daemon valida (resource, endpoints del mismo origen, topes) y minFeatures ∪ features', async () => {
  const h = harness({ features: [V0_FEATURE.attachments, V0_FEATURE.model] });
  const doc = (await (await h.request('/.well-known/agent-runner')).json()) as Record<string, unknown>;
  assert.equal(doc.resource, `${BASE}${RUNNER_HOST_MOUNT}`);
  assert.equal(doc.issuer, BASE);
  assert.equal(doc.authorization_server_metadata, `${BASE}/.well-known/oauth-authorization-server`);
  assert.equal(doc.oob_redirect_uri, `${BASE}/oauth/authorized`);
  assert.deepEqual(doc.endpoints, V0_ENDPOINT);
  assert.deepEqual(doc.features, [...MIN, V0_FEATURE.attachments]);
  assert.deepEqual(doc.limits, V0_HOST_LIMITS);
  const files = harness({ attachments: { open: () => null } });
  const withFiles = (await (await files.request('/.well-known/agent-runner')).json()) as { endpoints: Record<string, string> };
  assert.equal(withFiles.endpoints.attachment, V0_OPTIONAL_ENDPOINT.attachment);
});

test('claim: la fila nace pending (paused en el cable), upgrade_required sin minFeatures, tope de máquinas por usuario', async () => {
  const machines: number[] = [];
  const h = harness({ events: { run: () => {}, feed: () => {}, question: () => {}, machine: (m) => machines.push(m.id) } });
  h.host.runs.create({ userId: h.userA, kind: 'ping', ext: { subjectId: 7 } });
  const d = await h.pair(h.userA);
  const first = await claim(h, d);
  assert.deepEqual([first.run, first.state, first.runner.paused], [null, 'paused', false]);
  const [row] = h.host.machines.list(h.userA);
  assert.equal(row?.confirmedAt, null);
  assert.equal(row?.label, 'portátil');
  assert.deepEqual(row?.features, MIN);
  assert.deepEqual(machines, [row!.id]);
  h.host.machines.confirm(h.userA, row!.id);
  assert.equal((await claim(h, d, { features: [V0_FEATURE.toolsetV1] })).state, 'upgrade_required');
  const got = await claim(h, d);
  assert.equal(got.run?.prompt, 'first ping');
  assert.equal(h.host.runs.getByPublicId(h.userA, got.run!.id)?.subjectId, 7, 'las columnas de la app viajan');
  h.host.machines.pause(h.userA, row!.id, true);
  assert.equal((await claim(h, d)).state, 'paused');
  await claim(h, await h.pair(h.userA));
  const third = await h.v0('/claim', (await h.pair(h.userA)).bearer, announce());
  assert.equal(third.status, 403);
  assert.equal((await errorOf(third)).code, RUNNER_HOST_ERROR.machineLimit);
  assert.equal((await h.v0('/claim', (await h.pair(h.userB)).bearer, announce())).status, 200, 'el tope es por usuario');
});

test('claim: aislamiento entre usuarios, slots, requires y choose', async () => {
  const h = harness({ policy: { ...policy, choose: (queue) => Math.max(0, queue.findIndex((r) => r.kind === 'meal')) } });
  const a = await machine(h, h.userA, { slots: 2 });
  const b = await machine(h, h.userB);
  const ping = h.host.runs.create({ userId: h.userA, kind: 'ping' });
  const meal = h.host.runs.create({ userId: h.userA, kind: 'meal' });
  const photo = h.host.runs.create({ userId: h.userA, kind: 'meal', requires: [V0_FEATURE.attachments] });
  assert.equal((await claim(h, b)).run, null, 'la cola es del usuario de la credencial');
  const two = { slots: 2 };
  assert.equal((await claim(h, a, two)).run?.id, meal.publicId, 'choose elige; el que exige adjuntos no se ofrece');
  assert.equal((await claim(h, a, two)).run?.id, ping.publicId);
  assert.equal((await claim(h, a, two)).state, 'full');
  for (const [path, body] of [
    [`/runs/${ping.publicId}/lease`, { segment: 1 }],
    [`/runs/${ping.publicId}/events`, { segment: 1, events: [{ seq: 1, kind: 'text', body: 'x' }] }],
    [`/runs/${ping.publicId}/result`, { segment: 1, status: 'done' }],
  ] as const) {
    const res = await h.v0(path, b.bearer, body);
    assert.equal(res.status, 404, path);
    assert.equal((await errorOf(res)).code, 'run_not_found');
  }
  const c = await machine(h, h.userA, { features: [...MIN, V0_FEATURE.attachments] });
  assert.equal((await claim(h, c, { features: [...MIN, V0_FEATURE.attachments] })).run?.id, photo.publicId);
});

const PHOTO = { n: 1, name: 'comida.jpg', size: 3, sha256: 'b'.repeat(64), mimeType: 'image/jpeg' };
const WITH_FILES = [...MIN, V0_FEATURE.attachments];
const withPhoto: typeof policy = { ...policy, segment: async (run, m, ctx) => ({ ...(await policy.segment(run, m, ctx)), attachments: [PHOTO] }) };
const photoPrompts: typeof prompts = { segment: () => ({ first: () => `mira ${V0_ATTACHMENTS_DIR_TOKEN}/1-comida.jpg`, resume: () => '', retry: () => '', fallback: () => '' }) };

test('claim: un segmento con features que la máquina no anunció vuelve a la cola con ellas en requires', async () => {
  const h = harness({ policy: withPhoto, prompts: photoPrompts });
  const a = await machine(h, h.userA);
  const run = h.host.runs.create({ userId: h.userA, kind: 'meal' });
  assert.equal((await claim(h, a)).run, null);
  const back = h.host.runs.get(h.userA, run.id)!;
  assert.deepEqual([back.status, back.segment, back.runnerId, back.requires], [RUN_STATUS.queued, null, null, [V0_FEATURE.attachments]]);
  assert.equal(h.db.select().from(rhTables.segments).all().length, 0);
  assert.equal((await claim(h, a)).run, null, 'ya no se le ofrece');
  const files = await machine(h, h.userA, { features: WITH_FILES });
  assert.equal((await claim(h, files, { features: WITH_FILES })).run?.id, run.publicId);
});

test('claim: si la política lanza, 500 unavailable y el run vuelve a la cola tal cual', async () => {
  let boom = true;
  const h = harness({ policy: { ...policy, segment: (run, m, ctx) => (boom ? Promise.reject(new Error('caída')) : policy.segment(run, m, ctx)) } });
  const a = await machine(h, h.userA);
  const run = h.host.runs.create({ userId: h.userA, kind: 'ping' });
  const res = await h.v0('/claim', a.bearer, announce());
  assert.equal(res.status, 500);
  assert.deepEqual(await errorOf(res), { code: 'unavailable', message: 'error interno de la plataforma', retryable: true } as never);
  assert.equal(h.host.runs.get(h.userA, run.id)?.status, RUN_STATUS.queued);
  boom = false;
  assert.equal((await claim(h, a)).run?.segment, 1);
});

test('adoptar: otra credencial de la misma máquina hereda la fila, revoca la vieja y vuelve a pending', async () => {
  const h = harness();
  const old = await machine(h, h.userA, { machineId: 'm-0123456789abcdef' });
  h.host.machines.rename(h.userA, old.id, 'sobremesa');
  const fresh = await h.pair(h.userA);
  const got = await claim(h, fresh, { machineId: 'm-0123456789abcdef' });
  assert.deepEqual([Number(got.runner.id), got.runner.name, got.state], [old.id, 'sobremesa', 'paused']);
  assert.equal(h.host.machines.list(h.userA).length, 1);
  assert.equal((await h.v0('/claim', old.bearer, announce())).status, 401, 'la credencial vieja está revocada');
  const byClient = await h.pair(h.userA);
  assert.equal(Number((await claim(h, byClient, { replacesClientId: fresh.clientId })).runner.id), old.id);
});

test('consent nuevo de un cliente ya vinculado: desvincula su máquina (cadena y runs) y el claim del code nuevo nace pending en otra fila, con su aviso y contando para el tope', async () => {
  const M = 'm-0123456789abcdef';
  for (const workaround of [false, true]) {
    const seen: [number, boolean][] = [];
    const events = { run: () => {}, feed: () => {}, question: () => {}, machine: (m: { id: number; confirmedAt: Date | null }) => seen.push([m.id, m.confirmedAt !== null]) };
    // con el desvincular previo que jevi hace en su consent.grant: el del kit no encuentra nada y el resultado es igual.
    const h: Harness = harness(
      { maxMachinesPerUser: 1, events },
      workaround ? { onGrant: (req) => h.host.machines.list(req.user.id).filter((m) => m.clientId === req.clientId).forEach((m) => h.host.machines.unpair(req.user.id, m.id)) } : {},
    );
    const old = await machine(h, h.userA, { machineId: M });
    const run = h.host.runs.create({ userId: h.userA, kind: 'ping' });
    const token = runToken(await claim(h, old, { machineId: M }));
    seen.length = 0;
    const again = await h.pair(h.userA, undefined, old.clientId);
    assert.equal((await h.v0('/claim', old.bearer, announce())).status, 401, 'la cadena vieja cae');
    assert.equal((await h.rpc(token, 'tools/list')).status, 401, 'y el token per-run de su run');
    assert.equal(h.host.runs.get(h.userA, run.id)?.status, RUN_STATUS.canceled);
    assert.deepEqual(h.host.machines.list(h.userA), []);
    const fresh = await claim(h, again, { machineId: M });
    assert.equal(fresh.state, 'paused', 'pending: no hereda el «es mi ordenador»');
    const [row] = h.host.machines.list(h.userA);
    assert.notEqual(row!.id, old.id, 'otra fila: el aviso de vinculación es suyo');
    assert.deepEqual(seen, [[old.id, true], [row!.id, false]], `con el desvincular de la app: ${workaround}`);
    const third = await h.v0('/claim', (await h.pair(h.userA)).bearer, announce());
    assert.equal((await errorOf(third)).code, RUNNER_HOST_ERROR.machineLimit, 'cuenta para el tope');
    // un consent del mismo cliente para otra audiencia (el mcp) no es otra cadena del runner (jevi solo deja pedir esa).
    if (workaround) continue;
    h.host.machines.confirm(h.userA, row!.id);
    await h.pair(h.userA, `${BASE}/mcp`, again.clientId);
    assert.notEqual(h.host.machines.list(h.userA)[0]?.confirmedAt, null);
    assert.equal((await h.v0('/claim', again.bearer, announce())).status, 200);
  }
});

test('lease: latido, cancelación de la persona, segmento viejo y onHeartbeat', async () => {
  let kill = false;
  const h = harness({ hooks: { onHeartbeat: () => (kill ? { cancel: true, reason: 'el sujeto ya no existe' } : null) } });
  const a = await machine(h, h.userA);
  const run = h.host.runs.create({ userId: h.userA, kind: 'ping' });
  const got = await claim(h, a);
  const lease = async (body: object) => (await h.v0(`/runs/${got.run!.id}/lease`, a.bearer, body)).json();
  assert.deepEqual(await lease({ segment: 1, toolCalls: 4 }), { cancel: false });
  assert.equal(h.host.runs.get(h.userA, run.id)?.segmentToolCalls, 4);
  assert.deepEqual(await lease({ segment: 2 }), { cancel: true, reason: 'superseded' });
  kill = true;
  assert.deepEqual(await lease({ segment: 1 }), { cancel: true, reason: 'canceled' });
  assert.equal(h.host.runs.get(h.userA, run.id)?.error, 'el sujeto ya no existe');
  const again = h.host.runs.create({ userId: h.userA, kind: 'ping' });
  kill = false;
  const second = await claim(h, a);
  h.host.runs.cancel(h.userA, again.id);
  assert.deepEqual(await (await h.v0(`/runs/${second.run!.id}/lease`, a.bearer, { segment: 1 })).json(), { cancel: true, reason: 'canceled' });
});

test('events: idempotentes por seq, recortados, y 409 con el segmento superado o el run cerrado', async () => {
  const fed: number[] = [];
  const h = harness({ events: { run: () => {}, machine: () => {}, question: () => {}, feed: (_r, last) => fed.push(last) } });
  const a = await machine(h, h.userA);
  const run = h.host.runs.create({ userId: h.userA, kind: 'ping' });
  const got = await claim(h, a);
  const send = (segment: number, events: object[]) => h.v0(`/runs/${got.run!.id}/events`, a.bearer, { segment, events });
  const batch = [1, 2, 3].map((seq) => ({ seq, kind: 'text', body: seq === 3 ? 'y'.repeat(5000) : `e${seq}`, tool: null }));
  assert.deepEqual(await (await send(1, batch)).json(), { accepted: 3, lastSeq: 3 });
  assert.deepEqual(await (await send(1, [...batch, { seq: 4, kind: 'tool', tool: 'Read', body: '{}' }])).json(), { accepted: 1, lastSeq: 4 });
  assert.deepEqual(fed, [3, 4]);
  const rows = h.db.select().from(rhTables.events).where(eq(rhTables.events.runId, run.id)).all();
  assert.deepEqual(rows.map((r) => r.seq), [1, 2, 3, 4]);
  assert.equal(rows[2]!.body.length, V0_HOST_LIMITS.eventBodyMaxChars);
  const superseded = await send(2, batch);
  assert.deepEqual([superseded.status, (await errorOf(superseded)).code], [409, 'segment_superseded']);
  await h.v0(`/runs/${got.run!.id}/result`, a.bearer, { segment: 1, status: 'done', result: 'ok' });
  const closed = await send(1, [{ seq: 5, kind: 'text', body: 'tarde' }]);
  assert.deepEqual([closed.status, (await errorOf(closed)).code], [409, 'run_closed']);
  assert.equal((await send(1, Array.from({ length: 51 }, (_, i) => ({ seq: i + 10, kind: 'text', body: '' })))).status, 400, 'el lote está acotado');
});

test('result: done con su mensaje, duplicado idempotente, onResult re-encola con sesión, failed con onRunFailed', async () => {
  let decision: 'accept' | 'requeue' | 'fail' = 'requeue';
  const hosts: unknown[] = [];
  const h = harness({
    hooks: {
      onResult: (_run, _body, host) => {
        hosts.push(host);
        return decision === 'requeue' ? { action: RESULT_ACTION.requeue, input: 'otra vez' } : decision === 'fail' ? { action: RESULT_ACTION.fail, error: 'no cuadra' } : { action: RESULT_ACTION.accept };
      },
      onRunFailed: (run) => (run.segment === 3 ? { run, note: 'reintento' } : null),
    },
  });
  const a = await machine(h, h.userA);
  const run = h.host.runs.create({ userId: h.userA, kind: 'ping' });
  const result = async (segment: number, body: object) => (await h.v0(`/runs/${run.publicId}/result`, a.bearer, { segment, ...body })).json();
  await claim(h, a);
  const usage = { costUsd: 0.5, numTurns: 2, toolCalls: 3 };
  assert.deepEqual(await result(1, { status: 'done', result: 'r1', usage, session: { handle: 's-1', resumed: false } }), { run: { id: run.publicId, status: 'queued' } });
  assert.deepEqual(await result(1, { status: 'done' }), { run: { id: run.publicId, status: 'queued' }, duplicate: true });
  assert.deepEqual(hosts, [{ attempt: 1 }]);
  const second = await claim(h, a);
  assert.deepEqual([second.run?.segment, second.run?.prompt, second.run?.session?.handle], [2, 'resume otra vez', 's-1']);
  decision = 'accept';
  assert.equal((await result(2, { status: 'done', result: 'hecho', usage })).run.status, 'done');
  const done = h.host.runs.get(h.userA, run.id)!;
  assert.deepEqual([done.result, done.costUsd, done.numTurns, done.toolCalls, done.sessionId], ['hecho', 1, 4, 6, 's-1']);
  const messages = h.db.select().from(rhTables.messages).where(eq(rhTables.messages.runId, run.id)).all();
  assert.deepEqual(messages.map((m) => [m.kind, m.body]), [[MESSAGE_KIND.result, 'hecho']]);
  h.host.runs.reply(h.userA, run.id, { text: 'y ahora' });
  await claim(h, a);
  assert.deepEqual(await result(3, { status: 'failed', error: 'se cayó' }), { run: { id: run.publicId, status: 'queued' } });
  const blocker = h.db.select().from(rhTables.messages).where(eq(rhTables.messages.runId, run.id)).all().at(-1);
  assert.deepEqual([blocker?.kind, blocker?.body], [MESSAGE_KIND.blocker, 'reintento']);
  await claim(h, a);
  decision = 'fail';
  assert.equal((await result(4, { status: 'done' })).run.status, 'failed');
  assert.equal(h.host.runs.get(h.userA, run.id)?.error, 'no cuadra');
  const segments = h.db.select().from(rhTables.segments).where(eq(rhTables.segments.runId, run.id)).all();
  assert.deepEqual(segments.map((s) => s.reportedStatus), ['done', 'done', 'failed', 'done']);
  assert.equal((await h.v0(`/runs/${run.publicId}/result`, a.bearer, { segment: 9, status: 'done' })).status, 404);
});

test('unpair: el daemon se desvincula, sus runs vivos se cancelan y su credencial muere', async () => {
  const h = harness();
  const a = await machine(h, h.userA);
  const run = h.host.runs.create({ userId: h.userA, kind: 'ping' });
  const got = await claim(h, a);
  const token = runToken(got);
  assert.equal((await h.rpc(token, 'tools/list')).status, 200);
  const res = await h.v0('/unpair', a.bearer, {});
  assert.deepEqual(await res.json(), { ok: true, runnerId: String(a.id), canceled: [run.publicId] });
  assert.equal(h.host.runs.get(h.userA, run.id)?.status, RUN_STATUS.canceled);
  assert.deepEqual(h.host.machines.list(h.userA), []);
  assert.equal((await h.v0('/claim', a.bearer, announce())).status, 401);
  assert.equal((await h.rpc(token, 'tools/list')).status, 401);
  const b = await machine(h, h.userA);
  assert.deepEqual(h.host.machines.unpair(h.userA, b.id)?.canceled, []);
  assert.equal((await h.v0('/claim', b.bearer, announce())).status, 401, 'desvincular desde la app también la revoca');
});

test('adjuntos: solo la máquina del run, en su segmento en curso y con los que viajaron; el resto es 404', async () => {
  const h = harness({
    attachments: { open: (_run, n) => (n === PHOTO.n ? { body: new Uint8Array([1, 2, 3]), size: 3, mimeType: PHOTO.mimeType } : null) },
    policy: withPhoto,
    prompts: photoPrompts,
  });
  const a = await machine(h, h.userA, { features: WITH_FILES });
  const other = await machine(h, h.userA, { features: WITH_FILES });
  const stranger = await machine(h, h.userB, { features: WITH_FILES });
  h.host.runs.create({ userId: h.userA, kind: 'meal', requires: [V0_FEATURE.attachments] });
  const got = await claim(h, a, { features: WITH_FILES });
  const path = (n: number) => `/runs/${got.run!.id}/attachments/${n}`;
  const ok = await h.v0(path(1), a.bearer);
  assert.equal(ok.status, 200);
  assert.deepEqual([...new Uint8Array(await ok.arrayBuffer())], [1, 2, 3]);
  assert.equal(ok.headers.get('content-type'), PHOTO.mimeType);
  for (const [d, n] of [[other, 1], [stranger, 1], [a, 2]] as const) assert.equal((await h.v0(path(n), d.bearer)).status, 404);
  assert.equal((await h.v0(path(0), a.bearer)).status, 400);
  await h.v0(`/runs/${got.run!.id}/result`, a.bearer, { segment: 1, status: 'done' });
  assert.equal((await h.v0(path(1), a.bearer)).status, 404, 'segmento cerrado');
});
