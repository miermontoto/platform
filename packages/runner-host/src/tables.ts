// tablas rh_* del kit. cada app las instancia en su schema (drizzle-kit las ve allí) con sus columnas propias en
// `extend` (jevi: subject_kind, subject_id, hevy_derived; duckhunt en D3: entry_id, workspace_id…).
// decisiones:
// - las columnas del núcleo llevan los nombres de duckhunt (agent_run, runner, agent_question, agent_run_segment,
//   agent_run_event, agent_run_message) y su nulabilidad FÍSICA: D3 renombra sus tablas sin recrearlas
//   (ALTER TABLE … RENAME TO rh_*), así que un NOT NULL aquí que allí no lo es mentiría. public_id, profile, segment e
//   isolation son nullable; las invariantes (todo run tiene public_id; un run reclamado, segment) las ponen las
//   queries del kit. kind no tiene default: el kit siempre lo escribe.
// - RH_CORE_COLUMNS es el contrato: el test de tablas lo ata a estas definiciones y el de PRAGMA table_info, al
//   esquema migrado de duckhunt. las marcadas addedIn D3 son del paquete y duckhunt las crea con ALTER TABLE ADD.
// - user_id con FK (cascade) solo si la app pasa `userId`: duckhunt no la tiene y D3 no recrea tablas.
// - una columna de `extend` es nullable o tiene default ($defaultFn vale): el kit no la escribe, salvo las del run
//   que la app pasa al crearlo (RunCreate.ext). duckhunt tiene NOT NULL sin default fuera del núcleo (agent_run
//   workspace_id/entry_id/source, agent_run_segment seed/tier, agent_question entry_id/answer_token_hash): D3 los
//   resuelve con $defaultFn o con los valores de su política.

import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { index, integer, real, sqliteTable, text, uniqueIndex, type AnySQLiteColumn, type SQLiteColumnBuilderBase } from 'drizzle-orm/sqlite-core';
import { AGENT_RUN_EVENT_KIND, type AgentPromptProfile, type AgentRunEventKind, type AgentRunIsolation, type RunEffort, type V0BackendInfo } from '@platform/runner-protocol';
import {
  MACHINE_ACCEPTS_ALL,
  QUESTION_STATUS,
  RH_TABLE,
  RUN_FEED_PAGE_MAX,
  RUN_PUBLIC_ID_BYTES,
  RUN_PUBLIC_ID_PREFIX,
  RUN_SEGMENT_GRACE_MS,
  RUN_STATUS,
  type MessageKind,
  type QuestionKind,
  type QuestionStatus,
  type RhTable,
  type RunStatus,
} from './constants.js';
import type { RunFeedQuery } from './types.js';

/** una columna del núcleo tal como la ve PRAGMA table_info. */
export interface RhColumnSpec {
  name: string;
  type: 'integer' | 'text' | 'real';
  notNull: boolean;
  primaryKey?: true;
  // dflt_value de PRAGMA table_info (el literal sql); ausente = sin default físico.
  default?: string;
  // del paquete: duckhunt la añade en D3.
  addedIn?: 'D3';
}

const col = (name: string, type: RhColumnSpec['type'], notNull = false, extra: Partial<RhColumnSpec> = {}): RhColumnSpec => ({ name, type, notNull, ...extra });
const PK = { primaryKey: true } as const;
const D3 = { addedIn: 'D3' } as const;

