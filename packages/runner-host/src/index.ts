// barrel de @platform/runner-host: el host del cable agent-runner/0 de una app (el kit de duckhunt, M8): las tablas rh_*
// con su contrato de columnas, los tipos de la política, los prompts y los hooks, el run v0 compuesto de un RunSpec y
// createRunnerHost (router v0, apis de la app, barrido, principal del mcp y las tools de preguntas). runnerHostTools hace
// esas tools sobre cualquier QuestionsApi (la del host falso, por ejemplo).
// el host falso y la conformidad viven en `@platform/runner-host/testing`.
export * from './constants.js';
export { createRunnerHost } from './host.js';
export { runnerHostTools } from './tools.js';
export { V0_HOST_LIMITS } from './wire.js';
export { claimResponseV0, composeRunV0, eventsBlockV0, featuresNeeded, idleResponseV0, selectSegmentPrompts, v0RunnerBlockOf } from './compose.js';
export {
  defineRunnerHostTables,
  newRunPublicId,
  questionOptions,
  RH_CORE_COLUMNS,
  segmentOverdue,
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
