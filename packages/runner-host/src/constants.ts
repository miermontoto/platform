// constantes de @platform/runner-host: los catálogos de las filas rh_* (los de duckhunt, con sus mismos valores en
// db) y los tiempos del kit. lo que viaja por el cable es de @platform/runner-protocol.

/** tablas del kit: las de duckhunt renombradas en D3 (agent_run → rh_run, runner → rh_runner…). */
export const RH_TABLE = {
  run: 'rh_run',
  runner: 'rh_runner',
  question: 'rh_question',
  segment: 'rh_run_segment',
  event: 'rh_run_event',
  message: 'rh_run_message',
} as const;
export type RhTable = keyof typeof RH_TABLE;

/**
 * ciclo de vida de un run: queued → running (claim) → done | failed | canceled; waiting = el agente preguntó y cerró
 * su turno (responder lo devuelve a queued con la respuesta de input); lost = running sin latido (el daemon legítimo
 * lo reabre; si no, envejece a failed).
 */
export const RUN_STATUS = {
  queued: 'queued',
  running: 'running',
  waiting: 'waiting',
  done: 'done',
  failed: 'failed',
  canceled: 'canceled',
  lost: 'lost',
} as const;
export type RunStatus = (typeof RUN_STATUS)[keyof typeof RUN_STATUS];
/** vivos: cancelables, y los que cancelan unpair, retirar un consentimiento o borrar la cuenta. */
export const RUN_ACTIVE_STATUSES: readonly RunStatus[] = [RUN_STATUS.queued, RUN_STATUS.running, RUN_STATUS.waiting, RUN_STATUS.lost];

/**
 * lo que HostPolicy.machine dice de una máquina: ok recibe trabajo; pending = vinculada pero sin confirmar por la
 * persona; upgrade_required = le faltan features (también lo decide el kit con minFeatures).
 */
export const MACHINE_STATE = {
  ok: 'ok',
  pending: 'pending',
  paused: 'paused',
  disabled: 'disabled',
  upgradeRequired: 'upgrade_required',
} as const;
export type MachineState = (typeof MACHINE_STATE)[keyof typeof MACHINE_STATE];

/** lo que una máquina toma: accepts de rh_runner (el de duckhunt; una app sin clases de run deja all). */
export const MACHINE_ACCEPTS_ALL = 'all';

export const QUESTION_KIND = {
  yesNo: 'yes_no',
  choice: 'choice',
  text: 'text',
  form: 'form',
} as const;
export type QuestionKind = (typeof QUESTION_KIND)[keyof typeof QUESTION_KIND];

export const QUESTION_STATUS = {
  pending: 'pending',
  answered: 'answered',
  expired: 'expired',
  canceled: 'canceled',
} as const;
export type QuestionStatus = (typeof QUESTION_STATUS)[keyof typeof QUESTION_STATUS];

/** mensajes del hilo de un run: result y blocker los escribe el agente al cerrar su turno; reply, la persona. */
export const MESSAGE_KIND = {
  result: 'result',
  blocker: 'blocker',
  reply: 'reply',
} as const;
export type MessageKind = (typeof MESSAGE_KIND)[keyof typeof MESSAGE_KIND];

/** lo que hace el kit con un informe done (RunHooks.onResult). */
export const RESULT_ACTION = {
  accept: 'accept',
  requeue: 'requeue',
  fail: 'fail',
} as const;
export type ResultAction = (typeof RESULT_ACTION)[keyof typeof RESULT_ACTION];

/** errores del kit fuera del sobre de v0 (los del cable son V0_ERROR_CODE). */
export const RUNNER_HOST_ERROR = {
  machineLimit: 'machine_limit',
  // el segmento exige features que la máquina no anunció (featuresNeeded): faltan en los requires del run.
  missingFeatures: 'missing_features',
  runNotFound: 'run_not_found',
  illegalTransition: 'illegal_transition',
} as const;
export type RunnerHostErrorCode = (typeof RUNNER_HOST_ERROR)[keyof typeof RUNNER_HOST_ERROR];

// id público de un run (el del cable v0): opaco, `r_` + 24 hex, como el de duckhunt.
export const RUN_PUBLIC_ID_PREFIX = 'r_';
export const RUN_PUBLIC_ID_BYTES = 12;

/** tiempos del kit (los de duckhunt). */
export const RUN_HEARTBEAT_INTERVAL_MS = 20_000;
export const RUN_HEARTBEAT_TIMEOUT_MS = 3 * 60_000;
export const RUN_LOST_TO_FAILED_MS = 30 * 60_000;
// lo que el kit espera, pasado el timeout del segmento, al informe del daemon (que corta el suyo) antes de cerrarlo él;
// el token per-run vive por defecto timeout + esto.
export const RUN_SEGMENT_GRACE_MS = 60_000;
export const QUESTION_TTL_MS = 24 * 60 * 60_000;
export const RUN_SWEEP_INTERVAL_MS = 60_000;
// runs cerrados más viejos que esto se purgan (salvo RunHooks.retainedRuns): los 180 días de duckhunt.
export const RUN_RETENTION_MS = 180 * 24 * 60 * 60_000;

/** path de la audiencia del runner: el daemon exige que `resource` del discovery sea `<base>` + esto, y el cable v0 cuelga
 *  de él (V0_ENDPOINT). la app monta RunnerHost.router aquí. */
export const RUNNER_HOST_MOUNT = '/api/runner';

/** topes de lo que el kit guarda de un informe y de un latido (los de duckhunt). */
export const RH_WIRE_LIMIT = {
  errorChars: 2000,
  // lo que acepta el informe: el doble de lo que el daemon recorta (como el legacy).
  stderrTailChars: 8000,
  workdirChars: 300,
  modelChars: 80,
  sessionHandleChars: 128,
} as const;

/** las tools mcp del kit para el agente de un run (questions-lite): preguntar a la persona y leer su respuesta. */
export const RUNNER_HOST_TOOL = {
  ask: 'ask_user',
  answer: 'get_answer',
} as const;
// topes de una pregunta del agente.
export const QUESTION_TEXT_MAX_CHARS = 500;
export const QUESTION_OPTIONS_MAX = 4;
export const QUESTION_OPTION_ID_MAX_CHARS = 40;
export const QUESTION_OPTION_LABEL_MAX_CHARS = 60;
// el id de una opción: ascii corto, lo que la app compara y la persona nunca ve.
export const QUESTION_OPTION_ID_RE = new RegExp(`^[A-Za-z0-9_-]{1,${QUESTION_OPTION_ID_MAX_CHARS}}$`);
// tope de una página del feed de un run (RunsApi.events).
export const RUN_FEED_PAGE_MAX = 200;

/** los motivos con los que el kit cierra un run por su cuenta (el error del run). */
export const RH_CLOSE_REASON = {
  lost: 'runner perdido: sin latido y sin reaparición',
  unclaimed: 'ningún runner reclamó el run antes de caducar',
  questionExpired: 'la pregunta del agente caducó sin respuesta',
  questionClosed: 'la app cerró la pregunta del agente sin respuesta',
  timeout: 'el segmento superó su tiempo máximo sin informe del runner',
} as const;
