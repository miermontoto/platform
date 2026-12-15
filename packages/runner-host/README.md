# @platform/runner-host

el host del cable agent-runner/0 de una app: tablas rh_*, política neutra (HostPolicy), el run v0 compuesto de un
RunSpec y `createRunnerHost` (router v0, apis de la app, barrido, principal del mcp y las tools de preguntas). el host
falso en memoria vive en `./testing`.

## montarlo

```ts
const host = createRunnerHost({ getDb, tables, tokens: oauth.tokens, runnerAudience: 'runner', policy, prompts,
  minFeatures, maxMachinesPerUser: 3, mcp: { serverName: 'app', audience: 'mcp', url: (c) => `${base(c)}/mcp`, scope: 'run' } });

app.route(RUNNER_HOST_MOUNT, host.router);                              // /api/runner/v0/*
app.get('/.well-known/agent-runner', (c) => c.json(host.discovery(c)));
app.route('/mcp', createMcpEndpoint({ authenticate: (c) => host.principal(c) ?? personPrincipal(c),
  tools: [...host.tools, ...appTools], /* … */ }).router);
every('runner-host-sweep', RUN_SWEEP_INTERVAL_MS, () => host.sweep());
```

- el router y el endpoint mcp ponen su propio tope de bytes, tras el bearer: el `bodyLimit` de core-api exime
  `/api/runner/v0/*` y `/mcp`.
- `getDb` es la misma conexión de better-sqlite3 que la de oauth-as: el claim emite el token per-run dentro de su
  transacción y `revokeClient` anida como savepoint.
- `baseUrl` es por defecto el origen de `mcp.url(c)`: el daemon exige discovery, oauth y mcp en el mismo origen.

## decisiones del cable

- la fila de la máquina nace en su primer claim; hasta que la app la confirma (`machines.confirm`) la política suele
  decir `pending`, que **viaja como `paused`** (V0_RUNNER_STATE no tiene pending).
- una credencial nueva con el mismo `machineId`, o que dice a cuál reemplaza (`replacesClientId`), adopta la fila
  (nombre, pausa y tope intactos), revoca la vieja y vuelve a sin confirmar.
- un consent nuevo de un cliente ya vinculado (su client_id es público) desvincula su máquina en `tokens.onConsent`,
  antes de que salga el code: la cadena vieja cae con sus runs y el claim del code nuevo crea otra fila, pending, con
  su `events.machine` y contando para `maxMachinesPerUser`. el desvincular previo en `consent.grant` sobra (y no estorba).
- un segmento que exige features que la máquina no anunció (`featuresNeeded`) devuelve el run a la cola con ellas en
  `requires` y el claim sale sin trabajo (el host falso lanza, para que lo vea la prueba de la app).
- todo error va en el sobre v0. un run de otro usuario, de otra máquina o de otro segmento es 404, nunca 403. events de
  un segmento superado o de un run cerrado es 409 (el daemon deja de subir).
- un run `lost` sigue siendo de su máquina: su latido lo reabre, su informe lo cierra y su token per-run vale hasta que
  el barrido lo pasa a failed (`RUN_LOST_TO_FAILED_MS`).
- el timeout del segmento es del kit: el claim guarda `deadlineAt` (claimedAt + `timeoutMs`) y, pasada la gracia para
  el informe del daemon (`RUN_SEGMENT_GRACE_MS`, 1 min), el latido responde cancel (`closed`), el barrido lo cierra
  aunque lata (`timedOut`) y `principal()` rechaza su token: failed con `RH_CLOSE_REASON.timeout` (y `onRunFailed`).
  el token per-run vive por defecto `timeoutMs` + la gracia (`mcp.ttlMs` lo cambia). `segmentOverdue(run, nowMs)` es
  la misma regla para las tools de la app. `deadline_at` es columna nueva: la app la migra (duckhunt, en D3).
- lo de la app que no viaja (`host` del segmento) y los adjuntos que viajaron viven en memoria: tras un reinicio
  `onResult` recibe `host` undefined y la bajada de un adjunto de ese segmento es 404.

