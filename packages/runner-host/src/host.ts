// createRunnerHost: el kit del cable agent-runner/0 sobre las tablas rh_* de la app, con la misma semántica que el host
// falso (testing/fake-host.ts) y su orden de claim: anuncio → minFeatures → pausa y HostPolicy.machine → slots → cola del
// usuario filtrada por requires → choose → segmento (política, featuresNeeded, prompts) → token per-run → composeRunV0.
// decisiones:
// - el claim reserva el run en una transacción (la fila de la máquina, el tope de máquinas y el UPDATE … WHERE queued
//   que gana una sola vez) y lo cierra en otra (segmento, token y run compuesto: si composeRunV0 lanza, no queda token).
//   entre las dos corren la política y los prompts, que pueden ser async; si fallan, el run vuelve a como estaba. los
//   tokens comparten la conexión de better-sqlite3 (la transacción de oauth-as anida como savepoint).
// - un segmento que exige features que la máquina no anunció (featuresNeeded sin el requires del run) es un fallo de la
//   app: el run vuelve a la cola con esas features sumadas a su requires (así no se le vuelve a ofrecer a quien no las
//   tiene) y este claim sale sin trabajo. el host falso lanza missing_features, para verlo en las pruebas de la app.
// - pending viaja como paused (V0_RUNNER_STATE no tiene pending y el protocolo no cambia en este carril).
// - la fila de la máquina nace en su primer claim. una credencial nueva de la misma máquina (machine_id) o una que dice a
//   quién reemplaza (replacesClientId) adopta su fila (id, nombre, pausa y tope intactos), revoca la credencial vieja y
//   vuelve a pending: un cliente dcr nuevo es otro consentimiento y se confirma otra vez.
// - un consent nuevo de un cliente ya vinculado (su client_id es público: va en la url de /authorize) desvincula su
//   máquina en tokens.onConsent, antes de que salga su code: la cadena vieja cae con sus runs y el claim del code nuevo
//   crea otra fila, pending, con su aviso (events.machine) y contando para el tope. nunca hereda el «es mi ordenador».
// - lo de la app que no viaja (RunSpec.host) y los adjuntos que viajaron viven en memoria por (run, segmento): tras un
//   reinicio onResult recibe host undefined y la bajada de un adjunto de ese segmento es 404 (falla cerrado).
// - un run lost sigue siendo de su máquina: su latido lo reabre, su informe lo cierra y su token per-run vale (el
//   barrido no lo revoca hasta que pasa a failed), como en duckhunt.
// - el timeout del segmento es del kit: el claim guarda deadline_at (claimed_at + timeoutMs) y, pasada la gracia para el
//   informe del daemon (RUN_SEGMENT_GRACE_MS), el latido responde cancel (closed), el barrido lo cierra aunque lata y
//   principal() rechaza su token. sale failed con RH_CLOSE_REASON.timeout, como el informe del daemon que corta el suyo.
// - sinks, notifier y los hooks salvo onResult son best-effort: un fallo se loguea y no rompe nada del kit.

import { and, eq, inArray, isNotNull, lt, type SQL } from 'drizzle-orm';
import type { Context, Env } from 'hono';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { WELL_KNOWN_PATH, oobRedirectUri } from '@platform/oauth-as';
import {
  AGENT_RUN_EVENT_BODY_MAX_CHARS,
  AGENT_RUN_EVENT_TOOL_MAX_CHARS,
  AGENT_RUNNER_PROTOCOL,
  RUNNER_PROTOCOL_V0,
  V0_BACKEND,
  V0_ENDPOINT,
  V0_ERROR_CODE,
  V0_LEASE_REASON,
  V0_OPTIONAL_ENDPOINT,
  V0_RESULT_STATUS,
  V0_RUNNER_STATE,
  v0BackendInfoOf,
  type AgentRunnerDiscovery,
  type ClaimRequestV0,
  type ClaimResponseV0,
  type EventsRequestV0,
  type EventsResponseV0,
  type LeaseRequestV0,
  type LeaseResponseV0,
  type ResultRequestV0,
  type ResultResponseV0,
  type UnpairResponseV0,
  type V0RunnerState,
} from '@platform/runner-protocol';
import { claimResponseV0, composeRunV0, eventsBlockV0, featuresNeeded, idleResponseV0, selectSegmentPrompts, v0RunnerBlockOf } from './compose.js';
import {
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
  RUN_RETENTION_MS,
  RUN_SEGMENT_GRACE_MS,
  RUN_STATUS,
  RUNNER_HOST_ERROR,
  RUNNER_HOST_MOUNT,
  type MachineState,
  type MessageKind,
  type RunStatus,
} from './constants.js';
import { createV0Router, type V0Caller, type V0Core, type V0Outcome } from './router.js';
import { RUN_CLOSED_STATUSES, RunnerHostStore } from './store.js';
import { feedNext, feedQuery, isQuestionOption, newRunPublicId, segmentOverdue } from './tables.js';
import { runnerHostTools } from './tools.js';
import type { ClaimBodyV0 } from './wire.js';
import { V0_HOST_LIMITS } from './wire.js';
import type { ClaimContext, CreateRunnerHost, HostExt, Machine, ResultDecision, Run, RunnerHost, RunnerHostOptions, RunnerHostSweep, RunPrincipal, RunSpec } from './types.js';

