// tipos públicos de @platform/runner-host (P4, congelados el 15-dic). escritos desde lo que hace duckhunt hoy
// (services/agent-harness: claim-kit, lease, host, wire-v0): lo suyo que no es del kit (semillas, tiers, entries,
// repos) se queda en su política y en ext["x-duckhunt"].
// decisiones:
// - K = las clases de run de la app (rh_run.kind), X = sus columnas propias (RunnerHostExtOf<typeof tables>), H = lo que
//   su política pasa de segment() a sus hooks sin que viaje nunca (RunSpec.host: composeRunV0 no lo serializa).
// - HostPolicy sustituye al PolicyComposer de duckhunt: machine() y choose() corren dentro de la transacción del claim
//   (síncronas, como better-sqlite3); segment(), los prompts y los hooks pueden ser async.
// - minFeatures y RunCreate.requires los aplica el kit, no la política: una máquina sin minFeatures recibe
//   upgrade_required y un run solo lo reclama una máquina que anunció sus requires (además de featuresNeeded de su
//   segmento: adjuntos, fsRead:false).
// - pending (vinculada, sin «es mi ordenador») no tiene estado en el cable v0: viaja como paused (P4b; el protocolo no
//   cambia en este carril), igual que en el host falso.
// - createRunnerHost (host.ts) implementa estos tipos; P4b solo añadió opciones opcionales (baseUrl, retentionMs, now).

import type { Context, Env, Hono } from 'hono';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type { TokenIssuer } from '@platform/oauth-as';
import type { McpTool } from '@platform/mcp-server';
import type {
  AgentPromptProfile,
  AgentRunEventKind,
  AgentRunIsolation,
  AgentRunnerDiscovery,
  ClaimRequestV0,
  LegacyClaimEvents,
  ResultRequestV0,
  RunEffort,
  ToolsetV1,
  V0Attachment,
  V0McpServer,
  V0RunResource,
} from '@platform/runner-protocol';
import type { MachineState, QuestionKind, QuestionStatus, RESULT_ACTION, RunStatus } from './constants.js';
import type { EventRow, MachineRow, MessageRow, QuestionRow, RunnerHostTables, RunRow } from './tables.js';

type MaybePromise<T> = T | Promise<T>;

/** las columnas propias de la app en rh_run y rh_runner (RunnerHostExtOf<typeof tables>). */
export interface HostExt {
  run: object;
  runner: object;
}
export type NoExt = { run: {}; runner: {} };

/** un run con su clase y las columnas de la app. */
export type Run<K extends string = string, X extends HostExt = NoExt> = Omit<RunRow, 'kind'> & { kind: K } & X['run'];
/** una máquina vinculada (rh_runner) con las columnas de la app. */
export type Machine<X extends HostExt = NoExt> = MachineRow & X['runner'];

/** lo que la máquina anuncia en el claim en curso (su fila ya lo guarda: features, versión, backend). */
export interface ClaimContext {
  announce: ClaimRequestV0;
  nowMs: number;
}

/** la política de un segmento: todo lo que decide la app y viaja en el run v0. */
export interface SegmentPolicy {
  profile: AgentPromptProfile;
  isolation: AgentRunIsolation;
  // vacío = el de la máquina.
  model?: string;
  // solo a una máquina que anunció la feature effort (si no, no viaja).
  effort?: RunEffort;
  toolset: ToolsetV1;
  timeoutMs: number;
  budgetUsd?: number;
  // candidatos: viajan los que concede un grant del toolset, en su orden.
  resources?: V0RunResource[];
  // la lista entera en cada claim; con ellos el prompt lleva V0_ATTACHMENTS_DIR_TOKEN y el run exige la feature.
  attachments?: V0Attachment[];
  // listas pre-renderizadas por backend (claude_code: allowed, disallowed, permissionMode), en transición.
  backend?: Record<string, unknown>;
  ext?: Record<`x-${string}`, unknown>;
}

/** todo lo que compone el run v0 de un segmento reclamado; `host` es de la app y nunca viaja. */
export type RunSpec<H = never> = SegmentPolicy & {
  ids: { run: string };
  segment: number;
  prompt: string;
  fallbackPrompt?: string;
  // la sesión del backend a retomar; sin ella, el segmento arranca de cero.
  session?: { backend: string; handle: string };
  mcp: V0McpServer[];
  lease: { heartbeatMs: number };
  events: LegacyClaimEvents;
  host?: H;
};

