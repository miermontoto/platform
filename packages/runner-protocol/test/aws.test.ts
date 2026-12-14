// la aws en lectura (aws.ts, aws-read-operations.ts): el server y el daemon montan cada lectura de la tabla como
// `Bash(aws <servicio> <operación>*)` (awsReadRule), con el `*` pegado, y el cli casa ese patrón por prefijo de la cadena
// (deny gana a allow). aquí se reproduce esa forma para comprobar qué deja leer la tabla y qué niega cada entrada del
// deny, también lo que su prefijo arrastra. la tabla se contrasta con las operaciones reales de la aws cli 2.30.4
// (aws-cli-operations.json, de su índice de autocompletado awscli/data/ac.index: por servicio de la tabla, las de verbo
// de lectura y las que alargan una de la tabla).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  AGENT_AWS_READ_COMMANDS,
  AGENT_AWS_READ_DENIED_COMMANDS,
  AGENT_AWS_READ_DENIED_RULES,
  AGENT_AWS_READ_OPERATIONS,
  AGENT_AWS_READ_RULES,
  AGENT_AWS_READ_SERVICES,
  awsReadAllowed,
  awsReadRule,
  awsReadRulesWithin,
} from '../src/index.js';

const BASH_RULE_RE = /^Bash\((.*)\)$/;
const GLOB = '*';
const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// el patrón del cli como regex: literal salvo el comodín, que alarga cualquier cosa.
const ruleRe = (rule: string): RegExp => new RegExp(`^${BASH_RULE_RE.exec(rule)![1]!.split(GLOB).map(escape).join('.*')}$`);
const covered = (rules: readonly string[], command: string): boolean => rules.some((rule) => ruleRe(rule).test(command));

const LIST: readonly string[] = AGENT_AWS_READ_DENIED_COMMANDS;
const SERVICES: readonly string[] = AGENT_AWS_READ_SERVICES;
const TABLE = AGENT_AWS_READ_OPERATIONS;
const readable = (command: string): boolean => covered(AGENT_AWS_READ_RULES, command) && !covered(AGENT_AWS_READ_DENIED_RULES, command);
const denied = (service: string, operation: string): boolean => LIST.some((entry) => `${service} ${operation}`.startsWith(entry));
// los verbos de lectura de la api de aws de los que salió la tabla (hasta 0.39, el allow por prefijo).
const READ_VERBS = ['describe-', 'list-', 'get-', 'batch-get-'] as const;
const CLI = JSON.parse(readFileSync(new URL('aws-cli-operations.json', import.meta.url), 'utf8')) as { cli: string; operations: Record<string, string[]> };
// las que la tabla deja fuera sin entrada en el deny: su prefijo negaría una lectura de la tabla (aws.ts).
const TABLE_ONLY_DROPS: readonly string[] = [
  'codepipeline get-pipeline',
  'cloudformation describe-stack-set',
  'cloudformation describe-stack-resource',
  'cloudfront list-distributions',
  'ssm describe-association',
  'ssm get-patch-baseline',
  'athena get-session',
  'eks describe-addon',
  'guardduty get-findings',
];
// el tope de un argumento de execve en linux (MAX_ARG_STRLEN): el daemon une el allow con ',' en un solo argumento.
const LINUX_MAX_ARG_STRLEN = 128 * 1024;
// lo que puede ocupar la aws en lectura de ese argumento (el resto: leer, el mcp de la plataforma, las approvals).
const AWS_RULES_ARG_SHARE = 0.75;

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


