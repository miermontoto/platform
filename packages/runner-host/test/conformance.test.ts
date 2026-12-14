// runConformance contra createRunnerHost servido en loopback, con dos perfiles: uno con la forma de jevi (minFeatures
// con model y toolset.fs_read, adjuntos, una tool de la app fuera del scope del run) y uno con la de duckhunt
// (toolset_v1, sin adjuntos). con RH_DAEMON_DIST (un duckhunt-runner construido) corre además el daemon de verdad; sin
// él, uno de mentira comprueba lo que ve del `claude` falso.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { defineTool, TOOL_ACCESS, type McpTool } from '@platform/mcp-server';
import { V0_ATTACHMENTS_DIR_TOKEN, V0_FEATURE } from '@platform/runner-protocol';
import { MACHINE_STATE } from '../src/index.js';
import { FAKE_CLAUDE_HELP_FLAGS, runConformance, type ConformanceDaemon, type ConformanceDriver, type ConformanceReport, type ConformanceUser } from '../src/testing/index.js';
import { harness, MIN, policy, prompts, toolset, type Harness, type HarnessExtra, type Principal } from './host-harness.js';

const DAEMON_DIST = process.env.RH_DAEMON_DIST;
const PHOTO = { n: 1, name: 'comida.jpg', size: 3, sha256: 'b'.repeat(64), mimeType: 'image/jpeg' };
const DENIED = 'admin_reset';
const fromRequest = (c: { req: { url: string } }) => new URL(c.req.url).origin;

function driverOf(h: Harness): ConformanceDriver {
  const users: Record<ConformanceUser, number> = { a: h.userA, b: h.userB };
  const machineOf = (user: ConformanceUser, clientId: string) => h.host.machines.list(users[user]).find((m) => m.clientId === clientId);
  return {
    approve: (user, url) => h.approve(users[user], url),
    createRun: (user, o) => h.host.runs.create({ userId: users[user], kind: o?.attachment ? 'meal' : 'ping', ...(o?.requires ? { requires: [...o.requires] } : {}) }).publicId,
    confirmMachine: (user, clientId) => {
      const m = machineOf(user, clientId);
      return m !== undefined && h.host.machines.confirm(users[user], m.id) !== null;
    },
    // la pantalla de la app: desvincular la máquina de ese cliente, o revocar un cliente sin máquina.
    withdrawConsent: (user, clientId) => {
      const m = machineOf(user, clientId);
      if (m) h.host.machines.unpair(users[user], m.id);
      else h.as.tokens.revokeClient(users[user], clientId);
    },
    run: (user, id) => {
      const r = h.host.runs.getByPublicId(users[user], id);
      return r && { status: r.status, segment: r.segment };
    },
    deniedTool: { name: DENIED },
  };
}

const failures = (report: ConformanceReport) =>
  report.cases
    .filter((c) => !c.ok)
    .map((c) => `${c.name}: ${c.error}`)
    .join('\n');

async function conform(h: Harness, features: readonly string[], daemon?: ConformanceDaemon, driver: Partial<ConformanceDriver> = {}) {
  return runConformance({ app: h.app, driver: { ...driverOf(h), ...driver }, features, ...(daemon ? { daemon } : {}) });
}

const admin = defineTool<Principal, object>({ name: DENIED, description: '', input: z.object({}), inputSchema: { type: 'object' }, access: TOOL_ACCESS.write, handler: () => 'hecho' });
// la app: un run solo llama a las tools del kit; un cliente de la persona, a todas menos las del kit.
const jeviExtra: HarnessExtra = {
  base: fromRequest,
  tools: [admin as McpTool<Principal>],
  allow: (p, _scope, tool) => (p.run !== null) === (tool !== DENIED),
};

