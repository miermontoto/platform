// composeRunV0 contra los fixtures v0 de duckhunt, byte a byte: fixtures/duckhunt/ es una copia fijada (lock.json:
// commit, versión y hash del conjunto) de claim-kits, toolset-v1 y v0. cada caso de claim-kits sin nivel de autonomía
// (v0 no tiene forma para él: los excluye el generador de duckhunt, wire-v0.test.ts) pasa a RunSpec con el adaptador de
// abajo (el specOfLegacy de D1) y compone exactamente su fixture v0. y lo que decide composeRunV0 por su cuenta.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  AGENT_RUN_ISOLATION,
  DUCKHUNT_EXT_NS,
  GRANT_TYPE,
  RUN_EFFORT,
  V0_ATTACHMENTS_DIR_TOKEN,
  V0_BACKEND,
  V0_FEATURE,
  type LegacyClaimBody,
  type RunV0,
  type ToolsetV1,
  type V0RunResource,
} from '@platform/runner-protocol';
import { claimResponseV0, composeRunV0, eventsBlockV0, featuresNeeded, idleResponseV0, selectSegmentPrompts, v0RunnerBlockOf, type RunSpec, type SegmentPrompts } from '../src/index.js';

const DUCKHUNT = new URL('../fixtures/duckhunt/', import.meta.url);
const JSON_INDENT = 2;
// los ids públicos fijos del generador de duckhunt.
const FIXTURE_RUN_ID = 'r_fixture';
const FIXTURE_PARENT_ID = 'r_fixture_parent';
// las features que anuncia el discovery de duckhunt (DUCKHUNT_V0_FEATURES, protocolo 0.38).
const BASE: readonly string[] = [
  V0_FEATURE.model,
  V0_FEATURE.checkout,
  V0_FEATURE.toolsetV1,
  V0_FEATURE.resourcesRepo,
  V0_FEATURE.resourcesAws,
  V0_FEATURE.resourcesBrowser,
  V0_FEATURE.readShell,
  V0_FEATURE.nativeMemory,
  V0_FEATURE.repoEdit,
  V0_FEATURE.worktreeReport,
  V0_FEATURE.seedBudget,
];

interface Lock {
  source: { repo: string; commit: string; path: string };
  version: string;
  contentHash: string;
  sets: string[];
}

const read = (path: string): string => readFileSync(new URL(path, DUCKHUNT), 'utf8');
const readJson = <T>(path: string): T => JSON.parse(read(path)) as T;
const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
// el hash de un conjunto: el de fixture-lock.ts de runner-protocol, el shim de duckhunt y el vendor del daemon.
const contentHash = (files: Readonly<Record<string, string>>): string => sha256(JSON.stringify(Object.keys(files).sort().map((f) => [f, files[f]])));
const lock = readJson<Lock>('lock.json');
const manifest = readJson<{ version: string; files: Record<string, string> }>('manifest.json');

test('la copia fijada es la de duckhunt: su manifiesto da el hash del lock y cada fichero, su sha256', () => {
  assert.equal(manifest.version, lock.version);
  assert.equal(contentHash(manifest.files), lock.contentHash);
  lock.sets.forEach((set) => {
    const onDisk = readdirSync(new URL(`${set}/`, DUCKHUNT)).sort();
    const listed = Object.keys(manifest.files).filter((f) => f.startsWith(`${set}/`)).map((f) => f.slice(set.length + 1)).sort();
    assert.deepEqual(onDisk, listed, `${set}: los ficheros del manifiesto, ni uno más ni uno menos`);
    onDisk.forEach((file) => assert.equal(sha256(read(`${set}/${file}`)), manifest.files[`${set}/${file}`], `${set}/${file}`));
  });
});

