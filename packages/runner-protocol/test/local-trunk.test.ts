import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isTrunkBranch } from '../src/local-trunk.js';

test('un tronco y sus versiones lo son; una rama que empieza como él, no', () => {
  assert.deepEqual(['main', 'Master', 'dev', 'staging-l12', 'dev_v3', 'production-2.1'].filter((b) => !isTrunkBranch(b)), []);
  assert.deepEqual(['dev-login', 'feat/main', 'mainline', '', null].filter(isTrunkBranch), []);
});
