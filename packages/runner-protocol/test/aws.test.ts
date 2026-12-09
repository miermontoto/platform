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

const LIST: readonly string[] = AGENT_AWS_READ_DENIED_COMMANDS;
const SERVICES: readonly string[] = AGENT_AWS_READ_SERVICES;
const ALLOWED = [...AGENT_AWS_READ_SERVICES.flatMap((s) => AGENT_AWS_READ_VERBS.map((v) => `${s} ${v}`)), ...AGENT_AWS_READ_COMMANDS].map(awsBash);
const DENIED = AGENT_AWS_READ_DENIED_COMMANDS.map(awsBash);
const readable = (command: string): boolean => covered(ALLOWED, command) && !covered(DENIED, command);

// cada entrada de P2 con una llamada que tiene que negar (también lo que arrastra su prefijo).
const P2_LEAKS: readonly (readonly [entry: string, command: string])[] = [
  ['lambda get-function', 'aws lambda get-function --function-name f'],
  ['lambda get-function', 'aws lambda get-function-configuration --function-name f --qualifier 3'],
  ['ecs describe-task-definition', 'aws ecs describe-task-definition --task-definition app:3'],
  ['batch describe-job-definitions', 'aws batch describe-job-definitions --status ACTIVE'],
  ['codebuild batch-get-projects', 'aws codebuild batch-get-projects --names p'],
  ['elasticbeanstalk describe-configuration-settings', 'aws elasticbeanstalk describe-configuration-settings --application-name a --environment-name e'],
  ['cloudformation get-template', 'aws cloudformation get-template --stack-name s --template-stage Processed'],
  ['cloudformation get-template', 'aws cloudformation get-template-summary --stack-name s'],
  ['lambda list-functions', 'aws lambda list-functions --function-version ALL'],
  ['lambda list-versions-by-function', 'aws lambda list-versions-by-function --function-name f'],
  ['ecs describe-tasks', 'aws ecs describe-tasks --cluster c --tasks t'],
  ['batch describe-jobs', 'aws batch describe-jobs --jobs j'],
  ['codebuild batch-get-build', 'aws codebuild batch-get-builds --ids p:1'],
  ['codebuild batch-get-build', 'aws codebuild batch-get-build-batches --ids p:1'],
  ['apprunner describe-service', 'aws apprunner describe-service --service-arn arn'],
  ['amplify get-branch', 'aws amplify get-branch --app-id a --branch-name main'],
  ['amplify list-branches', 'aws amplify list-branches --app-id a'],
  ['amplify get-app', 'aws amplify get-app --app-id a'],
  ['amplify list-apps', 'aws amplify list-apps'],
  ['sagemaker describe-training-job', 'aws sagemaker describe-training-job --training-job-name t'],
  ['ec2 describe-instance-attribute', 'aws ec2 describe-instance-attribute --instance-id i-1 --attribute userData'],
  ['ec2 describe-launch-template-versions', 'aws ec2 describe-launch-template-versions --launch-template-id lt-1'],
  ['autoscaling describe-launch-configurations', 'aws autoscaling describe-launch-configurations'],
  ['ec2 get-launch-template-data', 'aws ec2 get-launch-template-data --instance-id i-1'],
  ['ec2 get-console-output', 'aws ec2 get-console-output --instance-id i-1 --latest'],
  ['ec2 get-console-screenshot', 'aws ec2 get-console-screenshot --instance-id i-1'],
  ['glue get-job', 'aws glue get-job --job-name j'],
  ['glue get-job', 'aws glue get-jobs'],
  ['glue get-job', 'aws glue get-job-run --job-name j --run-id r'],
  ['ssm get-command-invocation', 'aws ssm get-command-invocation --command-id c --instance-id i-1'],
  ['ssm list-command-invocations', 'aws ssm list-command-invocations --command-id c --details'],
  ['stepfunctions describe-execution', 'aws stepfunctions describe-execution --execution-arn arn'],
  ['stepfunctions get-execution-history', 'aws stepfunctions get-execution-history --execution-arn arn'],
  ['scheduler get-schedule', 'aws scheduler get-schedule --name s'],
  ['glue batch-get-jobs', 'aws glue batch-get-jobs --job-names j'],
  ['glue get-trigger', 'aws glue get-trigger --name t'],
  ['glue get-trigger', 'aws glue get-triggers'],
  ['glue batch-get-triggers', 'aws glue batch-get-triggers --trigger-names t'],
  ['ssm list-commands', 'aws ssm list-commands --command-id c'],
  ['ssm get-automation-execution', 'aws ssm get-automation-execution --automation-execution-id a'],
  ['ssm describe-automation-executions', 'aws ssm describe-automation-executions'],
  ['ssm get-maintenance-window-task', 'aws ssm get-maintenance-window-task --window-id w --window-task-id t'],
  ['ssm get-maintenance-window-execution-task', 'aws ssm get-maintenance-window-execution-task --window-execution-id w --task-id t'],
  ['ssm describe-maintenance-window-tasks', 'aws ssm describe-maintenance-window-tasks --window-id w'],
  ['ssm describe-maintenance-window-execution-task-invocations', 'aws ssm describe-maintenance-window-execution-task-invocations --window-execution-id w --task-id t'],
  ['ssm describe-automation-step-executions', 'aws ssm describe-automation-step-executions --automation-execution-id a'],
  ['glue get-workflow', 'aws glue get-workflow --name w --include-graph'],
  ['glue get-workflow', 'aws glue get-workflow-run --name w --run-id r'],
  ['glue get-workflow', 'aws glue get-workflow-run-properties --name w --run-id r'],
  ['glue get-workflow', 'aws glue get-workflow-runs --name w'],
  ['glue batch-get-workflows', 'aws glue batch-get-workflows --names w'],
  ['ec2 describe-spot-instance-requests', 'aws ec2 describe-spot-instance-requests'],
  ['ec2 describe-spot-fleet-requests', 'aws ec2 describe-spot-fleet-requests'],
  ['events list-targets-by-rule', 'aws events list-targets-by-rule --rule r'],
  ['pipes describe-pipe', 'aws pipes describe-pipe --name p'],
  ['stepfunctions get-activity-task', 'aws stepfunctions get-activity-task --activity-arn arn'],
  ['lambda get-layer-version', 'aws lambda get-layer-version --layer-name l --version-number 1'],
  ['lambda get-layer-version', 'aws lambda get-layer-version-by-arn --arn arn'],
  ['ecr get-download-url-for-layer', 'aws ecr get-download-url-for-layer --repository-name r --layer-digest sha256:x'],
  ['apigateway get-stage', 'aws apigateway get-stage --rest-api-id a --stage-name prod'],
  ['apigateway get-stage', 'aws apigateway get-stages --rest-api-id a'],
  ['apigatewayv2 get-stage', 'aws apigatewayv2 get-stage --api-id a --stage-name prod'],
  ['sns list-subscriptions', 'aws sns list-subscriptions'],
  ['sns list-subscriptions', 'aws sns list-subscriptions-by-topic --topic-arn arn'],
  ['sns get-subscription-attributes', 'aws sns get-subscription-attributes --subscription-arn arn'],
  ['sts get-session-token', 'aws sts get-session-token --duration-seconds 900'],
  ['sts get-federation-token', 'aws sts get-federation-token --name x'],
  ['codeartifact get-authorization-token', 'aws codeartifact get-authorization-token --domain d'],
  ['sts get-web-identity-token', 'aws sts get-web-identity-token --audience a --signing-algorithm ES384'],
  ['ecr-public get-login-password', 'aws ecr-public get-login-password --region us-east-1'],
  ['ecr-public get-authorization-token', 'aws ecr-public get-authorization-token'],
  ['sso get-role-credentials', 'aws sso get-role-credentials --role-name r --account-id 1 --access-token t'],
  ['cognito-identity get-credentials-for-identity', 'aws cognito-identity get-credentials-for-identity --identity-id i'],
  ['cognito-identity get-open-id-token', 'aws cognito-identity get-open-id-token --identity-id i'],
  ['redshift-serverless get-credentials', 'aws redshift-serverless get-credentials --workgroup-name w'],
  ['lightsail get-instance-access-details', 'aws lightsail get-instance-access-details --instance-name i'],
];

