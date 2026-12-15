// el host falso con una app de juguete con la forma de jevi: máquina pending hasta confirmarla, minFeatures, runs que
// exigen adjuntos, choose por clase, onResult que re-encola una vez y sus tools mcp sobre el principal del token.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { createToolRegistry, defineTool, TOOL_ACCESS, type McpTool } from '@platform/mcp-server';
import { AGENT_RUN_EVENT_KIND, V0_ATTACHMENTS_DIR_TOKEN, V0_FEATURE, type AgentRunEventKind, type ToolsetV1 } from '@platform/runner-protocol';
import {
  MACHINE_STATE,
  QUESTION_TTL_MS,
  RESULT_ACTION,
  RH_CLOSE_REASON,
  RUN_HEARTBEAT_TIMEOUT_MS,
  RUN_FEED_PAGE_MAX,
  RUN_LOST_TO_FAILED_MS,
  RUN_SEGMENT_GRACE_MS,
  RUN_STATUS,
  RUNNER_HOST_ERROR,
  RUNNER_HOST_TOOL,
  type HostPolicy,
  type PromptComposer,
  type RunHooks,
  type RunFeedQuery,
  type RunPrincipal,
} from '../src/index.js';
import { createFakeHost, type FakeHostOptions } from '../src/testing/index.js';

type Kind = 'meal' | 'ping' | 'weekly';
type X = { run: { subjectId: number | null }; runner: { firstSeenIp: string | null } };
type Host = { attempt: number };
const USER = 1;
const OTHER = 2;
const MIN = [V0_FEATURE.toolsetV1, V0_FEATURE.model, V0_FEATURE.toolsetFsRead];
const PHOTO = { n: 1, name: 'comida.jpg', size: 3, sha256: 'b'.repeat(64), mimeType: 'image/jpeg' };
const PRIORITY: Kind[] = ['meal', 'ping', 'weekly'];
const toolset = (platformTools: string[]): ToolsetV1 => ({ v: 1, shell: 'none', fsWrite: false, memory: false, web: false, vcsPush: false, fsRead: false, grants: [], platformTools });

function app(over: Partial<FakeHostOptions<Kind, X, Host>> = {}) {
  let t = 1_000_000;
  const policy: HostPolicy<Kind, X, Host> = {
    machine: (m) => (m.confirmedAt ? MACHINE_STATE.ok : MACHINE_STATE.pending),
    choose: (queue) => {
      const best = Math.min(...queue.map((r) => PRIORITY.indexOf(r.kind)));
      return queue.findIndex((r) => PRIORITY.indexOf(r.kind) === best);
    },
    segment: (run) => ({
      profile: 'read',
      isolation: 'worktree',
      model: run.kind === 'weekly' ? 'opus' : 'sonnet',
      toolset: toolset(run.kind === 'meal' ? ['get_meal_input', 'propose_meal'] : ['get_context', 'reply']),
      timeoutMs: 300_000,
      ...(run.kind === 'meal' && run.requires?.includes(V0_FEATURE.attachments) ? { attachments: [PHOTO] } : {}),
      ext: { 'x-jevi': { subjectId: run.subjectId } },
      // el run ya reclamado: su segmento es el que se abre.
      host: { attempt: run.segment! },
    }),
  };
  const prompts: PromptComposer<Kind, X, Host> = {
    segment: (run, ctx) => {
      const photo = ctx.policy.attachments?.length ? ` ${V0_ATTACHMENTS_DIR_TOKEN}/1-comida.jpg` : '';
      return {
        first: () => `first ${run.kind}${photo}`,
        resume: () => `resume ${run.inputText}${ctx.question ? ` (q${ctx.question.id})` : ''}`,
        retry: () => `retry ${run.kind}${photo}`,
        fallback: () => `fallback ${run.kind} ${run.inputText}${photo}`,
      };
    },
  };
  const opts: FakeHostOptions<Kind, X, Host> = {
    policy,
    prompts,
    minFeatures: MIN,
    maxMachinesPerUser: 2,
    mcp: { serverName: 'jevi', url: 'https://jevi.test/mcp', scope: 'run' },
    defaults: { run: () => ({ subjectId: null }), runner: () => ({ firstSeenIp: '192.0.2.1' }) },
    attachments: { open: (run, n) => (n === PHOTO.n ? { body: new Uint8Array([1, 2, 3]), size: 3, mimeType: PHOTO.mimeType } : null) },
    now: () => (t += 1000),
    ...over,
  };
  return createFakeHost(opts);
}
const FULL = { features: [...MIN, V0_FEATURE.attachments], version: '0.50.0', label: 'portátil' };

