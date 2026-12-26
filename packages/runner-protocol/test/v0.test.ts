// la extensión 0.39 de v0 (P2): features nuevas y su traducción, la ruta opcional de adjuntos, la forma de un adjunto,
// la puerta del anuncio y lo que se guarda de `backend.info`.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  RUN_ATTACHMENT_MAX_BYTES,
  RUN_ATTACHMENT_NAME_MAX_CHARS,
  RUN_ATTACHMENTS_MAX,
  RUN_EFFORT,
  RUNNER_CAPABILITY,
  V0_ATTACHMENTS_DIR_TOKEN,
  V0_ENDPOINT,
  V0_FEATURE,
  V0_NAME_OF_CAPABILITY,
  V0_OPTIONAL_ENDPOINT,
  isV0Attachment,
  isV0Attachments,
  v0AttachmentFileName,
  v0AttachmentPath,
  v0BackendAnnounceOf,
  v0BackendInfoOf,
  v0FeatureOfBackend,
  v0UnannouncedFields,
  type RunV0,
  type V0Attachment,
} from '../src/index.js';

const PHOTO: V0Attachment = { n: 1, name: 'meal.jpg', size: 1024, sha256: 'a'.repeat(64), mimeType: 'image/jpeg' };

test('las features de 0.39 y su traducción desde las capabilities legacy (backend_info no tiene)', () => {
  assert.deepEqual([V0_FEATURE.effort, V0_FEATURE.attachments, V0_FEATURE.toolsetFsRead, V0_FEATURE.backendInfo], ['effort', 'attachments', 'toolset.fs_read', 'backend_info']);
  assert.equal(V0_NAME_OF_CAPABILITY[RUNNER_CAPABILITY.effort], V0_FEATURE.effort);
  assert.equal(V0_NAME_OF_CAPABILITY[RUNNER_CAPABILITY.attachments], V0_FEATURE.attachments);
  assert.equal(V0_NAME_OF_CAPABILITY[RUNNER_CAPABILITY.toolsetFsRead], V0_FEATURE.toolsetFsRead);
  assert.ok(!Object.values(V0_NAME_OF_CAPABILITY).includes(V0_FEATURE.backendInfo));
});

test('la ruta de adjuntos es opcional: fuera de V0_ENDPOINT, que el daemon exige entera', () => {
  assert.ok(!(Object.values(V0_ENDPOINT) as string[]).includes(V0_OPTIONAL_ENDPOINT.attachment));
  assert.ok(!('attachment' in V0_ENDPOINT));
  assert.equal(v0AttachmentPath(V0_OPTIONAL_ENDPOINT.attachment, 'r_1', 3), '/api/runner/v0/runs/r_1/attachments/3');
  assert.equal(v0AttachmentFileName(PHOTO), '1-meal.jpg');
  assert.equal(V0_ATTACHMENTS_DIR_TOKEN, '<<agent-runner:attachments-dir>>');
});

test('un adjunto: ordinal 1..20, nombre de un tramo, tamaño hasta el tope, sha256 en minúsculas, mimeType opcional', () => {
  assert.ok(isV0Attachment(PHOTO));
  const { mimeType: _, ...bare } = PHOTO;
  assert.ok(isV0Attachment(bare));
  assert.ok(isV0Attachment({ ...PHOTO, n: RUN_ATTACHMENTS_MAX, size: RUN_ATTACHMENT_MAX_BYTES }));
  const bad: [string, unknown][] = [
    ['n = 0', { ...PHOTO, n: 0 }],
    ['n > 20', { ...PHOTO, n: RUN_ATTACHMENTS_MAX + 1 }],
    ['n no entero', { ...PHOTO, n: 1.5 }],
    ['n como texto', { ...PHOTO, n: '1' }],
    ['ruta en el nombre', { ...PHOTO, name: '../etc/passwd' }],
    ['separador', { ...PHOTO, name: 'a/b.jpg' }],
    ['oculto', { ...PHOTO, name: '.bashrc' }],
    ['nombre largo', { ...PHOTO, name: 'a'.repeat(RUN_ATTACHMENT_NAME_MAX_CHARS + 1) }],
    ['más del tope', { ...PHOTO, size: RUN_ATTACHMENT_MAX_BYTES + 1 }],
    ['tamaño negativo', { ...PHOTO, size: -1 }],
    ['sha256 en mayúsculas', { ...PHOTO, sha256: 'A'.repeat(64) }],
    ['sha256 corto', { ...PHOTO, sha256: 'a'.repeat(63) }],
    ['mimeType con parámetros', { ...PHOTO, mimeType: 'text/plain; charset=utf-8' }],
    ['mimeType sin subtipo', { ...PHOTO, mimeType: 'image' }],
    ['no es un objeto', [PHOTO]],
  ];
  bad.forEach(([why, v]) => assert.equal(isV0Attachment(v), false, why));
});