test('cada entrada de P2 está en la lista y su patrón niega su llamada', () => {
  P2_LEAKS.forEach(([entry, command]) => {
    assert.ok(LIST.includes(entry), entry);
    assert.ok(ruleRe(awsBash(entry)).test(command), `${entry} → ${command}`);
    assert.equal(readable(command), false, command);
  });
});

test('toda entrada lleva un verbo de lectura, y si su servicio está enumerado el deny le gana al allow', () => {
  LIST.forEach((entry) => {
    const [service, operation] = entry.split(' ');
    assert.ok(AGENT_AWS_READ_VERBS.some((verb) => operation!.startsWith(verb)), `${entry}: un allow por verbo la dejaría pasar`);
    if (SERVICES.includes(service!)) assert.ok(covered(ALLOWED, `aws ${entry}`), `${entry}: la cubre el allow`);
  });
});

test('se casa por prefijo de la operación: ssm get-parameter cubre get-parameters, -by-path e -history', () => {
  [
    'aws ssm get-parameter --name x --with-decryption',
    'aws ssm get-parameters --names a b',
    'aws ssm get-parameters-by-path --path /app --recursive',
    'aws ssm get-parameter-history --name x',
  ].forEach((command) => {
    assert.ok(covered(ALLOWED, command), `${command}: lo dejaría el allow`);
    assert.equal(readable(command), false, command);
  });
  assert.ok(readable('aws ssm describe-parameters'), 'sin valores: se lee');
});

test('los vecinos sin secretos se siguen leyendo', () => {
  [
    'aws lambda list-aliases --function-name f',
    'aws lambda get-policy --function-name f',
    'aws ecs list-task-definitions',
    'aws ecs describe-task-sets --cluster c --service s',
    'aws ecs describe-clusters --clusters c',
    'aws batch describe-job-queues',
    'aws codebuild list-builds',
    'aws codebuild batch-get-report-groups --report-group-arns arn',
    'aws ec2 describe-instance-status --instance-ids i-1',
    'aws glue get-tables --database-name d',
    'aws ssm describe-instance-information',
    'aws stepfunctions list-executions --state-machine-arn arn',
    'aws scheduler list-schedules',
    'aws apprunner list-services',
    'aws ec2 describe-instances',
    'aws ec2 describe-launch-templates',
    'aws autoscaling describe-auto-scaling-groups',
    'aws elasticbeanstalk describe-environments',
    'aws elasticbeanstalk describe-configuration-options --application-name a',
    'aws cloudformation describe-stack-resources --stack-name s',
    'aws cloudformation list-stacks',
    'aws sts get-caller-identity',
    'aws glue get-databases',
    'aws ssm describe-maintenance-windows',
    'aws ssm describe-maintenance-window-executions --window-id w',
    'aws glue list-workflows',
    'aws ec2 describe-spot-price-history',
    'aws events list-rules',
    'aws pipes list-pipes',
    'aws lambda list-layers',
    'aws ecr describe-images --repository-name r',
    'aws apigateway get-rest-apis',
    'aws sns list-topics',
  ].forEach((command) => assert.ok(readable(command), command));
});