// cada descarte por riesgo de R1b (entrada del deny o solo de la tabla) con una llamada que tiene que quedar fuera.
const R1B_LEAKS: readonly (readonly [entry: string, command: string])[] = [
  ['apigateway get-usage-plan-key', 'aws apigateway get-usage-plan-keys --usage-plan-id u'],
  ['cognito-idp describe-identity-provider', 'aws cognito-idp describe-identity-provider --user-pool-id p --provider-name Google'],
  ['cognito-idp get-identity-provider-by-identifier', 'aws cognito-idp get-identity-provider-by-identifier --user-pool-id p --idp-identifier i'],
  ['ec2 describe-verified-access-trust-providers', 'aws ec2 describe-verified-access-trust-providers'],
  ['events describe-connection', 'aws events describe-connection --name c'],
  ['ec2 describe-vpn-connections', 'aws ec2 describe-vpn-connections'],
  ['ec2 get-vpn-connection-device-sample-configuration', 'aws ec2 get-vpn-connection-device-sample-configuration --vpn-connection-id v --vpn-connection-device-type-id t'],
  ['ec2 describe-bundle-tasks', 'aws ec2 describe-bundle-tasks'],
  ['ec2 describe-conversion-tasks', 'aws ec2 describe-conversion-tasks'],
  ['ec2 describe-import-image-tasks', 'aws ec2 describe-import-image-tasks'],
  ['ec2 describe-import-snapshot-tasks', 'aws ec2 describe-import-snapshot-tasks'],
  ['eks describe-eks-anywhere-subscription', 'aws eks describe-eks-anywhere-subscription --id s'],
  ['eks list-eks-anywhere-subscriptions', 'aws eks list-eks-anywhere-subscriptions'],
  ['firehose describe-delivery-stream', 'aws firehose describe-delivery-stream --delivery-stream-name s'],
  ['codepipeline get-job-details', 'aws codepipeline get-job-details --job-id j'],
  ['codepipeline get-third-party-job-details', 'aws codepipeline get-third-party-job-details --job-id j --client-token t'],
  ['codepipeline list-webhooks', 'aws codepipeline list-webhooks'],
  ['inspector2 get-code-security-integration', 'aws inspector2 get-code-security-integration --integration-arn arn'],
  ['iam list-virtual-mfa-devices', 'aws iam list-virtual-mfa-devices'],
  ['cognito-idp get-tokens-from-refresh-token', 'aws cognito-idp get-tokens-from-refresh-token --refresh-token r --client-id c'],
  ['ssm get-access-token', 'aws ssm get-access-token --access-request-id a'],
  ['kms get-parameters-for-import', 'aws kms get-parameters-for-import --key-id k --wrapping-algorithm RSAES_OAEP_SHA_256 --wrapping-key-spec RSA_4096'],
  ['cognito-idp get-user-attribute-verification-code', 'aws cognito-idp get-user-attribute-verification-code --access-token t --attribute-name email'],
  ['appsync get-graphql-api-environment-variables', 'aws appsync get-graphql-api-environment-variables --api-id a'],
  ['codebuild batch-get-sandboxes', 'aws codebuild batch-get-sandboxes --ids s'],
  ['batch describe-service-job', 'aws batch describe-service-job --job-id j'],
  ['glue get-dev-endpoint', 'aws glue get-dev-endpoints'],
  ['glue batch-get-dev-endpoints', 'aws glue batch-get-dev-endpoints --dev-endpoint-names e'],
  ['glue get-session', 'aws glue get-session --id s'],
  ['glue list-sessions', 'aws glue list-sessions'],
  ['codepipeline get-pipeline-execution', 'aws codepipeline get-pipeline-execution --pipeline-name p --pipeline-execution-id e'],
  ['codepipeline list-action-executions', 'aws codepipeline list-action-executions --pipeline-name p'],
  ['codepipeline list-rule-executions', 'aws codepipeline list-rule-executions --pipeline-name p'],
  ['codebuild batch-get-command-executions', 'aws codebuild batch-get-command-executions --sandbox-id s --command-execution-ids c'],
  ['codebuild list-command-executions-for-sandbox', 'aws codebuild list-command-executions-for-sandbox --sandbox-id s'],
  ['glue get-statement', 'aws glue get-statement --session-id s --id 1'],
  ['glue list-statements', 'aws glue list-statements --session-id s'],
  ['ssm list-association-versions', 'aws ssm list-association-versions --association-id a'],
  ['configservice get-resource-config-history', 'aws configservice get-resource-config-history --resource-type AWS::Lambda::Function --resource-id f'],
  ['configservice batch-get-resource-config', 'aws configservice batch-get-resource-config --resource-keys resourceType=AWS::ECS::TaskDefinition,resourceId=t'],
  ['configservice get-aggregate-resource-config', 'aws configservice get-aggregate-resource-config --configuration-aggregator-name a --resource-identifier x'],
  ['configservice batch-get-aggregate-resource-config', 'aws configservice batch-get-aggregate-resource-config --configuration-aggregator-name a --resource-identifiers x'],
  ['securityhub get-findings', 'aws securityhub get-findings'],
  ['securityhub get-findings', 'aws securityhub get-findings-v2'],
  ['securityhub get-resources-v2', 'aws securityhub get-resources-v2'],
  ['cloudformation describe-stack-resource-drifts', 'aws cloudformation describe-stack-resource-drifts --stack-name s'],
  ['cloudformation get-generated-template', 'aws cloudformation get-generated-template --generated-template-name g'],
  ['backup get-recovery-point-restore-metadata', 'aws backup get-recovery-point-restore-metadata --backup-vault-name v --recovery-point-arn arn'],
  ['backup get-restore-job-metadata', 'aws backup get-restore-job-metadata --restore-job-id r'],
  ['backup get-restore-testing-selection', 'aws backup get-restore-testing-selection --restore-testing-plan-name p --restore-testing-selection-name s'],
  ['inspector2 batch-get-code-snippet', 'aws inspector2 batch-get-code-snippet --finding-arns arn'],
  ['cloudfront get-distribution', 'aws cloudfront get-distribution-config --id d'],
  ['cloudfront get-distribution', 'aws cloudfront get-distribution-tenant --id t'],
  ['cloudfront get-distribution', 'aws cloudfront get-distribution-tenant-by-domain --domain d'],
  ['cloudfront list-distributions-by-anycast-ip-list-id', 'aws cloudfront list-distributions-by-anycast-ip-list-id --anycast-ip-list-id a'],
  ['cloudfront list-distributions-by-connection-mode', 'aws cloudfront list-distributions-by-connection-mode --connection-mode direct'],
  ['cloudfront list-distributions-by-realtime-log-config', 'aws cloudfront list-distributions-by-realtime-log-config --realtime-log-config-name r'],
  ['cloudfront list-distributions-by-web-acl-id', 'aws cloudfront list-distributions-by-web-acl-id --web-acl-id w'],
  ['codepipeline get-pipeline', 'aws codepipeline get-pipeline --name p'],
  ['cloudformation describe-stack-set', 'aws cloudformation describe-stack-set --stack-set-name s'],
  ['cloudformation describe-stack-resource', 'aws cloudformation describe-stack-resource --stack-name s --logical-resource-id r'],
  ['cloudfront get-distribution', 'aws cloudfront get-distribution --id d'],
  ['cloudfront list-distributions', 'aws cloudfront list-distributions'],
  ['ssm describe-association', 'aws ssm describe-association --association-id a'],
  ['ssm get-patch-baseline', 'aws ssm get-patch-baseline --baseline-id b'],
  ['athena get-session', 'aws athena get-session --session-id s'],
  // la revisión por clase.
  ['apigateway get-integration', 'aws apigateway get-integration --rest-api-id a --resource-id r --http-method GET'],
  ['apigateway get-integration', 'aws apigateway get-integration-response --rest-api-id a --resource-id r --http-method GET --status-code 200'],
  ['apigateway get-method', 'aws apigateway get-method --rest-api-id a --resource-id r --http-method GET'],
  ['apigateway get-resource', 'aws apigateway get-resource --rest-api-id a --resource-id r --embed methods'],
  ['apigateway get-resource', 'aws apigateway get-resources --rest-api-id a --embed methods'],
  ['apigatewayv2 get-integration', 'aws apigatewayv2 get-integration --api-id a --integration-id i'],
  ['apigatewayv2 get-integration', 'aws apigatewayv2 get-integrations --api-id a'],
  ['events describe-api-destination', 'aws events describe-api-destination --name d'],
  ['events list-api-destinations', 'aws events list-api-destinations'],
  ['mq describe-configuration-revision', 'aws mq describe-configuration-revision --configuration-id c --configuration-revision 1'],
  ['cloudfront get-continuous-deployment-policy', 'aws cloudfront get-continuous-deployment-policy-config --id p'],
  ['cloudfront list-continuous-deployment-policies', 'aws cloudfront list-continuous-deployment-policies'],
  ['redshift describe-authentication-profiles', 'aws redshift describe-authentication-profiles'],
  ['elbv2 describe-listeners', 'aws elbv2 describe-listeners --load-balancer-arn arn'],
  ['elbv2 describe-rules', 'aws elbv2 describe-rules --listener-arn arn'],
  ['securityhub get-connector-v2', 'aws securityhub get-connector-v2 --connector-id c'],
  ['cloudformation describe-stacks', 'aws cloudformation describe-stacks --stack-name s'],
  ['cloudformation describe-stack-instance', 'aws cloudformation describe-stack-instance --stack-set-name s --stack-instance-account 1 --stack-instance-region r'],
  ['cloudformation list-exports', 'aws cloudformation list-exports'],
  ['cloudformation describe-stack-events', 'aws cloudformation describe-stack-events --stack-name s'],
  ['cloudformation describe-change-set', 'aws cloudformation describe-change-set --change-set-name c'],
  ['cloudformation describe-change-set', 'aws cloudformation describe-change-set-hooks --change-set-name c'],
  ['cloudformation list-stack-instance-resource-drifts', 'aws cloudformation list-stack-instance-resource-drifts --stack-set-name s --stack-instance-account 1 --stack-instance-region r --operation-id o'],
  ['configservice describe-remediation-configurations', 'aws configservice describe-remediation-configurations --config-rule-names r'],
  ['glue get-blueprint-run', 'aws glue get-blueprint-runs --blueprint-name b'],
  ['eks describe-update', 'aws eks describe-update --name c --update-id u'],
  ['rds describe-option-groups', 'aws rds describe-option-groups'],
  ['elasticbeanstalk describe-configuration-options', 'aws elasticbeanstalk describe-configuration-options --environment-name e'],
  ['athena get-data-catalog', 'aws athena get-data-catalog --name c'],
  ['appsync get-resolver', 'aws appsync get-resolver --api-id a --type-name Query --field-name f'],
  ['appsync list-resolvers', 'aws appsync list-resolvers --api-id a --type-name Query'],
  ['appsync list-resolvers', 'aws appsync list-resolvers-by-function --api-id a --function-id f'],
  ['appsync get-function', 'aws appsync get-function --api-id a --function-id f'],
  ['appsync list-functions', 'aws appsync list-functions --api-id a'],
  ['appsync get-channel-namespace', 'aws appsync get-channel-namespace --api-id a --name n'],
  ['appsync list-channel-namespaces', 'aws appsync list-channel-namespaces --api-id a'],
  ['stepfunctions describe-state-machine', 'aws stepfunctions describe-state-machine --state-machine-arn arn'],
  ['stepfunctions describe-state-machine', 'aws stepfunctions describe-state-machine-for-execution --execution-arn arn'],
  ['ssm get-document', 'aws ssm get-document --name d'],
  ['ssm describe-document', 'aws ssm describe-document --name d'],
  ['ssm describe-effective-instance-associations', 'aws ssm describe-effective-instance-associations --instance-id i'],
  ['athena get-calculation-execution-code', 'aws athena get-calculation-execution-code --calculation-execution-id c'],
  ['wafv2 get-web-acl', 'aws wafv2 get-web-acl --name n --scope REGIONAL --id i'],
  ['wafv2 get-web-acl', 'aws wafv2 get-web-acl-for-resource --resource-arn arn'],
  ['wafv2 get-rule-group', 'aws wafv2 get-rule-group --name n --scope REGIONAL --id i'],
  ['wafv2 get-regex-pattern-set', 'aws wafv2 get-regex-pattern-set --name n --scope REGIONAL --id i'],
  ['wafv2 get-sampled-requests', 'aws wafv2 get-sampled-requests --web-acl-arn arn --rule-metric-name m --scope REGIONAL --time-window StartTime=1,EndTime=2 --max-items 100'],
  ['cognito-idp list-users', 'aws cognito-idp list-users --user-pool-id p'],
  ['cognito-idp list-users', 'aws cognito-idp list-users-in-group --user-pool-id p --group-name g'],
  ['cognito-idp describe-user-import-job', 'aws cognito-idp describe-user-import-job --user-pool-id p --job-id j'],
  ['cognito-idp list-user-import-jobs', 'aws cognito-idp list-user-import-jobs --user-pool-id p --max-results 10'],
  ['sns get-endpoint-attributes', 'aws sns get-endpoint-attributes --endpoint-arn arn'],
  ['sns get-platform-application-attributes', 'aws sns get-platform-application-attributes --platform-application-arn arn'],
  ['sns list-endpoints-by-platform-application', 'aws sns list-endpoints-by-platform-application --platform-application-arn arn'],
  ['sesv2 get-contact', 'aws sesv2 get-contact --contact-list-name l --email-address a'],
  // la segunda pasada: claves de la integración de captcha de waf y listas con los datos de una lectura ya negada.
  ['wafv2 get-decrypted-api-key', 'aws wafv2 get-decrypted-api-key --scope REGIONAL --api-key k'],
  ['wafv2 list-api-keys', 'aws wafv2 list-api-keys --scope REGIONAL'],
  ['sns list-platform-applications', 'aws sns list-platform-applications'],
  ['sns list-phone-numbers-opted-out', 'aws sns list-phone-numbers-opted-out'],
  ['sesv2 list-contacts', 'aws sesv2 list-contacts --contact-list-name l'],
  ['sesv2 list-suppressed-destinations', 'aws sesv2 list-suppressed-destinations'],
  ['sesv2 get-suppressed-destination', 'aws sesv2 get-suppressed-destination --email-address a'],
  ['sesv2 get-message-insights', 'aws sesv2 get-message-insights --message-id m'],
  ['ssm get-inventory', 'aws ssm get-inventory'],
  ['ssm list-inventory-entries', 'aws ssm list-inventory-entries --instance-id i --type-name AWS:WindowsRegistry'],
  ['ssm get-ops-item', 'aws ssm get-ops-item --ops-item-id o'],
  ['ssm describe-ops-items', 'aws ssm describe-ops-items'],
  ['ssm get-ops-metadata', 'aws ssm get-ops-metadata --ops-metadata-arn arn'],
  ['eks describe-addon', 'aws eks describe-addon --cluster-name c --addon-name a'],
  ['guardduty get-findings', 'aws guardduty get-findings --detector-id d --finding-ids f'],
];