test('vincular: pending hasta «es mi ordenador», upgrade_required sin minFeatures y como mucho maxMachinesPerUser', async () => {
  const host = app();
  host.runs.create({ userId: USER, kind: 'ping' });
  const d = host.pair(USER, FULL);
  assert.equal(d.machine.confirmedAt, null);
  assert.equal(d.machine.firstSeenIp, '192.0.2.1');
  assert.deepEqual(await d.claim(), { run: null, runner: { id: '1', name: null, paused: false, accepts: ['all'], maxSlots: null }, state: 'paused' });
  host.machines.confirm(USER, d.machine.id);
  assert.equal((await d.claim({ features: [V0_FEATURE.toolsetV1] })).state, 'upgrade_required');
  assert.equal((await d.claim({ features: FULL.features })).run?.prompt, 'first ping');
  host.pair(USER);
  assert.throws(() => host.pair(USER), (e: Error & { code?: string }) => e.code === RUNNER_HOST_ERROR.machineLimit);
  assert.doesNotThrow(() => host.pair(OTHER));
});

test('requires: un run con foto solo lo reclama quien anuncia adjuntos, y solo él baja el adjunto', async () => {
  const host = app();
  const meal = host.runs.create({ userId: USER, kind: 'meal', requires: [V0_FEATURE.attachments], ext: { subjectId: 42 } });
  const old = host.pair(USER, { features: MIN });
  const fresh = host.pair(USER, FULL);
  [old, fresh].forEach((d) => host.machines.confirm(USER, d.machine.id));
  assert.deepEqual(await old.claim(), { run: null, runner: { id: '1', name: null, paused: false, accepts: ['all'], maxSlots: null }, state: 'idle' });
  const { run } = await fresh.claim();
  assert.ok(run);
  assert.equal(run.id, meal.publicId);
  assert.deepEqual(run.attachments, { files: [PHOTO] });
  assert.equal(run.prompt, `first meal ${V0_ATTACHMENTS_DIR_TOKEN}/1-comida.jpg`);
  assert.deepEqual(run.ext, { 'x-jevi': { subjectId: 42 } });
  assert.ok(!JSON.stringify(run).includes('attempt'), 'host nunca viaja');
  assert.equal((await fresh.attachment(run.id, 1))?.size, 3);
  assert.equal(await fresh.attachment(run.id, 2), null);
  assert.equal(await old.attachment(run.id, 1), null, 'otra máquina');
  assert.equal(await host.pair(OTHER, FULL).attachment(run.id, 1), null, 'otro usuario');
});

test('sin requires, un segmento que exige una feature no anunciada lanza y deja el run en cola', async () => {
  const host = app({ policy: { machine: () => MACHINE_STATE.ok, segment: () => ({ profile: 'read', isolation: 'worktree', toolset: toolset([]), timeoutMs: 1, attachments: [PHOTO] }) } });
  const run = host.runs.create({ userId: USER, kind: 'meal' });
  const d = host.pair(USER, { features: MIN });
  await assert.rejects(d.claim(), (e: Error & { code?: string }) => e.code === RUNNER_HOST_ERROR.missingFeatures);
  assert.equal(host.runs.get(USER, run.id)?.status, RUN_STATUS.queued);
  assert.equal(host.runs.get(USER, run.id)?.segment, null);
});

test('choose: meal antes que ping antes que weekly; slots llenos dan full', async () => {
  const host = app();
  host.runs.create({ userId: USER, kind: 'weekly' });
  host.runs.create({ userId: USER, kind: 'ping' });
  host.runs.create({ userId: USER, kind: 'meal' });
  host.runs.create({ userId: OTHER, kind: 'meal' });
  const d = host.pair(USER, { ...FULL, slots: 2 });
  host.machines.confirm(USER, d.machine.id);
  const kinds = [(await d.claim()).run?.prompt, (await d.claim()).run?.prompt];
  assert.deepEqual(kinds, ['first meal', 'first ping']);
  assert.equal((await d.claim()).state, 'full');
});