// el estado del cable sin run de cada estado de la máquina.
const WIRE_STATE: Record<Exclude<MachineState, typeof MACHINE_STATE.ok>, V0RunnerState> = {
  [MACHINE_STATE.pending]: V0_RUNNER_STATE.paused,
  [MACHINE_STATE.paused]: V0_RUNNER_STATE.paused,
  [MACHINE_STATE.disabled]: V0_RUNNER_STATE.disabled,
  [MACHINE_STATE.upgradeRequired]: V0_RUNNER_STATE.upgradeRequired,
};
const BEARER_RE = /^Bearer\s+(\S+)$/i;
const LIVE: readonly RunStatus[] = [RUN_STATUS.running, RUN_STATUS.lost];
const ACCEPT: ResultDecision = { action: RESULT_ACTION.accept };

/** lo que el kit recuerda de un segmento reclamado: lo de la app que no viaja y los adjuntos que viajaron. */
interface SegmentMemo<H> {
  host: H | undefined;
  files: readonly number[];
}

const ok = <T>(body: T): V0Outcome<T> => ({ ok: true, body });
const notFound = (publicId: string): V0Outcome<never> => ({ ok: false, status: 404, code: V0_ERROR_CODE.runNotFound, message: `run ${publicId} no encontrado` });
const bestEffort = (what: string, fn: () => void): void => {
  try {
    fn();
  } catch (err) {
    console.error(`[runner-host] ${what} falló: ${(err as Error).message}`);
  }
};