test('cada entrada de P2 está en la lista y su patrón niega su llamada', () => {
  P2_LEAKS.forEach(([entry, command]) => {
    assert.ok(LIST.includes(entry), entry);
    assert.ok(ruleRe(awsReadRule(...(entry.split(' ') as [string, string]))).test(command), `${entry} → ${command}`);
    assert.equal(readable(command), false, command);
  });
});

test('cada descarte de R1b queda fuera: en el deny, o solo fuera de la tabla si su prefijo negaría una lectura de ella', () => {
  R1B_LEAKS.forEach(([entry, command]) => {
    assert.ok(LIST.includes(entry) !== TABLE_ONLY_DROPS.includes(entry), `${entry}: en el deny o solo fuera de la tabla`);
    assert.equal(readable(command), false, command);
  });
  TABLE_ONLY_DROPS.forEach((entry) => {
    const [service, operation] = entry.split(' ') as [string, string];
    assert.ok(TABLE[service]!.some((kept) => kept.startsWith(operation)), `${entry}: sin una lectura de la tabla que alargue su nombre iría al deny`);
  });
});

test('la tabla sale del cli: sus operaciones existen y son las de verbo de lectura menos el deny y los descartes', () => {
  assert.deepEqual(Object.keys(TABLE).sort(), [...new Set([...SERVICES, ...AGENT_AWS_READ_COMMANDS.map((c) => c.split(' ')[0]!)])].sort());
  AGENT_AWS_READ_COMMANDS.forEach((command) => assert.ok(TABLE[command.split(' ')[0]!]!.includes(command.split(' ')[1]!), command));
  Object.entries(TABLE).forEach(([service, operations]) => {
    const cli = CLI.operations[service] ?? [];
    operations.forEach((operation) => assert.ok(cli.includes(operation), `${service} ${operation}: no es una operación de la cli ${CLI.cli}`));
    if (!SERVICES.includes(service)) return;
    cli
      .filter((operation) => READ_VERBS.some((verb) => operation.startsWith(verb)))
      .forEach((operation) =>
        assert.equal(operations.includes(operation), !denied(service, operation) && !TABLE_ONLY_DROPS.includes(`${service} ${operation}`), `${service} ${operation}`),
      );
  });
});

