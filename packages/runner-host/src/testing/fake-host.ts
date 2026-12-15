// el host falso en memoria (types.ts: lo que hace y lo que no). un claim sigue el orden del kit: anuncio → minFeatures
// → pausa y HostPolicy.machine → slots → cola del usuario filtrada por requires → choose → segmento (política,
// featuresNeeded, prompts) → composeRunV0. los errores del kit lanzan Error con su código (RUNNER_HOST_ERROR).

import { randomBytes } from 'node:crypto';
import { V0_BACKEND, V0_LEASE_REASON, V0_RESULT_STATUS, V0_RUNNER_STATE, type AgentRunEventKind, type ClaimRequestV0, type V0Attachment, type V0RunnerState } from '@platform/runner-protocol';
import { claimResponseV0, composeRunV0, eventsBlockV0, featuresNeeded, idleResponseV0, selectSegmentPrompts, v0RunnerBlockOf } from '../compose.js';
import {
  MACHINE_ACCEPTS_ALL,
  MACHINE_STATE,
  MESSAGE_KIND,
  QUESTION_STATUS,
  QUESTION_TTL_MS,
  RESULT_ACTION,
  RH_CLOSE_REASON,
  RUN_ACTIVE_STATUSES,
  RUN_HEARTBEAT_INTERVAL_MS,
  RUN_HEARTBEAT_TIMEOUT_MS,
  RUN_LOST_TO_FAILED_MS,
  RUN_SEGMENT_GRACE_MS,
  RUN_STATUS,
  RUNNER_HOST_ERROR,
  type MachineState,
  type MessageKind,
} from '../constants.js';
import { feedNext, feedQuery, isQuestionOption, newRunPublicId, segmentOverdue, type EventRow, type MachineRow, type MessageRow, type QuestionRow, type RunRow, type SegmentRow } from '../tables.js';
import { runnerHostTools } from '../tools.js';
import type { HostExt, Machine, NoExt, QuestionsApi, ResultDecision, Run, RunSpec } from '../types.js';
import type { FakeAnnounce, FakeDaemon, FakeHost, FakeHostOptions } from './types.js';

const FAKE_TOKEN_BYTES = 16;
const FAKE_DAEMON_VERSION = '0.0.0-fake';
const FAKE_MCP = { serverName: 'app', url: 'http://app.test/mcp', scope: 'run' };
// el estado del cable sin run de cada estado de la máquina (pending viaja como paused, como en createRunnerHost).
const WIRE_STATE: Record<Exclude<MachineState, typeof MACHINE_STATE.ok>, V0RunnerState> = {
  [MACHINE_STATE.pending]: V0_RUNNER_STATE.paused,
  [MACHINE_STATE.paused]: V0_RUNNER_STATE.paused,
  [MACHINE_STATE.disabled]: V0_RUNNER_STATE.disabled,
  [MACHINE_STATE.upgradeRequired]: V0_RUNNER_STATE.upgradeRequired,
};

const copy = <T extends object>(row: T): T => ({ ...row });
const fail = (code: string, detail: string): never => {
  throw Object.assign(new Error(`${code}: ${detail}`), { code });
};

interface RunToken {
  userId: number;
  clientId: string;
  runId: number;
  segment: number;
}