test('el agente: sus tools con el principal del token per-run, onResult re-encola una vez y el token muere al informar', async () => {
  const seen: number[] = [];
  const hooks: RunHooks<Kind, X, Host> = {
    onResult: (run, report, h) => (seen.push(h!.attempt), h!.attempt === 1 && !report.result ? { action: RESULT_ACTION.requeue, input: 'falta propose_meal' } : { action: RESULT_ACTION.accept }),
  };
  const host = app({ hooks });
  const run = host.runs.create({ userId: USER, kind: 'ping' });
  const d = host.pair(USER, FULL);
  host.machines.confirm(USER, d.machine.id);
  const claimed = (await d.claim()).run!;
  const token = claimed.mcpServers[0]!.token;
  assert.deepEqual(claimed.mcpServers.map((s) => [s.name, s.url]), [['jevi', 'https://jevi.test/mcp']]);

  type P = RunPrincipal<Kind, X, null>;
  const getContext = defineTool<P, object>({ name: 'get_context', description: '', input: z.object({}), inputSchema: {}, access: TOOL_ACCESS.read, handler: ({ principal }) => ({ run: principal.run?.publicId }) });
  const proposeMeal = defineTool<P, object>({ name: 'propose_meal', description: '', input: z.object({}), inputSchema: {}, access: TOOL_ACCESS.write, handler: () => null });
  // allow de la app: solo un run vivo, y solo las tools de su toolset (platformTools del segmento).
  const allowed: Record<Kind, string[]> = { meal: ['propose_meal'], ping: ['get_context'], weekly: [] };
  const registry = createToolRegistry<P | null>({
    tools: [getContext, proposeMeal] as McpTool<P | null>[],
    allow: (p, _scope, tool) => !!p?.run && allowed[p.run.kind].includes(tool),
  });
  const principal = host.principal(token);
  assert.equal(principal?.run?.id, run.id);
  assert.deepEqual(registry.list(principal).map((t) => t.name), ['get_context']);
  assert.deepEqual(await registry.call(principal, 'get_context', {}), { content: [{ type: 'text', text: JSON.stringify({ run: run.publicId }, null, 2) }] });
  assert.equal((await registry.call(principal, 'propose_meal', {})).isError, true);

  assert.deepEqual(await d.result(claimed.id, { segment: 1, status: 'done', session: { handle: 's1', resumed: false } }), { run: { id: run.publicId, status: RUN_STATUS.queued } });
  assert.equal(host.principal(token), null, 'el token del segmento se revoca al informar');
  assert.deepEqual(await d.result(claimed.id, { segment: 1, status: 'done' }), { run: { id: run.publicId, status: RUN_STATUS.queued }, duplicate: true });
  const again = (await d.claim()).run!;
  assert.equal(again.segment, 2);
  assert.equal(again.prompt, 'resume falta propose_meal', 'misma máquina: viaja la sesión');
  assert.deepEqual(again.session, { backend: 'claude_code', handle: 's1' });
  await d.result(again.id, { segment: 2, status: 'done', result: 'hecho', usage: { costUsd: 0.5 } });
  assert.deepEqual(seen, [1, 2]);
  const done = host.runs.get(USER, run.id)!;
  assert.equal(done.status, RUN_STATUS.done);
  assert.equal(done.costUsd, 0.5);
  assert.deepEqual(host.messages(run.id).map((m) => [m.kind, m.body]), [['result', 'hecho']]);
  assert.deepEqual(host.segments(run.id).map((s) => s.reportedStatus), ['done', 'done']);
});

test('preguntas: el run queda waiting; la respuesta lo re-encola y el prompt la recibe (en otra máquina, el de respaldo)', async () => {
  const host = app();
  const run = host.runs.create({ userId: USER, kind: 'weekly' });
  const a = host.pair(USER, FULL);
  const b = host.pair(USER, FULL);
  [a, b].forEach((d) => host.machines.confirm(USER, d.machine.id));
  const first = (await a.claim()).run!;
  assert.equal(await b.claim().then((r) => r.run), null);
  const q = host.questions.ask(USER, run.id, { kind: 'yes_no', text: '¿sigo?' })!;
  assert.equal(host.questions.ask(OTHER, run.id, { kind: 'yes_no', text: 'x' }), null);
  await a.result(first.id, { segment: 1, status: 'done', session: { handle: 's1', resumed: false } });
  assert.equal(host.runs.get(USER, run.id)?.status, RUN_STATUS.waiting);
  assert.equal(host.runs.reply(USER, run.id, { text: 'sí', questionId: q.id })?.status, RUN_STATUS.queued);
  assert.equal(host.questions.get(USER, q.id)?.status, 'answered');
  const resumed = (await b.claim()).run!;
  assert.equal(resumed.prompt, 'fallback weekly sí', 'otra máquina: sin sesión, el prompt de respaldo');
  assert.equal(resumed.session, undefined);
  assert.deepEqual(host.messages(run.id).map((m) => [m.kind, m.questionId]), [['reply', q.id]]);
});

