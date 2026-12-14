// los cuerpos del cable v0 que lee el kit (los esquemas de duckhunt, routes/runner-v0.ts, sin lo suyo) y los topes que
// publica el discovery. lo de presencia (recursos, salud, ext, contexto, límites del backend) no tumba nunca una
// petición: el kit no lo guarda, así que entra sin forma. zod/v3: la misma api con zod ^3.25 y con ^4.
import { z } from 'zod/v3';
import {
  AGENT_RUN_EVENT_BATCH_MAX,
  AGENT_RUN_EVENT_BODY_MAX_CHARS,
  AGENT_RUN_EVENT_KIND,
  AGENT_RUN_EVENT_TOOL_MAX_CHARS,
  RUNNER_BACKEND_ID_RE,
  RUNNER_CAPABILITIES_MAX,
  RUNNER_CAPABILITY_MAX_CHARS,
  RUNNER_CLAUDE_VERSION_MAX_CHARS,
  RUNNER_CLIENT_ID_MAX_CHARS,
  RUNNER_LABEL_MAX_CHARS,
  RUNNER_MACHINE_ID_RE,
  RUNNER_SLOTS_MAX,
  RUNNER_VERSION_MAX_CHARS,
  V0_REQUEST_BYTES_MAX,
  V0_RESULT_MAX_CHARS,
  V0_RESULT_STATUS,
  type AgentRunEventKind,
  type V0Limits,
} from '@platform/runner-protocol';
import { RH_WIRE_LIMIT } from './constants.js';

/** los topes del discovery: los que valida este fichero. */
export const V0_HOST_LIMITS: V0Limits = {
  announceMax: RUNNER_CAPABILITIES_MAX,
  eventBatchMax: AGENT_RUN_EVENT_BATCH_MAX,
  eventBodyMaxChars: AGENT_RUN_EVENT_BODY_MAX_CHARS,
  eventToolMaxChars: AGENT_RUN_EVENT_TOOL_MAX_CHARS,
  resultMaxChars: V0_RESULT_MAX_CHARS,
  errorMaxChars: RH_WIRE_LIMIT.errorChars,
  stderrTailMaxChars: RH_WIRE_LIMIT.stderrTailChars,
  requestBytesMax: V0_REQUEST_BYTES_MAX,
};

const announceNames = z.array(z.string().max(RUNNER_CAPABILITY_MAX_CHARS)).max(RUNNER_CAPABILITIES_MAX);
const presence = z.unknown().optional();

export const claimBodyV0 = z.object({
  runner: z.object({
    label: z.string().trim().min(1).max(RUNNER_LABEL_MAX_CHARS).optional(),
    version: z.string().trim().min(1).max(RUNNER_VERSION_MAX_CHARS),
    slots: z.number().int().min(1).max(RUNNER_SLOTS_MAX),
    // identidad de la máquina: inválida = ausente, como en duckhunt.
    machineId: z.string().regex(RUNNER_MACHINE_ID_RE).optional().catch(undefined),
    replacesClientId: z.string().min(1).max(RUNNER_CLIENT_ID_MAX_CHARS).optional().catch(undefined),
  }),
  backend: z.object({
    id: z.string().regex(RUNNER_BACKEND_ID_RE),
    version: z.string().trim().min(1).max(RUNNER_CLAUDE_VERSION_MAX_CHARS).optional(),
    // se filtra con v0BackendInfoOf: lo que no tiene forma no se guarda.
    info: presence,
  }),
  features: announceNames,
  attestations: announceNames,
  resources: z.array(z.unknown()).catch([]),
  health: presence,
  ext: presence,
});
export type ClaimBodyV0 = z.infer<typeof claimBodyV0>;

const segment = z.number().int().positive();

export const leaseBodyV0 = z.object({
  segment,
  toolCalls: z.number().int().nonnegative().optional(),
  workdir: z.string().trim().min(1).max(RH_WIRE_LIMIT.workdirChars).optional(),
  context: presence,
  limits: presence,
});

export const eventsBodyV0 = z.object({
  segment,
  events: z
    .array(
      z.object({
        seq: z.number().int().positive(),
        kind: z.enum(Object.values(AGENT_RUN_EVENT_KIND) as [AgentRunEventKind, ...AgentRunEventKind[]]),
        // nombre y cuerpo se recortan al guardarlos (no se rechazan): el tope de la petición ya acota.
        tool: z.string().nullable().optional(),
        body: z.string(),
      }),
    )
    .min(1)
    .max(AGENT_RUN_EVENT_BATCH_MAX),
});

export const resultBodyV0 = z.object({
  segment,
  status: z.enum([V0_RESULT_STATUS.done, V0_RESULT_STATUS.failed, V0_RESULT_STATUS.canceled]),
  result: z.string().max(V0_RESULT_MAX_CHARS).optional(),
  error: z.string().min(1).max(RH_WIRE_LIMIT.errorChars).optional(),
  usage: z
    .object({
      costUsd: z.number().nonnegative().optional(),
      numTurns: z.number().int().nonnegative().optional(),
      toolCalls: z.number().int().nonnegative().optional(),
      context: presence,
    })
    .optional(),
  model: z.string().max(RH_WIRE_LIMIT.modelChars).optional(),
  session: z.object({ handle: z.string().min(1).max(RH_WIRE_LIMIT.sessionHandleChars), resumed: z.boolean() }).optional(),
  stderrTail: z.string().max(RH_WIRE_LIMIT.stderrTailChars).optional(),
  toolsetShadow: presence,
  limits: presence,
});