/** el adaptador de D1: un claim legacy de duckhunt (con su toolset_v1) como RunSpec, lo de duckhunt en ext. */
function specOfLegacy(body: LegacyClaimBody & { toolset: ToolsetV1 }, ids: { run: string; parent: string | null }): RunSpec {
  const { run } = body;
  assert.ok(run.segment !== null, 'v0 siempre lleva segmento');
  return {
    ids: { run: ids.run },
    segment: run.segment,
    prompt: body.prompt,
    ...(body.fallbackPrompt !== null ? { fallbackPrompt: body.fallbackPrompt } : {}),
    profile: run.profile,
    isolation: run.isolation ?? AGENT_RUN_ISOLATION.worktree,
    ...(run.model ? { model: run.model } : {}),
    ...(run.sessionId ? { session: { backend: V0_BACKEND.claudeCode, handle: run.sessionId } } : {}),
    resources: [
      ...(run.repo !== null ? [{ type: GRANT_TYPE.repo, key: run.repo, params: { branch: run.branch } }] : []),
      ...(run.aws?.accountId ? [{ type: GRANT_TYPE.aws, key: run.aws.accountId, params: { region: run.aws.region } }] : []),
    ],
    toolset: body.toolset,
    timeoutMs: body.timeoutMs,
    ...(body.maxBudgetUsd !== null ? { budgetUsd: body.maxBudgetUsd } : {}),
    mcp: [{ name: body.mcp.serverName, url: body.mcp.url, token: body.mcp.token, expiresAt: body.mcp.expiresAt }],
    lease: { heartbeatMs: body.heartbeatMs },
    events: body.events,
    backend: { [V0_BACKEND.claudeCode]: { allowed: body.tools.allowed, disallowed: body.tools.disallowed, permissionMode: body.permissionMode } },
    ext: {
      [DUCKHUNT_EXT_NS]: {
        entryId: run.entryId,
        workspaceId: run.workspaceId,
        kind: run.kind,
        seed: run.seed,
        tier: body.tier,
        repo: run.repo,
        repoSource: run.repoSource,
        repoAvailable: run.repoAvailable,
        parentRunId: ids.parent,
      },
    },
  };
}

test('composeRunV0 reproduce los fixtures v0 de duckhunt byte a byte', () => {
  const kits = readdirSync(new URL('claim-kits/', DUCKHUNT)).filter((f) => f.endsWith('.json')).sort();
  const cases = kits.filter((f) => (readJson<{ run: { autonomy?: string | null } }>(`claim-kits/${f}`).run.autonomy ?? null) === null);
  const differ = cases.filter((file) => {
    const legacy = readJson<LegacyClaimBody>(`claim-kits/${file}`);
    const { toolset } = readJson<{ toolset: ToolsetV1 }>(`toolset-v1/${file}`);
    const spec = specOfLegacy({ ...legacy, toolset }, { run: FIXTURE_RUN_ID, parent: legacy.run.parentRunId === null ? null : FIXTURE_PARENT_ID });
    const v0 = claimResponseV0(composeRunV0(spec, BASE), legacy.runner ? v0RunnerBlockOf(legacy.runner) : undefined);
    return `${JSON.stringify(v0, null, JSON_INDENT)}\n` !== read(`v0/${file}`);
  });
  assert.deepEqual(differ, []);
  assert.deepEqual(readdirSync(new URL('v0/', DUCKHUNT)).sort(), cases, 'un fixture v0 por caso sin autonomía');
  assert.equal(cases.length, 109);
});

test('el bloque events por defecto es el de duckhunt: la cadencia y los topes del protocolo', () => {
  readdirSync(new URL('v0/', DUCKHUNT)).forEach((file) => {
    const { events } = readJson<{ run: RunV0 }>(`v0/${file}`).run;
    assert.deepEqual(events, eventsBlockV0(events.nextSeq, events.enabled), file);
  });
});

const TOOLSET: ToolsetV1 = { v: 1, shell: 'none', fsWrite: false, memory: false, web: false, vcsPush: false, grants: [], platformTools: ['get_context'] };
const SPEC: RunSpec<{ secret: string }> = {
  ids: { run: 'r_1' },
  segment: 1,
  prompt: 'p',
  profile: 'read',
  isolation: AGENT_RUN_ISOLATION.worktree,
  toolset: TOOLSET,
  timeoutMs: 60_000,
  mcp: [{ name: 'app', url: 'https://app.test/mcp', token: 't', expiresAt: 1 }],
  lease: { heartbeatMs: 20_000 },
  events: eventsBlockV0(1),
  host: { secret: 'lo-del-host' },
};
const ALL = [...BASE, V0_FEATURE.effort, V0_FEATURE.attachments, V0_FEATURE.toolsetFsRead];
const FILE = { n: 1, name: 'comida.jpg', size: 10, sha256: 'a'.repeat(64), mimeType: 'image/jpeg' };

