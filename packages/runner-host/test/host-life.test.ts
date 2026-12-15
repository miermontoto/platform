// createRunnerHost fuera del cable: el barrido (lost, failed, timeout del segmento, caducidades, retención), las
// preguntas por las tools mcp del kit con el token per-run, principal() y las apis de la app.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eq } from 'drizzle-orm';
import { defineTool, TOOL_ACCESS, type McpTool } from '@platform/mcp-server';
import { z } from 'zod';
import { AGENT_RUN_EVENT_BATCH_MAX, AGENT_RUN_EVENT_KIND, type AgentRunEventKind } from '@platform/runner-protocol';
import {
  MESSAGE_KIND,
  QUESTION_OPTION_ID_MAX_CHARS,
  QUESTION_OPTION_LABEL_MAX_CHARS,
  QUESTION_OPTIONS_MAX,
  QUESTION_STATUS,
  QUESTION_TEXT_MAX_CHARS,
  RESULT_ACTION,
  RH_CLOSE_REASON,
  RUN_FEED_PAGE_MAX,
  RUN_HEARTBEAT_TIMEOUT_MS,
  RUN_LOST_TO_FAILED_MS,
  RUN_RETENTION_MS,
  RUN_SEGMENT_GRACE_MS,
  RUN_STATUS,
  RUNNER_HOST_TOOL,
  type RunFeedQuery,
} from '../src/index.js';
import { feedQuery } from '../src/tables.js';
import { BASE, claim, harness, machine, policy, rhTables, runToken, SEGMENT_TIMEOUT_MS, segmentPolicy, type Kind, type Principal } from './host-harness.js';

const MINUTE = 60_000;
const text = (r: { body: { result?: { content: { text: string }[] } } | null }) => JSON.parse(r.body?.result?.content[0]?.text ?? 'null') as Record<string, unknown>;

test('barrido: sin latido → lost (el token vale y el latido lo reabre); lost demasiado → failed y revocado', async () => {
  const failed: number[] = [];
  // un timeout que los latidos de esta prueba no alcanzan (el suyo tiene la suya).
  const h = harness({ policy: { ...policy, segment: segmentPolicy(2 * RUN_LOST_TO_FAILED_MS) }, hooks: { onRunFailed: (run) => (failed.push(run.id), null) } });
  const a = await machine(h, h.userA);
  const run = h.host.runs.create({ userId: h.userA, kind: 'ping' });
  const got = await claim(h, a);
  const token = runToken(got);
  h.clock.t += RUN_HEARTBEAT_TIMEOUT_MS + MINUTE;
  assert.deepEqual(h.host.sweep(), { lost: 1, failed: 0, timedOut: 0, expired: 0, questionsExpired: 0, purged: 0 });
  assert.equal(h.host.runs.get(h.userA, run.id)?.status, RUN_STATUS.lost);
  assert.equal((await h.rpc(token, 'tools/list')).status, 200, 'un run lost sigue siendo de su máquina');
  assert.deepEqual(await (await h.v0(`/runs/${run.publicId}/lease`, a.bearer, { segment: 1 })).json(), { cancel: false });
  assert.equal(h.host.runs.get(h.userA, run.id)?.status, RUN_STATUS.running);
  h.clock.t += RUN_HEARTBEAT_TIMEOUT_MS + MINUTE;
  h.host.sweep();
  h.clock.t += RUN_LOST_TO_FAILED_MS + MINUTE;
  assert.equal(h.host.sweep().failed, 1);
  const closed = h.host.runs.get(h.userA, run.id)!;
  assert.deepEqual([closed.status, closed.error], [RUN_STATUS.failed, RH_CLOSE_REASON.lost]);
  assert.deepEqual(failed, [run.id]);
  assert.equal((await h.rpc(token, 'tools/list')).status, 401);
  assert.notEqual(h.db.select().from(rhTables.segments).where(eq(rhTables.segments.runId, run.id)).get()?.endedAt, null);
});

