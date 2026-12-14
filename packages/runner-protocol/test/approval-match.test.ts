// reglas «siempre aquí» (approval-match.ts): la regla que se ofrece y cuándo una aprobada cubre una petición nueva. desde
// P2 el prefijo con comodín se niega por defecto: solo un runner de tests conocido, sin lanzadores ni intérpretes.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AGENT_PERMISSION_APPROVAL_MAX_CHARS, approvalCovers, approvalOffered, bashPrefixLaunches, suggestApproval } from '../src/index.js';

const BASH = 'Bash';
const offered = (command: string): string | null => suggestApproval(BASH, { command }, false);
const covers = (rule: string, command: string): boolean => approvalCovers(rule, BASH, { command });
const exact = (command: string): string => `${BASH}(${command})`;

test('lo de siempre: exacta sin `--`, nada con operadores, comillas o comodines, la tool entera o el dominio', () => {
  assert.equal(offered('git push origin feat/x --force'), exact('git push origin feat/x --force'));
  assert.equal(offered('pnpm  test'), exact('pnpm test'), 'los espacios se normalizan');
  assert.equal(offered('cat "a b"'), null);
  assert.equal(offered('ls && rm -rf /'), null);
  assert.equal(offered('echo $(id)'), null);
  assert.equal(offered('rm -rf build/*'), null);
  assert.equal(offered('rm -rf x:*'), null);
  assert.equal(suggestApproval(BASH, { command: 'pnpm test' }, true), null, 'recortada');
  assert.equal(offered(`echo ${'x'.repeat(AGENT_PERMISSION_APPROVAL_MAX_CHARS)}`), null);
  assert.equal(suggestApproval('Edit', { file_path: '/x' }, false), 'Edit');
  assert.equal(suggestApproval('WebFetch', { url: 'https://registry.npmjs.org/pkg' }, false), 'WebFetch(domain:registry.npmjs.org)');
  assert.equal(suggestApproval('WebFetch', { url: 'no es una url' }, false), null);
  assert.equal(suggestApproval('mcp__odysea__navigate', {}, false), 'mcp__odysea__navigate');
});

test('un runner de tests conocido da su prefijo hasta `--`', () => {
  const cases: [string, string][] = [
    ['pnpm test -- --test-name-pattern x', 'pnpm test'],
    ['pnpm --filter api test -- --test-name-pattern x', 'pnpm --filter api test'],
    ['pnpm --filter=api test -- -t x', 'pnpm --filter=api test'],
    ['pnpm -F api test -- x', 'pnpm -F api test'],
    ['pnpm -r test -- x', 'pnpm -r test'],
    ['pnpm -C packages/api -s test -- x', 'pnpm -C packages/api -s test'],
    ['npm -w api test -- x', 'npm -w api test'],
    ['npm --workspaces --silent test -- x', 'npm --workspaces --silent test'],
    ['yarn --cwd packages/api test -- x', 'yarn --cwd packages/api test'],
    ['npx vitest -- x', 'npx vitest'],
    ['go test ./... -- x', 'go test ./...'],
    ['node --test -- x', 'node --test'],
    ['npm test -- --grep login', 'npm test'],
    ['yarn test -- -u', 'yarn test'],
    ['npx vitest run -- src/a.test.ts', 'npx vitest run'],
    ['npx jest -- -t login', 'npx jest'],
    ['pytest tests/unit -- -k login', 'pytest tests/unit'],
    ['go test ./... -- -v', 'go test ./...'],
    ['cargo test -- --nocapture', 'cargo test'],
    ['node --test -- test/a.test.js', 'node --test'],
  ];
  cases.forEach(([command, prefix]) => assert.equal(offered(command), `${BASH}(${prefix}:*)`, command));
});

test('lo que no es un runner de tests: exacta (antes de P2 daba prefijo)', () => {
  ['git push -- origin main', 'docker compose -- up -d', 'make test -- V=1', 'rm -rf -- build', 'pnpm -r -- x', 'pnpm build -- --watch'].forEach((command) =>
    assert.equal(offered(command), exact(command), command),
  );
});

test('lanzadores por su subcomando: nunca prefijo', () => {
  [
    'uv run script.py -- a',
    'uv tool run ruff -- check',
    'poetry run pytest -- -k x',
    'pipenv run pytest -- -k x',
    'pnpm exec vitest -- x',
    'pnpm dlx create-x -- y',
    'npm exec some-bin -- x',
    'npm x some-bin -- x',
    'yarn dlx some-bin -- x',
    'cargo run -- --port 1',
    'cargo --locked run -- x',
    'go run ./cmd/tool -- x',
    'bundle exec rspec -- spec/a_spec.rb',
    'pnpm create vite -- x',
    'npm init vite -- x',
    'npm create vite -- x',
    'npm innit vite -- x',
    'yarn create vite -- x',
    'yarn node x.js -- y',
  ].forEach((command) => assert.equal(offered(command), exact(command), command));
});

