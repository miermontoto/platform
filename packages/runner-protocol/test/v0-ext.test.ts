// fixtures v0-ext (P2): la respuesta del claim con la extensión 0.39 de v0 tal como la recibe un daemon, de un host
// neutro (sin `backend` ni `ext`), para que el daemon (R1b) y el host (P4) prueben contra los mismos bytes. los casos se
// escriben aquí con las claves en el orden de RunV0: con UPDATE_V0_EXT_FIXTURES=1 se regeneran (y el manifiesto); sin
// él, lo de disco tiene que ser exactamente esto. cada caso lleva las features que anunció su máquina.

import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  AGENT_PROMPT_PROFILE,
  AGENT_RUN_ISOLATION,
  RUN_EFFORT,
  RUN_ID_V0_RE,
  TOOLSET_SHELL,
  TOOLSET_V1,
  V0_ATTACHMENTS_DIR_TOKEN,
  V0_BACKEND,
  V0_FEATURE,
  isRunEffort,
  isV0Attachments,
  v0AttachmentFileName,
  v0UnannouncedFields,
  type ClaimResponseV0,
  type RunEffort,
  type RunV0,
  type ToolsetV1,
  type V0Attachment,
} from '../src/index.js';
import { FIXTURES, fixtureText, sha256, UPDATE_FLAG, writeManifest } from './fixture-lock.js';

const DIR = new URL('v0-ext/', FIXTURES);
const SUFFIX = '.json';
const UPDATE = process.env[UPDATE_FLAG.v0Ext] === '1';

const MODEL = 'sonnet';
const TIMEOUT_MS = 900_000;
const HEARTBEAT_MS = 20_000;
// un segmento retomado: el handle de la sesión anterior y el feed tras lo que ya se guardó.
const RESUMED = { segment: 2, handle: '00000000-0000-4000-8000-000000000001', nextSeq: 41 } as const;
const BASE_FEATURES = [V0_FEATURE.toolsetV1, V0_FEATURE.model];
const TOOLSET = (fsRead: boolean): ToolsetV1 => ({
  v: TOOLSET_V1,
  shell: TOOLSET_SHELL.none,
  fsWrite: false,
  memory: false,
  web: false,
  vcsPush: false,
  ...(fsRead ? {} : { fsRead: false as const }),
  grants: [],
  platformTools: ['reply', 'ask_user'],
});

const attachment = (n: number, name: string, size: number, mimeType: string): V0Attachment => ({ n, name, size, sha256: sha256(`v0-ext:${name}`), mimeType });
const PHOTO = attachment(1, 'meal.jpg', 183_204, 'image/jpeg');
const LABEL = attachment(2, 'label.png', 51_877, 'image/png');
const inDir = (a: V0Attachment): string => `${V0_ATTACHMENTS_DIR_TOKEN}/${v0AttachmentFileName(a)}`;

interface RunSpec {
  prompt: string;
  effort?: RunEffort;
  files?: V0Attachment[];
  fsRead?: boolean;
  resumed?: boolean;
}

// el run con las claves en el orden de RunV0.
const runOf = ({ prompt, effort, files, fsRead = true, resumed = false }: RunSpec): RunV0 => ({
  id: 'r_fixture',
  segment: resumed ? RESUMED.segment : 1,
  prompt,
  ...(resumed ? { fallbackPrompt: `[earlier in this conversation]\n${inDir(PHOTO)} was estimated at 640 kcal.\n\n${prompt}` } : {}),
  profile: AGENT_PROMPT_PROFILE.read,
  isolation: AGENT_RUN_ISOLATION.worktree,
  model: MODEL,
  ...(effort ? { effort } : {}),
  ...(resumed ? { session: { backend: V0_BACKEND.claudeCode, handle: RESUMED.handle } } : {}),
  resources: [],
  policy: { toolset: TOOLSET(fsRead), limits: { timeoutMs: TIMEOUT_MS } },
  mcpServers: [{ name: 'host', url: 'https://host.test/mcp', token: 'tok_fixture', expiresAt: 0 }],
  lease: { heartbeatMs: HEARTBEAT_MS },
  events: { enabled: true, nextSeq: resumed ? RESUMED.nextSeq : 1, flushMs: 1000, flushCount: 20, batchMax: 50, bodyMaxChars: 4000, toolArgMaxChars: 200 },
  ...(files ? { attachments: { files } } : {}),
});

const CASES: Readonly<Record<string, { features: string[]; run: RunV0 }>> = {
  'effort-only': {
    features: [...BASE_FEATURES, V0_FEATURE.effort],
    run: runOf({ prompt: 'Summarise this week of training and answer with reply.', effort: RUN_EFFORT.high }),
  },
  'attachments-photo': {
    features: [...BASE_FEATURES, V0_FEATURE.attachments],
    run: runOf({ prompt: `Estimate the meal in ${inDir(PHOTO)} and answer with reply.`, files: [PHOTO] }),
  },
  'attachments-effort': {
    features: [...BASE_FEATURES, V0_FEATURE.effort, V0_FEATURE.attachments],
    run: runOf({ prompt: `The nutrition label is in ${inDir(LABEL)}: correct the estimate.`, effort: RUN_EFFORT.low, files: [PHOTO, LABEL], resumed: true }),
  },
  'fsread-false-attachments': {
    features: [...BASE_FEATURES, V0_FEATURE.attachments, V0_FEATURE.toolsetFsRead],
    run: runOf({ prompt: `Estimate the meal in ${inDir(PHOTO)}. You can only read that folder.`, files: [PHOTO], fsRead: false }),
  },
};

const fileOf = (name: string): URL => new URL(`${name}${SUFFIX}`, DIR);
const bodyOf = (run: RunV0): ClaimResponseV0 => ({ run });

test('cada caso cumple la extensión: lo que lleva lo anunció su máquina (también fsRead: false), con su forma, y el token solo con adjuntos', () => {
  Object.entries(CASES).forEach(([name, { features, run }]) => {
    assert.deepEqual(v0UnannouncedFields(run, features), [], name);
    assert.match(run.id, RUN_ID_V0_RE);
    assert.ok(run.effort === undefined || isRunEffort(run.effort), name);
    assert.ok(run.attachments === undefined || isV0Attachments(run.attachments), name);
    assert.equal(run.prompt.includes(V0_ATTACHMENTS_DIR_TOKEN), run.attachments !== undefined, name);
    assert.ok(run.policy.toolset.fsRead !== false || features.includes(V0_FEATURE.toolsetFsRead), name);
  });
});

test('v0-ext en disco: exactamente los casos, byte a byte', { skip: UPDATE ? 'regenerando' : false }, () => {
  assert.deepEqual(readdirSync(DIR).sort(), Object.keys(CASES).map((n) => `${n}${SUFFIX}`).sort());
  Object.entries(CASES).forEach(([name, { run }]) => assert.equal(readFileSync(fileOf(name), 'utf8'), fixtureText(bodyOf(run)), name));
});

test('regenera v0-ext y el manifiesto', { skip: UPDATE ? false : `solo con ${UPDATE_FLAG.v0Ext}=1` }, () => {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  Object.entries(CASES).forEach(([name, { run }]) => writeFileSync(fileOf(name), fixtureText(bodyOf(run))));
  writeManifest();
});