/** un run en cola tal como lo ve choose(): ya filtrado por requires y lo que la máquina admite. */
export type QueuedRun<K extends string = string, X extends HostExt = NoExt> = Run<K, X>;

export interface HostPolicy<K extends string = string, X extends HostExt = NoExt, H = never> {
  // en cada claim, tras minFeatures: ok recibe trabajo; el resto vuelve sin run con su estado.
  machine(m: Machine<X>, claim: ClaimContext): MachineState;
  // el índice del run de la cola que reclama (null = ninguno); sin choose, el más antiguo.
  choose?(queue: readonly QueuedRun<K, X>[], m: Machine<X>, claim: ClaimContext): number | null;
  // la política del segmento que `run` acaba de abrir en `m`.
  segment(run: Run<K, X>, m: Machine<X>, claim: ClaimContext): MaybePromise<SegmentPolicy & { host?: H }>;
}

/** los cuatro prompts posibles de un segmento: solo se construye el que viaja (y su respaldo). */
export interface SegmentPrompts {
  // primer turno, sin sesión.
  first(): string;
  // con input de la persona y la sesión: solo lo nuevo.
  resume(): string;
  // reintento del primer turno con la sesión del intento que falló.
  retry(): string;
  // con input pero sin sesión (otra máquina, sesión perdida): todo el contexto.
  fallback(): string;
}

export interface PromptContext<X extends HostExt = NoExt, H = never> {
  machine: Machine<X>;
  policy: SegmentPolicy & { host?: H };
  // la pregunta que el input contesta (null = un mensaje suelto o ningún input).
  question: QuestionRow | null;
}

export interface PromptComposer<K extends string = string, X extends HostExt = NoExt, H = never> {
  segment(run: Run<K, X>, ctx: PromptContext<X, H>): MaybePromise<SegmentPrompts>;
  // el texto con el que el agente recibe una respuesta que llega mientras su segmento corre; sin él, espera al siguiente.
  liveAnswer?(run: Run<K, X>, question: QuestionRow): string;
}

/** lo que hace el kit con un informe done: aceptarlo, re-encolarlo con un input o cerrarlo en failed. */
export type ResultDecision =
  | { action: typeof RESULT_ACTION.accept }
  | { action: typeof RESULT_ACTION.requeue; input: string }
  | { action: typeof RESULT_ACTION.fail; error: string };

/** puertos de la app sobre la vida de un run (los de duckhunt, lease.ts, sin lo que era suyo). best-effort salvo onResult. */
export interface RunHooks<K extends string = string, X extends HostExt = NoExt, H = never> {
  // solo sobre un run que sigue siendo de quien late: cancelarlo (el sujeto ya no existe…); null = nada.
  onHeartbeat?(run: Run<K, X>): { cancel: true; reason: string } | null;
  // un informe done, antes de cerrar el run: sin decisión, se acepta.
  onResult?(run: Run<K, X>, report: ResultRequestV0, host: H | undefined): MaybePromise<ResultDecision>;
  // se cerró un turno (done, failed, canceled).
  onTurnClosed?(run: Run<K, X>): void;
  // el segmento acaba de fallar: devolver el run ya re-encolado y la frase de su blocker, o null.
  onRunFailed?(run: Run<K, X>): { run: Run<K, X>; note: string } | null;
  // por qué nadie reclamó un run que caducó en cola: el error con el que el sweeper lo cierra.
  explainUnclaimed?(run: Run<K, X>, nowMs: number): string;
  // de los runs que la retención purgaría, los que la app aún usa.
  retainedRuns?(runs: readonly Run<K, X>[], nowMs: number): ReadonlySet<number>;
}

/** avisos en vivo a la ui (sse, ws…). */
export interface EventSink<K extends string = string, X extends HostExt = NoExt> {
  run(run: Run<K, X>): void;
  // el feed del run creció hasta `seq`.
  feed(run: Run<K, X>, seq: number): void;
  question(run: Run<K, X>, question: QuestionRow): void;
  // vinculada, confirmada, pausada, desvinculada o anunció algo nuevo.
  machine(machine: Machine<X>): void;
}