test('lease, events y cancelación: idempotentes por seq, superseded en otro segmento, cancel al cancelar', async () => {
  let cancelOnBeat = false;
  const host = app({ hooks: { onHeartbeat: () => (cancelOnBeat ? { cancel: true, reason: 'el sujeto ya no existe' } : null) } });
  const run = host.runs.create({ userId: USER, kind: 'ping' });
  const d = host.pair(USER, FULL);
  host.machines.confirm(USER, d.machine.id);
  const claimed = (await d.claim()).run!;
  assert.deepEqual(d.lease(claimed.id, { segment: 1, toolCalls: 3 }), { cancel: false });
  assert.deepEqual(d.lease(claimed.id, { segment: 9 }), { cancel: true, reason: 'superseded' });
  const ev = (seq: number) => ({ seq, kind: 'text' as const, body: `e${seq}` });
  assert.deepEqual(d.events(claimed.id, { segment: 1, events: [ev(2), ev(1)] }), { accepted: 2, lastSeq: 2 });
  assert.deepEqual(d.events(claimed.id, { segment: 1, events: [ev(2), ev(3)] }), { accepted: 1, lastSeq: 3 });
  assert.deepEqual(host.feed(run.id).map((e) => e.seq), [1, 2, 3]);
  cancelOnBeat = true;
  assert.deepEqual(d.lease(claimed.id, { segment: 1 }), { cancel: true, reason: 'canceled' });
  assert.equal(host.runs.get(USER, run.id)?.error, 'el sujeto ya no existe');
  assert.equal(host.principal(claimed.mcpServers[0]!.token), null);

  const next = host.runs.create({ userId: USER, kind: 'ping' });
  const c2 = (await d.claim()).run!;
  assert.equal(c2.events.nextSeq, 1);
  assert.equal(host.runs.cancel(USER, next.id)?.status, RUN_STATUS.canceled);
  assert.deepEqual(d.lease(c2.id, { segment: 1 }), { cancel: true, reason: 'canceled' });
  assert.deepEqual(await d.result(c2.id, { segment: 1, status: 'canceled' }), { run: { id: next.publicId, status: RUN_STATUS.canceled } });
});

test('timeout del segmento como createRunnerHost: pasada la gracia, el latido cancela (closed), el token no vale y el barrido cierra el que no lata', async () => {
  const TIMEOUT_MS = 300_000;
  let t = 0;
  const turns: string[] = [];
  const host = app({ now: () => t, hooks: { onTurnClosed: (run) => turns.push(`${run.status} ${run.error}`) } });
  const d = host.pair(USER, FULL);
  host.machines.confirm(USER, d.machine.id);
  const run = host.runs.create({ userId: USER, kind: 'ping' });
  const claimed = (await d.claim()).run!;
  assert.equal(host.runs.get(USER, run.id)?.deadlineAt?.getTime(), TIMEOUT_MS);
  assert.equal(claimed.mcpServers[0]!.expiresAt, TIMEOUT_MS + RUN_SEGMENT_GRACE_MS);
  t = TIMEOUT_MS + RUN_SEGMENT_GRACE_MS;
  assert.deepEqual(d.lease(claimed.id, { segment: 1 }), { cancel: false });
  t += 1;
  assert.equal(host.principal(claimed.mcpServers[0]!.token), null);
  assert.deepEqual(d.lease(claimed.id, { segment: 1 }), { cancel: true, reason: 'closed' });
  assert.deepEqual(turns, [`${RUN_STATUS.failed} ${RH_CLOSE_REASON.timeout}`]);
  assert.notEqual(host.segments(run.id)[0]?.endedAt, null);

  const quiet = host.runs.create({ userId: USER, kind: 'ping' });
  await d.claim();
  t += TIMEOUT_MS + RUN_SEGMENT_GRACE_MS + 1;
  assert.equal(host.sweep().timedOut, 1);
  assert.equal(host.runs.get(USER, quiet.id)?.error, RH_CLOSE_REASON.timeout);
});