test('timeout del segmento: pasada la gracia, el latido cancela (closed), el run sale failed y su token per-run no vale; el barrido cierra el que no lata', async () => {
  const failed: (string | null)[] = [];
  const h = harness({ hooks: { onRunFailed: (run) => (failed.push(run.error), null) } });
  const a = await machine(h, h.userA);
  const lease = async (publicId: string) => (await h.v0(`/runs/${publicId}/lease`, a.bearer, { segment: 1 })).json();
  const run = h.host.runs.create({ userId: h.userA, kind: 'ping' });
  const claimedAt = h.clock.t;
  const issued = Date.now();
  const got = await claim(h, a);
  const token = runToken(got);
  assert.equal(h.host.runs.get(h.userA, run.id)?.deadlineAt?.getTime(), claimedAt + SEGMENT_TIMEOUT_MS);
  // oauth-as acuña con su reloj (el de verdad).
  const ttl = (got.run?.mcpServers[0]?.expiresAt ?? 0) - SEGMENT_TIMEOUT_MS - RUN_SEGMENT_GRACE_MS;
  assert.ok(ttl >= issued && ttl <= Date.now(), 'el token vive lo que el segmento, no 24 h');

  h.clock.t = claimedAt + SEGMENT_TIMEOUT_MS + RUN_SEGMENT_GRACE_MS;
  assert.deepEqual(await lease(run.publicId), { cancel: false }, 'en la gracia el daemon aún informa del suyo');
  assert.equal((await h.rpc(token, 'tools/list')).status, 200);
  h.clock.t += 1;
  // oauth-as mira su reloj (el de verdad): el 401 es de principal().
  assert.equal((await h.rpc(token, 'tools/list')).status, 401);
  assert.deepEqual(await lease(run.publicId), { cancel: true, reason: 'closed' });
  const closed = h.host.runs.get(h.userA, run.id)!;
  assert.deepEqual([closed.status, closed.error], [RUN_STATUS.failed, RH_CLOSE_REASON.timeout]);
  assert.deepEqual(failed, [RH_CLOSE_REASON.timeout], 'onRunFailed puede re-encolarlo');
  assert.notEqual(h.db.select().from(rhTables.segments).where(eq(rhTables.segments.runId, run.id)).get()?.endedAt, null);
  assert.deepEqual(await lease(run.publicId), { cancel: true, reason: 'closed' });

  // el barrido: uno que dejó de latir (lost) y uno que late, los dos pasados de tiempo.
  const quiet = h.host.runs.create({ userId: h.userA, kind: 'ping' });
  const start = h.clock.t;
  const quietToken = runToken(await claim(h, a));
  h.clock.t += RUN_HEARTBEAT_TIMEOUT_MS + MINUTE;
  assert.equal(h.host.sweep().lost, 1);
  h.clock.t = start + SEGMENT_TIMEOUT_MS + RUN_SEGMENT_GRACE_MS;
  assert.equal(h.host.sweep().timedOut, 0, 'en la gracia no');
  h.clock.t += 1;
  assert.deepEqual(h.host.sweep(), { lost: 0, failed: 0, timedOut: 1, expired: 0, questionsExpired: 0, purged: 0 });
  assert.equal(h.host.runs.get(h.userA, quiet.id)?.error, RH_CLOSE_REASON.timeout);
  assert.equal((await h.rpc(quietToken, 'tools/list')).status, 401);
  const beating = h.host.runs.create({ userId: h.userA, kind: 'ping' });
  await claim(h, a);
  h.clock.t += SEGMENT_TIMEOUT_MS;
  assert.deepEqual(await lease(beating.publicId), { cancel: false });
  h.clock.t += RUN_SEGMENT_GRACE_MS + 1;
  assert.equal(h.host.sweep().timedOut, 1, 'aunque lata: el daemon no lo cortó');
  assert.equal(h.host.runs.get(h.userA, beating.id)?.status, RUN_STATUS.failed);
});

test('timeout del segmento: un ttlMs explícito más largo no alarga el segmento; el re-encolado por onRunFailed estrena plazo', async () => {
  const LONG_TTL_MS = 10 * SEGMENT_TIMEOUT_MS;
  const h = harness({
    mcp: { serverName: 'app', audience: 'mcp', url: () => `${BASE}/mcp`, scope: 'run', ttlMs: LONG_TTL_MS },
    hooks: { onRunFailed: (run) => (run.segment === 1 ? { run, note: 'otra vez' } : null) },
  });
  const a = await machine(h, h.userA);
  const run = h.host.runs.create({ userId: h.userA, kind: 'ping' });
  const issued = Date.now();
  const got = await claim(h, a);
  const ttl = (got.run?.mcpServers[0]?.expiresAt ?? 0) - LONG_TTL_MS;
  assert.ok(ttl >= issued && ttl <= Date.now());
  h.clock.t += SEGMENT_TIMEOUT_MS + RUN_SEGMENT_GRACE_MS + 1;
  assert.equal((await h.rpc(runToken(got), 'tools/list')).status, 401);
  assert.equal(h.host.sweep().timedOut, 1);
  assert.equal(h.host.runs.get(h.userA, run.id)?.status, RUN_STATUS.queued);
  const again = h.clock.t;
  const second = await claim(h, a);
  assert.equal(second.run?.segment, 2);
  assert.equal(h.host.runs.get(h.userA, run.id)?.deadlineAt?.getTime(), again + SEGMENT_TIMEOUT_MS);
  assert.equal(h.host.sweep().timedOut, 0, 'el plazo del segmento anterior no cuenta');
  assert.equal((await h.rpc(runToken(second), 'tools/list')).status, 200);
});