test('el bloque: de 1 a 20 adjuntos sin ordinales repetidos', () => {
  assert.ok(isV0Attachments({ files: [PHOTO, { ...PHOTO, n: 2 }] }));
  assert.equal(isV0Attachments({ files: [] }), false, 'sin adjuntos, sin bloque');
  assert.equal(isV0Attachments({ files: [PHOTO, PHOTO] }), false);
  assert.equal(isV0Attachments({ files: [PHOTO, { ...PHOTO, n: 2, name: 'x y' }] }), false);
  const many = Array.from({ length: RUN_ATTACHMENTS_MAX + 1 }, (_, i) => ({ ...PHOTO, n: i + 1 }));
  assert.equal(isV0Attachments({ files: many }), false);
  assert.equal(isV0Attachments(null), false);
});

test('la puerta del anuncio: effort y attachments solo a quien anunció su feature', () => {
  const run = { effort: RUN_EFFORT.high, attachments: { files: [PHOTO] } } as unknown as RunV0;
  assert.deepEqual(v0UnannouncedFields(run, []), ['effort', 'attachments']);
  assert.deepEqual(v0UnannouncedFields(run, [V0_FEATURE.effort]), ['attachments']);
  assert.deepEqual(v0UnannouncedFields(run, [V0_FEATURE.effort, V0_FEATURE.attachments]), []);
  assert.deepEqual(v0UnannouncedFields({} as RunV0, []), []);
});

test('backend.info: solo sus dos claves con un valor corto; el resto de `claude auth status` nunca se guarda', () => {
  assert.deepEqual(v0BackendInfoOf({ auth_method: 'claude.ai', api_provider: 'firstParty' }), { auth_method: 'claude.ai', api_provider: 'firstParty' });
  assert.deepEqual(v0BackendInfoOf({ auth_method: 'api_key', email: 'x@y.test', orgName: 'acme' }), { auth_method: 'api_key' });
  assert.deepEqual(v0BackendInfoOf({ auth_method: 'a b', api_provider: 'x'.repeat(65) }), null);
  assert.deepEqual(v0BackendInfoOf({ auth_method: 1 }), null);
  assert.equal(v0BackendInfoOf('claude.ai'), null);
});

test('varios backends (0.46): las features de cada uno con su id, ida y vuelta; las de otro no son suyas y lo que no tiene nombre no viaja', () => {
  const codex = v0BackendAnnounceOf({
    id: 'codex',
    version: '0.177.4',
    capabilities: [RUNNER_CAPABILITY.prompt, RUNNER_CAPABILITY.model, RUNNER_CAPABILITY.readShell, RUNNER_CAPABILITY.autonomy],
    attestations: [{ id: 'closed_policy', by: 'conformance' }],
    models: ['gpt-x'],
  });
  assert.deepEqual(codex, {
    id: 'codex',
    version: '0.177.4',
    features: ['model', 'backend.codex.read_shell'],
    attestations: [{ id: 'closed_policy', by: 'conformance' }],
    models: ['gpt-x'],
  });
  assert.deepEqual(codex.features.map((f) => v0FeatureOfBackend('codex', f)), [V0_FEATURE.model, V0_FEATURE.readShell]);
  assert.equal(v0FeatureOfBackend('codex', V0_FEATURE.readShell), null, 'la de claude no cuenta para codex');
  assert.deepEqual(v0BackendAnnounceOf({ id: 'claude_code', version: null, capabilities: [RUNNER_CAPABILITY.readShell], attestations: [] }), {
    id: 'claude_code',
    features: [V0_FEATURE.readShell],
    attestations: [],
  });
});