test('desvincular cancela sus runs vivos; el sweeper caduca los que nadie reclamó', async () => {
  const host = app({ hooks: { explainUnclaimed: () => 'ninguna máquina conectada' } });
  const live = host.runs.create({ userId: USER, kind: 'ping' });
  const d = host.pair(USER, FULL);
  host.machines.confirm(USER, d.machine.id);
  await d.claim();
  const stale = host.runs.create({ userId: USER, kind: 'weekly', expiresAt: new Date(0) });
  assert.deepEqual(d.unpair(), { ok: true, runnerId: '1', canceled: [live.publicId] });
  assert.equal(host.machines.list(USER).length, 0);
  assert.deepEqual(host.sweep(), { lost: 0, failed: 0, timedOut: 0, expired: 1, questionsExpired: 0, purged: 0 });
  assert.equal(host.runs.get(USER, stale.id)?.error, 'ninguna máquina conectada');
});

test('feed como createRunnerHost: runs.events por dueño, keyset por seq, filtro de clase y sin body', async () => {
  const host = app();
  const run = host.runs.create({ userId: USER, kind: 'ping' });
  const d = host.pair(USER, FULL);
  host.machines.confirm(USER, d.machine.id);
  const claimed = (await d.claim()).run!;
  const ev = (seq: number, kind: 'text' | 'tool' | 'system', tool?: string) => ({ seq, kind, body: `secreto ${seq}`, ...(tool ? { tool } : {}) });
  d.events(claimed.id, { segment: 1, events: [ev(1, 'text'), ev(2, 'tool', 'mcp__jevi__get_context'), ev(3, 'system'), ev(4, 'tool', 'mcp__jevi__reply'), ev(5, 'text')] });
  const tail = host.runs.events(USER, run.id, { limit: 2 })!;
  assert.deepEqual([tail.status, tail.events.map((e) => e.seq), tail.next], [RUN_STATUS.running, [4, 5], 5]);
  assert.deepEqual(Object.keys(tail.events[0]!).sort(), ['createdAt', 'kind', 'seq', 'tool']);
  assert.ok(!JSON.stringify(host.runs.events(USER, run.id, { after: 0, limit: 10 })).includes('secreto'));
  assert.deepEqual(host.runs.events(USER, run.id, { limit: 10, kinds: [AGENT_RUN_EVENT_KIND.tool] })?.events.map((e) => e.tool), ['mcp__jevi__get_context', 'mcp__jevi__reply']);
  const first = host.runs.events(USER, run.id, { after: 1, limit: 2 })!;
  assert.deepEqual([first.events.map((e) => e.seq), first.next], [[2, 3], 3]);
  const rest = host.runs.events(USER, run.id, { after: first.next, limit: 2, kinds: [AGENT_RUN_EVENT_KIND.tool] })!;
  assert.deepEqual([rest.events.map((e) => e.seq), rest.next], [[4], 5]);
  assert.deepEqual(host.runs.events(USER, run.id, { limit: 10, kinds: [] })?.events, []);
  assert.equal(host.runs.events(OTHER, run.id, { limit: 10 }), null);
});

test('feed como createRunnerHost: un limit no finito es el tope (no todo), un after raro, sin after; kinds, las que existen', async () => {
  const host = app();
  const run = host.runs.create({ userId: USER, kind: 'ping' });
  const d = host.pair(USER, FULL);
  host.machines.confirm(USER, d.machine.id);
  const claimed = (await d.claim()).run!;
  const total = RUN_FEED_PAGE_MAX + 5;
  d.events(claimed.id, { segment: 1, events: Array.from({ length: total }, (_, i) => ({ seq: i + 1, kind: i % 2 ? 'tool' : 'text', body: 'x', ...(i % 2 ? { tool: 't' } : {}) })) });
  const page = (q: RunFeedQuery) => host.runs.events(USER, run.id, q);
  const full = page({ limit: RUN_FEED_PAGE_MAX })!;
  assert.equal(full.events.length, RUN_FEED_PAGE_MAX);
  for (const limit of [NaN, Infinity, -Infinity, '10' as unknown as number]) assert.deepEqual(page({ limit }), full, String(limit));
  const tail = page({ limit: 3 });
  for (const after of [-1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 2, '3' as unknown as number]) assert.deepEqual(page({ after, limit: 3 }), tail, String(after));
  const tools = page({ limit: 3, kinds: [AGENT_RUN_EVENT_KIND.tool] });
  assert.deepEqual(page({ limit: 3, kinds: [AGENT_RUN_EVENT_KIND.tool, 'bogus' as AgentRunEventKind] }), tools);
  assert.deepEqual(page({ limit: 3, kinds: ['bogus' as AgentRunEventKind] })?.events, []);
  assert.deepEqual(page({ limit: 3, kinds: 'tool' as unknown as AgentRunEventKind[] })?.events, []);
});

