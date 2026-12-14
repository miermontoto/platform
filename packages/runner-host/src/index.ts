// barrel de @platform/runner-host: el host del cable agent-runner/0 de una app (el kit de duckhunt, M8). hoy (P4a) las
// tablas rh_* con su contrato de columnas, los tipos congelados de la política, los prompts y los hooks, y el run v0
// compuesto de un RunSpec; el router v0, el sweeper y createRunnerHost llegan en P4b con la forma de RunnerHostOptions.
// el host falso para desarrollar contra él vive en `@platform/runner-host/testing`.
export * from './constants.js';
export { claimResponseV0, composeRunV0, eventsBlockV0, featuresNeeded, idleResponseV0, selectSegmentPrompts, v0RunnerBlockOf } from './compose.js';
export {
  defineRunnerHostTables,
  newRunPublicId,
  RH_CORE_COLUMNS,
  type EventRow,
  type MachineRow,
  type MessageRow,
  type QuestionRow,
  type RhColumnSpec,
  type RhExtend,
  type RunnerHostExtOf,
  type RunnerHostTables,
  type RunnerHostTablesOptions,
  type RunRow,
  type SegmentRow,
} from './tables.js';
export type * from './types.js';