export function createRunnerHost<K extends string, X extends HostExt, H, G, E extends Env = Env, S extends Record<string, unknown> = Record<string, unknown>>(
  opts: RunnerHostOptions<K, X, H, G, E, S>,
): RunnerHost<K, X, G, E> {
  const clock = opts.now ?? Date.now;
  const now = () => new Date(clock());
  const store = new RunnerHostStore<K, X>(opts.getDb as unknown as () => BetterSQLite3Database<Record<string, unknown>>, opts.tables);
  const { runs: tRuns } = opts.tables;
  const memo = new Map<string, SegmentMemo<H>>();
  const segKey = (runId: number, segment: number) => `${runId}:${segment}`;
  const forget = (runId: number) => [...memo.keys()].filter((k) => k.startsWith(`${runId}:`)).forEach((k) => memo.delete(k));
  const discoveryFeatures = [...new Set([...opts.minFeatures, ...(opts.features ?? [])])];
  const baseOf = (c: Context<E>): string => (opts.baseUrl ? opts.baseUrl(c) : new URL(opts.mcp.url(c)).origin).replace(/\/+$/, '');
  // el run sigue en el segmento `segment` de la máquina `machineId` y vivo.
  const isCurrent = (run: Run<K, X>, machineId: number, segment: number) => run.runnerId === machineId && run.segment === segment;
  const stillCurrent = (run: Run<K, X>): SQL => and(inArray(tRuns.status, [...LIVE]), eq(tRuns.segment, run.segment!), eq(tRuns.runnerId, run.runnerId!))!;

  // --- avisos ---
  const emitRun = (run: Run<K, X>) => bestEffort('events.run', () => opts.events?.run(run));
  const emitMachine = (m: Machine<X>) => bestEffort('events.machine', () => opts.events?.machine(m));
  const turnClosed = (run: Run<K, X>) => bestEffort('hooks.onTurnClosed', () => opts.hooks?.onTurnClosed?.(run));
  function message(run: Run<K, X>, kind: MessageKind, body: string, questionId: number | null = null): void {
    const row = store.insertMessage({ runId: run.id, userId: run.userId, kind, body, questionId, createdAt: now() });
    bestEffort('notifier.message', () => opts.notifier?.message(run, row));
  }

  // --- vida de un run ---
  // un turno que acaba en failed o canceled deja sus preguntas pendientes sin quien lea la respuesta: se cierran, cada
  // una con su events.question (como al cerrarla la app o al caducar).
  const dropQuestions = (run: Run<K, X>) =>
    store.closeQuestions(QUESTION_STATUS.canceled, { runId: run.id }).forEach((q) => bestEffort('events.question', () => opts.events?.question(run, q)));
  // el run waiting que ya no espera ninguna respuesta se cancela (si no, esperaría para siempre).
  const settleWaiting = (run: Run<K, X>, why: string) => {
    if (run.status === RUN_STATUS.waiting && store.pendingQuestions(run.id).length === 0) cancelRun(run, why);
  };

  function cancelRun(run: Run<K, X>, error: string | null): Run<K, X> | null {
    const at = now();
    const closed = store.patchRun(run.id, { status: RUN_STATUS.canceled, endedAt: at, inputText: null, error, updatedAt: at }, inArray(tRuns.status, [...RUN_ACTIVE_STATUSES]));
    if (!closed) return null;
    opts.tokens.revokeRun(run.id);
    dropQuestions(closed);
    forget(run.id);
    emitRun(closed);
    return closed;
  }

  function unpairMachine(m: Machine<X>): { machine: Machine<X>; canceled: Run<K, X>[] } {
    const canceled = store.runsOnMachine(m.id, LIVE).flatMap((r) => cancelRun(r, null) ?? []);
    opts.tokens.revokeClient(m.userId, m.clientId);
    store.deleteMachine(m.id);
    emitMachine(m);
    return { machine: m, canceled };
  }

  // la máquina de (usuario, credencial) desvinculada, o la credencial revocada si nunca reclamó (null).
  function release(userId: number, clientId: string): { machine: Machine<X>; canceled: Run<K, X>[] } | null {
    const m = store.machineByClient(userId, clientId);
    if (m) return unpairMachine(m);
    opts.tokens.revokeClient(userId, clientId);
    return null;
  }

  // un consent nuevo para la audiencia del runner es una cadena nueva: la vieja de ese cliente no sobrevive (cabecera).
  opts.tokens.onConsent(({ userId, clientId, audience }) => {
    if (audience === opts.runnerAudience) release(userId, clientId);
  });

  // --- claim ---

  // la fila de la máquina de la credencial con su anuncio: la suya, la que adopta o una nueva (null = machine_limit).
  function presence(caller: V0Caller<G>, body: ClaimBodyV0, features: string[], at: Date): { machine: Machine<X>; changed: boolean; revoke: string | null } | null {
    const announced = {
      label: body.runner.label ?? null,
      version: body.runner.version,
      slots: body.runner.slots,
      backend: body.backend.id,
      backendVersion: body.backend.version ?? null,
      backendInfo: v0BackendInfoOf(body.backend.info),
      features,
      lastSeenAt: at,
      updatedAt: at,
    };
    // un machine_id de otra fila del usuario no se pisa (índice único): esta se queda con el suyo.
    const machineIdFor = (selfId: number | null, current: string | null) => {
      const wanted = body.runner.machineId ?? null;
      const holder = wanted === null ? null : store.machineToAdopt(caller.userId, wanted, null);
      return wanted !== null && (holder === null || holder.id === selfId) ? wanted : current;
    };
    const own = store.machineByClient(caller.userId, caller.clientId);
    if (own) {
      const machine = store.patchMachine(own.id, { ...announced, machineId: machineIdFor(own.id, own.machineId) })!;
      const shown = (m: Machine<X>) => JSON.stringify([m.label, m.version, m.slots, m.backend, m.backendVersion, m.backendInfo, m.features, m.machineId]);
      return { machine, changed: shown(own) !== shown(machine), revoke: null };
    }
    const adopted = store.machineToAdopt(caller.userId, body.runner.machineId ?? null, body.runner.replacesClientId ?? null);
    if (adopted) {
      const machine = store.patchMachine(adopted.id, { ...announced, clientId: caller.clientId, machineId: machineIdFor(adopted.id, adopted.machineId), confirmedAt: null })!;
      return { machine, changed: true, revoke: adopted.clientId };
    }
    if (store.machines(caller.userId).length >= opts.maxMachinesPerUser) return null;
    const machine = store.insertMachine({ userId: caller.userId, clientId: caller.clientId, ...announced, machineId: machineIdFor(null, null), createdAt: at });
    return { machine, changed: true, revoke: null };
  }

  type Reserved =
    | { kind: 'limit' }
    | { kind: 'idle'; machine: Machine<X>; changed: boolean; state: V0RunnerState | null }
    | { kind: 'run'; machine: Machine<X>; changed: boolean; run: Run<K, X>; before: Run<K, X> };

  function reserve(caller: V0Caller<G>, body: ClaimBodyV0, features: string[], ctx: ClaimContext, at: Date): Reserved {
    const seen = presence(caller, body, features, at);
    if (!seen) return { kind: 'limit' };
    const { machine: m, changed } = seen;
    if (seen.revoke) opts.tokens.revokeClient(caller.userId, seen.revoke);
    const idle = (state: V0RunnerState | null): Reserved => ({ kind: 'idle', machine: m, changed, state });
    if (!opts.minFeatures.every((f) => features.includes(f))) return idle(V0_RUNNER_STATE.upgradeRequired);
    const state = m.paused ? MACHINE_STATE.paused : opts.policy.machine(m, ctx);
    if (state !== MACHINE_STATE.ok) return idle(WIRE_STATE[state]);
    const capacity = Math.min(m.slots ?? 1, m.maxSlots ?? Infinity);
    if (store.runsOnMachine(m.id, [RUN_STATUS.running]).length >= capacity) return idle(V0_RUNNER_STATE.full);
    const queue = store.queued(caller.userId).filter((r) => (r.requires ?? []).every((f) => features.includes(f)));
    const pick = queue.length === 0 ? null : opts.policy.choose ? opts.policy.choose(queue, m, ctx) : 0;
    if (pick === null) return idle(null);
    const chosen = queue[pick];
    if (!chosen) throw new Error(`choose devolvió ${pick} con ${queue.length} en cola`);
    const run = store.patchRun(
      chosen.id,
      {
        status: RUN_STATUS.running,
        segment: (chosen.segment ?? 0) + 1,
        claimedAt: at,
        // el del segmento anterior no vale (el barrido lo cerraría): lo pone el claim con la política.
        deadlineAt: null,
        startedAt: chosen.startedAt ?? at,
        lastHeartbeatAt: at,
        runnerId: m.id,
        runnerLabel: m.name ?? m.label,
        segmentToolCalls: null,
        updatedAt: at,
      },
      eq(tRuns.status, RUN_STATUS.queued),
    );
    return run ? { kind: 'run', machine: m, changed, run, before: chosen } : idle(null);
  }

  // devuelve el run reservado a como estaba (con `requires` ampliado si faltaban features).
  function undo(run: Run<K, X>, before: Run<K, X>, missing: readonly string[] = []): void {
    store.patchRun(
      run.id,
      {
        status: before.status,
        segment: before.segment,
        claimedAt: before.claimedAt,
        deadlineAt: before.deadlineAt,
        startedAt: before.startedAt,
        lastHeartbeatAt: before.lastHeartbeatAt,
        runnerId: before.runnerId,
        runnerLabel: before.runnerLabel,
        segmentToolCalls: before.segmentToolCalls,
        updatedAt: before.updatedAt,
        ...(missing.length > 0 ? { requires: [...new Set([...(before.requires ?? []), ...missing])] } : {}),
      },
      and(eq(tRuns.status, RUN_STATUS.running), eq(tRuns.segment, run.segment!), eq(tRuns.runnerId, run.runnerId!)),
    );
  }

  async function claim(c: Context<E>, caller: V0Caller<G>, body: ClaimBodyV0): Promise<V0Outcome<ClaimResponseV0>> {
    const at = now();
    const features = [...new Set(body.features)];
    const ctx: ClaimContext = { announce: body as ClaimRequestV0, nowMs: at.getTime() };
    const reserved = store.tx(() => reserve(caller, body, features, ctx, at));
    if (reserved.kind === 'limit') {
      return { ok: false, status: 403, code: RUNNER_HOST_ERROR.machineLimit, message: `como mucho ${opts.maxMachinesPerUser} máquinas vinculadas: desvincula una` };
    }
    if (reserved.changed) emitMachine(reserved.machine);
    const block = v0RunnerBlockOf(reserved.machine);
    if (reserved.kind === 'idle') return ok(idleResponseV0(reserved.state, block));
    const { machine: m, run, before } = reserved;
    const segment = run.segment!;
    try {
      const { host, ...policy } = await opts.policy.segment(run, m, ctx);
      const missing = featuresNeeded(policy).filter((f) => !features.includes(f));
      if (missing.length > 0) {
        undo(run, before, missing);
        console.error(`[runner-host] ${RUNNER_HOST_ERROR.missingFeatures}: el run ${run.publicId} exige ${missing.join(', ')} sin ponerlo en requires; vuelve a la cola con ellas`);
        return ok(idleResponseV0(null, block));
      }
      const input = run.inputText !== null;
      const question = input ? store.answeredSince(run.id, run.queuedAt) : null;
      const prompts = await opts.prompts.segment(run, { machine: m, policy: { ...policy, host }, question });
      const session = run.sessionId !== null && before.runnerId === m.id;
      const out = store.tx(() => {
        const current = store.patchRun(run.id, { profile: policy.profile, isolation: policy.isolation, deadlineAt: new Date(at.getTime() + policy.timeoutMs) }, stillCurrent(run));
        if (!current) return null;
        opts.tokens.revokeRun(run.id);
        const issued = opts.tokens.issueRunToken(
          { userId: caller.userId, clientId: caller.clientId, scope: opts.mcp.scope, grant: caller.grant },
          { runId: run.id, segment, audience: opts.mcp.audience, ttlMs: opts.mcp.ttlMs ?? policy.timeoutMs + RUN_SEGMENT_GRACE_MS },
        );
        const spec: RunSpec<H> = {
          ...policy,
          ids: { run: run.publicId },
          segment,
          ...selectSegmentPrompts(prompts, { input, session }),
          ...(session ? { session: { backend: m.backend || V0_BACKEND.claudeCode, handle: run.sessionId! } } : {}),
          mcp: [{ name: opts.mcp.serverName, url: opts.mcp.url(c), token: issued.token, expiresAt: issued.expiresAt }],
          lease: { heartbeatMs: RUN_HEARTBEAT_INTERVAL_MS },
          events: eventsBlockV0(store.lastSeq(run.id) + 1),
        };
        const v0 = composeRunV0(spec, features);
        store.insertSegment({ runId: run.id, userId: run.userId, runnerId: m.id, segment, profile: policy.profile, claimedAt: at, model: policy.model ?? null, effort: policy.effort ?? null });
        return { v0, current };
      });
      if (!out) return ok(idleResponseV0(null, block));
      memo.set(segKey(run.id, segment), { host, files: (policy.attachments ?? []).map((a) => a.n) });
      emitRun(out.current);
      return ok(claimResponseV0(out.v0, block));
    } catch (err) {
      undo(run, before);
      throw err;
    }
  }

  // --- lease, events, result ---

  // el run del usuario de la credencial y su máquina; el run de otro usuario no existe (404, nunca 403).
  const ownRun = (caller: V0Caller<G>, publicId: string) => ({ run: store.runByPublicId(caller.userId, publicId), machine: store.machineByClient(caller.userId, caller.clientId) });

  function lease(caller: V0Caller<G>, publicId: string, body: LeaseRequestV0): V0Outcome<LeaseResponseV0> {
    const { run, machine: m } = ownRun(caller, publicId);
    if (!run) return notFound(publicId);
    if (!m || !isCurrent(run, m.id, body.segment)) return ok({ cancel: true, reason: V0_LEASE_REASON.superseded });
    if (run.status === RUN_STATUS.canceled) return ok({ cancel: true, reason: V0_LEASE_REASON.canceled });
    if (!LIVE.includes(run.status)) return ok({ cancel: true, reason: V0_LEASE_REASON.closed });
    const at = now();
    if (segmentOverdue(run, at.getTime())) {
      failUnreported(run, RH_CLOSE_REASON.timeout, stillCurrent(run), at);
      return ok({ cancel: true, reason: V0_LEASE_REASON.closed });
    }
    const reopened = run.status === RUN_STATUS.lost;
    const beat = store.patchRun(
      run.id,
      { status: RUN_STATUS.running, lastHeartbeatAt: at, ...(body.toolCalls !== undefined ? { segmentToolCalls: body.toolCalls } : {}), ...(reopened ? { updatedAt: at } : {}) },
      stillCurrent(run),
    );
    if (!beat) return ok({ cancel: true, reason: V0_LEASE_REASON.closed });
    store.patchMachine(m.id, { lastSeenAt: at });
    if (reopened) emitRun(beat);
    let verdict: { cancel: true; reason: string } | null = null;
    bestEffort('hooks.onHeartbeat', () => (verdict = opts.hooks?.onHeartbeat?.(beat) ?? null));
    if (!verdict) return ok({ cancel: false });
    cancelRun(beat, (verdict as { reason: string }).reason);
    return ok({ cancel: true, reason: V0_LEASE_REASON.canceled });
  }

  function events(caller: V0Caller<G>, publicId: string, body: EventsRequestV0): V0Outcome<EventsResponseV0> {
    const { run, machine: m } = ownRun(caller, publicId);
    if (!run) return notFound(publicId);
    if (!m || !isCurrent(run, m.id, body.segment)) return { ok: false, status: 409, code: V0_ERROR_CODE.segmentSuperseded, message: `el run va por el segmento ${run.segment ?? 0}` };
    if (!LIVE.includes(run.status)) return { ok: false, status: 409, code: V0_ERROR_CODE.runClosed, message: 'el run ya no está en ejecución' };
    const at = now();
    const last = store.lastSeq(run.id);
    const accepted = store.insertEvents(
      body.events
        .filter((e) => e.seq > last)
        .map((e) => ({
          runId: run.id,
          userId: run.userId,
          seq: e.seq,
          kind: e.kind,
          tool: e.tool ? e.tool.slice(0, AGENT_RUN_EVENT_TOOL_MAX_CHARS) : null,
          body: e.body.slice(0, AGENT_RUN_EVENT_BODY_MAX_CHARS),
          createdAt: at,
        })),
    );
    const lastSeq = store.lastSeq(run.id);
    if (accepted > 0) bestEffort('events.feed', () => opts.events?.feed(run, lastSeq));
    return ok({ accepted, lastSeq });
  }

  const add = (a: number | null, b: number | undefined) => (b === undefined ? a : (a ?? 0) + b);

  async function result(caller: V0Caller<G>, publicId: string, body: ResultRequestV0): Promise<V0Outcome<ResultResponseV0>> {
    const { run, machine: m } = ownRun(caller, publicId);
    if (!run) return notFound(publicId);
    const seg = m ? store.segment(run.id, body.segment) : null;
    if (!m || !seg || seg.runnerId !== m.id) return notFound(`${publicId} (segmento ${body.segment})`);
    const at = now();
    const reported = store.reportSegment(seg.id, {
      reportedStatus: body.status,
      endedAt: at,
      costDeltaUsd: body.usage?.costUsd ?? null,
      toolCalls: body.usage?.toolCalls ?? null,
      model: body.model ?? seg.model,
    });
    if (!reported) return ok({ run: { id: publicId, status: run.status }, duplicate: true });
    // el run ya siguió (cancelado, otro segmento): el informe solo cierra el suyo.
    if (!isCurrent(run, m.id, body.segment) || !LIVE.includes(run.status)) return ok({ run: { id: publicId, status: run.status } });
    const host = memo.get(segKey(run.id, body.segment))?.host;
    forget(run.id);
    opts.tokens.revokeRun(run.id);
    const totals = {
      sessionId: body.session?.handle ?? run.sessionId,
      model: body.model ?? run.model,
      costUsd: add(run.costUsd, body.usage?.costUsd),
      numTurns: add(run.numTurns, body.usage?.numTurns),
      toolCalls: add(run.toolCalls, body.usage?.toolCalls),
    };
    const guard = stillCurrent(run);
    let closed: Run<K, X> | null;
    if (body.status === V0_RESULT_STATUS.done) {
      const decision = (await opts.hooks?.onResult?.({ ...run, ...totals }, body, host)) ?? ACCEPT;
      const end = now();
      if (decision.action === RESULT_ACTION.requeue) {
        closed = store.patchRun(run.id, { ...totals, status: RUN_STATUS.queued, inputText: decision.input, queuedAt: end, endedAt: null, error: null, updatedAt: end }, guard);
      } else if (decision.action === RESULT_ACTION.fail) {
        closed = store.patchRun(run.id, { ...totals, status: RUN_STATUS.failed, error: decision.error, endedAt: end, updatedAt: end }, guard);
        if (closed) dropQuestions(closed);
      } else {
        const waiting = store.pendingQuestions(run.id).length > 0;
        closed = store.patchRun(
          run.id,
          { ...totals, status: waiting ? RUN_STATUS.waiting : RUN_STATUS.done, result: body.result ?? null, inputText: null, endedAt: waiting ? null : end, updatedAt: end },
          guard,
        );
        if (closed && body.result) message(closed, MESSAGE_KIND.result, body.result);
      }
    } else if (body.status === V0_RESULT_STATUS.failed) {
      closed = store.patchRun(run.id, { ...totals, status: RUN_STATUS.failed, error: body.error ?? null, endedAt: at, updatedAt: at }, guard);
      closed = closed && afterFailure(closed);
    } else {
      closed = store.patchRun(run.id, { ...totals, status: RUN_STATUS.canceled, inputText: null, endedAt: at, updatedAt: at }, guard);
      if (closed) dropQuestions(closed);
    }
    // se movió mientras onResult decidía (la persona lo canceló): manda el estado de ahora.
    if (!closed) return ok({ run: { id: publicId, status: store.runAny(run.id)?.status ?? run.status } });
    emitRun(closed);
    turnClosed(closed);
    return ok({ run: { id: publicId, status: closed.status } });
  }

  // un segmento fallido: sus preguntas se cierran y la app puede re-encolarlo (onRunFailed) con la frase de su blocker.
  function afterFailure(failed: Run<K, X>): Run<K, X> {
    dropQuestions(failed);
    let retried: { note: string } | null = null;
    bestEffort('hooks.onRunFailed', () => (retried = opts.hooks?.onRunFailed?.(failed) ?? null));
    if (!retried) return failed;
    const at = now();
    const queued = store.patchRun(failed.id, { status: RUN_STATUS.queued, queuedAt: at, endedAt: null, error: null, updatedAt: at }, eq(tRuns.status, RUN_STATUS.failed));
    if (!queued) return failed;
    message(queued, MESSAGE_KIND.blocker, (retried as { note: string }).note);
    return queued;
  }

  // un segmento que acaba sin informe (perdido o pasado de tiempo): failed, su token revocado y su segmento cerrado.
  function failUnreported(run: Run<K, X>, error: string, guard: SQL, at: Date): Run<K, X> | null {
    const failed = store.patchRun(run.id, { status: RUN_STATUS.failed, error, endedAt: at, updatedAt: at }, guard);
    if (!failed) return null;
    opts.tokens.revokeRun(run.id);
    forget(run.id);
    if (run.segment !== null) store.endOpenSegment(run.id, run.segment, at);
    const closed = afterFailure(failed);
    emitRun(closed);
    turnClosed(closed);
    return closed;
  }

  function unpair(caller: V0Caller<G>): UnpairResponseV0 {
    const out = release(caller.userId, caller.clientId);
    return { ok: true, runnerId: out ? String(out.machine.id) : null, canceled: out?.canceled.map((r) => r.publicId) ?? [] };
  }

  async function attachment(caller: V0Caller<G>, publicId: string, n: number) {
    const { run, machine: m } = ownRun(caller, publicId);
    if (!run || !m || !opts.attachments || run.runnerId !== m.id || run.status !== RUN_STATUS.running) return null;
    if (!memo.get(segKey(run.id, run.segment!))?.files.includes(n)) return null;
    return opts.attachments.open(run, n);
  }

  const core: V0Core<G, E> = {
    runnerAudience: opts.runnerAudience,
    tokens: opts.tokens,
    claim,
    lease,
    events,
    result,
    unpair,
    attachment: opts.attachments ? attachment : null,
  };

  // --- apis de la app ---

  const runs: RunnerHost<K, X, G, E>['runs'] = {
    create(input) {
      const at = now();
      const run = store.insertRun({
        ...input.ext,
        publicId: newRunPublicId(),
        userId: input.userId,
        kind: input.kind,
        status: RUN_STATUS.queued,
        inputText: input.input ?? null,
        requires: input.requires?.length ? [...new Set(input.requires)] : null,
        queuedAt: at,
        expiresAt: input.expiresAt ?? null,
        createdAt: at,
        updatedAt: at,
      } as typeof tRuns.$inferInsert);
      emitRun(run);
      return run;
    },
    get: (userId, runId) => store.run(userId, runId),
    getByPublicId: (userId, publicId) => store.runByPublicId(userId, publicId),
    list: (userId, o = {}) => store.runs(userId, o),
    events: (userId, runId, query) =>
      store.tx(() => {
        const run = store.run(userId, runId);
        if (!run) return null;
        const q = feedQuery(query);
        const events = store.feedPage(run.id, q);
        return { status: run.status, events, next: feedNext(events, q.after, q.limit, store.lastSeq(run.id)) };
      }),
    reply(userId, runId, input) {
      const run = store.run(userId, runId);
      const replyable: readonly RunStatus[] = [RUN_STATUS.waiting, RUN_STATUS.done, RUN_STATUS.failed];
      if (!run || !replyable.includes(run.status)) return null;
      const asked = input.questionId === undefined ? null : store.question(userId, input.questionId);
      if (input.questionId !== undefined && (asked?.runId !== run.id || asked.status !== QUESTION_STATUS.pending)) return null;
      if (input.optionId !== undefined && !isQuestionOption(asked, input.optionId)) return null;
      const at = now();
      return store.tx(() => {
        const question = asked && store.answerQuestion(asked.id, { answerText: input.text, answerOptionId: input.optionId ?? null, answeredAt: at });
        if (asked && !question) return null;
        const queued = store.patchRun(run.id, { status: RUN_STATUS.queued, inputText: input.text, queuedAt: at, endedAt: null, error: null, updatedAt: at }, inArray(tRuns.status, [...replyable]));
        if (!queued) return null;
        if (question) bestEffort('events.question', () => opts.events?.question(queued, question));
        message(queued, MESSAGE_KIND.reply, input.text, question?.id ?? null);
        emitRun(queued);
        return queued;
      });
    },
    cancel(userId, runId) {
      const run = store.run(userId, runId);
      return run && RUN_ACTIVE_STATUSES.includes(run.status) ? cancelRun(run, null) : null;
    },
  };

  const machines: RunnerHost<K, X, G, E>['machines'] = {
    list: (userId) => store.machines(userId),
    confirm(userId, machineId) {
      const m = store.machine(userId, machineId);
      const confirmed = m && store.patchMachine(m.id, { confirmedAt: m.confirmedAt ?? now(), updatedAt: now() });
      if (confirmed) emitMachine(confirmed);
      return confirmed;
    },
    rename(userId, machineId, name) {
      const m = store.machine(userId, machineId) && store.patchMachine(machineId, { name, updatedAt: now() });
      if (m) emitMachine(m);
      return m;
    },
    pause(userId, machineId, paused) {
      const m = store.machine(userId, machineId) && store.patchMachine(machineId, { paused, updatedAt: now() });
      if (m) emitMachine(m);
      return m;
    },
    unpair(userId, machineId) {
      const m = store.machine(userId, machineId);
      if (!m) return null;
      const out = unpairMachine(m);
      return { machine: out.machine, canceled: out.canceled.map((r) => r.id) };
    },
  };

  const questions: RunnerHost<K, X, G, E>['questions'] = {
    ask(userId, runId, q) {
      const run = store.run(userId, runId);
      if (!run || !LIVE.includes(run.status)) return null;
      const row = store.insertQuestion({
        runId,
        userId,
        kind: q.kind,
        text: q.text,
        optionsJson: q.options ? JSON.stringify(q.options) : null,
        expiresAt: q.expiresAt ?? new Date(clock() + QUESTION_TTL_MS),
        createdAt: now(),
      });
      bestEffort('events.question', () => opts.events?.question(run, row));
      bestEffort('notifier.question', () => opts.notifier?.question(run, row));
      return row;
    },
    get: (userId, questionId) => store.question(userId, questionId),
    list: (userId, o = {}) => store.questions(userId, o),
    close(userId, questionId) {
      const closed = store.question(userId, questionId) && store.closeQuestions(QUESTION_STATUS.canceled, { id: questionId })[0];
      if (!closed) return null;
      const run = store.runAny(closed.runId);
      if (run) {
        bestEffort('events.question', () => opts.events?.question(run, closed));
        settleWaiting(run, RH_CLOSE_REASON.questionClosed);
      }
      return closed;
    },
  };

  // --- barrido ---

  function sweep(nowMs = clock()): RunnerHostSweep {
    const at = new Date(nowMs);
    const counts: RunnerHostSweep = { lost: 0, failed: 0, timedOut: 0, expired: 0, questionsExpired: 0, purged: 0 };
    // pasado de tiempo (y de la gracia para el informe) → failed, lata o no: antes que lost, que lo dejaría vivir.
    store.runsWhere(and(inArray(tRuns.status, [...LIVE]), isNotNull(tRuns.deadlineAt), lt(tRuns.deadlineAt, new Date(nowMs - RUN_SEGMENT_GRACE_MS)))).forEach((run) => {
      if (failUnreported(run, RH_CLOSE_REASON.timeout, stillCurrent(run), at)) counts.timedOut += 1;
    });
    // sin latido → lost, sin revocar su token: el daemon legítimo lo reabre con su latido.
    store.runsWhere(and(eq(tRuns.status, RUN_STATUS.running), isNotNull(tRuns.lastHeartbeatAt), lt(tRuns.lastHeartbeatAt, new Date(nowMs - RUN_HEARTBEAT_TIMEOUT_MS)))).forEach((run) => {
      const lost = store.patchRun(run.id, { status: RUN_STATUS.lost, updatedAt: at }, eq(tRuns.status, RUN_STATUS.running));
      if (!lost) return;
      counts.lost += 1;
      emitRun(lost);
    });
    // lost demasiado tiempo → failed: su segmento termina sin informe.
    store.runsWhere(and(eq(tRuns.status, RUN_STATUS.lost), lt(tRuns.updatedAt, new Date(nowMs - RUN_LOST_TO_FAILED_MS)))).forEach((run) => {
      if (failUnreported(run, RH_CLOSE_REASON.lost, eq(tRuns.status, RUN_STATUS.lost), at)) counts.failed += 1;
    });
    // en cola sin reclamar al caducar → canceled con el porqué de la app.
    store.runsWhere(and(eq(tRuns.status, RUN_STATUS.queued), isNotNull(tRuns.expiresAt), lt(tRuns.expiresAt, new Date(nowMs + 1)))).forEach((run) => {
      let why: string = RH_CLOSE_REASON.unclaimed;
      bestEffort('hooks.explainUnclaimed', () => (why = opts.hooks?.explainUnclaimed?.(run, nowMs) ?? why));
      if (cancelRun(run, why)) counts.expired += 1;
    });
    // preguntas caducadas; el run que solo esperaba esa respuesta se cancela (si no, esperaría para siempre).
    const stale = store.closeQuestions(QUESTION_STATUS.expired, { before: new Date(nowMs + 1) });
    counts.questionsExpired = stale.length;
    stale.forEach((q) => {
      const run = store.runAny(q.runId);
      if (!run) return;
      bestEffort('events.question', () => opts.events?.question(run, q));
      settleWaiting(run, RH_CLOSE_REASON.questionExpired);
    });
    // retención: cerrados más viejos que retentionMs, salvo los que la app aún usa.
    const old = store.runsWhere(and(inArray(tRuns.status, [...RUN_CLOSED_STATUSES]), lt(tRuns.endedAt, new Date(nowMs - (opts.retentionMs ?? RUN_RETENTION_MS)))));
    if (old.length > 0) {
      let kept: ReadonlySet<number> = new Set();
      bestEffort('hooks.retainedRuns', () => (kept = opts.hooks?.retainedRuns?.(old, nowMs) ?? kept));
      counts.purged = store.deleteRuns(old.filter((r) => !kept.has(r.id)).map((r) => r.id));
    }
    // lo recordado de segmentos que ya no viven.
    const live = new Set(store.runsWhere(inArray(tRuns.status, [...LIVE])).map((r) => r.id));
    [...memo.keys()].filter((k) => !live.has(Number(k.split(':')[0]))).forEach((k) => memo.delete(k));
    return counts;
  }

  // --- mcp: el principal de un token per-run ---

  function principal(c: Context<E>): RunPrincipal<K, X, G> | null {
    const raw = (c.req.header('Authorization') ?? '').match(BEARER_RE)?.[1];
    const token = raw ? opts.tokens.validate(raw, opts.mcp.audience) : null;
    if (!token || token.runId === null || token.segment === null) return null;
    const run = store.run(token.userId, token.runId);
    if (!run || !LIVE.includes(run.status) || run.segment !== token.segment || segmentOverdue(run, clock())) return null;
    return { userId: token.userId, clientId: token.clientId, scope: token.scope, grant: token.grant, run, segment: token.segment };
  }

  function discovery(c: Context<E>): AgentRunnerDiscovery {
    const base = baseOf(c);
    return {
      protocol: AGENT_RUNNER_PROTOCOL,
      protocol_versions: [RUNNER_PROTOCOL_V0],
      issuer: base,
      authorization_server_metadata: `${base}${WELL_KNOWN_PATH.authorizationServer}`,
      resource: `${base}${RUNNER_HOST_MOUNT}`,
      oob_redirect_uri: oobRedirectUri(base),
      endpoints: { ...V0_ENDPOINT, ...(opts.attachments ? { attachment: V0_OPTIONAL_ENDPOINT.attachment } : {}) },
      features: [...discoveryFeatures],
      backends: [V0_BACKEND.claudeCode],
      extensions: [],
      limits: { ...V0_HOST_LIMITS },
    };
  }

  return {
    router: createV0Router(core),
    discovery,
    runs,
    machines,
    questions,
    sweep,
    tools: runnerHostTools<K, X, G>({ questions, ...(opts.prompts.liveAnswer ? { liveAnswer: (run, q) => opts.prompts.liveAnswer!(run, q) } : {}) }),
    principal,
  };
}

// la firma congelada (types.ts) la cumple esta implementación.
createRunnerHost satisfies CreateRunnerHost;