/** avisos a la persona (push, correo). */
export interface Notifier<K extends string = string, X extends HostExt = NoExt> {
  question(run: Run<K, X>, question: QuestionRow): void;
  message(run: Run<K, X>, message: MessageRow): void;
}

/** la bajada de un adjunto (GET con dueño, máquina y segmento ya comprobados); qué adjuntos viajan lo dice SegmentPolicy. */
export interface AttachmentStore<K extends string = string, X extends HostExt = NoExt> {
  // null = no es de este run o ya no existe (404).
  open(run: Run<K, X>, n: number): MaybePromise<{ body: Uint8Array | ReadableStream<Uint8Array>; size: number; mimeType?: string } | null>;
}

/** quien llama al mcp de la app: un cliente de la persona (run null) o el agente de un run con su token per-run. */
export interface RunPrincipal<K extends string = string, X extends HostExt = NoExt, G = unknown> {
  userId: number;
  clientId: string;
  scope: string;
  grant: G;
  run: Run<K, X> | null;
  segment: number | null;
}

/** alta de un run (lo que la app pone; el kit pone public_id, status, fechas). */
export interface RunCreate<K extends string = string, X extends HostExt = NoExt> {
  userId: number;
  kind: K;
  input?: string | null;
  // features que la máquina tiene que haber anunciado, además de minFeatures (jevi: attachments en una comida con foto).
  requires?: string[];
  expiresAt?: Date | null;
  ext?: Partial<X['run']>;
}

/** qué página del feed de un run se lee (keyset por seq). */
export interface RunFeedQuery {
  // solo los de seq mayor, de menor a mayor; sin él, los `limit` últimos (también de menor a mayor).
  after?: number;
  // de 1 a RUN_FEED_PAGE_MAX.
  limit: number;
  // solo estas clases (tool = las tool calls); sin él, todas.
  kinds?: readonly AgentRunEventKind[];
}

/** un evento del feed sin su body (prosa, argumentos de una tool): lo que una app puede enseñar tal cual. */
export type RunFeedEvent = Pick<EventRow, 'seq' | 'kind' | 'tool' | 'createdAt'>;

export interface RunFeedPage {
  status: RunStatus;
  events: RunFeedEvent[];
  // el `after` de la página siguiente: con after y la página llena, el seq de su último evento (hay más); si no, el
  // último seq del feed (de cualquier clase).
  next: number;
}

export interface RunsApi<K extends string = string, X extends HostExt = NoExt> {
  create(input: RunCreate<K, X>): Run<K, X>;
  get(userId: number, runId: number): Run<K, X> | null;
  getByPublicId(userId: number, publicId: string): Run<K, X> | null;
  list(userId: number, opts?: { status?: readonly RunStatus[]; kind?: readonly K[]; limit?: number }): Run<K, X>[];
  // el estado del run y una página de su feed, nunca los body; null = no existe o no es del usuario.
  events(userId: number, runId: number, query: RunFeedQuery): RunFeedPage | null;
  // input de la persona: devuelve el run a la cola (con la pregunta, la contesta); null = no existe o ya cerró. optionId
  // (con questionId) es la opción elegida, una de las de la pregunta (si no, null), y queda en answer_option_id; text
  // es lo que lee el agente.
  reply(userId: number, runId: number, input: { text: string; questionId?: number; optionId?: string }): Run<K, X> | null;
  // cancela un run vivo (el lease del daemon responde cancel); null = no existe o ya cerró.
  cancel(userId: number, runId: number): Run<K, X> | null;
}

/** una pregunta del agente a la persona (questions-lite): la contesta runs.reply con su id. */
export interface QuestionAsk {
  kind: QuestionKind;
  text: string;
  // las de choice; yes_no lleva las suyas.
  options?: { id: string; label: string }[];
  expiresAt?: Date;
}

export interface QuestionsApi {
  // la pregunta del segmento en curso de un run vivo; null = el run no existe, no es del usuario o ya cerró.
  ask(userId: number, runId: number, question: QuestionAsk): QuestionRow | null;
  get(userId: number, questionId: number): QuestionRow | null;
  list(userId: number, opts?: { status?: readonly QuestionStatus[]; runId?: number }): QuestionRow[];
  // cierra (canceled) una pregunta pendiente; el run waiting que solo esperaba esa se cancela, como al caducar
  // (RH_CLOSE_REASON.questionClosed). null = no existe, no es del usuario o ya no está pendiente.
  close(userId: number, questionId: number): QuestionRow | null;
}