test('barrido: cola caducada con explainUnclaimed, pregunta caducada que cancela el run que esperaba y retención', async () => {
  const h = harness({
    hooks: {
      explainUnclaimed: (run) => `nadie tomó ${run.kind}`,
      retainedRuns: (runs) => new Set(runs.filter((r) => r.kind === 'meal').map((r) => r.id)),
    },
  });
  const expiring = h.host.runs.create({ userId: h.userA, kind: 'ping', expiresAt: new Date(h.clock.t + MINUTE) });
  const plain = h.host.runs.create({ userId: h.userA, kind: 'ping' });
  const a = await machine(h, h.userA);
  h.host.machines.pause(h.userA, a.id, true);
  h.clock.t += 2 * MINUTE;
  assert.equal(h.host.sweep().expired, 1);
  assert.deepEqual([h.host.runs.get(h.userA, expiring.id)?.status, h.host.runs.get(h.userA, expiring.id)?.error], [RUN_STATUS.canceled, 'nadie tomó ping']);
  assert.equal(h.host.runs.get(h.userA, plain.id)?.status, RUN_STATUS.queued);

  h.host.machines.pause(h.userA, a.id, false);
  const got = await claim(h, a);
  const q = h.host.questions.ask(h.userA, plain.id, { kind: 'yes_no', text: '¿sigo?', expiresAt: new Date(h.clock.t + MINUTE) })!;
  await h.v0(`/runs/${got.run!.id}/result`, a.bearer, { segment: 1, status: 'done', result: 'pregunté' });
  assert.equal(h.host.runs.get(h.userA, plain.id)?.status, RUN_STATUS.waiting);
  h.clock.t += 2 * MINUTE;
  assert.equal(h.host.sweep().questionsExpired, 1);
  assert.equal(h.host.questions.get(h.userA, q.id)?.status, QUESTION_STATUS.expired);
  assert.deepEqual([h.host.runs.get(h.userA, plain.id)?.status, h.host.runs.get(h.userA, plain.id)?.error], [RUN_STATUS.canceled, RH_CLOSE_REASON.questionExpired]);

  const kept = h.host.runs.create({ userId: h.userA, kind: 'meal' });
  h.host.runs.cancel(h.userA, kept.id);
  h.clock.t += RUN_RETENTION_MS + MINUTE;
  assert.equal(h.host.sweep().purged, 2);
  assert.deepEqual(h.host.runs.list(h.userA).map((r) => r.id), [kept.id]);
  assert.deepEqual(h.db.select().from(rhTables.questions).all(), []);
  assert.deepEqual(h.db.select().from(rhTables.messages).where(eq(rhTables.messages.runId, plain.id)).all(), []);
});

test('preguntas: ask_user deja el run waiting, reply lo re-encola y el siguiente segmento la lleva en su prompt', async () => {
  const h = harness();
  const a = await machine(h, h.userA);
  const run = h.host.runs.create({ userId: h.userA, kind: 'ping' });
  const token = runToken(await claim(h, a));
  const listed = await h.rpc(token, 'tools/list');
  assert.deepEqual(listed.body?.result?.tools?.map((t) => t.name), [RUNNER_HOST_TOOL.ask, RUNNER_HOST_TOOL.answer]);
  const bad = await h.rpc(token, 'tools/call', { name: RUNNER_HOST_TOOL.ask, arguments: { kind: 'choice', text: '¿cuál?' } });
  assert.equal(bad.body?.result?.isError, true);
  const asked = text(await h.rpc(token, 'tools/call', { name: RUNNER_HOST_TOOL.ask, arguments: { kind: 'yes_no', text: '¿lo apunto?' } }));
  assert.equal(asked.status, QUESTION_STATUS.pending);
  await h.v0(`/runs/${run.publicId}/result`, a.bearer, { segment: 1, status: 'done', session: { handle: 's-1', resumed: false } });
  assert.equal(h.host.runs.get(h.userA, run.id)?.status, RUN_STATUS.waiting);
  assert.equal(h.host.runs.reply(h.userA, run.id, { text: 'nope', questionId: 999 }), null);
  const queued = h.host.runs.reply(h.userA, run.id, { text: 'sí', questionId: asked.questionId as number });
  assert.equal(queued?.status, RUN_STATUS.queued);
  const next = await claim(h, a);
  assert.equal(next.run?.prompt, `resume sí (q${asked.questionId})`);
  const answer = text(await h.rpc(runToken(next), 'tools/call', { name: RUNNER_HOST_TOOL.answer, arguments: { questionId: asked.questionId } }));
  assert.deepEqual([answer.status, answer.answer], [QUESTION_STATUS.answered, 'sí']);
  const replies = h.db.select().from(rhTables.messages).where(eq(rhTables.messages.runId, run.id)).all();
  assert.deepEqual(replies.map((m) => [m.kind, m.questionId]), [[MESSAGE_KIND.reply, asked.questionId]]);
});

