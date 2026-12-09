// aws cli en lectura (t#385, daemon con capability read_shell): lo que el server compone como
// `Bash(aws <servicio> <operación>*)` en un run de lectura y lo que el daemon acepta de esos patrones.

// identidad aws por defecto de la máquina (t#495, M5): una clave que el usuario expone a mano en el daemon (`resource
// add aws default`), nunca implícita. el daemon la anuncia (LegacyClaimAwsDefault en el cable legacy, una clave más de
// `aws` en los resources[] de v0) y el toolset_v1 la concede a un run SIN cuenta: read en uno de lectura con la aws en
// lectura, full en uno con Bash entero. una cuenta del run que la máquina no anuncia no cae en ella (aws_strict).
export const RUNNER_AWS_DEFAULT_KEY = 'default';

// read quita el deny de Bash entero y permite SOLO `aws <servicio> <verbo de lectura>*`. verificado
// con el cli 2.1.282: un patrón fijado en servicio + operación aguanta `;` `&&` `&` `$()` `<()`,
// redirecciones, pipes a comandos no aprobados y `VAR=… aws`. un comodín ANTES de la operación NO
// (`aws * list-*` casó `aws s3 rm s3://b --recursive --exclude list-x`): por eso los servicios van
// enumerados. sin el deny de Bash, el clasificador del cli auto-aprueba además sus comandos de solo
// lectura en el cwd (cat, grep, jq, git log|diff|status) y bloqueó los 16 vectores de ejecución o
// escritura probados (npm run, git -c core.pager, rg --pre, awk system(), sort -o, find -exec…).
// los nombres de servicio son los de la cli (s3api, configservice, deploy), no los de botocore.
export const AGENT_AWS_READ_SERVICES = [
  'acm', 'apigateway', 'apigatewayv2', 'application-autoscaling', 'apprunner', 'appsync', 'athena',
  'autoscaling', 'backup', 'batch', 'budgets', 'ce', 'cloudformation', 'cloudfront', 'cloudtrail',
  'cloudwatch', 'codebuild', 'codepipeline', 'cognito-idp', 'compute-optimizer', 'configservice',
  'deploy', 'docdb', 'dynamodb', 'ec2', 'ecr', 'ecs', 'efs', 'eks', 'elasticache', 'elasticbeanstalk',
  'elb', 'elbv2', 'es', 'events', 'firehose', 'glue', 'guardduty', 'health', 'iam', 'inspector2',
  'kafka', 'kinesis', 'kms', 'lambda', 'logs', 'memorydb', 'mq', 'neptune', 'opensearch',
  'organizations', 'pipes', 'pricing', 'rds', 'redshift', 'resourcegroupstaggingapi', 'route53',
  's3api', 'scheduler', 'secretsmanager', 'securityhub', 'service-quotas', 'ses', 'sesv2', 'sns',
  'sqs', 'ssm', 'stepfunctions', 'transfer', 'wafv2', 'xray',
] as const;
// verbos de lectura por convención de la api de aws. el daemon acepta solo estos (ampliarlos exige
// daemon nuevo: descarta lo que no reconoce).
export const AGENT_AWS_READ_VERBS = ['describe-', 'list-', 'get-', 'batch-get-'] as const;
// lecturas que no siguen la convención: servicio + operación exacta (misma lista en el daemon).
export const AGENT_AWS_READ_COMMANDS = [
  'logs filter-log-events',
  'logs tail',
  'logs start-query',
  's3 ls',
  's3api head-object',
  's3api head-bucket',
  'cloudtrail lookup-events',
  'dynamodb query',
  'dynamodb scan',
  'rds download-db-log-file-portion',
  'sts get-caller-identity',
  'sts get-access-key-info',
] as const;
// lecturas que se niegan aunque casen con un verbo (deny gana a allow), por PREFIJO de operación:
// nunca por flag, la aws cli acepta abreviaturas (`--with-d` = `--with-decryption`) y
// --cli-input-json. secret stores y credenciales (entregan secretos, no estado) + escritores de
// fichero local (payload blob → la cli exige un outfile). ssm get-parameter cubre get-parameters,
// -by-path e -history; s3api get-object cubre get-object-torrent (y de paso sus subrecursos).
// el prefijo es el del patrón `Bash(aws <servicio> <operación>*)` que montan el server y el daemon (el `*` pegado
// alarga la operación), y el daemon vendoriza esta lista: ampliarla le llega al re-vendorizar.
// P2 (revisión de seguridad): las lecturas con forma de estado que devuelven la config con sus secretos (variables de
// entorno en claro, plantillas con parámetros): lambda get-function cubre también get-function-configuration (sus
// variables de entorno) y el resto de get-function-*; cloudformation get-template cubre get-template-summary. luego,
// las mismas variables por otras lecturas (listados, tareas, jobs, builds), el user data y la consola de arranque, las
// entradas y salidas de ejecuciones y lo que acuña credenciales con un verbo de lectura. algunos servicios no están en
// AGENT_AWS_READ_SERVICES: el deny es la red por si el allow los suma o si solo acota el verbo (el claim del cable
// legacy del daemon sin el render de toolset_v1 acepta cualquier servicio). lista cerrada en P2: lo que quede lo
// cierra una allowlist de operaciones por servicio, no más prefijos.
export const AGENT_AWS_READ_DENIED_COMMANDS = [
  'secretsmanager get-secret-value',
  'secretsmanager batch-get-secret-value',
  'ssm get-parameter',
  'ecr get-login-password',
  'ecr get-authorization-token',
  'eks get-token',
  'redshift get-cluster-credentials',
  'ec2 get-password-data',
  'cognito-idp describe-user-pool-client',
  'apigateway get-api-key',
  'appsync list-api-keys',
  'glue get-connection',
  's3api get-object',
  'apigateway get-export',
  'apigateway get-sdk',
  'appsync get-introspection-schema',
  'cloudfront get-function',
  'lambda get-function',
  'ecs describe-task-definition',
  'batch describe-job-definitions',
  'codebuild batch-get-projects',
  'elasticbeanstalk describe-configuration-settings',
  'cloudformation get-template',
  // variables de entorno en la config.
  'lambda list-functions',
  'lambda list-versions-by-function',
  'ecs describe-tasks',
  'batch describe-jobs',
  // cubre batch-get-builds y batch-get-build-batches.
  'codebuild batch-get-build',
  'apprunner describe-service',
  'amplify get-branch',
  'amplify list-branches',
  'amplify get-app',
  'amplify list-apps',
  'sagemaker describe-training-job',
  // user data de arranque.
  'ec2 describe-instance-attribute',
  'ec2 describe-launch-template-versions',
  'autoscaling describe-launch-configurations',
  'ec2 get-launch-template-data',
  // la salida de consola de la instancia (el arranque suele volcar secretos).
  'ec2 get-console-output',
  'ec2 get-console-screenshot',
  // argumentos, entradas y salidas de ejecuciones: glue get-job cubre get-jobs y get-job-run(s).
  'glue get-job',
  'ssm get-command-invocation',
  'ssm list-command-invocations',
  'stepfunctions describe-execution',
  'stepfunctions get-execution-history',
  'scheduler get-schedule',
  // glue get-trigger cubre get-triggers.
  'glue batch-get-jobs',
  'glue get-trigger',
  'glue batch-get-triggers',
  // parámetros de comandos, automatizaciones y tareas de mantenimiento (TaskParameters).
  'ssm list-commands',
  'ssm get-automation-execution',
  'ssm describe-automation-executions',
  'ssm get-maintenance-window-task',
  'ssm get-maintenance-window-execution-task',
  'ssm describe-maintenance-window-tasks',
  'ssm describe-maintenance-window-execution-task-invocations',
  'ssm describe-automation-step-executions',
  // glue get-workflow cubre get-workflow-run, -run-properties y -runs.
  'glue get-workflow',
  'glue batch-get-workflows',
  // la LaunchSpecification con su UserData.
  'ec2 describe-spot-instance-requests',
  'ec2 describe-spot-fleet-requests',
  // la entrada que se manda al destino.
  'events list-targets-by-rule',
  'pipes describe-pipe',
  // no es una lectura: saca una tarea de la cola.
  'stepfunctions get-activity-task',
  // descargas firmadas: el código de la capa, las capas de la imagen (su config lleva el ENV).
  'lambda get-layer-version',
  'ecr get-download-url-for-layer',
  // las variables de stage (apigateway get-stage cubre get-stages) y los endpoints http con su token.
  'apigateway get-stage',
  'apigatewayv2 get-stage',
  'sns list-subscriptions',
  'sns get-subscription-attributes',
  // acuñan credenciales con un verbo de lectura.
  'sts get-session-token',
  'sts get-federation-token',
  'codeartifact get-authorization-token',
  'sts get-web-identity-token',
  'ecr-public get-login-password',
  'ecr-public get-authorization-token',
  'sso get-role-credentials',
  'cognito-identity get-credentials-for-identity',
  'cognito-identity get-open-id-token',
  'redshift-serverless get-credentials',
  'lightsail get-instance-access-details',
] as const;