export function createFakeHost<K extends string, X extends HostExt = NoExt, H = never>(opts: FakeHostOptions<K, X, H>): FakeHost<K, X> {
  const clock = opts.now ?? Date.now;
  const now = () => new Date(clock());
  const mcp = opts.mcp ?? FAKE_MCP;
  const ids = { run: 0, runner: 0, question: 0, segment: 0, event: 0, message: 0 };
  const runs: Run<K, X>[] = [];
  const machines: Machine<X>[] = [];
  const questions: QuestionRow[] = [];
  const segments: SegmentRow[] = [];
  const feed: EventRow[] = [];
  const messages: MessageRow[] = [];
  const tokens = new Map<string, RunToken>();
  // por run y segmento: lo de la app que no viaja (RunSpec.host) y los adjuntos que viajaron.
  const hosts = new Map<string, H | undefined>();
  const files = new Map<string, V0Attachment[]>();
  // la pregunta que contesta el input pendiente de un run.
  const answering = new Map<number, number>();
  const segKey = (runId: number, segment: number) => `${runId}:${segment}`;

  const runOf = (userId: number, id: number) => runs.find((r) => r.id === id && r.userId === userId) ?? null;
  const machineOf = (userId: number, id: number) => machines.find((m) => m.id === id && m.userId === userId) ?? null;
  const touch = (run: Run<K, X>) => {
    run.updatedAt = now();
    opts.events?.run(copy(run));
  };
  const revoke = (runId: number) => [...tokens].filter(([, t]) => t.runId === runId).forEach(([token]) => tokens.delete(token));
  const message = (run: Run<K, X>, kind: MessageKind, body: string, questionId: number | null = null) => {
    const row: MessageRow = { id: ++ids.message, runId: run.id, userId: run.userId, kind, body, summary: null, questionId, createdAt: now() };
    messages.push(row);
    opts.notifier?.message(copy(run), copy(row));
  };
  const pending = (runId: number) => questions.filter((q) => q.runId === runId && q.status === QUESTION_STATUS.pending);
  // un turno que acaba en failed o canceled deja sus preguntas pendientes sin quien lea la respuesta: se cierran, cada
  // una con su events.question, como en createRunnerHost.
  const dropQuestions = (run: Run<K, X>) =>
    pending(run.id).forEach((q) => {
      q.status = QUESTION_STATUS.canceled;
      opts.events?.question(copy(run), copy(q));
    });
  const cancel = (run: Run<K, X>, error: string | null) => {
    Object.assign(run, { status: RUN_STATUS.canceled, endedAt: now(), inputText: null, error });
    revoke(run.id);
    dropQuestions(run);
    touch(run);
  };
  // el run waiting que ya no espera ninguna respuesta se cancela, como en createRunnerHost.
  const settleWaiting = (run: Run<K, X>, why: string) => {
    if (run.status === RUN_STATUS.waiting && pending(run.id).length === 0) cancel(run, why);
  };
  const requeue = (run: Run<K, X>, input: string | null) => {
    Object.assign(run, { status: RUN_STATUS.queued, inputText: input, queuedAt: now(), endedAt: null, error: null });
    touch(run);
  };
  // failed con sus preguntas cerradas; la app puede re-encolarlo (onRunFailed) con la nota de su blocker.
  const failRun = (run: Run<K, X>, error: string | null) => {
    Object.assign(run, { status: RUN_STATUS.failed, error, endedAt: now() });
    dropQuestions(run);
    const retried = opts.hooks?.onRunFailed?.(copy(run));
    if (!retried) return;
    requeue(run, run.inputText);
    message(run, MESSAGE_KIND.blocker, retried.note);
  };
  const live = (run: Run<K, X>) => run.status === RUN_STATUS.running || run.status === RUN_STATUS.lost;
  // sin informe (pasado su timeout y la gracia, o lost demasiado): failed con el segmento cerrado, como createRunnerHost.
  const failUnreported = (run: Run<K, X>, error: string) => {
    revoke(run.id);
    segments.filter((s) => s.runId === run.id && s.segment === run.segment && s.endedAt === null).forEach((s) => (s.endedAt = now()));
    failRun(run, error);
    answering.delete(run.id);
    touch(run);
    opts.hooks?.onTurnClosed?.(copy(run));
  };

  function pair(userId: number, first: FakeAnnounce = {}): FakeDaemon<X> {
    if (machines.filter((m) => m.userId === userId).length >= opts.maxMachinesPerUser) fail(RUNNER_HOST_ERROR.machineLimit, `${opts.maxMachinesPerUser} máquinas`);
    const at = now();
    const id = ++ids.runner;
    const core: MachineRow = {
      id,
      userId,
      clientId: `fake-client-${id}`,
      machineId: first.machineId ?? null,
      name: null,
      label: first.label ?? null,
      backend: first.backend?.id ?? V0_BACKEND.claudeCode,
      version: first.version ?? null,
      backendVersion: first.backend?.version ?? null,
      slots: first.slots ?? null,
      paused: false,
      accepts: MACHINE_ACCEPTS_ALL,
      maxSlots: null,
      features: null,
      backendInfo: null,
      confirmedAt: null,
      lastSeenAt: at,
      createdAt: at,
      updatedAt: at,
    };
    const row = { ...core, ...opts.defaults?.runner?.() } as Machine<X>;
    machines.push(row);
    opts.events?.machine(copy(row));
    let last = first;
    const self = () => machineOf(userId, id) ?? fail(RUNNER_HOST_ERROR.runNotFound, 'máquina desvinculada');
    // el run del cable, de su usuario (dueño); `current` mira además la máquina y el segmento.
    const ownRun = (publicId: string) => {
      const run = runs.find((r) => r.publicId === publicId && r.userId === userId);
      return run ?? fail(RUNNER_HOST_ERROR.runNotFound, publicId);
    };
    const current = (run: Run<K, X>, segment: number) => run.runnerId === id && run.segment === segment;

    return {
      get machine() {
        return copy(self());
      },

      async claim(announce = {}) {
        const m = self();
        last = { ...last, ...announce };
        const features = last.features ?? [];
        const at = now();
        Object.assign(m, {
          label: last.label ?? m.label,
          machineId: last.machineId ?? m.machineId,
          version: last.version ?? m.version,
          slots: last.slots ?? m.slots,
          backend: last.backend?.id ?? m.backend,
          backendVersion: last.backend?.version ?? m.backendVersion,
          backendInfo: last.backend?.info ?? null,
          features,
          lastSeenAt: at,
          updatedAt: at,
        });
        const req: ClaimRequestV0 = {
          runner: { version: m.version ?? FAKE_DAEMON_VERSION, slots: m.slots ?? 1, ...(m.label ? { label: m.label } : {}), ...(m.machineId ? { machineId: m.machineId } : {}) },
          backend: last.backend ?? { id: V0_BACKEND.claudeCode },
          features,
          attestations: [],
          resources: [],
        };
        const ctx = { announce: req, nowMs: at.getTime() };
        const block = v0RunnerBlockOf(m);
        if (!opts.minFeatures.every((f) => features.includes(f))) return idleResponseV0(V0_RUNNER_STATE.upgradeRequired, block);
        const state = m.paused ? MACHINE_STATE.paused : opts.policy.machine(copy(m), ctx);
        if (state !== MACHINE_STATE.ok) return idleResponseV0(WIRE_STATE[state], block);
        const capacity = Math.min(m.slots ?? 1, m.maxSlots ?? Infinity);
        if (runs.filter((r) => r.runnerId === id && r.status === RUN_STATUS.running).length >= capacity) return idleResponseV0(V0_RUNNER_STATE.full, block);
        const queue = runs
          .filter((r) => r.userId === userId && r.status === RUN_STATUS.queued && (r.requires ?? []).every((f) => features.includes(f)))
          .sort((a, b) => a.queuedAt.getTime() - b.queuedAt.getTime() || a.id - b.id);
        const pick = queue.length === 0 ? null : opts.policy.choose ? opts.policy.choose(queue.map(copy), copy(m), ctx) : 0;
        if (pick === null) return idleResponseV0(null, block);
        const run = queue[pick] ?? fail(RUNNER_HOST_ERROR.runNotFound, `choose devolvió ${pick} con ${queue.length} en cola`);

        // reclamado ya (otro claim no lo ve tras el await); si el segmento no puede salir, vuelve a como estaba.
        const before = copy(run);
        const previousRunner = run.runnerId;
        Object.assign(run, { status: RUN_STATUS.running, segment: (run.segment ?? 0) + 1, claimedAt: at, deadlineAt: null, startedAt: run.startedAt ?? at, lastHeartbeatAt: at, runnerId: id, runnerLabel: m.name ?? m.label, segmentToolCalls: null, updatedAt: at });
        try {
          const segment = run.segment!;
          const { host, ...policy } = await opts.policy.segment(copy(run), copy(m), ctx);
          const missing = featuresNeeded(policy).filter((f) => !features.includes(f));
          if (missing.length > 0) fail(RUNNER_HOST_ERROR.missingFeatures, `el segmento exige ${missing.join(', ')}: ponlo en requires al crear el run`);
          const questionId = answering.get(run.id);
          const question = questionId === undefined ? null : (questions.find((q) => q.id === questionId) ?? null);
          const prompts = await opts.prompts.segment(copy(run), { machine: copy(m), policy: { ...policy, host }, question: question && copy(question) });
          const session = run.sessionId !== null && previousRunner === id;
          const token = `fake_${randomBytes(FAKE_TOKEN_BYTES).toString('hex')}`;
          const spec: RunSpec<H> = {
            ...policy,
            ids: { run: run.publicId },
            segment,
            ...selectSegmentPrompts(prompts, { input: run.inputText !== null, session }),
            ...(session ? { session: { backend: V0_BACKEND.claudeCode, handle: run.sessionId! } } : {}),
            mcp: [{ name: mcp.serverName, url: mcp.url, token, expiresAt: at.getTime() + policy.timeoutMs + RUN_SEGMENT_GRACE_MS }],
            lease: { heartbeatMs: RUN_HEARTBEAT_INTERVAL_MS },
            events: eventsBlockV0(Math.max(0, ...feed.filter((e) => e.runId === run.id).map((e) => e.seq)) + 1),
          };
          const v0 = composeRunV0(spec, features);
          tokens.set(token, { userId, clientId: m.clientId, runId: run.id, segment });
          hosts.set(segKey(run.id, segment), host);
          files.set(segKey(run.id, segment), policy.attachments ?? []);
          Object.assign(run, { profile: policy.profile, isolation: policy.isolation, deadlineAt: new Date(at.getTime() + policy.timeoutMs) });
          segments.push({ id: ++ids.segment, runId: run.id, userId, runnerId: id, segment, profile: policy.profile, claimedAt: at, endedAt: null, costDeltaUsd: null, toolCalls: null, reportedStatus: null, model: policy.model ?? null, effort: policy.effort ?? null });
          touch(run);
          return claimResponseV0(v0, block);
        } catch (err) {
          Object.assign(run, before);
          throw err;
        }
      },

      lease(publicId, body) {
        const run = ownRun(publicId);
        if (!current(run, body.segment)) return { cancel: true, reason: V0_LEASE_REASON.superseded };
        if (run.status === RUN_STATUS.canceled) return { cancel: true, reason: V0_LEASE_REASON.canceled };
        if (!live(run)) return { cancel: true, reason: V0_LEASE_REASON.closed };
        if (segmentOverdue(run, clock())) {
          failUnreported(run, RH_CLOSE_REASON.timeout);
          return { cancel: true, reason: V0_LEASE_REASON.closed };
        }
        const reopened = run.status === RUN_STATUS.lost;
        Object.assign(run, { status: RUN_STATUS.running, lastHeartbeatAt: now(), segmentToolCalls: body.toolCalls ?? run.segmentToolCalls });
        if (reopened) touch(run);
        const verdict = opts.hooks?.onHeartbeat?.(copy(run));
        if (verdict) {
          cancel(run, verdict.reason);
          return { cancel: true, reason: V0_LEASE_REASON.canceled };
        }
        return { cancel: false };
      },

      events(publicId, body) {
        const run = ownRun(publicId);
        const lastSeq = () => Math.max(0, ...feed.filter((e) => e.runId === run.id).map((e) => e.seq));
        if (!current(run, body.segment)) return { accepted: 0, lastSeq: lastSeq() };
        const fresh = [...body.events].sort((a, b) => a.seq - b.seq).filter((e) => e.seq > lastSeq());
        fresh.forEach((e) => feed.push({ id: ++ids.event, runId: run.id, userId, seq: e.seq, kind: e.kind, tool: e.tool ?? null, body: e.body, createdAt: now() }));
        if (fresh.length > 0) opts.events?.feed(copy(run), lastSeq());
        return { accepted: fresh.length, lastSeq: lastSeq() };
      },

      async result(publicId, body) {
        const run = ownRun(publicId);
        const seg = segments.find((s) => s.runId === run.id && s.segment === body.segment && s.runnerId === id) ?? fail(RUNNER_HOST_ERROR.runNotFound, `${publicId} segmento ${body.segment}`);
        if (seg.reportedStatus !== null) return { run: { id: publicId, status: run.status }, duplicate: true };
        Object.assign(seg, { reportedStatus: body.status, endedAt: now(), costDeltaUsd: body.usage?.costUsd ?? null, toolCalls: body.usage?.toolCalls ?? null, model: body.model ?? seg.model });
        [...tokens].filter(([, t]) => t.runId === run.id && t.segment === body.segment).forEach(([token]) => tokens.delete(token));
        // el run ya siguió (cancelado, otro segmento): el informe solo cierra el suyo.
        if (!current(run, body.segment) || run.status !== RUN_STATUS.running) return { run: { id: publicId, status: run.status } };
        const add = (a: number | null, b: number | undefined) => (b === undefined ? a : (a ?? 0) + b);
        Object.assign(run, {
          sessionId: body.session?.handle ?? run.sessionId,
          model: body.model ?? run.model,
          costUsd: add(run.costUsd, body.usage?.costUsd),
          numTurns: add(run.numTurns, body.usage?.numTurns),
          toolCalls: add(run.toolCalls, body.usage?.toolCalls),
        });
        if (body.status === V0_RESULT_STATUS.done) {
          const decision: ResultDecision = (await opts.hooks?.onResult?.(copy(run), body, hosts.get(segKey(run.id, body.segment)))) ?? { action: RESULT_ACTION.accept };
          if (decision.action === RESULT_ACTION.requeue) requeue(run, decision.input);
          else if (decision.action === RESULT_ACTION.fail) {
            Object.assign(run, { status: RUN_STATUS.failed, error: decision.error, endedAt: now() });
            dropQuestions(run);
          } else {
            const waiting = pending(run.id).length > 0;
            Object.assign(run, { status: waiting ? RUN_STATUS.waiting : RUN_STATUS.done, result: body.result ?? null, inputText: null, endedAt: waiting ? null : now() });
            if (body.result) message(run, MESSAGE_KIND.result, body.result);
          }
        } else if (body.status === V0_RESULT_STATUS.failed) failRun(run, body.error ?? null);
        else {
          Object.assign(run, { status: RUN_STATUS.canceled, inputText: null, endedAt: now() });
          dropQuestions(run);
        }
        answering.delete(run.id);
        touch(run);
        opts.hooks?.onTurnClosed?.(copy(run));
        return { run: { id: publicId, status: run.status } };
      },

      async attachment(publicId, n) {
        const run = runs.find((r) => r.publicId === publicId && r.userId === userId);
        if (!run || run.runnerId !== id || run.status !== RUN_STATUS.running || !opts.attachments) return null;
        if (!files.get(segKey(run.id, run.segment!))?.some((f) => f.n === n)) return null;
        return opts.attachments.open(copy(run), n);
      },

      unpair() {
        const { canceled } = api.machines.unpair(userId, id) ?? fail(RUNNER_HOST_ERROR.runNotFound, 'máquina desvinculada');
        return { ok: true, runnerId: String(id), canceled: canceled.map((runId) => runs.find((r) => r.id === runId)!.publicId) };
      },
    };
  }

  const questionsApi: QuestionsApi = {
    ask(userId, runId, q) {
      const run = runOf(userId, runId);
      if (!run || !live(run)) return null;
      const row: QuestionRow = {
        id: ++ids.question,
        runId,
        userId,
        kind: q.kind,
        text: q.text,
        optionsJson: q.options ? JSON.stringify(q.options) : null,
        status: QUESTION_STATUS.pending,
        answerOptionId: null,
        answerText: null,
        expiresAt: q.expiresAt ?? new Date(clock() + QUESTION_TTL_MS),
        answeredAt: null,
        createdAt: now(),
        formJson: null,
        answersJson: null,
      };
      questions.push(row);
      opts.events?.question(copy(run), copy(row));
      opts.notifier?.question(copy(run), copy(row));
      return copy(row);
    },
    get: (userId, questionId) => {
      const q = questions.find((r) => r.id === questionId && r.userId === userId);
      return q ? copy(q) : null;
    },
    list: (userId, o = {}) => questions.filter((q) => q.userId === userId && (!o.status || o.status.includes(q.status)) && (o.runId === undefined || q.runId === o.runId)).map(copy),
    close(userId, questionId) {
      const q = questions.find((r) => r.id === questionId && r.userId === userId && r.status === QUESTION_STATUS.pending);
      if (!q) return null;
      q.status = QUESTION_STATUS.canceled;
      const run = runs.find((r) => r.id === q.runId)!;
      opts.events?.question(copy(run), copy(q));
      settleWaiting(run, RH_CLOSE_REASON.questionClosed);
      return copy(q);
    },
  };

  const api: FakeHost<K, X> = {
    runs: {
      create(input) {
        const at = now();
        const core: RunRow = {
          id: ++ids.run,
          publicId: newRunPublicId(),
          userId: input.userId,
          kind: input.kind,
          status: RUN_STATUS.queued,
          inputText: input.input ?? null,
          sessionId: null,
          model: null,
          result: null,
          costUsd: null,
          numTurns: null,
          toolCalls: null,
          error: null,
          profile: null,
          segmentToolCalls: null,
          segment: null,
          sessionCostBase: null,
          isolation: null,
          runnerId: null,
          runnerLabel: null,
          requires: input.requires?.length ? [...input.requires] : null,
          queuedAt: at,
          claimedAt: null,
          deadlineAt: null,
          startedAt: null,
          lastHeartbeatAt: null,
          endedAt: null,
          expiresAt: input.expiresAt ?? null,
          createdAt: at,
          updatedAt: at,
        };
        const run = { ...core, ...opts.defaults?.run?.(), ...input.ext } as Run<K, X>;
        runs.push(run);
        opts.events?.run(copy(run));
        return copy(run);
      },
      get: (userId, runId) => {
        const run = runOf(userId, runId);
        return run && copy(run);
      },
      getByPublicId: (userId, publicId) => {
        const run = runs.find((r) => r.publicId === publicId && r.userId === userId);
        return run ? copy(run) : null;
      },
      list: (userId, o = {}) =>
        runs
          .filter((r) => r.userId === userId && (!o.status || o.status.includes(r.status)) && (!o.kind || o.kind.includes(r.kind)))
          .sort((a, b) => b.id - a.id)
          .slice(0, o.limit)
          .map(copy),
      events(userId, runId, query) {
        const run = runOf(userId, runId);
        if (!run) return null;
        const q = feedQuery(query);
        const own = feed.filter((e) => e.runId === run.id);
        const matching = own.filter((e) => (q.after === undefined || e.seq > q.after) && (!q.kinds || q.kinds.includes(e.kind as AgentRunEventKind)));
        const events = (q.after === undefined ? matching.slice(-q.limit) : matching.slice(0, q.limit)).map(({ seq, kind, tool, createdAt }) => ({ seq, kind, tool, createdAt }));
        return { status: run.status, events, next: feedNext(events, q.after, q.limit, Math.max(0, ...own.map((e) => e.seq))) };
      },
      reply(userId, runId, input) {
        const run = runOf(userId, runId);
        const closed: readonly string[] = [RUN_STATUS.waiting, RUN_STATUS.done, RUN_STATUS.failed];
        if (!run || !closed.includes(run.status)) return null;
        // pendiente y sin caducar, aunque el barrido aún no la marcara (como answerQuestion)
        const question =
          input.questionId === undefined
            ? null
            : questions.find((q) => q.id === input.questionId && q.runId === run.id && q.status === QUESTION_STATUS.pending && q.expiresAt.getTime() > clock());
        if (question === undefined || (input.optionId !== undefined && !isQuestionOption(question, input.optionId))) return null;
        if (question) {
          Object.assign(question, { status: QUESTION_STATUS.answered, answerText: input.text, answerOptionId: input.optionId ?? null, answeredAt: now() });
          answering.set(run.id, question.id);
          opts.events?.question(copy(run), copy(question));
        }
        message(run, MESSAGE_KIND.reply, input.text, question?.id ?? null);
        requeue(run, input.text);
        return copy(run);
      },
      cancel(userId, runId) {
        const run = runOf(userId, runId);
        if (!run || !RUN_ACTIVE_STATUSES.includes(run.status)) return null;
        cancel(run, null);
        return copy(run);
      },
    },

    machines: {
      list: (userId) => machines.filter((m) => m.userId === userId).map(copy),
      confirm(userId, machineId) {
        const m = machineOf(userId, machineId);
        if (!m) return null;
        Object.assign(m, { confirmedAt: m.confirmedAt ?? now(), updatedAt: now() });
        opts.events?.machine(copy(m));
        return copy(m);
      },
      rename(userId, machineId, name) {
        const m = machineOf(userId, machineId);
        if (!m) return null;
        Object.assign(m, { name, updatedAt: now() });
        opts.events?.machine(copy(m));
        return copy(m);
      },
      pause(userId, machineId, paused) {
        const m = machineOf(userId, machineId);
        if (!m) return null;
        Object.assign(m, { paused, updatedAt: now() });
        opts.events?.machine(copy(m));
        return copy(m);
      },
      unpair(userId, machineId) {
        const m = machineOf(userId, machineId);
        if (!m) return null;
        const live = runs.filter((r) => r.runnerId === machineId && (r.status === RUN_STATUS.running || r.status === RUN_STATUS.lost));
        live.forEach((r) => cancel(r, null));
        machines.splice(machines.indexOf(m), 1);
        opts.events?.machine(copy(m));
        return { machine: copy(m), canceled: live.map((r) => r.id) };
      },
    },

    questions: questionsApi,

    tools: runnerHostTools<K, X, null>({ questions: questionsApi, ...(opts.prompts.liveAnswer ? { liveAnswer: (run, q) => opts.prompts.liveAnswer!(run, q) } : {}) }),

    pair,

    principal(token) {
      const t = tokens.get(token);
      const run = t && runs.find((r) => r.id === t.runId);
      if (!t || !run || run.segment !== t.segment || !live(run) || segmentOverdue(run, clock())) return null;
      return { userId: t.userId, clientId: t.clientId, scope: mcp.scope, grant: null, run: copy(run), segment: t.segment };
    },

    feed: (runId) => feed.filter((e) => e.runId === runId).map(copy),
    segments: (runId) => segments.filter((s) => s.runId === runId).map(copy),
    messages: (runId) => messages.filter((m) => m.runId === runId).map(copy),

    sweep(nowMs = clock()) {
      const late = runs.filter((r) => live(r) && segmentOverdue(r, nowMs));
      late.forEach((r) => failUnreported(r, RH_CLOSE_REASON.timeout));
      // sin latido → lost (su latido lo reabre); lost demasiado → failed.
      const silent = runs.filter((r) => r.status === RUN_STATUS.running && r.lastHeartbeatAt !== null && r.lastHeartbeatAt.getTime() < nowMs - RUN_HEARTBEAT_TIMEOUT_MS);
      silent.forEach((r) => {
        Object.assign(r, { status: RUN_STATUS.lost, updatedAt: new Date(nowMs) });
        opts.events?.run(copy(r));
      });
      const gone = runs.filter((r) => r.status === RUN_STATUS.lost && r.updatedAt.getTime() < nowMs - RUN_LOST_TO_FAILED_MS);
      gone.forEach((r) => failUnreported(r, RH_CLOSE_REASON.lost));
      const expired = runs.filter((r) => r.status === RUN_STATUS.queued && r.expiresAt !== null && r.expiresAt.getTime() <= nowMs);
      expired.forEach((r) => cancel(r, opts.hooks?.explainUnclaimed?.(copy(r), nowMs) ?? null));
      // preguntas caducadas; el run que solo esperaba esa respuesta se cancela.
      const stale = questions.filter((q) => q.status === QUESTION_STATUS.pending && q.expiresAt.getTime() <= nowMs);
      stale.forEach((q) => {
        q.status = QUESTION_STATUS.expired;
        const run = runs.find((r) => r.id === q.runId)!;
        opts.events?.question(copy(run), copy(q));
        settleWaiting(run, RH_CLOSE_REASON.questionExpired);
      });
      return { lost: silent.length, failed: gone.length, timedOut: late.length, expired: expired.length, questionsExpired: stale.length, purged: 0 };
    },
  };
  return api;
}