export interface MachinesApi<X extends HostExt = NoExt> {
  list(userId: number): Machine<X>[];
  // «es mi ordenador»: sale de pending.
  confirm(userId: number, machineId: number): Machine<X> | null;
  rename(userId: number, machineId: number, name: string | null): Machine<X> | null;
  pause(userId: number, machineId: number, paused: boolean): Machine<X> | null;
  // revoca su credencial, cancela sus runs vivos y borra la fila; null = no existe.
  unpair(userId: number, machineId: number): { machine: Machine<X>; canceled: number[] } | null;
}

/** lo que cerró una pasada del sweeper. */
export interface RunnerHostSweep {
  // running sin latido → lost.
  lost: number;
  // lost demasiado tiempo → failed.
  failed: number;
  // running o lost pasado su timeout y la gracia (RUN_SEGMENT_GRACE_MS) → failed.
  timedOut: number;
  // en cola sin reclamar al caducar → canceled.
  expired: number;
  questionsExpired: number;
  purged: number;
}

/** el mcp de la app en el run: el token per-run hereda usuario, cliente y grant del bearer del daemon que reclama. */
export interface RunnerHostMcp<E extends Env = Env> {
  // nombre del servidor en el run (mcpServers[].name).
  serverName: string;
  // nombre de la audiencia del token per-run en oauth-as (p. ej. 'mcp').
  audience: string;
  // url pública del mcp de la app (mcpServers[].url).
  url(c: Context<E>): string;
  // scope del token per-run.
  scope: string;
  // vida del token per-run; por defecto el timeout del segmento + RUN_SEGMENT_GRACE_MS (pasado eso, principal() lo
  // rechaza igual).
  ttlMs?: number;
}

export interface RunnerHostOptions<K extends string, X extends HostExt, H, G, E extends Env = Env, S extends Record<string, unknown> = Record<string, unknown>> {
  getDb: () => BetterSQLite3Database<S>;
  tables: RunnerHostTables;
  tokens: TokenIssuer<G>;
  // audiencia del bearer de un daemon en oauth-as (p. ej. 'runner').
  runnerAudience: string;
  policy: HostPolicy<K, X, H>;
  prompts: PromptComposer<K, X, H>;
  events?: EventSink<K, X>;
  notifier?: Notifier<K, X>;
  hooks?: RunHooks<K, X, H>;
  attachments?: AttachmentStore<K, X>;
  // sin ellas, upgrade_required.
  minFeatures: readonly string[];
  // vincular una más responde machine_limit.
  maxMachinesPerUser: number;
  mcp: RunnerHostMcp<E>;
  // features que lista el discovery (además de las de minFeatures).
  features?: readonly string[];
  // origen público (scheme + host [+ path]) sin barra final, el mismo que el baseUrl de oauth-as; por defecto el origen
  // de mcp.url(c) (el daemon exige el mcp en el origen de la plataforma).
  baseUrl?(c: Context<E>): string;
  // runs cerrados más viejos que esto se purgan en sweep (por defecto RUN_RETENTION_MS).
  retentionMs?: number;
  // reloj (ms); por defecto Date.now.
  now?(): number;
}

export interface RunnerHost<K extends string, X extends HostExt, G, E extends Env = Env> {
  // el cable v0 (claim, lease, events, result, unpair, attachment), montado bajo el path de la audiencia del runner.
  router: Hono<E>;
  discovery(c: Context<E>): AgentRunnerDiscovery;
  runs: RunsApi<K, X>;
  machines: MachinesApi<X>;
  questions: QuestionsApi;
  sweep(nowMs?: number): RunnerHostSweep;
  // las tools del kit para el agente de un run (preguntar a la persona…), para el endpoint mcp de la app.
  tools: McpTool<RunPrincipal<K, X, G>>[];
  // el principal de un bearer del mcp (authenticate de createMcpEndpoint); null = 401.
  principal(c: Context<E>): RunPrincipal<K, X, G> | null;
}

/** createRunnerHost (host.ts). */
export type CreateRunnerHost = <K extends string, X extends HostExt, H, G, E extends Env = Env, S extends Record<string, unknown> = Record<string, unknown>>(
  opts: RunnerHostOptions<K, X, H, G, E, S>,
) => RunnerHost<K, X, G, E>;