/** las columnas del núcleo de cada tabla, en su orden. */
export const RH_CORE_COLUMNS: Readonly<Record<RhTable, readonly RhColumnSpec[]>> = {
  run: [
    col('id', 'integer', true, PK),
    col('public_id', 'text'),
    col('user_id', 'integer', true),
    col('kind', 'text', true),
    col('status', 'text', true, { default: `'${RUN_STATUS.queued}'` }),
    col('input_text', 'text'),
    col('session_id', 'text'),
    col('model', 'text'),
    col('result', 'text'),
    col('cost_usd', 'real'),
    col('num_turns', 'integer'),
    col('tool_calls', 'integer'),
    col('error', 'text'),
    col('profile', 'text'),
    col('segment_tool_calls', 'integer'),
    col('segment', 'integer'),
    col('session_cost_base', 'real'),
    col('isolation', 'text'),
    col('runner_id', 'integer'),
    col('runner_label', 'text'),
    col('requires_json', 'text', false, D3),
    col('queued_at', 'integer', true),
    col('claimed_at', 'integer'),
    col('deadline_at', 'integer', false, D3),
    col('started_at', 'integer'),
    col('last_heartbeat_at', 'integer'),
    col('ended_at', 'integer'),
    col('expires_at', 'integer'),
    col('created_at', 'integer', true),
    col('updated_at', 'integer', true),
  ],
  runner: [
    col('id', 'integer', true, PK),
    col('user_id', 'integer', true),
    col('client_id', 'text', true),
    col('machine_id', 'text'),
    col('name', 'text'),
    col('label', 'text'),
    col('backend', 'text', true, { default: "'claude_code'" }),
    col('version', 'text'),
    col('backend_version', 'text'),
    col('slots', 'integer'),
    col('paused', 'integer', true, { default: 'false' }),
    col('accepts', 'text', true, { default: `'${MACHINE_ACCEPTS_ALL}'` }),
    col('max_slots', 'integer'),
    col('features_json', 'text', false, D3),
    col('backend_info_json', 'text', false, D3),
    col('confirmed_at', 'integer', false, D3),
    col('last_seen_at', 'integer', true),
    col('created_at', 'integer', true),
    col('updated_at', 'integer', true),
  ],
  question: [
    col('id', 'integer', true, PK),
    col('run_id', 'integer', true),
    col('user_id', 'integer', true),
    col('kind', 'text', true),
    col('text', 'text', true),
    col('options_json', 'text'),
    col('status', 'text', true, { default: `'${QUESTION_STATUS.pending}'` }),
    col('answer_option_id', 'text'),
    col('answer_text', 'text'),
    col('expires_at', 'integer', true),
    col('answered_at', 'integer'),
    col('created_at', 'integer', true),
    col('form_json', 'text'),
    col('answers_json', 'text'),
  ],
  segment: [
    col('id', 'integer', true, PK),
    col('run_id', 'integer', true),
    col('user_id', 'integer', true),
    col('runner_id', 'integer'),
    col('segment', 'integer', true),
    col('profile', 'text', true),
    col('claimed_at', 'integer', true),
    col('ended_at', 'integer'),
    col('cost_delta_usd', 'real'),
    col('tool_calls', 'integer'),
    col('reported_status', 'text'),
    col('model', 'text'),
    col('effort', 'text'),
  ],
  event: [
    col('id', 'integer', true, PK),
    col('run_id', 'integer', true),
    col('user_id', 'integer', true),
    col('seq', 'integer', true),
    col('kind', 'text', true),
    col('tool', 'text'),
    col('body', 'text', true),
    col('created_at', 'integer', true),
  ],
  message: [
    col('id', 'integer', true, PK),
    col('run_id', 'integer', true),
    col('user_id', 'integer', true),
    col('kind', 'text', true),
    col('body', 'text', true),
    col('summary', 'text'),
    col('question_id', 'integer'),
    col('created_at', 'integer', true),
  ],
};

/** id público nuevo de un run (el del cable v0). */
export const newRunPublicId = (): string => `${RUN_PUBLIC_ID_PREFIX}${randomBytes(RUN_PUBLIC_ID_BYTES).toString('hex')}`;

type Columns = Record<string, SQLiteColumnBuilderBase>;
/** columnas propias de la app, por tabla. */
export type RhExtend = Partial<Record<RhTable, Columns>>;
type Ext<X extends RhExtend, K extends RhTable> = X[K] extends Columns ? X[K] : {};

export interface RunnerHostTablesOptions<X extends RhExtend> {
  // la tabla de usuarios de la app: con ella, user_id lleva FK on delete cascade.
  userId?: () => AnySQLiteColumn;
  extend?: X;
}