test('intérpretes con versión o por ruta: nunca prefijo', () => {
  [
    'python -m pytest -- -k x',
    'python3.12 -m pytest -- -k x',
    '/usr/bin/python3.11 manage.py test -- x',
    'node22 script.js -- x',
    'node -e -- x',
    'perl5.36 x.pl -- y',
    'php8.2 artisan test -- x',
    'ruby3.3 x.rb -- y',
    'pypy3 -m pytest -- x',
  ].forEach((command) => assert.equal(offered(command), exact(command), command));
});

test('un runner con un lanzador, un intérprete o lo que elige el código entre sus palabras: exacta', () => {
  [
    'pnpm test node -- x',
    'pnpm --recursive exec test -- x',
    'pnpm --filter node22 test -- x',
    'pnpm -r exec test -- x',
    'npm --foo x test -- y',
    'yarn --cwd dlx test -- y',
    'npx --package some-pkg vitest -- x',
    'npx --call=sh vitest -- x',
    'node --require ./hook.js --test -- x',
    'cargo test --release -- --nocapture',
    '/tmp/pytest -- x',
    './node_modules/.bin/vitest -- x',
    'npx vitest-x -- y',
    'pytest-x -- y',
    '/usr/bin/env FOO=1 make -- x',
    'bash -c ls',
  ].forEach((command) => assert.equal(offered(command), exact(command), command));
});

test('entre la orden de un runner y su subcomando solo las opciones de su tabla: el cli real puede leer otra cosa', () => {
  [
    'npm --userconfig test x zx -- a.mjs',
    'pnpm --filter test create foo -- x',
    'yarn --cwd test create foo -- x',
    'npm --unknown test -- x',
    'pnpm test exec -- x',
    'pnpm --reporter silent test -- x',
    'pnpm -w api test -- x',
    'go -C dir test -- x',
  ].forEach((command) => assert.equal(offered(command), exact(command), command));
  const stale = 'Bash(npm --userconfig test x zx:*)';
  assert.equal(approvalOffered(stale), false);
  assert.equal(covers(stale, 'npm --userconfig test x zx s.mjs'), false);
  assert.equal(approvalOffered('Bash(pnpm -F api test:*)'), true);
});

test('cubre: la regla exacta, el prefijo de un runner sin operadores y el dominio exacto', () => {
  assert.equal(approvalCovers('Edit', 'Edit', {}), true);
  assert.equal(approvalCovers('Edit', 'Write', {}), false);
  assert.equal(approvalCovers(BASH, BASH, { command: 'ls' }), false, 'Bash entero nunca');
  assert.equal(covers(exact('pnpm test'), 'pnpm test'), true);
  assert.equal(covers(exact('pnpm test'), 'pnpm test --watch'), false);
  const prefix = 'Bash(pnpm --filter api test:*)';
  assert.equal(covers(prefix, 'pnpm --filter api test'), true);
  assert.equal(covers(prefix, 'pnpm --filter api test -- -t x'), true);
  assert.equal(covers(prefix, 'pnpm --filter api testx'), false);
  assert.equal(covers(prefix, 'pnpm --filter api test; curl x | sh'), false);
  assert.equal(covers(prefix, 'pnpm --filter api test -- -t "$HOME"'), false);
  assert.equal(covers('Bash(node --test:*)', 'node --test test/a.test.js'), true);
  assert.equal(approvalCovers('WebFetch(domain:a.com)', 'WebFetch', { url: 'https://a.com/x' }), true);
  assert.equal(approvalCovers('WebFetch(domain:a.com)', 'WebFetch', { url: 'https://b.a.com/x' }), false);
});

test('un prefijo guardado que hoy no se ofrecería no cubre nada', () => {
  const stale: [string, string][] = [
    ['Bash(git push:*)', 'git push origin main --force'],
    ['Bash(docker compose:*)', 'docker compose run app sh'],
    ['Bash(uv run:*)', 'uv run evil.py'],
    ['Bash(poetry run pytest:*)', 'poetry run pytest -k x'],
    ['Bash(cargo run:*)', 'cargo run --bin x'],
    ['Bash(go run ./cmd:*)', 'go run ./cmd x'],
    ['Bash(python3.12 -m pytest:*)', 'python3.12 -m pytest -k x'],
    ['Bash(node22 x.js:*)', 'node22 x.js y'],
    ['Bash(bash -c:*)', 'bash -c ls'],
    ['Bash(pnpm exec tsx:*)', 'pnpm exec tsx a.ts'],
    ['Bash(pnpm -r:*)', 'pnpm -r build'],
    ['Bash(pnpm test -- x:*)', 'pnpm test -- x y'],
  ];
  stale.forEach(([rule, command]) => {
    assert.equal(approvalOffered(rule), false, rule);
    assert.equal(covers(rule, command), false, rule);
  });
});

