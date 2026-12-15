// las queries del kit sobre las tablas rh_* de la app (defineRunnerHostTables con su `extend`): síncronas, como
// better-sqlite3. las filas salen con las columnas de la app tal cual (Run<K, X>, Machine<X>): drizzle lee todas las
// columnas de la tabla que la app instanció, y las que el kit no conoce las escribe solo RunCreate.ext.
// las invariantes que el esquema no pone (todo run con public_id; uno reclamado, con segment) las ponen estas
// escrituras. lo condicional (reclamar, volver atrás un claim) es un UPDATE … WHERE con el estado esperado: quien
// pierde la carrera recibe null.

import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, max, or, type SQL } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { QUESTION_STATUS, RUN_STATUS, type QuestionStatus, type RunStatus } from './constants.js';
import type { EventRow, MessageRow, QuestionRow, RunnerHostTables, SegmentRow } from './tables.js';
import type { HostExt, Machine, Run, RunFeedEvent, RunFeedQuery } from './types.js';

type Db = BetterSQLite3Database<Record<string, unknown>>;
type Tables = RunnerHostTables;
type RunPatch = Partial<Tables['runs']['$inferInsert']>;
type MachinePatch = Partial<Tables['runners']['$inferInsert']>;

/** estados cerrados: los que purga la retención. */
export const RUN_CLOSED_STATUSES: readonly RunStatus[] = [RUN_STATUS.done, RUN_STATUS.failed, RUN_STATUS.canceled];

export class RunnerHostStore<K extends string, X extends HostExt> {
  constructor(
    private readonly getDb: () => Db,
    private readonly t: Tables,
  ) {}

  private get db(): Db {
    return this.getDb();
  }

  /** una transacción de better-sqlite3 (síncrona; anidada, un savepoint). */
  tx<T>(fn: () => T): T {
    return this.db.transaction(() => fn());
  }

  // --- runs ---

  private runWhere(where: SQL | undefined): Run<K, X> | null {
    return (this.db.select().from(this.t.runs).where(where).get() as Run<K, X> | undefined) ?? null;
  }

  run(userId: number, id: number): Run<K, X> | null {
    return this.runWhere(and(eq(this.t.runs.id, id), eq(this.t.runs.userId, userId)));
  }

  runAny(id: number): Run<K, X> | null {
    return this.runWhere(eq(this.t.runs.id, id));
  }

  runByPublicId(userId: number, publicId: string): Run<K, X> | null {
    return this.runWhere(and(eq(this.t.runs.publicId, publicId), eq(this.t.runs.userId, userId)));
  }

  runs(userId: number, opts: { status?: readonly RunStatus[]; kind?: readonly string[]; limit?: number } = {}): Run<K, X>[] {
    const { runs } = this.t;
    const query = this.db
      .select()
      .from(runs)
      .where(and(eq(runs.userId, userId), opts.status && inArray(runs.status, [...opts.status]), opts.kind && inArray(runs.kind, [...opts.kind])))
      .orderBy(desc(runs.id));
    return (opts.limit === undefined ? query.all() : query.limit(opts.limit).all()) as Run<K, X>[];
  }

  /** los en cola de un usuario, del más antiguo al más nuevo. */
  queued(userId: number): Run<K, X>[] {
    const { runs } = this.t;
    return this.db
      .select()
      .from(runs)
      .where(and(eq(runs.userId, userId), eq(runs.status, RUN_STATUS.queued)))
      .orderBy(asc(runs.queuedAt), asc(runs.id))
      .all() as Run<K, X>[];
  }

  runsOnMachine(machineId: number, status: readonly RunStatus[]): Run<K, X>[] {
    const { runs } = this.t;
    return this.db
      .select()
      .from(runs)
      .where(and(eq(runs.runnerId, machineId), inArray(runs.status, [...status])))
      .all() as Run<K, X>[];
  }

  runsWhere(where: SQL | undefined): Run<K, X>[] {
    return this.db.select().from(this.t.runs).where(where).all() as Run<K, X>[];
  }

  insertRun(values: Tables['runs']['$inferInsert']): Run<K, X> {
    return this.db.insert(this.t.runs).values(values).returning().get() as Run<K, X>;
  }

