// questions-lite: las tools mcp del kit para el agente de un run (RunnerHost.tools). preguntar a la persona deja una
// pregunta pendiente en el segmento en curso: al cerrar el turno el run queda waiting, runs.reply la contesta y lo
// re-encola, y el siguiente segmento la recibe en su prompt (PromptContext.question). get_answer lee una pregunta del
// propio run (con PromptComposer.liveAnswer, el texto con el que la app quiere que la lea).
// decisiones:
// - solo con el principal de un token per-run (principal() ya exige su segmento en curso); qué tools ve cada run lo
//   decide el allow de la app, como con las suyas.
// - sin form (sus columnas existen, su validación no es lite) y sin `wait: false`: una pregunta cierra el turno.
// - la pregunta la escribe el agente (con lo que leyó) y la lee una persona: el texto y las etiquetas salen sin lo que
//   esconde o da la vuelta a lo que se ve, una etiqueta en blanco o repetida es un error, y los ids son ascii
//   (QUESTION_OPTION_ID_RE).

import { z } from 'zod/v3';
import { defineTool, TOOL_ACCESS, type McpTool } from '@platform/mcp-server';
import {
  QUESTION_KIND,
  QUESTION_OPTION_ID_MAX_CHARS,
  QUESTION_OPTION_ID_RE,
  QUESTION_OPTION_LABEL_MAX_CHARS,
  QUESTION_OPTIONS_MAX,
  QUESTION_TEXT_MAX_CHARS,
  RUNNER_HOST_TOOL,
} from './constants.js';
import type { QuestionRow } from './tables.js';
import type { HostExt, QuestionsApi, Run, RunPrincipal } from './types.js';

const MIN_CHOICE_OPTIONS = 2;
const LITE_KINDS = [QUESTION_KIND.yesNo, QUESTION_KIND.choice, QUESTION_KIND.text] as const;
// lo que el agente hace tras preguntar.
const END_TURN = 'end your turn now without a final answer: you will be resumed in a new turn with the reply';

// lo que esconde o da la vuelta a lo que lee la persona: control (Cc), formato (Cf: U+202E, U+2066-2069, U+200B),
// separadores de línea y de párrafo, uso privado, sustitutos sueltos e ignorables (selectores de variante como U+FE0F,
// etiquetas U+E0000-E0FFF). fuera antes de recortar y de medir.
const HIDDEN = '\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Co}\\p{Cs}\\p{Default_Ignorable_Code_Point}';
const HIDDEN_RE = new RegExp(`[${HIDDEN}]`, 'gu');
// el texto de la pregunta conserva \t y \n, y U+2028 y U+2029 le son saltos de línea.
const TEXT_HIDDEN_RE = new RegExp(`(?![\\t\\n])[${HIDDEN}]`, 'gu');
const LINE_SEPARATOR_RE = /[\p{Zl}\p{Zp}]/gu;
// rellenos que se ven en blanco sin ser espacio (braille vacío, rellenos hangul): con espacios e ignorables, en blanco.
const BLANK_FILLERS = '\u2800\u3164\u115F\u1160\uFFA0';
const BLANK_RE = new RegExp(`[\\s\\p{Default_Ignorable_Code_Point}${BLANK_FILLERS}]`, 'gu');
const notBlank = (s: string) => s.replace(BLANK_RE, '') !== '';
const visible = (max: number, what: string, clean: (v: string) => string) =>
  z.preprocess((v) => (typeof v === 'string' ? clean(v) : v), z.string().trim().max(max).refine(notBlank, `${what} en blanco`));
const ID_RULE = `de 1 a ${QUESTION_OPTION_ID_MAX_CHARS} caracteres A-Z, a-z, 0-9, _ o -`;