test('el `*` pegado no arrastra nada fuera: toda operación de la cli que alarga una de la tabla está en ella o negada', () => {
  Object.entries(TABLE).forEach(([service, operations]) =>
    operations.forEach((operation) =>
      (CLI.operations[service] ?? [])
        .filter((longer) => longer !== operation && longer.startsWith(operation))
        .forEach((longer) => assert.ok(operations.includes(longer) || denied(service, longer), `${service} ${operation}* → ${longer}`)),
    ),
  );
});

test('el deny no niega nada de la tabla y toda entrada lleva un verbo de lectura', () => {
  Object.entries(TABLE).forEach(([service, operations]) => operations.forEach((operation) => assert.ok(awsReadAllowed(service, operation), `${service} ${operation}`)));
  LIST.forEach((entry) => assert.ok(READ_VERBS.some((verb) => entry.split(' ')[1]!.startsWith(verb)), entry));
  assert.equal(new Set(LIST).size, LIST.length, 'sin repetidas');
  assert.deepEqual(AGENT_AWS_READ_RULES, Object.entries(TABLE).flatMap(([s, ops]) => ops.map((o) => `Bash(aws ${s} ${o}*)`)));
});

test('awsReadRulesWithin: la regla de un server de cualquier versión, estrechada a la tabla', () => {
  const instances = 'Bash(aws ec2 describe-instances*)';
  // la de 0.40, tal cual.
  assert.deepEqual(awsReadRulesWithin(instances), [instances]);
  assert.deepEqual(awsReadRulesWithin('Bash(aws s3 ls*)'), ['Bash(aws s3 ls*)']);
  AGENT_AWS_READ_RULES.forEach((rule) => assert.deepEqual(awsReadRulesWithin(rule).slice(0, 1), [rule], rule));
  // una de verbo de antes: las de la tabla que caben en ella, nunca una negada.
  const describe = awsReadRulesWithin('Bash(aws ec2 describe-*)');
  assert.ok(describe.includes(instances) && describe.every((rule) => AGENT_AWS_READ_RULES.includes(rule) && rule.startsWith('Bash(aws ec2 describe-')));
  assert.equal(describe.length, TABLE.ec2!.filter((o) => o.startsWith('describe-')).length);
  assert.ok(!describe.includes('Bash(aws ec2 describe-vpn-connections*)') && !describe.includes('Bash(aws ec2 describe-instance-attribute*)'));
  assert.deepEqual(
    awsReadRulesWithin('Bash(aws lambda get-*)').map((rule) => rule.slice('Bash(aws lambda '.length, -2)),
    TABLE.lambda!.filter((o) => o.startsWith('get-')),
  );
  assert.ok(awsReadRulesWithin('Bash(aws lambda get-*)').every((rule) => !rule.startsWith('Bash(aws lambda get-function')));
  // nada: otra forma, un servicio fuera de la tabla, una operación negada o que no es de lectura.
  [
    'Bash(aws ec2 describe-instance-attribute*)',
    'Bash(aws secretsmanager get-secret-value*)',
    'Bash(aws sts get-session-token*)',
    'Bash(aws s3 rm*)',
    'Bash(aws s3api put-object*)',
    'Bash(aws sagemaker describe-training-job*)',
    'Bash(aws ec2 *)',
    'Bash(aws * describe-*)',
    'Bash(aws ec2 describe-instances)',
    'Bash(aws ec2 describe-instances:*)',
    'Bash(aws ec2 describe-instances --region x*)',
    'Bash(git log*)',
    'Bash',
    'Read',
  ].forEach((rule) => assert.deepEqual(awsReadRulesWithin(rule), [], rule));
});