test('preguntas: una pregunta caducada no se contesta aunque el barrido aún no pasara; justo antes, sí', async () => {
  const h = harness();
  const a = await machine(h, h.userA);
  async function waiting() {
    const run = h.host.runs.create({ userId: h.userA, kind: 'ping' });
    const got = await claim(h, a);
    const questionId = text(await h.rpc(runToken(got), 'tools/call', { name: RUNNER_HOST_TOOL.ask, arguments: { kind: 'yes_no', text: '¿sigo?' } })).questionId as number;
    await h.v0(`/runs/${run.publicId}/result`, a.bearer, { segment: got.run!.segment, status: 'done' });
    assert.equal(h.host.runs.get(h.userA, run.id)?.status, RUN_STATUS.waiting);
    return { run, questionId, expiresAt: h.host.questions.get(h.userA, questionId)!.expiresAt.getTime() };
  }
  const late = await waiting();
  h.clock.t = late.expiresAt;
  assert.equal(h.host.runs.reply(h.userA, late.run.id, { text: 'sí', questionId: late.questionId }), null, 'caducada justo ahora');
  assert.deepEqual([h.host.runs.get(h.userA, late.run.id)?.status, h.host.questions.get(h.userA, late.questionId)?.status], [RUN_STATUS.waiting, QUESTION_STATUS.pending], 'nada cambia hasta el barrido');
  assert.equal(h.host.sweep().questionsExpired, 1);
  assert.equal(h.host.runs.get(h.userA, late.run.id)?.status, RUN_STATUS.canceled);

  const onTime = await waiting();
  h.clock.t = onTime.expiresAt - 1;
  assert.equal(h.host.runs.reply(h.userA, onTime.run.id, { text: 'sí', questionId: onTime.questionId })?.status, RUN_STATUS.queued);
  assert.equal(h.host.questions.get(h.userA, onTime.questionId)?.status, QUESTION_STATUS.answered);
});

test('preguntas: reply con optionId guarda answer_option_id si es una de las opciones de la pregunta; el texto sigue valiendo', async () => {
  const h = harness();
  const a = await machine(h, h.userA);
  const run = h.host.runs.create({ userId: h.userA, kind: 'ping' });
  const token = runToken(await claim(h, a));
  const options = [
    { id: 'a', label: 'Una' },
    { id: 'b', label: 'Otra' },
  ];
  const asked = text(await h.rpc(token, 'tools/call', { name: RUNNER_HOST_TOOL.ask, arguments: { kind: 'choice', text: '¿cuál?', options } }));
  const yesNo = h.host.questions.ask(h.userA, run.id, { kind: 'yes_no', text: '¿y esto?' })!;
  await h.v0(`/runs/${run.publicId}/result`, a.bearer, { segment: 1, status: 'done' });
  const questionId = asked.questionId as number;
  assert.equal(h.host.runs.reply(h.userA, run.id, { text: 'c', questionId, optionId: 'c' }), null, 'no es una de sus opciones');
  assert.equal(h.host.runs.reply(h.userA, run.id, { text: 'b', optionId: 'b' }), null, 'sin pregunta no hay opción');
  assert.equal(h.host.runs.reply(h.userA, run.id, { text: 'sí', questionId: yesNo.id, optionId: 'yes' }), null, 'yes_no no guarda opciones');
  assert.deepEqual([h.host.runs.get(h.userA, run.id)?.status, h.host.questions.get(h.userA, questionId)?.status], [RUN_STATUS.waiting, QUESTION_STATUS.pending]);
  assert.equal(h.host.runs.reply(h.userA, run.id, { text: 'Otra', questionId, optionId: 'b' })?.status, RUN_STATUS.queued);
  const answered = h.host.questions.get(h.userA, questionId)!;
  assert.deepEqual([answered.status, answered.answerOptionId, answered.answerText], [QUESTION_STATUS.answered, 'b', 'Otra']);
  const next = await claim(h, a);
  assert.deepEqual(
    [text(await h.rpc(runToken(next), 'tools/call', { name: RUNNER_HOST_TOOL.answer, arguments: { questionId } }))].map((r) => [r.answer, r.optionId]),
    [['Otra', 'b']],
  );
  // por texto, como hasta ahora: sin opción guardada.
  await h.v0(`/runs/${run.publicId}/result`, a.bearer, { segment: 2, status: 'done' });
  assert.equal(h.host.runs.get(h.userA, run.id)?.status, RUN_STATUS.waiting, 'la yes_no sigue pendiente');
  assert.equal(h.host.runs.reply(h.userA, run.id, { text: 'yes', questionId: yesNo.id })?.status, RUN_STATUS.queued);
  assert.deepEqual([h.host.questions.get(h.userA, yesNo.id)?.answerText, h.host.questions.get(h.userA, yesNo.id)?.answerOptionId], ['yes', null]);
});