  /** cambia el run `id` si sigue cumpliendo `guard`; null si no (otro lo cambió antes). */
  patchRun(id: number, patch: RunPatch, guard?: SQL): Run<K, X> | null {
    const { runs } = this.t;
    return (this.db.update(runs).set(patch).where(and(eq(runs.id, id), guard)).returning().get() as Run<K, X> | undefined) ?? null;
  }

  /** borra runs con todo lo suyo (sin depender de foreign_keys = ON). */
  deleteRuns(ids: readonly number[]): number {
    if (ids.length === 0) return 0;
    const { runs, questions, segments, events, messages } = this.t;
    return this.tx(() => {
      [questions, segments, events, messages].forEach((table) => this.db.delete(table).where(inArray(table.runId, [...ids])).run());
      return this.db.delete(runs).where(inArray(runs.id, [...ids])).run().changes;
    });
  }

  // --- máquinas ---

  private machineWhere(where: SQL | undefined): Machine<X> | null {
    return (this.db.select().from(this.t.runners).where(where).get() as Machine<X> | undefined) ?? null;
  }

  machine(userId: number, id: number): Machine<X> | null {
    return this.machineWhere(and(eq(this.t.runners.id, id), eq(this.t.runners.userId, userId)));
  }

  machineByClient(userId: number, clientId: string): Machine<X> | null {
    return this.machineWhere(and(eq(this.t.runners.userId, userId), eq(this.t.runners.clientId, clientId)));
  }

  /** la fila que un claim con otra credencial adopta: la misma máquina (machine_id) o la credencial que reemplaza. */
  machineToAdopt(userId: number, machineId: string | null, replacesClientId: string | null): Machine<X> | null {
    const { runners } = this.t;
    if (machineId === null && replacesClientId === null) return null;
    const by = or(machineId !== null ? eq(runners.machineId, machineId) : undefined, replacesClientId !== null ? eq(runners.clientId, replacesClientId) : undefined);
    return this.machineWhere(and(eq(runners.userId, userId), by));
  }

  machines(userId: number): Machine<X>[] {
    const { runners } = this.t;
    return this.db.select().from(runners).where(eq(runners.userId, userId)).orderBy(asc(runners.id)).all() as Machine<X>[];
  }

  insertMachine(values: Tables['runners']['$inferInsert']): Machine<X> {
    return this.db.insert(this.t.runners).values(values).returning().get() as Machine<X>;
  }

  patchMachine(id: number, patch: MachinePatch): Machine<X> | null {
    const { runners } = this.t;
    return (this.db.update(runners).set(patch).where(eq(runners.id, id)).returning().get() as Machine<X> | undefined) ?? null;
  }

  deleteMachine(id: number): void {
    this.db.delete(this.t.runners).where(eq(this.t.runners.id, id)).run();
  }

  // --- segmentos ---

  segment(runId: number, segment: number): SegmentRow | null {
    const { segments } = this.t;
    return this.db.select().from(segments).where(and(eq(segments.runId, runId), eq(segments.segment, segment))).get() ?? null;
  }

  segments(runId: number): SegmentRow[] {
    const { segments } = this.t;
    return this.db.select().from(segments).where(eq(segments.runId, runId)).orderBy(asc(segments.segment)).all();
  }

  insertSegment(values: Tables['segments']['$inferInsert']): SegmentRow {
    return this.db.insert(this.t.segments).values(values).returning().get();
  }

  /** cierra el segmento con su informe si aún no lo tenía; null = ya informado (o no existe). */
  reportSegment(id: number, patch: Partial<Tables['segments']['$inferInsert']>): SegmentRow | null {
    const { segments } = this.t;
    return this.db.update(segments).set(patch).where(and(eq(segments.id, id), isNull(segments.reportedStatus))).returning().get() ?? null;
  }

  endOpenSegment(runId: number, segment: number, at: Date): void {
    const { segments } = this.t;
    this.db.update(segments).set({ endedAt: at }).where(and(eq(segments.runId, runId), eq(segments.segment, segment), isNull(segments.endedAt))).run();
  }

  deleteSegment(runId: number, segment: number): void {
    const { segments } = this.t;
    this.db.delete(segments).where(and(eq(segments.runId, runId), eq(segments.segment, segment))).run();
  }

  // --- feed ---

  lastSeq(runId: number): number {
    const { events } = this.t;
    return this.db.select({ seq: max(events.seq) }).from(events).where(eq(events.runId, runId)).get()?.seq ?? 0;
  }

