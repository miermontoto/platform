// VCS_MERGE_DENY contra órdenes reales: lo que fusiona se niega y empujar la rama propia sigue pasando.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VCS_MERGE_DENY } from '../src/toolset.js';

const rules = VCS_MERGE_DENY.map((rule) => {
  const glob = rule.slice('Bash('.length, -1);
  return new RegExp(`^${glob.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 's');
});
const denied = (command: string): boolean => rules.some((rule) => rule.test(command));

test('lo que fusiona o empuja al tronco se niega, también con opciones delante o comillas', () => {
  const merges = [
    'gh pr merge 12 --squash', 'gh -R o/r pr merge 12', 'gh pr -R o/r merge 12', 'gh api repos/o/r/pulls/1/merge', 'gh --hostname h api x',
    'git push origin main', 'git push origin HEAD:main', 'git push origin +master', 'git push origin HEAD:refs/heads/main --force',
    'git -C /repo push origin main', 'git -c a=b push origin HEAD:master', 'git push origin "main"', "git push origin 'HEAD:main'",
    'git push --all', 'git push --branches origin', 'git --no-pager push --mirror',
  ];
  assert.deepEqual(merges.filter((command) => !denied(command)), []);
});

test('la rama propia, abrir la pr y leer siguen pasando', () => {
  const allowed = [
    'git push', 'git push -u origin fix/timeout', 'git -C /repo push origin HEAD', 'git push origin fix/main-menu', 'git push origin mainline',
    'gh pr create --title x --base main', 'gh pr view 12', 'gh -R o/r pr list', 'git merge origin/main', 'git -C /repo pull origin main',
  ];
  assert.deepEqual(allowed.filter(denied), []);
});