test('preguntas: questions.close cierra una pendiente; el run waiting que solo esperaba esa se cancela', async () => {
  const seen: string[] = [];
  const h = harness({ events: { run: () => {}, feed: () => {}, question: (_r, q) => seen.push(`${q.id} ${q.status}`), machine: () => {} } });
  const a = await machine(h, h.userA);
  const run = h.host.runs.create({ userId: h.userA, kind: 'ping' });
  const token = runToken(await claim(h, a));
  const first = text(await h.rpc(token, 'tools/call', { name: RUNNER_HOST_TOOL.ask, arguments: { kind: 'yes_no', text: '¿lo apunto?' } })).questionId as number;
  const live = h.host.questions.ask(h.userA, run.id, { kind: 'text', text: '¿y la cena?' })!;
  assert.equal(h.host.questions.close(h.userA, live.id)?.status, QUESTION_STATUS.canceled);
  assert.equal(h.host.runs.get(h.userA, run.id)?.status, RUN_STATUS.running, 'con el segmento en marcha, el run sigue');
  const second = h.host.questions.ask(h.userA, run.id, { kind: 'text', text: '¿y el postre?' })!;
  await h.v0(`/runs/${run.publicId}/result`, a.bearer, { segment: 1, status: 'done' });
  assert.equal(h.host.runs.get(h.userA, run.id)?.status, RUN_STATUS.waiting);
  assert.equal(h.host.questions.close(h.userB, first), null, 'de otro usuario');
  assert.equal(h.host.questions.close(h.userA, first + 1000), null);
  assert.equal(h.host.questions.close(h.userA, live.id), null, 'ya cerrada');
  assert.equal(h.host.questions.close(h.userA, first)?.status, QUESTION_STATUS.canceled);
  assert.equal(h.host.runs.get(h.userA, run.id)?.status, RUN_STATUS.waiting, 'aún espera la otra');
  assert.equal(h.host.questions.close(h.userA, second.id)?.status, QUESTION_STATUS.canceled);
  const closed = h.host.runs.get(h.userA, run.id)!;
  assert.deepEqual([closed.status, closed.error], [RUN_STATUS.canceled, RH_CLOSE_REASON.questionClosed]);
  assert.equal(h.host.runs.reply(h.userA, run.id, { text: 'sí', questionId: first }), null);
  assert.deepEqual(seen, [`${first} pending`, `${live.id} pending`, `${live.id} canceled`, `${second.id} pending`, `${first} canceled`, `${second.id} canceled`], 'avisa de cada cierre');
});

test('preguntas: un turno que acaba en failed o canceled cierra sus pendientes, cada una con su evento, también si onRunFailed lo re-encola', async () => {
  const seen: string[] = [];
  const h = harness({
    events: { run: () => {}, feed: () => {}, question: (r, q) => seen.push(`${q.id} ${q.status} ${r.status}`), machine: () => {} },
    hooks: {
      onResult: (run) => (run.kind === 'meal' ? { action: RESULT_ACTION.fail, error: 'sin artefacto' } : { action: RESULT_ACTION.accept }),
      onRunFailed: (run) => (run.error === 'reintenta' ? { run, note: 'otra vez' } : null),
    },
  });
  const a = await machine(h, h.userA);
  // el estado del run y de su pregunta, y los eventos de la pregunta (estado de la pregunta y del run del evento).
  async function asked(kind: Kind, report: object | 'cancel' | null) {
    const run = h.host.runs.create({ userId: h.userA, kind });
    const got = await claim(h, a);
    const questionId = text(await h.rpc(runToken(got), 'tools/call', { name: RUNNER_HOST_TOOL.ask, arguments: { kind: 'yes_no', text: '¿sigo?' } })).questionId as number;
    if (report === 'cancel') h.host.runs.cancel(h.userA, run.id);
    else if (report) await h.v0(`/runs/${run.publicId}/result`, a.bearer, { segment: got.run!.segment, ...report });
    else {
      h.clock.t += SEGMENT_TIMEOUT_MS + RUN_SEGMENT_GRACE_MS + 1;
      assert.equal(h.host.sweep().timedOut, 1);
    }
    const events = seen.filter((e) => e.startsWith(`${questionId} `)).map((e) => e.slice(`${questionId} `.length));
    return [h.host.runs.get(h.userA, run.id)?.status, h.host.questions.get(h.userA, questionId)?.status, events];
  }
  const closedOn = (status: string) => ['pending running', `canceled ${status}`];
  assert.deepEqual(await asked('ping', { status: 'failed', error: 'roto' }), [RUN_STATUS.failed, QUESTION_STATUS.canceled, closedOn(RUN_STATUS.failed)]);
  assert.deepEqual(await asked('meal', { status: 'done' }), [RUN_STATUS.failed, QUESTION_STATUS.canceled, closedOn(RUN_STATUS.failed)], 'onResult fail');
  assert.deepEqual(await asked('ping', { status: 'canceled' }), [RUN_STATUS.canceled, QUESTION_STATUS.canceled, closedOn(RUN_STATUS.canceled)]);
  assert.deepEqual(await asked('ping', 'cancel'), [RUN_STATUS.canceled, QUESTION_STATUS.canceled, closedOn(RUN_STATUS.canceled)], 'lo cancela la app');
  assert.deepEqual(await asked('ping', null), [RUN_STATUS.failed, QUESTION_STATUS.canceled, closedOn(RUN_STATUS.failed)], 'pasado de tiempo');
  assert.deepEqual(await asked('ping', { status: 'done' }), [RUN_STATUS.waiting, QUESTION_STATUS.pending, ['pending running']], 'done con pregunta: espera, como siempre');
  // el último: el re-encolado sería lo siguiente que reclama la máquina.
  assert.deepEqual(await asked('ping', { status: 'failed', error: 'reintenta' }), [RUN_STATUS.queued, QUESTION_STATUS.canceled, closedOn(RUN_STATUS.failed)]);
});