  /** inserta los que no estaban (idempotente por seq); cuántos. */
  insertEvents(rows: Tables['events']['$inferInsert'][]): number {
    if (rows.length === 0) return 0;
    return this.db.insert(this.t.events).values(rows).onConflictDoNothing().run().changes;
  }

  feed(runId: number): EventRow[] {
    const { events } = this.t;
    return this.db.select().from(events).where(eq(events.runId, runId)).orderBy(asc(events.seq)).all();
  }

  /** una página del feed sin body, de menor a mayor seq: tras `after` o, sin él, la cola de `limit`. */
  feedPage(runId: number, q: RunFeedQuery): RunFeedEvent[] {
    const { events } = this.t;
    const tail = q.after === undefined;
    const rows = this.db
      .select({ seq: events.seq, kind: events.kind, tool: events.tool, createdAt: events.createdAt })
      .from(events)
      .where(and(eq(events.runId, runId), tail ? undefined : gt(events.seq, q.after!), q.kinds && inArray(events.kind, [...q.kinds])))
      .orderBy(tail ? desc(events.seq) : asc(events.seq))
      .limit(q.limit)
      .all();
    return tail ? rows.reverse() : rows;
  }

  // --- mensajes ---

  insertMessage(values: Tables['messages']['$inferInsert']): MessageRow {
    return this.db.insert(this.t.messages).values(values).returning().get();
  }

  messages(runId: number): MessageRow[] {
    const { messages } = this.t;
    return this.db.select().from(messages).where(eq(messages.runId, runId)).orderBy(asc(messages.id)).all();
  }

  // --- preguntas ---

  question(userId: number, id: number): QuestionRow | null {
    const { questions } = this.t;
    return this.db.select().from(questions).where(and(eq(questions.id, id), eq(questions.userId, userId))).get() ?? null;
  }

  questions(userId: number, opts: { status?: readonly QuestionStatus[]; runId?: number } = {}): QuestionRow[] {
    const { questions } = this.t;
    return this.db
      .select()
      .from(questions)
      .where(and(eq(questions.userId, userId), opts.status && inArray(questions.status, [...opts.status]), opts.runId !== undefined ? eq(questions.runId, opts.runId) : undefined))
      .orderBy(asc(questions.id))
      .all();
  }

  pendingQuestions(runId: number): QuestionRow[] {
    const { questions } = this.t;
    return this.db
      .select()
      .from(questions)
      .where(and(eq(questions.runId, runId), eq(questions.status, QUESTION_STATUS.pending)))
      .all();
  }

  /** la última pregunta del run contestada desde `since` (la que contesta su input pendiente). */
  answeredSince(runId: number, since: Date): QuestionRow | null {
    const { questions } = this.t;
    return (
      this.db
        .select()
        .from(questions)
        .where(and(eq(questions.runId, runId), eq(questions.status, QUESTION_STATUS.answered), gte(questions.answeredAt, since)))
        .orderBy(desc(questions.answeredAt), desc(questions.id))
        .get() ?? null
    );
  }

  insertQuestion(values: Tables['questions']['$inferInsert']): QuestionRow {
    return this.db.insert(this.t.questions).values(values).returning().get();
  }

  /** cambia las preguntas pendientes de `runId`, la `id` o las caducadas a `before` (de todos) al estado `status`. */
  closeQuestions(status: QuestionStatus, where: { runId: number } | { id: number } | { before: Date }, patch: Partial<Tables['questions']['$inferInsert']> = {}): QuestionRow[] {
    const { questions } = this.t;
    const scope = 'runId' in where ? eq(questions.runId, where.runId) : 'id' in where ? eq(questions.id, where.id) : lt(questions.expiresAt, where.before);
    return this.db
      .update(questions)
      .set({ status, ...patch })
      .where(and(eq(questions.status, QUESTION_STATUS.pending), scope))
      .returning()
      .all();
  }

  /** contesta la pregunta `id` en `at` si sigue pendiente y sin caducar (aunque el barrido aún no la marcara). */
  answerQuestion(id: number, at: Date, patch: Partial<Tables['questions']['$inferInsert']>): QuestionRow | null {
    const { questions } = this.t;
    return (
      this.db
        .update(questions)
        .set({ status: QUESTION_STATUS.answered, answeredAt: at, ...patch })
        .where(and(eq(questions.id, id), eq(questions.status, QUESTION_STATUS.pending), gt(questions.expiresAt, at)))
        .returning()
        .get() ?? null
    );
  }
}
