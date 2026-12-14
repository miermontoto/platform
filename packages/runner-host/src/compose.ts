// el run v0 de un segmento reclamado, puro: de un RunSpec (lo que decidió la política y los prompts del segmento) a la
// forma del cable. las claves salen siempre en el orden de RunV0 (el de los fixtures de duckhunt: un cambio de orden
// es un cambio de cable). spec.host nunca viaja.
// decisiones:
// - un recurso solo viaja con su grant en el toolset (el daemon rechaza uno sin grant), como en duckhunt.
// - effort sin la feature se queda fuera (ausente = el esfuerzo de la máquina); adjuntos o fsRead:false sin la suya
//   lanzan: el claim ya no debe ofrecer ese run a esa máquina (featuresNeeded), y mandarlo dejaría el token de la
//   carpeta colgando o un toolset que la máquina no aplica.
// - el token de la carpeta de adjuntos va en el prompt si y solo si hay adjuntos (la regla del protocolo).

import {
  AGENT_RUN_EVENT_BATCH_MAX,
  AGENT_RUN_EVENT_BODY_MAX_CHARS,
  AGENT_RUN_EVENT_FLUSH_COUNT,
  AGENT_RUN_EVENT_FLUSH_MS,
  AGENT_RUN_EVENT_TOOL_ARG_MAX_CHARS,
  V0_ATTACHMENTS_DIR_TOKEN,
  V0_FEATURE,
  V0_RUNNER_STATE,
  type ClaimResponseV0,
  type LegacyClaimEvents,
  type RunV0,
  type V0RunnerBlock,
  type V0RunnerState,
} from '@platform/runner-protocol';
import type { MachineRow } from './tables.js';
import type { RunSpec, SegmentPolicy, SegmentPrompts } from './types.js';

/** features que un segmento exige a la máquina, además de minFeatures y los requires del run. */
export const featuresNeeded = (policy: SegmentPolicy): string[] => [
  ...(policy.attachments?.length ? [V0_FEATURE.attachments] : []),
  ...(policy.toolset.fsRead === false ? [V0_FEATURE.toolsetFsRead] : []),
];

export function composeRunV0<H>(spec: RunSpec<H>, features: readonly string[]): RunV0 {
  const missing = featuresNeeded(spec).filter((f) => !features.includes(f));
  if (missing.length > 0) throw new Error(`el segmento exige features que la máquina no anunció: ${missing.join(', ')}`);
  const files = spec.attachments?.length ? spec.attachments : null;
  const tokenIn = [spec.prompt, spec.fallbackPrompt ?? ''].some((p) => p.includes(V0_ATTACHMENTS_DIR_TOKEN));
  if (tokenIn !== (files !== null)) throw new Error('el token de la carpeta de adjuntos va en el prompt si y solo si hay adjuntos');
  const granted = (type: string, key: string) => spec.toolset.grants.some((g) => g.type === type && g.key === key);
  return {
    id: spec.ids.run,
    segment: spec.segment,
    prompt: spec.prompt,
    ...(spec.fallbackPrompt !== undefined ? { fallbackPrompt: spec.fallbackPrompt } : {}),
    profile: spec.profile,
    isolation: spec.isolation,
    ...(spec.model ? { model: spec.model } : {}),
    ...(spec.effort && features.includes(V0_FEATURE.effort) ? { effort: spec.effort } : {}),
    ...(spec.session ? { session: spec.session } : {}),
    resources: (spec.resources ?? []).filter((r) => granted(r.type, r.key)),
    policy: { toolset: spec.toolset, limits: { timeoutMs: spec.timeoutMs, ...(spec.budgetUsd !== undefined ? { budgetUsd: spec.budgetUsd } : {}) } },
    mcpServers: spec.mcp,
    lease: spec.lease,
    events: spec.events,
    ...(files ? { attachments: { files } } : {}),
    ...(spec.backend ? { backend: spec.backend } : {}),
    ...(spec.ext ? { ext: spec.ext } : {}),
  };
}

/** el bloque events del run: el feed desde nextSeq, con la cadencia y los topes del protocolo. */
export const eventsBlockV0 = (nextSeq: number, enabled = true): LegacyClaimEvents => ({
  enabled,
  nextSeq,
  flushMs: AGENT_RUN_EVENT_FLUSH_MS,
  flushCount: AGENT_RUN_EVENT_FLUSH_COUNT,
  batchMax: AGENT_RUN_EVENT_BATCH_MAX,
  bodyMaxChars: AGENT_RUN_EVENT_BODY_MAX_CHARS,
  toolArgMaxChars: AGENT_RUN_EVENT_TOOL_ARG_MAX_CHARS,
});

/** el bloque de la máquina en v0 (id opaco, accepts como lista). */
export const v0RunnerBlockOf = (m: Pick<MachineRow, 'id' | 'name' | 'paused' | 'accepts' | 'maxSlots'>): V0RunnerBlock => ({
  id: String(m.id),
  name: m.name,
  paused: m.paused,
  accepts: [m.accepts],
  maxSlots: m.maxSlots,
});

/** la respuesta a un claim con trabajo. */
export const claimResponseV0 = (run: RunV0, runner?: V0RunnerBlock): ClaimResponseV0 => ({ run, ...(runner ? { runner } : {}) });

/** la respuesta sin trabajo: siempre 200, con la fila y por qué (idle = nada en cola que acepte). */
export const idleResponseV0 = (state: V0RunnerState | null, runner?: V0RunnerBlock): ClaimResponseV0 => ({
  run: null,
  ...(runner ? { runner } : {}),
  state: state ?? V0_RUNNER_STATE.idle,
});

/**
 * el prompt de un segmento y su respaldo (el que usa el daemon si no encuentra la sesión): `input` = el run trae
 * input de la persona; `session` = su sesión viaja. sin input y con sesión es el reintento del primer turno.
 */
export function selectSegmentPrompts(prompts: SegmentPrompts, at: { input: boolean; session: boolean }): { prompt: string; fallbackPrompt?: string } {
  if (at.session) return at.input ? { prompt: prompts.resume(), fallbackPrompt: prompts.fallback() } : { prompt: prompts.retry(), fallbackPrompt: prompts.first() };
  return { prompt: at.input ? prompts.fallback() : prompts.first() };
}