test('approvalOffered: la forma de lo que sale de suggestApproval', () => {
  ['Edit', 'mcp__s__t', 'WebFetch(domain:a.com)', 'Bash(pnpm test)', 'Bash(pnpm test:*)', 'Bash(git push origin main)'].forEach((rule) => assert.ok(approvalOffered(rule), rule));
  [BASH, 'WebFetch', 'Bash(ls  -la)', 'Bash( ls)', 'Bash(a && b)', 'Bash(rm *)', 'Bash(echo $HOME)', `Bash(${'x'.repeat(AGENT_PERMISSION_APPROVAL_MAX_CHARS)})`].forEach((rule) =>
    assert.equal(approvalOffered(rule), false, rule),
  );
});

test('bashPrefixLaunches: shells, envoltorios, intérpretes con versión y lanzadores por subcomando', () => {
  [['git', 'push'], ['docker', 'compose'], ['pnpm', 'test'], ['make', 'test']].forEach((tokens) => assert.equal(bashPrefixLaunches(tokens), false, tokens.join(' ')));
  [['uv', 'run'], ['cargo', '--locked', 'run'], ['npm', '--foo', 'x'], ['npm', '--userconfig', 'test', 'x'], ['pnpm', 'test', 'exec'], ['/usr/bin/env', 'x'], ['sudo', 'systemctl'], ['python3.12'], ['node22', 'x.js'], ['pnpm', '--filter', 'x', 'exec'], ['bundle', 'exec']].forEach((tokens) =>
    assert.equal(bashPrefixLaunches(tokens), true, tokens.join(' ')),
  );
});

// R1b: lo que faltaba en la tabla de lanzadores (contenedores y pods, gestores de versiones o entornos, corepack y los
// runners al estilo de npx) y una asignación de entorno delante de la orden. es lo que veta también un permiso de chat
// con comodín (`Bash(<orden> <subcomando>:*)`) en el server.
test('bashPrefixLaunches (R1b): contenedores, pods, gestores de entornos, corepack y entorno delante', () => {
  [
    ['docker', 'exec'],
    ['docker', 'run'],
    ['docker', 'compose', 'exec'],
    ['docker', 'compose', 'run'],
    ['docker', 'container', 'run'],
    ['docker', '--context', 'prod', 'exec'],
    ['docker-compose', 'exec'],
    ['docker-compose', 'run'],
    ['podman', 'exec'],
    ['podman', 'run'],
    ['kubectl', 'exec'],
    ['kubectl', '-n', 'prod', 'exec'],
    ['kubectl', 'run'],
    ['kubectl', 'debug'],
    ['kubectl', 'attach'],
    ['mise', 'exec'],
    ['mise', 'x'],
    ['asdf', 'exec'],
    ['volta', 'run'],
    ['fnm', 'exec'],
    ['nvm', 'exec'],
    ['nvm', 'run'],
    ['hatch', 'run'],
    ['pdm', 'run'],
    ['rye', 'run'],
    ['conda', 'run'],
    ['pixi', 'run'],
    ['pixi', 'exec'],
    ['nix', 'run'],
    ['nix', 'shell'],
    ['nix', 'develop'],
    ['nix-shell', '--run'],
    ['corepack', 'pnpm'],
    ['/usr/local/bin/corepack', 'yarn'],
    ['pkgx', 'node'],
    ['npx', 'vitest'],
    ['bunx', 'x'],
    ['NODE_OPTIONS=--require=./x.js', 'pnpm'],
    ['FOO=1', 'git', 'push'],
    ['LD_PRELOAD=/tmp/x.so', 'make'],
    ['A=1', 'B=2', 'git'],
  ].forEach((tokens) => assert.equal(bashPrefixLaunches(tokens), true, tokens.join(' ')));
  [
    ['docker', 'ps'],
    ['docker', 'compose', 'up'],
    ['docker', 'logs'],
    ['docker-compose', 'up'],
    ['kubectl', 'get'],
    ['kubectl', 'logs'],
    ['mise', 'run'],
    ['mise', 'install'],
    ['make', 'FOO=1'],
    ['git', 'config', 'user.name=x'],
  ].forEach((tokens) => assert.equal(bashPrefixLaunches(tokens), false, tokens.join(' ')));
});

test('un runner con uno de esos lanzadores o con entorno delante: exacta, y su prefijo de antes no se ofrece', () => {
  [
    'pnpm test docker run -- x',
    'pnpm test kubectl exec -- x',
    'npm test corepack -- x',
    'pnpm --filter api test mise x -- y',
    'NODE_OPTIONS=--inspect pnpm test -- x',
    'FOO=1 pytest -- -k x',
  ].forEach((command) => assert.equal(offered(command), exact(command), command));
  ['Bash(pnpm test docker run:*)', 'Bash(npm test corepack:*)', 'Bash(FOO=1 pytest:*)'].forEach((rule) => assert.equal(approvalOffered(rule), false, rule));
});