type P = RunPrincipal<Kind, X, null>;
// las tools del kit del host falso por un registro, como el endpoint mcp: el json del resultado o el texto del error.
const kitCall = (host: ReturnType<typeof app>) => {
  const registry = createToolRegistry<P>({ tools: host.tools, allow: (p) => p.run !== null });
  return async (token: string, name: string, args: object) => {
    const principal = host.principal(token);
    assert.ok(principal, 'el token resuelve');
    const out = await registry.call(principal, name, args);
    const text = out.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
    return out.isError ? { error: text } : (JSON.parse(text) as Record<string, unknown>);
  };
};
const ASK_OPTIONS = [
  { id: 'a', label: 'Una' },
  { id: 'b', label: 'Otra' },
];

test('tools del kit sobre el host falso: ask_user deja el run waiting, reply lo re-encola y get_answer lee la respuesta con liveAnswer', async () => {
  const host = app({ prompts: { segment: () => ({ first: () => 'first', resume: () => 'resume', retry: () => 'retry', fallback: () => 'fallback' }), liveAnswer: (_run, q) => `la persona eligió ${q.answerText}` } });
  assert.deepEqual(host.tools.map((t) => t.name), [RUNNER_HOST_TOOL.ask, RUNNER_HOST_TOOL.answer]);
  // en el registro de una app con su propio principal (el grant de jevi es unknown), junto a sus tools.
  assert.equal(createToolRegistry<RunPrincipal<Kind, X, unknown>>({ tools: [...host.tools], allow: () => true }).list({ userId: USER, clientId: 'c', scope: 'run', grant: null, run: null, segment: null }).length, 2);
  const call = kitCall(host);
  const run = host.runs.create({ userId: USER, kind: 'weekly' });
  const d = host.pair(USER, FULL);
  host.machines.confirm(USER, d.machine.id);
  const first = (await d.claim()).run!;
  assert.match(String((await call(first.mcpServers[0]!.token, RUNNER_HOST_TOOL.ask, { kind: 'choice', text: '¿cuál?' })).error), /options/);
  const asked = await call(first.mcpServers[0]!.token, RUNNER_HOST_TOOL.ask, { kind: 'choice', text: '¿cuál?', options: ASK_OPTIONS });
  assert.equal(asked.status, 'pending');
  assert.deepEqual(JSON.parse(host.questions.get(USER, asked.questionId as number)!.optionsJson!), ASK_OPTIONS);
  await d.result(first.id, { segment: 1, status: 'done', session: { handle: 's1', resumed: false } });
  assert.equal(host.runs.get(USER, run.id)?.status, RUN_STATUS.waiting);
  host.runs.reply(USER, run.id, { text: 'b', questionId: asked.questionId as number });
  const next = (await d.claim()).run!;
  const answer = await call(next.mcpServers[0]!.token, RUNNER_HOST_TOOL.answer, { questionId: asked.questionId });
  assert.deepEqual([answer.status, answer.answer, answer.text], ['answered', 'b', 'la persona eligió b']);
  assert.match(String((await call(next.mcpServers[0]!.token, RUNNER_HOST_TOOL.answer, { questionId: 999 })).error), /desconocida/);
});

