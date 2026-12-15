// el host falso (./testing): el kit en memoria, sin http, sin oauth y sin db, para que una app escriba contra él sus
// tools mcp, sus prompts y su pantalla de vinculación sin http ni db (createRunnerHost es el de verdad). usa la misma
// política, los mismos prompts y el mismo composeRunV0 que el host de verdad: lo que responde un claim es el cable.
// límites (lo que NO hace):
// - ni router v0 ni endpoint mcp: el daemon se conduce con FakeDaemon y las tools se llaman con principal(); `tools`
//   son las del kit (ask_user, get_answer) sobre sus preguntas, como RunnerHost.tools.
// - ni oauth ni tokens de verdad: pair() da la máquina ya autenticada y el token per-run es un id opaco en memoria.
// - ni db: las filas son objetos con la forma de rh_* (con `defaults` para las columnas de la app); nada persiste.
// - pending (sin confirmar) viaja como paused, como en createRunnerHost.
// - un segmento con features sin anunciar lanza missing_features (createRunnerHost lo devuelve a la cola con ellas en
//   requires y loguea): así la prueba de la app lo ve.
// - events de un segmento superado responde accepted 0 (createRunnerHost: 409 segment_superseded o run_closed).
// - sin retención: sweep() cierra segmentos pasados de tiempo (como el latido), pasa a lost el running sin latido y a
//   failed el lost demasiado tiempo, y caduca runs en cola y preguntas (el run waiting que solo esperaba esa se
//   cancela). un run lost sigue vivo: pregunta, su token vale y su latido lo reabre.
// - la fila de la máquina nace al vincular (pair), no en su primer claim; un claim reemplaza su anuncio.
// - onRunFailed que devuelve algo re-encola el run aquí (la app no puede tocar estas filas) con su nota de blocker.
// - una sola cola por usuario sin accepts (MACHINE_ACCEPTS_ALL) ni afinidad salvo la sesión: viaja si el segmento
//   anterior fue en la misma máquina.

import type { McpTool } from '@platform/mcp-server';
import type { ClaimResponseV0, EventsRequestV0, EventsResponseV0, LeaseRequestV0, LeaseResponseV0, ResultRequestV0, ResultResponseV0, UnpairResponseV0 } from '@platform/runner-protocol';
import type { EventRow, MessageRow, SegmentRow } from '../tables.js';
import type {
  AttachmentStore,
  EventSink,
  HostExt,
  HostPolicy,
  Machine,
  MachinesApi,
  NoExt,
  Notifier,
  PromptComposer,
  QuestionsApi,
  RunHooks,
  RunnerHostSweep,
  RunPrincipal,
  RunsApi,
} from '../types.js';

export interface FakeHostOptions<K extends string, X extends HostExt, H> {
  policy: HostPolicy<K, X, H>;
  prompts: PromptComposer<K, X, H>;
  hooks?: RunHooks<K, X, H>;
  events?: EventSink<K, X>;
  notifier?: Notifier<K, X>;
  attachments?: AttachmentStore<K, X>;
  minFeatures: readonly string[];
  maxMachinesPerUser: number;
  // el mcp de la app en el run (mcpServers[0]) y el scope del principal de su token.
  mcp?: { serverName: string; url: string; scope: string };
  // las columnas de la app en una fila nueva (las de `extend`).
  defaults?: { run?: () => X['run']; runner?: () => X['runner'] };
  // reloj (ms); por defecto Date.now.
  now?: () => number;
}

/** lo que un daemon anuncia al vincularse y en cada claim. */
export interface FakeAnnounce {
  label?: string;
  machineId?: string;
  version?: string;
  slots?: number;
  features?: string[];
  backend?: { id: string; version?: string; info?: { auth_method?: string; api_provider?: string } };
}

/** un daemon vinculado: lo que haría por http, llamado directo. runId = el id público del cable. */
export interface FakeDaemon<X extends HostExt = NoExt> {
  readonly machine: Machine<X>;
  claim(announce?: FakeAnnounce): Promise<ClaimResponseV0>;
  lease(runId: string, body: LeaseRequestV0): LeaseResponseV0;
  events(runId: string, body: EventsRequestV0): EventsResponseV0;
  result(runId: string, body: ResultRequestV0): Promise<ResultResponseV0>;
  // la bajada de un adjunto del segmento en curso, con dueño, máquina y segmento comprobados; null = 404.
  attachment(runId: string, n: number): Promise<{ body: Uint8Array | ReadableStream<Uint8Array>; size: number; mimeType?: string } | null>;
  unpair(): UnpairResponseV0;
}

export interface FakeHost<K extends string = string, X extends HostExt = NoExt> {
  runs: RunsApi<K, X>;
  machines: MachinesApi<X>;
  questions: QuestionsApi;
  // un daemon nuevo de `userId` ya autorizado (la fila nace pending); lanza machine_limit pasado maxMachinesPerUser.
  pair(userId: number, announce?: FakeAnnounce): FakeDaemon<X>;
  // el principal del token per-run de un claim (null = desconocido o revocado).
  principal(token: string): RunPrincipal<K, X, null> | null;
  // las tools del kit para el agente de un run (ask_user, get_answer), como RunnerHost.tools.
  tools: McpTool<RunPrincipal<K, X, null>>[];
  // el feed, los segmentos y el hilo de un run.
  feed(runId: number): EventRow[];
  segments(runId: number): SegmentRow[];
  messages(runId: number): MessageRow[];
  sweep(nowMs?: number): RunnerHostSweep;
}

export type CreateFakeHost = <K extends string, X extends HostExt = NoExt, H = never>(opts: FakeHostOptions<K, X, H>) => FakeHost<K, X>;