## apis de la app

- `runs.events(userId, runId, { after?, limit, kinds? })`: el estado del run y una página de su feed por dueño, sin
  ningún body (`{ seq, kind, tool, createdAt }`): con `after`, los de seq mayor; sin él, los `limit` últimos (de 1 a
  `RUN_FEED_PAGE_MAX`; uno no finito, el tope); `kinds: [AGENT_RUN_EVENT_KIND.tool]` deja solo las tool calls (una
  clase que no existe no cuenta). un `after` que no es un entero seguro ≥ 0 cuenta como sin `after`. `next` es el
  `after` del sondeo siguiente. null = no existe o es de otro.
- `runnerHostTools({ questions, liveAnswer? })`: las tools del kit (`ask_user`, `get_answer`) sobre cualquier
  `QuestionsApi`. `RunnerHost.tools` y `FakeHost.tools` son esas sobre las suyas: con el host falso una app prueba sus
  preguntas, y su modo de desarrollo pregunta, sin http. como el de verdad, el `sweep` del falso pasa a lost el run sin
  latido y a failed el lost demasiado tiempo; un run lost pregunta, su token vale y su latido lo reabre.
- `runs.reply(userId, runId, { text, questionId?, optionId? })`: con `optionId` (y su `questionId`), la opción elegida
  de una pregunta con opciones (choice) queda en `answer_option_id` y `get_answer` la devuelve en `optionId`; una que
  no es de la pregunta es null. `text` sigue siendo lo que lee el agente, y responder solo con texto vale como antes.
  una pregunta caducada no se contesta (null) aunque el barrido aún no la marcara. `questionOptions(row)` lee las
  opciones guardadas.
- `questions.close(userId, questionId)`: cierra (canceled) una pregunta pendiente, con su `events.question`; si su run
  esperaba (waiting) solo esa, se cancela con `RH_CLOSE_REASON.questionClosed`, como al caducar. un turno que acaba en
  failed (el informe, `onResult` fail, el timeout o lost, también si `onRunFailed` lo re-encola) o canceled cierra
  solo sus preguntas pendientes, cada una con su `events.question` (con el run ya failed o canceled): ya no se quedan
  esperando hasta caducar.
- `ask_user` guarda el texto y las etiquetas sin Cc, Cf (U+202E, U+200B, U+2066-2069…), Zl, Zp, Co, Cs ni
  ignorables (U+FE0F, U+E0000…), con los topes medidos sobre lo que queda; el texto conserva `\t` y `\n`, y U+2028 y
  U+2029 le son `\n`. son errores para el agente: un id fuera de `QUESTION_OPTION_ID_RE` (`[A-Za-z0-9_-]{1,40}`),
  una etiqueta (o un texto) en blanco, también solo con U+2800 o rellenos hangul, ids o etiquetas repetidos (tras NFC)
  y un choice con menos de dos opciones.

## conformidad

`runConformance` (`./testing`) pasa un daemon sintético por http contra la app (en proceso, servida en 127.0.0.1, o
ya escuchando en `baseUrl`): discovery, dcr (un redirect `javascript:` es 400), la puerta, pending → paused,
aislamiento entre usuarios, events y result idempotentes, el mcp con un token per-run, uno sin run, uno ajeno y uno de
otra audiencia, el scope del run, adjuntos de otra máquina, el consent repetido de un cliente ya vinculado (vuelve a
pending) y el consent retirado. lo de la app (su consent, crear un
run, confirmar una máquina) lo hace su `ConformanceDriver`; una app sin las tools de preguntas del kit pasa
`questionTools: false` y el caso mcp corre sin sus pasos. con `daemon: { dir, expect }` corre además un
duckhunt-runner construido, con un entorno aislado y un `claude` falso que lista en `--help`
`FAKE_CLAUDE_HELP_FLAGS` (con `--model` y `--effort`: un perfil que exige model llega a reclamar); en las pruebas de
este paquete, con `RH_DAEMON_DIST=<dir del paquete>`.