test('lost como createRunnerHost: el barrido lo marca sin latido, sigue preguntando con su token, su latido lo reabre y lost demasiado sale failed', async () => {
  let t = 0;
  const turns: string[] = [];
  const statuses: string[] = [];
  const host = app({
    now: () => t,
    // un timeout que el barrido de lost no alcanza.
    policy: { machine: () => MACHINE_STATE.ok, segment: () => ({ profile: 'read', isolation: 'worktree', toolset: toolset([RUNNER_HOST_TOOL.ask]), timeoutMs: 2 * RUN_LOST_TO_FAILED_MS }) },
    hooks: { onTurnClosed: (r) => turns.push(`${r.status} ${r.error}`) },
    events: { run: (r) => statuses.push(r.status), feed: () => {}, question: () => {}, machine: () => {} },
  });
  const call = kitCall(host);
  const run = host.runs.create({ userId: USER, kind: 'ping' });
  const d = host.pair(USER, FULL);
  const claimed = (await d.claim()).run!;
  const token = claimed.mcpServers[0]!.token;
  t += RUN_HEARTBEAT_TIMEOUT_MS;
  assert.equal(host.sweep().lost, 0, 'justo en el límite, no');
  t += 1;
  assert.deepEqual(host.sweep(), { lost: 1, failed: 0, timedOut: 0, expired: 0, questionsExpired: 0, purged: 0 });
  assert.equal(host.runs.get(USER, run.id)?.status, RUN_STATUS.lost);
  assert.equal(host.principal(token)?.run?.status, RUN_STATUS.lost, 'un run lost sigue siendo de su máquina');
  assert.equal((await call(token, RUNNER_HOST_TOOL.ask, { kind: 'yes_no', text: '¿sigo?' })).status, 'pending');
  assert.ok(host.questions.ask(USER, run.id, { kind: 'text', text: '¿y la app?' }));
  assert.deepEqual(d.lease(claimed.id, { segment: 1 }), { cancel: false });
  assert.equal(host.runs.get(USER, run.id)?.status, RUN_STATUS.running);
  t += RUN_HEARTBEAT_TIMEOUT_MS + 1;
  assert.equal(host.sweep().lost, 1);
  t += RUN_LOST_TO_FAILED_MS;
  assert.equal(host.sweep().failed, 0, 'justo en el límite, no');
  t += 1;
  assert.deepEqual(host.sweep(), { lost: 0, failed: 1, timedOut: 0, expired: 0, questionsExpired: 0, purged: 0 });
  const closed = host.runs.get(USER, run.id)!;
  assert.deepEqual([closed.status, closed.error], [RUN_STATUS.failed, RH_CLOSE_REASON.lost]);
  assert.equal(host.principal(token), null);
  assert.notEqual(host.segments(run.id)[0]?.endedAt, null);
  assert.deepEqual(turns, [`${RUN_STATUS.failed} ${RH_CLOSE_REASON.lost}`]);
  assert.deepEqual(statuses, [RUN_STATUS.queued, RUN_STATUS.running, RUN_STATUS.lost, RUN_STATUS.running, RUN_STATUS.lost, RUN_STATUS.failed]);
});

test('una pregunta caducada no se contesta aunque el barrido aún no pasara, como createRunnerHost; justo antes, sí', async () => {
  let t = 0;
  const host = app({ now: () => t });
  const call = kitCall(host);
  const d = host.pair(USER, FULL);
  host.machines.confirm(USER, d.machine.id);
  async function waiting() {
    const run = host.runs.create({ userId: USER, kind: 'ping' });
    const claimed = (await d.claim()).run!;
    const questionId = (await call(claimed.mcpServers[0]!.token, RUNNER_HOST_TOOL.ask, { kind: 'yes_no', text: '¿sigo?' })).questionId as number;
    await d.result(claimed.id, { segment: claimed.segment, status: 'done' });
    assert.equal(host.runs.get(USER, run.id)?.status, RUN_STATUS.waiting);
    return { run, questionId, expiresAt: host.questions.get(USER, questionId)!.expiresAt.getTime() };
  }
  const late = await waiting();
  t = late.expiresAt;
  assert.equal(host.runs.reply(USER, late.run.id, { text: 'sí', questionId: late.questionId }), null, 'caducada justo ahora');
  assert.deepEqual([host.runs.get(USER, late.run.id)?.status, host.questions.get(USER, late.questionId)?.status], [RUN_STATUS.waiting, 'pending'], 'nada cambia hasta el barrido');
  assert.equal(host.sweep().questionsExpired, 1);
  assert.equal(host.runs.get(USER, late.run.id)?.status, RUN_STATUS.canceled);

  const onTime = await waiting();
  t = onTime.expiresAt - 1;
  assert.equal(host.runs.reply(USER, onTime.run.id, { text: 'sí', questionId: onTime.questionId })?.status, RUN_STATUS.queued);
  assert.equal(host.questions.get(USER, onTime.questionId)?.status, 'answered');
});