const askInput = z
  .object({
    kind: z.enum(LITE_KINDS),
    text: visible(QUESTION_TEXT_MAX_CHARS, 'text', (v) => v.replace(LINE_SEPARATOR_RE, '\n').replace(TEXT_HIDDEN_RE, '')),
    options: z
      .array(
        z.object({
          id: z.string().trim().regex(QUESTION_OPTION_ID_RE, `id: ${ID_RULE}`),
          label: visible(QUESTION_OPTION_LABEL_MAX_CHARS, 'label', (v) => v.replace(HIDDEN_RE, '')),
        }),
      )
      .max(QUESTION_OPTIONS_MAX)
      .optional(),
  })
  .refine((q) => (q.kind === QUESTION_KIND.choice ? (q.options?.length ?? 0) >= MIN_CHOICE_OPTIONS : q.options === undefined), {
    message: `options va solo con kind=choice, y choice exige ${MIN_CHOICE_OPTIONS} o más`,
    path: ['options'],
  })
  .refine((q) => !q.options || new Set(q.options.map((o) => o.id)).size === q.options.length, { message: 'ids de options repetidos', path: ['options'] })
  // dos etiquetas que se ven iguales (Sí y Si + acento combinado) no se distinguen al contestar
  .refine((q) => !q.options || new Set(q.options.map((o) => o.label.normalize('NFC'))).size === q.options.length, {
    message: 'labels de options repetidos',
    path: ['options'],
  });
type AskInput = z.infer<typeof askInput>;

const answerInput = z.object({ questionId: z.number().int().positive() });
type AnswerInput = z.infer<typeof answerInput>;

export function runnerHostTools<K extends string, X extends HostExt, G>(deps: { questions: QuestionsApi; liveAnswer?: (run: Run<K, X>, q: QuestionRow) => string }): McpTool<RunPrincipal<K, X, G>>[] {
  type P = RunPrincipal<K, X, G>;
  const runOf = (p: P): Run<K, X> => {
    if (!p.run) throw new Error('solo dentro de un agent run (token per-run)');
    return p.run;
  };

  const ask = defineTool<P, AskInput>({
    name: RUNNER_HOST_TOOL.ask,
    description:
      'Ask the user a question from inside this run. kind=yes_no, text (free answer) or choice (2-4 options with an id and a short label). ' +
      `After asking, ${END_TURN}. One question per turn.`,
    input: askInput,
    inputSchema: {
      type: 'object',
      required: ['kind', 'text'],
      properties: {
        kind: { type: 'string', enum: [...LITE_KINDS] },
        text: { type: 'string', description: `The question, concrete and self-contained (max. ${QUESTION_TEXT_MAX_CHARS} characters)` },
        options: {
          type: 'array',
          minItems: MIN_CHOICE_OPTIONS,
          maxItems: QUESTION_OPTIONS_MAX,
          description: 'choice only',
          items: {
            type: 'object',
            required: ['id', 'label'],
            properties: {
              id: { type: 'string', pattern: QUESTION_OPTION_ID_RE.source, description: `Stable ASCII id (letters, digits, _ or -), unique in the question (max. ${QUESTION_OPTION_ID_MAX_CHARS} characters)` },
              label: { type: 'string', description: `What the user sees, unique in the question (max. ${QUESTION_OPTION_LABEL_MAX_CHARS} characters)` },
            },
          },
        },
      },
    },
    access: TOOL_ACCESS.write,
    annotations: { title: 'Ask the user', destructiveHint: false, idempotentHint: false, openWorldHint: true },
    handler: ({ principal, input }) => {
      const run = runOf(principal);
      const q = deps.questions.ask(principal.userId, run.id, { kind: input.kind, text: input.text, ...(input.options ? { options: input.options } : {}) });
      if (!q) throw new Error('el run ya no está en marcha');
      return { questionId: q.id, status: q.status, expiresAt: q.expiresAt.toISOString(), next: END_TURN };
    },
  });

  const answer = defineTool<P, AnswerInput>({
    name: RUNNER_HOST_TOOL.answer,
    description: 'Read a question you asked in this run: its status and, once the user replied, the answer.',
    input: answerInput,
    inputSchema: { type: 'object', required: ['questionId'], properties: { questionId: { type: 'integer', minimum: 1 } } },
    access: TOOL_ACCESS.read,
    handler: ({ principal, input }) => {
      const run = runOf(principal);
      const q = deps.questions.get(principal.userId, input.questionId);
      if (!q || q.runId !== run.id) throw new Error(`pregunta ${input.questionId} desconocida en este run`);
      const live = q.answeredAt !== null && deps.liveAnswer ? deps.liveAnswer(run, q) : null;
      return { questionId: q.id, status: q.status, answer: q.answerText, optionId: q.answerOptionId, ...(live !== null ? { text: live } : {}) };
    },
  });

  return [ask, answer] as McpTool<P>[];
}