export function defineRunnerHostTables<X extends RhExtend = {}>(opts: RunnerHostTablesOptions<X> = {}) {
  const userId = () => (opts.userId ? integer('user_id').notNull().references(opts.userId, { onDelete: 'cascade' }) : integer('user_id').notNull());
  const at = (name: string) => integer(name, { mode: 'timestamp_ms' });
  const ext = <K extends RhTable>(table: K) => (opts.extend?.[table] ?? {}) as Ext<X, K>;

  const runs = sqliteTable(
    RH_TABLE.run,
    {
      id: integer('id').primaryKey({ autoIncrement: true }),
      // nullable como en duckhunt; todo insert lo pone (default de drizzle).
      publicId: text('public_id').$defaultFn(newRunPublicId),
      userId: userId(),
      kind: text('kind').notNull(),
      status: text('status').$type<RunStatus>().notNull().default(RUN_STATUS.queued),
      // input de la persona para el siguiente segmento (respuesta o seguimiento); null = ninguno.
      inputText: text('input_text'),
      sessionId: text('session_id'),
      // el modelo que el daemon dijo que usó.
      model: text('model'),
      result: text('result'),
      costUsd: real('cost_usd'),
      numTurns: integer('num_turns'),
      toolCalls: integer('tool_calls'),
      error: text('error'),
      // el perfil efectivo del último segmento.
      profile: text('profile').$type<AgentPromptProfile>(),
      segmentToolCalls: integer('segment_tool_calls'),
      // segmento en curso: cada claim lo incrementa; null = nunca reclamado.
      segment: integer('segment'),
      // coste acumulado antes de la sesión en curso (con --resume el backend reporta el total de SU sesión).
      sessionCostBase: real('session_cost_base'),
      isolation: text('isolation').$type<AgentRunIsolation>(),
      // máquina del último segmento reclamado y su etiqueta de entonces.
      runnerId: integer('runner_id'),
      runnerLabel: text('runner_label'),
      // features que la máquina tiene que haber anunciado para reclamarlo (además de minFeatures); null = ninguna.
      requires: text('requires_json', { mode: 'json' }).$type<string[]>(),
      queuedAt: at('queued_at').notNull(),
      claimedAt: at('claimed_at'),
      // claimed_at + timeoutMs del segmento en curso; pasado (más RUN_SEGMENT_GRACE_MS), el kit lo cierra como failed.
      deadlineAt: at('deadline_at'),
      startedAt: at('started_at'),
      lastHeartbeatAt: at('last_heartbeat_at'),
      endedAt: at('ended_at'),
      // caducidad en cola (sin reclamar a esta hora → canceled con RunHooks.explainUnclaimed).
      expiresAt: at('expires_at'),
      createdAt: at('created_at').notNull(),
      updatedAt: at('updated_at').notNull(),
      ...ext('run'),
    },
    (t) => [
      index('idx_rh_run_user').on(t.userId),
      index('idx_rh_run_status').on(t.status),
      index('idx_rh_run_runner').on(t.runnerId),
      uniqueIndex('uq_rh_run_public_id').on(t.publicId),
    ],
  );

  const runners = sqliteTable(
    RH_TABLE.runner,
    {
      id: integer('id').primaryKey({ autoIncrement: true }),
      userId: userId(),
      // la credencial oauth del daemon (una fila por cliente dcr).
      clientId: text('client_id').notNull(),
      machineId: text('machine_id'),
      // nombre que le puso la persona; null = la etiqueta anunciada.
      name: text('name'),
      label: text('label'),
      backend: text('backend').notNull().default('claude_code'),
      version: text('version'),
      backendVersion: text('backend_version'),
      // runs en paralelo que anuncia el daemon.
      slots: integer('slots'),
      paused: integer('paused', { mode: 'boolean' }).notNull().default(false),
      accepts: text('accepts').notNull().default(MACHINE_ACCEPTS_ALL),
      // tope de slots que fija la persona (null = el anunciado).
      maxSlots: integer('max_slots'),
      // features v0 de su último claim; null = nunca reclamó.
      features: text('features_json', { mode: 'json' }).$type<string[]>(),
      backendInfo: text('backend_info_json', { mode: 'json' }).$type<V0BackendInfo>(),
      // la persona dijo «es mi ordenador»; null = pendiente.
      confirmedAt: at('confirmed_at'),
      // último claim o latido.
      lastSeenAt: at('last_seen_at').notNull(),
      createdAt: at('created_at').notNull(),
      updatedAt: at('updated_at').notNull(),
      ...ext('runner'),
    },
    (t) => [
      uniqueIndex('uq_rh_runner_user_client').on(t.userId, t.clientId),
      uniqueIndex('uq_rh_runner_user_machine').on(t.userId, t.machineId).where(sql`machine_id IS NOT NULL`),
      index('idx_rh_runner_user_seen').on(t.userId, t.lastSeenAt),
    ],
  );

  const runId = () => integer('run_id').notNull().references((): AnySQLiteColumn => runs.id, { onDelete: 'cascade' });

  const questions = sqliteTable(
    RH_TABLE.question,
    {
      id: integer('id').primaryKey({ autoIncrement: true }),
      runId: runId(),
      userId: userId(),
      kind: text('kind').$type<QuestionKind>().notNull(),
      text: text('text').notNull(),
      optionsJson: text('options_json'),
      status: text('status').$type<QuestionStatus>().notNull().default(QUESTION_STATUS.pending),
      answerOptionId: text('answer_option_id'),
      answerText: text('answer_text'),
      expiresAt: at('expires_at').notNull(),
      answeredAt: at('answered_at'),
      createdAt: at('created_at').notNull(),
      formJson: text('form_json'),
      answersJson: text('answers_json'),
      ...ext('question'),
    },
    (t) => [index('idx_rh_question_run').on(t.runId), index('idx_rh_question_user').on(t.userId), index('idx_rh_question_status').on(t.status)],
  );

  // un claim = un segmento: lo abre el claim y lo cierra el informe del daemon (o el sweeper).
  const segments = sqliteTable(
    RH_TABLE.segment,
    {
      id: integer('id').primaryKey({ autoIncrement: true }),
      runId: runId(),
      userId: userId(),
      runnerId: integer('runner_id'),
      segment: integer('segment').notNull(),
      profile: text('profile').$type<AgentPromptProfile>().notNull(),
      claimedAt: at('claimed_at').notNull(),
      endedAt: at('ended_at'),
      costDeltaUsd: real('cost_delta_usd'),
      toolCalls: integer('tool_calls'),
      // done | failed | canceled del informe (el result de v0 es idempotente por run y segmento); null = sin informe.
      reportedStatus: text('reported_status'),
      model: text('model'),
      effort: text('effort').$type<RunEffort>(),
      ...ext('segment'),
    },
    (t) => [
      uniqueIndex('uq_rh_run_segment').on(t.runId, t.segment),
      index('idx_rh_run_segment_user_claimed').on(t.userId, t.claimedAt),
      index('idx_rh_run_segment_runner_claimed').on(t.runnerId, t.claimedAt),
    ],
  );

  // el feed del run (prosa, tool calls, notas del daemon), idempotente por seq.
  const events = sqliteTable(
    RH_TABLE.event,
    {
      id: integer('id').primaryKey({ autoIncrement: true }),
      runId: runId(),
      userId: userId(),
      seq: integer('seq').notNull(),
      kind: text('kind').notNull(),
      tool: text('tool'),
      body: text('body').notNull(),
      createdAt: at('created_at').notNull(),
      ...ext('event'),
    },
    (t) => [uniqueIndex('uq_rh_run_event_seq').on(t.runId, t.seq)],
  );

  const messages = sqliteTable(
    RH_TABLE.message,
    {
      id: integer('id').primaryKey({ autoIncrement: true }),
      runId: runId(),
      userId: userId(),
      kind: text('kind').$type<MessageKind>().notNull(),
      body: text('body').notNull(),
      summary: text('summary'),
      questionId: integer('question_id'),
      createdAt: at('created_at').notNull(),
      ...ext('message'),
    },
    (t) => [index('idx_rh_run_message_run').on(t.runId)],
  );

  return { runs, runners, questions, segments, events, messages };
}

