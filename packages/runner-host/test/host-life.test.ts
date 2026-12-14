// createRunnerHost fuera del cable: el barrido (lost, failed, caducidades, retención), las preguntas por las tools mcp
// del kit con el token per-run, principal() y las apis de la app.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eq } from 'drizzle-orm';
import { defineTool, TOOL_ACCESS, type McpTool } from '@platform/mcp-server';
import { z } from 'zod';
import {
  MESSAGE_KIND,
  QUESTION_STATUS,
  RH_CLOSE_REASON,
  RUN_HEARTBEAT_TIMEOUT_MS,
  RUN_LOST_TO_FAILED_MS,
  RUN_RETENTION_MS,
  RUN_STATUS,
  RUNNER_HOST_TOOL,
} from '../src/index.js';
import { BASE, claim, harness, machine, rhTables, runToken, type Principal } from './host-harness.js';

const MINUTE = 60_000;
const text = (r: { body: { result?: { content: { text: string }[] } } | null }) => JSON.parse(r.body?.result?.content[0]?.text ?? 'null') as Record<string, unknown>;

test('barrido: sin latido → lost (el token vale y el latido lo reabre); lost demasiado → failed y revocado', async () => {
  const failed: number[] = [];
  const h = harness({ hooks: { onRunFailed: (run) => (failed.push(run.id), null) } });
  const a = await machine(h, h.userA);
  const run = h.host.runs.create({ userId: h.userA, kind: 'ping' });
  const got = await claim(h, a);
  const token = runToken(got);
  h.clock.t += RUN_HEARTBEAT_TIMEOUT_MS + MINUTE;
  assert.deepEqual(h.host.sweep(), { lost: 1, failed: 0, expired: 0, questionsExpired: 0, purged: 0 });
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