test('ask_user: texto y etiquetas sin lo que esconde o da la vuelta a lo que se ve; ids ascii; etiquetas en blanco o repetidas, error', async () => {
  const h = harness();
  const a = await machine(h, h.userA);
  const run = h.host.runs.create({ userId: h.userA, kind: 'ping' });
  const token = runToken(await claim(h, a));
  const ask = (args: object) => h.rpc(token, 'tools/call', { name: RUNNER_HOST_TOOL.ask, arguments: args });
  // el error de la tool, o null si preguntó.
  const rejected = async (args: object) => {
    const r = await ask(args);
    return r.body?.result?.isError ? (r.body.result.content[0]?.text ?? '') : null;
  };
  const stored = async (args: object) => {
    const q = h.host.questions.get(h.userA, text(await ask(args)).questionId as number);
    assert.ok(q, 'preguntó');
    return { text: q.text, options: q.optionsJson && JSON.parse(q.optionsJson) };
  };
  const choice = (options: object[]) => rejected({ kind: 'choice', text: '¿cuál?', options });
  const BIDI = '‮⁦⁧⁨⁩‎‏';
  // ignorables y lo que no es texto: selector de variante, etiquetas (U+E0000, U+E0041), uso privado, sustituto suelto
  const UNSEEN = '️\u{E0000}\u{E0041}\uD800';

  assert.deepEqual(await stored({ kind: 'yes_no', text: `  ¿${BIDI}sigo​?\u0007\r\n\tvale﻿\u0000  ` }), { text: '¿sigo?\n\tvale', options: null });
  assert.equal((await stored({ kind: 'text', text: `uno dos tres${UNSEEN}` })).text, 'uno\ndos\ntres', 'U+2028 y U+2029, saltos');
  assert.match(String(await rejected({ kind: 'text', text: `${BIDI}​\u0007` })), /text en blanco/);
  assert.match(String(await rejected({ kind: 'text', text: '⠀ ㅤ' })), /text en blanco/, 'solo rellenos');

  assert.deepEqual(
    (await stored({ kind: 'choice', text: '¿cuál?', options: [{ id: 'tired-1', label: `Cansado${BIDI} ${UNSEEN}` }, { id: 'no_TIME', label: ' Sin​ tiempo\n' }] })).options,
    [
      { id: 'tired-1', label: 'Cansado' },
      { id: 'no_TIME', label: 'Sin tiempo' },
    ],
  );
  const ok = { id: 'b', label: 'B' };
  for (const blank of ['ㅤ', '⠀', 'ᅟᅠﾠ', `${BIDI} ️`, '']) {
    assert.match(String(await choice([{ id: 'a', label: blank }, ok])), /options\.0\.label: label en blanco/, JSON.stringify(blank));
  }
  for (const id of ['a​', 'sí', 'a b', '', 'x'.repeat(QUESTION_OPTION_ID_MAX_CHARS + 1), '‮b']) {
    assert.match(String(await choice([{ id, label: 'A' }, ok])), /options\.0\.id: id: de 1 a/, JSON.stringify(id));
  }
  assert.match(String(await choice([{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }])), /ids de options repetidos/);
  assert.match(String(await choice([{ id: 'a', label: 'Sí' }, { id: 'b', label: 'Sí' }])), /labels de options repetidos/, 'iguales tras NFC');
  assert.match(String(await choice([{ id: 'a', label: 'Sí' }, { id: 'b', label: 'Sí️' }])), /labels de options repetidos/, 'iguales sin ignorables');
  assert.match(String(await choice([{ id: 'a', label: 'A' }])), /options/, 'choice con una');
  // los topes, sobre lo que queda.
  const ZW = '​'.repeat(20);
  const long = 'x'.repeat(QUESTION_OPTION_LABEL_MAX_CHARS);
  assert.equal(await rejected({ kind: 'choice', text: `${'¿'.repeat(QUESTION_TEXT_MAX_CHARS)}${ZW}`, options: [{ id: 'a', label: `${long}${ZW}` }, { id: 'b'.repeat(QUESTION_OPTION_ID_MAX_CHARS), label: 'B' }] }), null);
  assert.match(String(await choice([{ id: 'a', label: `${long}x` }, ok])), /label/);
  assert.match(String(await rejected({ kind: 'text', text: '¿'.repeat(QUESTION_TEXT_MAX_CHARS + 1) })), /text/);
  assert.match(String(await choice(Array.from({ length: QUESTION_OPTIONS_MAX + 1 }, (_, i) => ({ id: `o${i}`, label: `${i}` })))), /options/);
  assert.match(String(await rejected({ kind: 'yes_no', text: '¿sí?', options: [ok] })), /options/);
  assert.equal(h.host.questions.list(h.userA, { runId: run.id }).length, 4);
});