test('las claves en el orden de RunV0, y host nunca viaja', () => {
  const full: RunSpec<{ secret: string }> = {
    ...SPEC,
    prompt: `mira ${V0_ATTACHMENTS_DIR_TOKEN}/1-comida.jpg`,
    fallbackPrompt: 'f',
    model: 'sonnet',
    effort: RUN_EFFORT.low,
    session: { backend: V0_BACKEND.claudeCode, handle: 's' },
    budgetUsd: 1,
    toolset: { ...TOOLSET, fsRead: false },
    attachments: [FILE],
    backend: { x: 1 },
    ext: { 'x-app': { a: 1 } },
  };
  const run = composeRunV0(full, ALL);
  const ORDER: (keyof RunV0)[] = ['id', 'segment', 'prompt', 'fallbackPrompt', 'profile', 'isolation', 'model', 'effort', 'session', 'resources', 'policy', 'mcpServers', 'lease', 'events', 'attachments', 'backend', 'ext'];
  assert.deepEqual(Object.keys(run), ORDER);
  assert.deepEqual(Object.keys(run.policy.limits), ['timeoutMs', 'budgetUsd']);
  assert.deepEqual(run.attachments, { files: [FILE] });
  assert.ok(!JSON.stringify(run).includes('lo-del-host'));
  assert.deepEqual(Object.keys(composeRunV0(SPEC, BASE)), ['id', 'segment', 'prompt', 'profile', 'isolation', 'resources', 'policy', 'mcpServers', 'lease', 'events']);
});

test('effort solo a quien lo anuncia; adjuntos y fsRead:false sin su feature lanzan', () => {
  assert.equal(composeRunV0({ ...SPEC, effort: RUN_EFFORT.high }, BASE).effort, undefined);
  assert.equal(composeRunV0({ ...SPEC, effort: RUN_EFFORT.high }, [...BASE, V0_FEATURE.effort]).effort, RUN_EFFORT.high);
  const photo = { ...SPEC, prompt: `${V0_ATTACHMENTS_DIR_TOKEN}/1-comida.jpg`, attachments: [FILE] };
  assert.throws(() => composeRunV0(photo, BASE), /attachments/);
  assert.throws(() => composeRunV0({ ...SPEC, toolset: { ...TOOLSET, fsRead: false } }, BASE), /toolset\.fs_read/);
  assert.deepEqual(featuresNeeded({ ...photo, toolset: { ...TOOLSET, fsRead: false } }), [V0_FEATURE.attachments, V0_FEATURE.toolsetFsRead]);
  assert.deepEqual(featuresNeeded({ ...SPEC, attachments: [] }), []);
});

test('el token de la carpeta de adjuntos va en el prompt si y solo si hay adjuntos', () => {
  assert.throws(() => composeRunV0({ ...SPEC, attachments: [FILE] }, ALL), /token/);
  assert.throws(() => composeRunV0({ ...SPEC, fallbackPrompt: V0_ATTACHMENTS_DIR_TOKEN }, ALL), /token/);
  assert.equal(composeRunV0({ ...SPEC, attachments: [] }, ALL).attachments, undefined);
});

test('un recurso solo viaja con su grant, en su orden', () => {
  const resources: V0RunResource[] = [
    { type: GRANT_TYPE.repo, key: 'org/a', params: { branch: 'main' } },
    { type: GRANT_TYPE.aws, key: '123456789012', params: { region: null } },
    { type: GRANT_TYPE.repo, key: 'org/b' },
  ];
  const toolset = { ...TOOLSET, grants: [{ type: GRANT_TYPE.repo, key: 'org/b' }, { type: GRANT_TYPE.repo, key: 'org/a' }] };
  assert.deepEqual(composeRunV0({ ...SPEC, toolset, resources }, BASE).resources, [resources[0], resources[2]]);
});

test('el prompt del segmento y su respaldo: solo se construyen los que viajan', () => {
  const built: string[] = [];
  const prompts: SegmentPrompts = Object.fromEntries((['first', 'resume', 'retry', 'fallback'] as const).map((k) => [k, () => (built.push(k), k)])) as unknown as SegmentPrompts;
  const at = (input: boolean, session: boolean) => {
    built.length = 0;
    return { ...selectSegmentPrompts(prompts, { input, session }), built: [...built] };
  };
  assert.deepEqual(at(false, false), { prompt: 'first', built: ['first'] });
  assert.deepEqual(at(false, true), { prompt: 'retry', fallbackPrompt: 'first', built: ['retry', 'first'] });
  assert.deepEqual(at(true, true), { prompt: 'resume', fallbackPrompt: 'fallback', built: ['resume', 'fallback'] });
  assert.deepEqual(at(true, false), { prompt: 'fallback', built: ['fallback'] });
});

test('sin trabajo: idle por defecto, la fila con id opaco y accepts como lista', () => {
  assert.deepEqual(idleResponseV0(null), { run: null, state: 'idle' });
  const runner = v0RunnerBlockOf({ id: 7, name: null, paused: true, accepts: 'all', maxSlots: 2 });
  assert.deepEqual(idleResponseV0('paused', runner), { run: null, runner: { id: '7', name: null, paused: true, accepts: ['all'], maxSlots: 2 }, state: 'paused' });
});