test('la aws en lectura cabe en el argumento del allow que monta el daemon', () => {
  assert.ok(AGENT_AWS_READ_RULES.join(',').length < LINUX_MAX_ARG_STRLEN * AWS_RULES_ARG_SHARE, `${AGENT_AWS_READ_RULES.join(',').length}`);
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
    // los vecinos de los descartes de R1b.
    'aws cloudformation describe-stack-set-operation --stack-set-name s --operation-id o',
    'aws cloudformation describe-stack-resources --stack-name s',
    'aws codepipeline get-pipeline-state --name p',
    'aws codepipeline list-pipeline-executions --pipeline-name p',
    'aws cloudfront list-distributions-by-cache-policy-id --cache-policy-id c',
    'aws cloudfront list-distribution-tenants',
    'aws athena get-session-status --session-id s',
    'aws ssm describe-association-executions --association-id a',
    'aws ssm get-patch-baseline-for-patch-group --patch-group g',
    'aws securityhub get-finding-history --finding-identifier Id=x,ProductArn=y',
    'aws elbv2 describe-listener-attributes --listener-arn arn',
    'aws elbv2 describe-listener-certificates --listener-arn arn',
    'aws apigateway get-usage-plans',
    'aws sesv2 list-contact-lists',
    'aws sns list-sms-sandbox-phone-numbers',
    'aws wafv2 list-ip-sets --scope REGIONAL',
    'aws logs filter-log-events --log-group-name g',
    'aws logs tail g --since 1h',
    'aws s3 ls s3://b',
    'aws s3api head-object --bucket b --key k',
    'aws dynamodb query --table-name t',
    // los de la revisión por clase: solo ids, nombres, estados o la forma del recurso.
    'aws apigateway get-rest-api --rest-api-id a',
    'aws apigateway get-authorizers --rest-api-id a',
    'aws apigatewayv2 get-routes --api-id a',
    'aws appsync list-data-sources --api-id a',
    'aws appsync get-graphql-api --api-id a',
    'aws stepfunctions list-state-machines',
    'aws cloudformation list-stack-instances --stack-set-name s',
    'aws cloudformation describe-stack-drift-detection-status --stack-drift-detection-id d',
    'aws eks describe-addon-versions',
    'aws eks describe-addon-configuration --addon-name a --addon-version v',
    'aws eks list-updates --name c',
    'aws guardduty get-findings-statistics --detector-id d --finding-statistic-types COUNT_BY_SEVERITY',
    'aws guardduty list-findings --detector-id d',
    'aws mq describe-broker --broker-id b',
    'aws mq list-configuration-revisions --configuration-id c',
    'aws ssm list-documents',
    'aws ssm list-associations',
    'aws ssm get-ops-summary',
    'aws ssm list-ops-metadata',
    'aws wafv2 list-web-acls --scope REGIONAL',
    'aws wafv2 get-ip-set --name n --scope REGIONAL --id i',
    'aws cognito-idp list-user-pool-clients --user-pool-id p',
    'aws cognito-idp list-groups --user-pool-id p',
    'aws events describe-rule --name r',
    'aws events list-connections',
    'aws rds describe-option-group-options --engine-name mysql',
    'aws elbv2 describe-target-groups',
    'aws athena list-data-catalogs',
    'aws configservice describe-remediation-execution-status --config-rule-name r',
  ].forEach((command) => assert.ok(readable(command), command));
});