test('principal: solo un token per-run vigente de un run vivo; uno de cliente (sin run) o revocado no entra', async () => {
  let seen: Principal | null = null;
  const whoami = defineTool<Principal, object>({
    name: 'whoami',
    description: '',
    input: z.object({}),
    inputSchema: { type: 'object' },
    access: TOOL_ACCESS.read,
    handler: ({ principal }) => ((seen = principal), principal.run?.publicId ?? null),
  });
  const h = harness({}, { tools: [whoami as McpTool<Principal>] });
  const a = await machine(h, h.userA);
  const run = h.host.runs.create({ userId: h.userA, kind: 'ping' });
  const token = runToken(await claim(h, a));
  const ok = await h.rpc(token, 'tools/call', { name: 'whoami', arguments: {} });
  assert.equal(text(ok), run.publicId);
  assert.deepEqual([seen!.userId, seen!.segment, seen!.clientId, seen!.grant], [h.userA, 1, a.clientId, { approvedBy: h.userA }]);
  const person = await h.pair(h.userA, `${BASE}/mcp`);
  const denied = await h.request('/mcp', { method: 'POST', headers: { authorization: `Bearer ${person.bearer}`, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(denied.status, 401);
  const metadata = (denied.headers.get('www-authenticate') ?? '').match(/resource_metadata="([^"]+)"/)?.[1] ?? '';
  const prm = await h.request(new URL(metadata).pathname);
  assert.equal(prm.status, 200, 'oauth-as publica la metadata del mcp aunque solo se acuñe por run');
  assert.equal(((await prm.json()) as { resource: string }).resource, `${BASE}/mcp`);
  assert.equal((await h.rpc(a.bearer, 'tools/list')).status, 401, 'el bearer del daemon no es del mcp');
  h.host.runs.cancel(h.userA, run.id);
  assert.equal((await h.rpc(token, 'tools/list')).status, 401, 'cancelado: revocado');
});

test('feed: runs.events por dueño, keyset por seq, con tope y filtro de clase, y nunca un body', async () => {
  const h = harness();
  const a = await machine(h, h.userA);
  const run = h.host.runs.create({ userId: h.userA, kind: 'ping' });
  await claim(h, a);
  const ev = (seq: number, kind: string, tool?: string) => ({ seq, kind, body: `secreto ${seq}`, ...(tool ? { tool } : {}) });
  const sent = [ev(1, 'text'), ev(2, 'tool', 'mcp__app__get_context'), ev(3, 'system'), ev(4, 'tool', 'mcp__app__reply'), ev(5, 'text')];
  assert.equal((await h.v0(`/runs/${run.publicId}/events`, a.bearer, { segment: 1, events: sent })).status, 200);
  const page = (q: RunFeedQuery, userId = h.userA) => h.host.runs.events(userId, run.id, q);

  const tail = page({ limit: 2 })!;
  assert.deepEqual([tail.status, tail.events.map((e) => e.seq), tail.next], [RUN_STATUS.running, [4, 5], 5]);
  assert.deepEqual(Object.keys(tail.events[0]!).sort(), ['createdAt', 'kind', 'seq', 'tool']);
  assert.ok(!JSON.stringify(page({ after: 0, limit: RUN_FEED_PAGE_MAX })).includes('secreto'), 'sin body');
  const tools = page({ limit: 10, kinds: [AGENT_RUN_EVENT_KIND.tool] })!;
  assert.deepEqual(tools.events.map((e) => [e.seq, e.kind, e.tool]), [[2, 'tool', 'mcp__app__get_context'], [4, 'tool', 'mcp__app__reply']]);
  assert.deepEqual(page({ limit: 10, kinds: [] })?.events, []);
  // con after: de menor a mayor; la página llena sigue en su último seq, la que no, en el último del feed.
  const first = page({ after: 1, limit: 2 })!;
  assert.deepEqual([first.events.map((e) => e.seq), first.next], [[2, 3], 3]);
  const rest = page({ after: first.next, limit: 2, kinds: [AGENT_RUN_EVENT_KIND.tool] })!;
  assert.deepEqual([rest.events.map((e) => e.seq), rest.next], [[4], 5]);
  assert.deepEqual(page({ after: rest.next, limit: 2 }), { status: RUN_STATUS.running, events: [], next: 5 });
  assert.deepEqual(page({ limit: 0 })?.events.map((e) => e.seq), [5], 'como mínimo uno');
  assert.deepEqual([feedQuery({ limit: 10 * RUN_FEED_PAGE_MAX }).limit, feedQuery({ limit: 2.7 }).limit], [RUN_FEED_PAGE_MAX, 2]);
  assert.equal(page({ limit: 10 }, h.userB), null, 'de otro usuario');
  assert.equal(h.host.runs.events(h.userA, run.id + 1, { limit: 10 }), null);
  const empty = h.host.runs.create({ userId: h.userA, kind: 'ping' });
  assert.deepEqual(h.host.runs.events(h.userA, empty.id, { limit: 10 }), { status: RUN_STATUS.queued, events: [], next: 0 });
});

test('feed: un limit no finito es el tope, un after raro cuenta como sin after y kinds solo las clases que existen', async () => {
  const h = harness();
  const a = await machine(h, h.userA);
  const run = h.host.runs.create({ userId: h.userA, kind: 'ping' });
  await claim(h, a);
  const total = RUN_FEED_PAGE_MAX + 5;
  const sent = Array.from({ length: total }, (_, i) => ({ seq: i + 1, kind: i % 2 ? 'tool' : 'text', body: 'x', ...(i % 2 ? { tool: 't' } : {}) }));
  for (let i = 0; i < total; i += AGENT_RUN_EVENT_BATCH_MAX) {
    assert.equal((await h.v0(`/runs/${run.publicId}/events`, a.bearer, { segment: 1, events: sent.slice(i, i + AGENT_RUN_EVENT_BATCH_MAX) })).status, 200);
  }
  const page = (q: RunFeedQuery) => h.host.runs.events(h.userA, run.id, q);
  const full = page({ limit: RUN_FEED_PAGE_MAX })!;
  assert.equal(full.events.length, RUN_FEED_PAGE_MAX);
  for (const limit of [NaN, Infinity, -Infinity, '10' as unknown as number]) assert.deepEqual(page({ limit }), full, String(limit));
  const tail = page({ limit: 3 });
  for (const after of [-1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 2, '3' as unknown as number]) assert.deepEqual(page({ after, limit: 3 }), tail, String(after));
  const tools = page({ limit: 3, kinds: [AGENT_RUN_EVENT_KIND.tool] });
  assert.deepEqual(page({ limit: 3, kinds: [AGENT_RUN_EVENT_KIND.tool, 'bogus' as AgentRunEventKind] }), tools);
  assert.deepEqual(page({ limit: 3, kinds: ['bogus' as AgentRunEventKind] })?.events, []);
  assert.deepEqual(page({ limit: 3, kinds: 'tool' as unknown as AgentRunEventKind[] })?.events, []);
  assert.deepEqual(feedQuery({ after: 4.5, limit: NaN, kinds: ['tool', 'bogus' as AgentRunEventKind] }), { limit: RUN_FEED_PAGE_MAX, kinds: ['tool'] });
});

test('apis: crear con columnas propias, listar, cancelar, máquinas por usuario', async () => {
  const runs: string[] = [];
  const h = harness({ events: { run: (r) => runs.push(r.status), feed: () => {}, question: () => {}, machine: () => {} } });
  const one = h.host.runs.create({ userId: h.userA, kind: 'meal', ext: { subjectId: 3 }, requires: ['x', 'x'] });
  h.host.runs.create({ userId: h.userB, kind: 'ping' });
  assert.deepEqual([one.subjectId, one.requires, one.status, one.segment], [3, ['x'], RUN_STATUS.queued, null]);
  // el id público no es nullable en lo que lee la app (lo comprueba tsc), aunque la columna lo sea.
  const publicId: string = one.publicId;
  assert.match(publicId, /^r_[0-9a-f]{24}$/);
  assert.deepEqual(h.host.runs.list(h.userA).map((r) => r.id), [one.id]);
  assert.deepEqual(h.host.runs.list(h.userA, { kind: ['ping'] }), []);
  assert.equal(h.host.runs.get(h.userB, one.id), null);
  assert.equal(h.host.runs.cancel(h.userB, one.id), null);
  assert.equal(h.host.runs.cancel(h.userA, one.id)?.status, RUN_STATUS.canceled);
  assert.equal(h.host.runs.cancel(h.userA, one.id), null);
  assert.deepEqual(runs, [RUN_STATUS.queued, RUN_STATUS.queued, RUN_STATUS.canceled]);
  const m = await machine(h, h.userA);
  assert.equal(h.host.machines.rename(h.userB, m.id, 'ajena'), null);
  assert.equal(h.host.machines.pause(h.userB, m.id, true), null);
  assert.equal(h.host.machines.unpair(h.userB, m.id), null);
  assert.equal(h.host.machines.list(h.userA)[0]?.firstSeenIp, null);
});