test('reply con optionId como createRunnerHost: solo una opción de la pregunta, y queda en answer_option_id', async () => {
  const host = app();
  const call = kitCall(host);
  const run = host.runs.create({ userId: USER, kind: 'weekly' });
  const d = host.pair(USER, FULL);
  host.machines.confirm(USER, d.machine.id);
  const first = (await d.claim()).run!;
  const questionId = (await call(first.mcpServers[0]!.token, RUNNER_HOST_TOOL.ask, { kind: 'choice', text: '¿cuál?', options: ASK_OPTIONS })).questionId as number;
  await d.result(first.id, { segment: 1, status: 'done' });
  assert.equal(host.runs.reply(USER, run.id, { text: 'z', questionId, optionId: 'z' }), null);
  assert.equal(host.runs.reply(USER, run.id, { text: 'a', optionId: 'a' }), null);
  assert.equal(host.questions.get(USER, questionId)?.status, 'pending');
  assert.equal(host.runs.reply(USER, run.id, { text: 'Una', questionId, optionId: 'a' })?.status, RUN_STATUS.queued);
  const answered = host.questions.get(USER, questionId)!;
  assert.deepEqual([answered.answerOptionId, answered.answerText], ['a', 'Una']);
  const next = (await d.claim()).run!;
  assert.equal((await call(next.mcpServers[0]!.token, RUNNER_HOST_TOOL.answer, { questionId })).optionId, 'a');
});

test('cerrar preguntas como createRunnerHost: questions.close, el turno failed o canceled cierra las suyas y la caducada cancela el run que esperaba', async () => {
  let t = 0;
  const seen: string[] = [];
  const host = app({
    now: () => t,
    hooks: { onResult: (run) => (run.kind === 'meal' ? { action: RESULT_ACTION.fail, error: 'sin artefacto' } : { action: RESULT_ACTION.accept }) },
    events: { run: () => {}, feed: () => {}, question: (r, q) => seen.push(`${q.id} ${q.status} ${r.status}`), machine: () => {} },
  });
  const call = kitCall(host);
  const d = host.pair(USER, FULL);
  host.machines.confirm(USER, d.machine.id);
  async function asked(kind: Kind, report: { status: 'done' | 'failed' | 'canceled' }) {
    const run = host.runs.create({ userId: USER, kind });
    const claimed = (await d.claim()).run!;
    const questionId = (await call(claimed.mcpServers[0]!.token, RUNNER_HOST_TOOL.ask, { kind: 'yes_no', text: '¿sigo?' })).questionId as number;
    await d.result(claimed.id, { segment: claimed.segment, ...report });
    const events = () => seen.filter((e) => e.startsWith(`${questionId} `)).map((e) => e.slice(`${questionId} `.length));
    return { run, questionId, statuses: () => [host.runs.get(USER, run.id)?.status, host.questions.get(USER, questionId)?.status, events()] };
  }
  // cada pregunta que cierra el turno, con su evento (como el cierre de la app o la caducidad).
  const closedOn = (status: string) => ['pending running', `canceled ${status}`];
  assert.deepEqual((await asked('ping', { status: 'failed' })).statuses(), [RUN_STATUS.failed, 'canceled', closedOn(RUN_STATUS.failed)]);
  assert.deepEqual((await asked('meal', { status: 'done' })).statuses(), [RUN_STATUS.failed, 'canceled', closedOn(RUN_STATUS.failed)], 'onResult fail');
  assert.deepEqual((await asked('ping', { status: 'canceled' })).statuses(), [RUN_STATUS.canceled, 'canceled', closedOn(RUN_STATUS.canceled)]);

  const waiting = await asked('ping', { status: 'done' });
  assert.deepEqual(waiting.statuses(), [RUN_STATUS.waiting, 'pending', ['pending running']]);
  assert.equal(host.questions.close(OTHER, waiting.questionId), null);
  assert.equal(host.questions.close(USER, waiting.questionId)?.status, 'canceled');
  assert.equal(host.questions.close(USER, waiting.questionId), null, 'ya cerrada');
  assert.deepEqual([host.runs.get(USER, waiting.run.id)?.status, host.runs.get(USER, waiting.run.id)?.error], [RUN_STATUS.canceled, RH_CLOSE_REASON.questionClosed]);
  assert.equal(seen.at(-1), `${waiting.questionId} canceled waiting`);

  const expiring = await asked('ping', { status: 'done' });
  t += QUESTION_TTL_MS + 1;
  assert.equal(host.sweep().questionsExpired, 1);
  assert.deepEqual([host.runs.get(USER, expiring.run.id)?.status, host.runs.get(USER, expiring.run.id)?.error], [RUN_STATUS.canceled, RH_CLOSE_REASON.questionExpired]);
  assert.equal(seen.at(-1), `${expiring.questionId} expired waiting`);
});