export type RunnerHostTables<X extends RhExtend = {}> = ReturnType<typeof defineRunnerHostTables<X>>;

type CoreTables = RunnerHostTables;
/** filas del núcleo (sin las columnas de la app). public_id es nullable en la tabla (la de duckhunt), pero todo insert
 *  del kit lo pone: el run que leen la app y el kit lo lleva siempre. */
export type RunRow = Omit<CoreTables['runs']['$inferSelect'], 'publicId'> & { publicId: string };

/** si el segmento en curso pasó su timeout y la gracia del informe: el kit lo cierra (lease, barrido) y su token no vale. */
export const segmentOverdue = (run: Pick<RunRow, 'deadlineAt'>, nowMs: number): boolean =>
  run.deadlineAt !== null && nowMs > run.deadlineAt.getTime() + RUN_SEGMENT_GRACE_MS;
export type MachineRow = CoreTables['runners']['$inferSelect'];
export type QuestionRow = CoreTables['questions']['$inferSelect'];
export type SegmentRow = CoreTables['segments']['$inferSelect'];
export type EventRow = CoreTables['events']['$inferSelect'];
export type MessageRow = CoreTables['messages']['$inferSelect'];

const FEED_KINDS: ReadonlySet<string> = new Set(Object.values(AGENT_RUN_EVENT_KIND));
/** la consulta del feed saneada (RunsApi.events), igual en los dos hosts: limit de 1 a RUN_FEED_PAGE_MAX (sin un
 *  número finito, el tope); un after que no es un entero seguro ≥ 0 cuenta como sin after (la cola); kinds, solo las
 *  clases que existen. */
