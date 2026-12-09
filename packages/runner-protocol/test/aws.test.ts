// la aws en lectura (aws.ts): el server y el daemon montan cada entrada como `Bash(aws <servicio> <operación>*)`, con
// el `*` pegado, y el cli casa ese patrón por prefijo de la cadena (deny gana a allow). aquí se reproduce esa forma para
// comprobar qué deja leer y qué niega cada entrada, también lo que su prefijo arrastra.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AGENT_AWS_READ_COMMANDS, AGENT_AWS_READ_DENIED_COMMANDS, AGENT_AWS_READ_SERVICES, AGENT_AWS_READ_VERBS } from '../src/index.js';

const BASH_RULE_RE = /^Bash\((.*)\)$/;
const GLOB = '*';
const awsBash = (command: string): string => `Bash(aws ${command}${GLOB})`;
const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// el patrón del cli como regex: literal salvo el comodín, que alarga cualquier cosa.
const ruleRe = (rule: string): RegExp => new RegExp(`^${BASH_RULE_RE.exec(rule)![1]!.split(GLOB).map(escape).join('.*')}$`);
const covered = (rules: readonly string[], command: string): boolean => rules.some((rule) => ruleRe(rule).test(command));

const ALLOWED = [...AGENT_AWS_READ_SERVICES.flatMap((s) => AGENT_AWS_READ_VERBS.map((v) => `${s} ${v}`)), ...AGENT_AWS_READ_COMMANDS].map(awsBash);
const DENIED = AGENT_AWS_READ_DENIED_COMMANDS.map(awsBash);
const readable = (command: string): boolean => covered(ALLOWED, command) && !covered(DENIED, command);

// P2: lecturas con forma de estado que devuelven secretos de su config.
const P2_DENIED = [
  'lambda get-function',
  'ecs describe-task-definition',
  'batch describe-job-definitions',
  'codebuild batch-get-projects',
  'elasticbeanstalk describe-configuration-settings',
  'cloudformation get-template',
];

test('las de P2 están en la lista, y toda entrada niega algo que el allow dejaría leer', () => {
  P2_DENIED.forEach((entry) => assert.ok((AGENT_AWS_READ_DENIED_COMMANDS as readonly string[]).includes(entry), entry));
  AGENT_AWS_READ_DENIED_COMMANDS.forEach((entry) => assert.ok(covered(ALLOWED, `aws ${entry}`), `${entry}: sin allow que la cubra, el deny no hace nada`));
});

test('niega cada fuga con sus argumentos y lo que arrastra su prefijo', () => {
  [
    'aws lambda get-function --function-name f',
    'aws lambda get-function-configuration --function-name f --qualifier 3',
    'aws lambda get-function-url-config --function-name f',
    'aws ecs describe-task-definition --task-definition app:3',
    'aws batch describe-job-definitions --status ACTIVE',
    'aws codebuild batch-get-projects --names p',
    'aws elasticbeanstalk describe-configuration-settings --application-name a --environment-name e',
    'aws cloudformation get-template --stack-name s --template-stage Processed',
    'aws cloudformation get-template-summary --stack-name s',
  ].forEach((command) => {
    assert.ok(covered(ALLOWED, command), `${command}: lo dejaría el allow`);
    assert.equal(readable(command), false, command);
  });
});

test('los vecinos sin secretos se siguen leyendo', () => {
  [
    'aws lambda list-aliases --function-name f',
    'aws lambda get-policy --function-name f',
    'aws ecs list-task-definitions',
    'aws ecs describe-clusters --clusters c',
    'aws batch describe-job-queues',
    'aws codebuild list-projects',
    'aws elasticbeanstalk describe-environments',
    'aws elasticbeanstalk describe-configuration-options --application-name a',
    'aws cloudformation describe-stack-resources --stack-name s',
    'aws cloudformation list-stacks',
  ].forEach((command) => assert.ok(readable(command), command));
});