test('conformidad, perfil jevi: adjuntos, scope del run y minFeatures con toolset.fs_read', async () => {
  const h = harness(
    {
      attachments: { open: (_run, n) => (n === PHOTO.n ? { body: new Uint8Array([1, 2, 3]), size: 3, mimeType: PHOTO.mimeType } : null) },
      features: [V0_FEATURE.attachments],
      policy: { ...policy, segment: async (run, m, ctx) => ({ ...(await policy.segment(run, m, ctx)), ...(run.kind === 'meal' ? { attachments: [PHOTO] } : {}) }) },
      prompts: { segment: (run, ctx) => (run.kind === 'meal' ? { first: () => `mira ${V0_ATTACHMENTS_DIR_TOKEN}/1-comida.jpg`, resume: () => '', retry: () => '', fallback: () => '' } : prompts.segment(run, ctx)) },
    },
    jeviExtra,
  );
  // el claude falso lista --model: el daemon anuncia model y, con toolset.fs_read (0.39), reclama.
  const report = await conform(h, [...MIN, V0_FEATURE.attachments], DAEMON_DIST ? { dir: DAEMON_DIST, expect: 'claims' } : undefined);
  assert.ok(report.ok, failures(report));
  assert.deepEqual(report.cases.filter((c) => c.skipped).map((c) => c.name), []);
});

test('conformidad, perfil duckhunt: toolset_v1 sin adjuntos; con el daemon de verdad, reclama y cierra un run', async () => {
  const features = [V0_FEATURE.toolsetV1];
  const h = harness(
    { minFeatures: features, policy: { ...policy, segment: (run) => ({ profile: 'read', isolation: 'worktree', toolset: toolset(['ask_user', 'get_answer'], true), timeoutMs: 60_000, host: { attempt: run.segment! } }) } },
    { base: fromRequest },
  );
  const report = await conform(h, features, DAEMON_DIST ? { dir: DAEMON_DIST, expect: 'claims' } : undefined, { deniedTool: undefined });
  assert.ok(report.ok, failures(report));
  assert.deepEqual(
    report.cases.filter((c) => c.skipped).map((c) => c.name),
    ['mcp: una tool fuera del scope del run se deniega', 'adjuntos: solo la máquina del run baja el suyo'],
  );
});

test('conformidad, perfil que el daemon no cumple: con el daemon de verdad, no reclama', { skip: !DAEMON_DIST && 'sin RH_DAEMON_DIST' }, async () => {
  const features = [...MIN, V0_FEATURE.resourcesBrowser];
  const h = harness({ minFeatures: features }, { base: fromRequest });
  const report = await conform(h, features, { dir: DAEMON_DIST!, expect: 'idle', waitMs: 12_000 });
  assert.ok(report.ok, failures(report));
});

test('conformidad: una app sin las tools de preguntas del kit pasa el caso mcp con questionTools false; sin él, falla en ask_user', async () => {
  const h = harness({}, { base: fromRequest, kitTools: false });
  const without = await conform(h, MIN, undefined, { questionTools: false });
  assert.ok(without.ok, failures(without));
  const strict = await conform(h, MIN);
  const failed = strict.cases.filter((c) => !c.ok);
  assert.deepEqual(failed.map((c) => c.name), ['mcp: token per-run, uno sin run, uno ajeno y uno de otra audiencia']);
  assert.match(failed[0]!.error ?? '', /ask_user/);
});

test('conformidad: el claude falso lista en --help los flags que el daemon pide para anunciar model y effort', async () => {
  // un daemon de mentira que imprime lo que ve y sale: el caso falla con su salida.
  const dir = mkdtempSync(join(tmpdir(), 'rh-fake-daemon-'));
  try {
    mkdirSync(join(dir, 'dist'));
    writeFileSync(join(dir, 'dist', 'index.js'), "process.stdout.write(require('node:child_process').execFileSync('claude', ['--help']).toString());\n");
    const h = harness({}, { base: fromRequest });
    const report = await conform(h, MIN, { dir, expect: 'claims', waitMs: 5_000 });
    const daemon = report.cases.find((c) => c.name.startsWith('daemon de verdad'));
    assert.match(daemon?.error ?? '', /el daemon salió \(0\)/);
    FAKE_CLAUDE_HELP_FLAGS.forEach((flag) => assert.match(daemon?.error ?? '', new RegExp(`(?<![\\w-])${flag}(?![\\w-])`), flag));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('conformidad: una política que deja reclamar a una máquina sin confirmar no pasa', async () => {
  const h = harness({ policy: { ...policy, machine: () => MACHINE_STATE.ok } }, { base: fromRequest });
  const report = await conform(h, MIN);
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.cases.filter((c) => !c.ok).map((c) => c.name),
    ['pending: una máquina sin confirmar no reclama (paused)', 'consent repetido: un cliente ya vinculado vuelve a pending y su cadena vieja cae'],
  );
});