export const feedQuery = (q: RunFeedQuery): RunFeedQuery & { limit: number } => ({
  limit: Number.isFinite(q.limit) ? Math.min(Math.max(Math.floor(q.limit), 1), RUN_FEED_PAGE_MAX) : RUN_FEED_PAGE_MAX,
  ...(Number.isSafeInteger(q.after) && q.after! >= 0 ? { after: q.after } : {}),
  ...(q.kinds === undefined ? {} : { kinds: Array.isArray(q.kinds) ? q.kinds.filter((k): k is AgentRunEventKind => FEED_KINDS.has(k)) : [] }),
});
/** el `after` de la página siguiente (RunFeedPage.next). */
export const feedNext = (events: readonly { seq: number }[], after: number | undefined, limit: number, lastSeq: number): number =>
  after !== undefined && events.length === limit ? events[events.length - 1]!.seq : lastSeq;

/** las opciones guardadas de una pregunta (las de choice); [] sin ellas o con un options_json que no se lee. */
export const questionOptions = (q: Pick<QuestionRow, 'optionsJson'>): { id: string; label: string }[] => {
  try {
    const parsed: unknown = JSON.parse(q.optionsJson ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((o): o is { id: string; label: string } => typeof o?.id === 'string' && typeof o?.label === 'string') : [];
  } catch {
    return [];
  }
};
/** optionId es una opción de la pregunta `q`. */
export const isQuestionOption = (q: Pick<QuestionRow, 'optionsJson'> | null, optionId: string): boolean => !!q && questionOptions(q).some((o) => o.id === optionId);

/** las columnas propias de una app, de sus tablas: `RunnerHostExtOf<typeof tables>` es la X de HostPolicy<K, X, H>. */
export type RunnerHostExtOf<T extends { runs: { $inferSelect: object }; runners: { $inferSelect: object } }> = {
  run: Omit<T['runs']['$inferSelect'], keyof RunRow>;
  runner: Omit<T['runners']['$inferSelect'], keyof MachineRow>;
};
