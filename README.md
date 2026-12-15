# platform

paquetes compartidos de las apps (sis, duckhunt, carreterinas). cada app vive en
su propio repo y consume este como **git submodule** en `platform/`, incluyendo
`platform/packages/*` en su pnpm-workspace (deps `workspace:*`, fuente ts sin build).

## paquetes

```
packages/
  config/     tsconfig base + presets de vite (pwa + proxy dev + i18n paraglide)
  core-api/   hono base, gate de sesión, spa estática, bootstrap del servidor, .env,
              ws-hub (pub/sub por usuario), telemetría http (span + access log),
              tope de body en /api
  db/         factoría sqlite (wal + pragmas + unaccent + migraciones drizzle +
              spans por query y log de queries lentas)
  observability/
              opentelemetry: trazas, logs y métricas, logger con scope, bridge de
              console.*, fetch saliente con traceparent, withSpan + rum nativo de
              openobserve (./browser) con su proxy y la subida de source maps
  auth/       tabla canónica de sesiones + servicio de ciclo de vida + caja de secretos
              (aes-256-gcm con kid, para columnas cifradas)
  oidc-rp/    cliente oidc (relying party) contra mier id: code + pkce, id_token verificado con
              jose, su auth_time y max_age opt-in (con él, completeLogin exige un auth_time reciente).
              el maxAge de completeLogin es política del servidor (constante del flujo o estado del
              servidor), nunca algo que guarde el navegador: max_age se puede quitar de la url
  oauth-as/   servidor de autorización oauth 2.1 de una app para el daemon del runner y
              clientes mcp: dcr, pkce s256, resource por audiencia, consent del host, refresh
              con rotación y tokens per-run revocables (licencia propia: polyform-nc)
  runner-host/
              host del cable agent-runner/0 de una app (el kit de duckhunt): tablas rh_*,
              política neutra (HostPolicy), prompts por segmento, hooks, el run v0
              compuesto (composeRunV0), createRunnerHost (router v0, barrido, principal
              mcp, tools de preguntas) y un host falso en memoria (./testing).
              licencia propia (polyform-nc)
  mcp-server/ endpoint mcp sin estado de una app: json-rpc sobre POST con 401 rfc 9728,
              topes de llamadas y de bytes, tools con scope y un allow del host en cada
              list y cada call, errores como isError, bloques de contenido
  media/      imágenes subidas listas para guardar (prepareImage: tipo por la firma, metadatos y
              gps fuera sin pérdida, tope contra bombas, sha256) + almacén de blobs por contenido
  ui/         componentes svelte compartidos (SettingsTabs, SessionsPanel,
              DocPage + PrivacyPolicy + Support, LanguageSwitcher) + http +
              i18n + base.css (primitivas css móvil/táctil)
  mobile/     shell capacitor (config factory; spa empaquetada + api remota via
              VITE_API_BASE) + compact + system-bars + connectivity + deep-link
  runner-protocol/
              cable del runner (spec v0 agent-runner/0 + el legacy de duckhunt):
              capabilities, topes, forma del claim y toolset_v1, sin deps. lo vendoriza
              duckhunt-runner. fixtures/ = conjuntos propios de platform con su candado
              (manifest.json + versions.json); los que genera duckhunt siguen en su shim
              @duckhunt/runner-protocol. licencia propia (PolyForm Noncommercial 1.0.0)
tooling/
  backup/     backup-sqlite.sh — copia segura + rotación recent/weekly (docker|local)
  db/         db-sqlite.sh — acceso sqlite en caliente (docker|local), salida json
  observability/
              compose de openobserve (backend otlp) + obs.sh — consulta de trazas
              y logs desde terminal, salida json
  mobile/     generadores de icons/splash android+ios desde el logo de la app +
              ios-sim.sh — build de simulador y arranque en un mac local
  store/      capturas de tienda: renderer html → png por cdp (pipe) + specs de app store y
              google play + checker (tamaños, alpha, límites, safe areas) + kit de composición
              de las slides (marcos, layouts, tonos, panorama) + cromo del iPhone Duo
  version/    bump snapshot (<yy>w<ww><letra>) + plantilla de hook pre-commit
  ci/         macos-runner.sh — prepara un mac como runner propio de github actions
.github/workflows/
              android-release.yml · ios-release.yml — releases móviles reutilizables
              (workflow_call) que invocan las apps desde un caller fino
              tests.yml — typecheck y tests de los paquetes que los tienen
.github/actions/
              xcode — elige el Xcode del job (DEVELOPER_DIR) para los workflows ios
```

## consumo desde una app

```yaml
# pnpm-workspace.yaml de la app
packages:
  - 'packages/*'
  - 'platform/packages/*'
```

```jsonc
// package.json del paquete consumidor
"dependencies": { "@platform/db": "workspace:*" }
```

las apis bundlean los paquetes via tsup (`noExternal: [/^@platform\//]`); las webs
via vite. actualizar la plataforma en una app = `git -C platform pull` + commit del
nuevo sha del submodule.

los paquetes del runner (`runner-*`) solo los usan las apps que hablan con duckhunt-runner:
las demás los sacan de su workspace (`'!platform/packages/runner-*'` tras
`'platform/packages/*'`) antes de subir el submodule, o su `pnpm install --frozen-lockfile`
falla por un paquete que su lockfile no conoce.

## tope de body en /api

`createPlatformApp` pone un `bodyLimit` de 1 MiB a todo `/api/*`, tras el cors: ninguna ruta parsea
(json, zod, multipart) más que eso. con content-length se decide por la cabecera; sin ella (chunked)
el body se lee hasta el tope antes de la ruta. por encima, 413 `{ error }`.

corre antes que las rutas y que el gate de sesión, así que no sube por ruta: un tope mayor ahí haría
leer hasta él el body chunked de quien no se ha autenticado. la ruta que acepte más va en `exempt` y
pone su propio `bodyLimit` en la ruta, que corre tras el gate (o tras su propio check de token). una
pre-auth con un tope más estricto (webhooks) también va en `exempt`, para que el suyo corte antes.

```ts
const app = createPlatformApp<AppEnv>({ bodyLimit: { exempt: ['/api/import', '/api/media/*'] } });
app.use('/api/*', sessionGate);
app.post('/api/import', bodyLimit({ maxSize: IMPORT_MAX_BYTES }), importHandler);
// el patrón vale para todos los métodos; maxBytes cambia el tope por defecto y bodyLimit: false lo quita
```

## trazas y logs

cada api llama a `initTelemetry` justo después de `loadAppEnv` (los deps
`@opentelemetry/*` que lista el `package.json` de `@platform/observability` van
también en el de la api: tsup los deja externos). con eso, sin más código:

- **http**: span por request (`GET /api/albums/:id`, status, `user.id` vía el gate de
  sesión) + access log `[http] GET /api/x 200 12ms trace=<id>`. la respuesta lleva
  `x-trace-id` y los 500 de `/api` devuelven `{ error, traceId }`. el path sale con los
  parámetros sensibles por nombre (`:token`, `:secret`…) y todo segmento con pinta de token
  (también el de un `:id`) como `REDACTED`; la query nunca.
- **sqlite**: span hijo por sentencia dentro de una traza; las que pasan de
  `DB_SLOW_QUERY_MS` (100) se loguean siempre como `[db] query lenta`.
- **fetch saliente**: span hijo + `traceparent`, así la traza sigue en el servicio
  destino (p.ej. el login oidc contra mier.info). query params sensibles redactados.
- **logs**: `createLogger(scope)` y los `console.*` existentes (bridge: el `[scope]`
  manual pasa a ser el scope) salen con trace id; `LOG_LEVEL`, `LOG_FORMAT=json`.
- **trabajo de fondo**: `every(name, ms, fn)` programa un trabajo periódico (sin solapes, `align` al
  reloj, `job.nextIn(ms)` para un reintento) y `runJob(name, fn)` ejecuta uno suelto (arranque,
  diferidos). cada ejecución es la raíz de su traza y deja `job.duration` (`job.name`, `job.outcome`,
  `labels` como el `provider` de un poller; `attrs` solo al span). un trabajo que captura sus errores
  los marca con `job.fail(err)`. nombres de baja cardinalidad: `sweep media`, `poll jira`.
- **mcp**: `traceMcpOperation({ method: 'tools/call', tool }, fn)` alrededor del handler de la llamada:
  span `tools/call <tool>` (semconv mcp, `error.type` = `tool_error` si `isError`) y
  `mcp.server.operation.duration`. hija de la request http o raíz por stdio.
- **websockets**: `createWsHub({ name })` cuenta `websocket.connections` por hub.
- **métricas de la app**: `defineCounter`, `defineUpDownCounter`, `defineHistogram` y `defineGauge`
  (observable, se lee en cada export) se pueden definir al importar el módulo: se atan al meter real
  tras `initTelemetry`.
- **métricas** (cada 30s, página Metrics con promql): histogramas `http.server.request.duration`
  (method, route plantilla, status) y `db.client.operation.duration` (operación, tabla), y gauges
  `process.memory.usage`, `v8js.memory.heap.used`, `nodejs.eventloop.delay.p99`. p.ej.
  `histogram_quantile(0.95, sum by (le) (rate(http_server_request_duration_bucket{service_name="sis"}[5m])))`.

en openobserve los atributos van con los puntos como guiones bajos (`http.route` → `http_route`) y,
en las trazas, los del resource llevan prefijo `service_` (`service_service_version`,
`service_app_platform`); en los logs no.

el export solo se activa con `OTEL_EXPORTER_OTLP_ENDPOINT`; sin él las trazas viven en
proceso (trace id en logs y respuestas) y no salen de la máquina.

```bash
# backend (una vez): openobserve en 172.17.0.1:5080, retención 14 días
cp tooling/observability/.env.example tooling/observability/.env   # rellenar password
docker compose -f tooling/observability/docker-compose.yml up -d

# en el .env de cada app
OTEL_EXPORTER_OTLP_ENDPOINT=http://172.17.0.1:5080/api/<app>   # org de la app
OTEL_EXPORTER_OTLP_HEADERS=Authorization=Basic <base64 de email:password>

# consultas (json): errores, lo más lento, sql por tiempo total, una traza entera
tooling/observability/obs.sh errors --service duckhunt --since 6h
tooling/observability/obs.sh slow --kind http --min-ms 500
tooling/observability/obs.sh queries --service sis
tooling/observability/obs.sh trace <trace_id>
```

ui en https://obs.mier.info (vhost de nginx-proxy; la ingesta otlp/bulk/rum da 403 desde fuera,
las apps exportan por 172.17.0.1). un dashboard por app (`tooling/observability/dashboards/`):
resumen (tráfico, 5xx, latencia, memoria, event loop) y base de datos (queries/s, p95 por tabla,
errores busy/locked, lentas, n+1), en la org de la app. `obs.sh dashboard <json>` lo (re)importa.

### cliente (web y apps nativas)

rum nativo de openobserve (`@openobserve/browser-rum-slim`, sin session replay): vistas por ruta
plantilla de kit, llamadas a la api enlazadas con su traza de servidor (`traceparent`), errores,
web vitals, long tasks y clics, en la sección **RUM** de la org de cada app como `<app>-web`.

- **transporte**: el sdk manda por `proxy` a la api de la propia app (`POST /api/_rum`, pre-auth,
  montada por `createPlatformApp`), que reenvía a openobserve por 172.17.0.1 con el token de rum de
  su org y el `usr.id` de la sesión (`identify`; el del cliente se descarta, un origen ajeno entra
  anónimo). ni token ni openobserve en el bundle; mismo origen en la web (csp `'self'`).
- **errores simbolizados**: la api sube al arrancar los source maps `hidden` de su `static/`
  (`<app>-web` + versión + entorno, una vez por versión) y el rum traduce los stacks; `mountSpa`
  no sirve los `.map`. los scripts `mobile:*` construyen sin maps.

```ts
// api: app.ts
const app = createPlatformApp<AppEnv>({
  clientTelemetry: { identify: (c) => validate(getCookie(c, SESSION_COOKIE))?.userId },
});

// web: svelte.config.js → versión de la api en $app/environment (la de los source maps)
import { appVersion } from '@platform/config/version';
kit: { version: { name: appVersion() } }

// web: src/hooks.client.ts
import { version } from '$app/environment';
import { captureError, initBrowserTelemetry } from '@platform/observability/browser';
initBrowserTelemetry({ service: '<app>-web', version, apiOrigin: import.meta.env.VITE_API_BASE }); // '' en la web
export const handleError: HandleClientError = ({ error, status }) => {
  if (status !== 404) captureError(error, { status });
};

// web: +layout.svelte raíz → una vista de rum por ruta
trackNavigations({ beforeNavigate, afterNavigate });
```

deps: la web declara `@platform/observability` y la api `fflate` (zip de los maps; externo en tsup,
como los `@opentelemetry/*`).

almacenamiento en el navegador (`storage`, `BROWSER_STORAGE`): por defecto `cookie`, la del sdk (`_oo_s_v2`: sesión
e id anónimo, un año). `memory` guarda la sesión en memoria (una por carga) y no sigue al usuario anónimo: ni cookie
ni localStorage, aunque el sdk aún pone el id de la pestaña en sessionStorage (`_dd_tab_id`). `none` ni arranca el rum,
y un valor que no es ninguno de los tres, tampoco (falla cerrado).

### orgs y bases de datos

una org de openobserve por app (`sis`, `duckhunt`, `carreterinas`): la del path de su
`OTEL_EXPORTER_OTLP_ENDPOINT` (`…/api/<app>`), que se crea sola al primer dato. el proxy de rum y los
source maps van a la misma. `ZO_DB_MONITORING_ENABLED` activa **Traces → Databases**: queries por
fingerprint, latencia y servicio a partir de los spans de sqlite (`db.system.name`, `db.namespace`
= el fichero).

## autorización oauth (oauth-as)

servidor de autorización oauth 2.1 de una app para sus clientes públicos: el daemon del runner
(`duckhunt-runner login <url> --as <id>`) y, si la app quiere, clientes mcp. todo en el propio
origen, que es lo que exige el daemon: dcr (rfc 7591) con tope por ip, authorize con pkce s256 y
`resource` (rfc 8707) por audiencia, consent del host ligado a su sesión, `/oauth/token` que
devuelve siempre access + refresh + expires_in (también al refrescar) y metadata rfc 8414/9728.
tokens opacos y hasheados; el refresh rota por claim condicional y un replay (de refresh o de code)
revoca los refresh de (cliente, usuario) y sus access de cadena. espacios, spa o step-up no son
suyos: los pone la app con los hooks de `consent`.

```ts
// db/schema.ts: drizzle-kit ve las tablas exportadas una a una
export const oauthTables = defineOAuthTables(() => users.id);
export const { clients: oauthClient, codes: oauthCode, accessTokens: oauthAccessToken, refreshTokens: oauthRefreshToken } = oauthTables;

// app.ts
const oauth = createOAuthAs<Grant>({
  getDb, tables: oauthTables, baseUrl: () => env.PUBLIC_BASE_URL,
  audiences: { runner: '/api/runner', mcp: '/mcp' },
  authorizeAudiences: ['runner'],                 // /mcp solo se acuña con issueRunToken
  registration: { perIpPerHour: 20, redirects: 'runner' },
  consent: {
    user: (c) => …,                               // { id, label } de la sesión del host, o null
    page: (c, view) => …,                         // pinta la vista o redirige a la spa
    grant: (c, req) => ({ grant: {} }),           // lo que guarda grant_json (o { error } → 403)
  },
});
app.route('/', oauth.router).route('/', oauth.wellKnown);
every('sweep oauth', HOUR_MS, oauth.sweep);
```

- **redirects**: `'runner'` = la página out-of-band exacta del origen (`/oauth/authorized`) + http
  loopback en `/callback`; `'https'` = https + http loopback. cualquier otro scheme (`javascript:`,
  `data:`…) da 400 en el registro, el authorize y la decisión. la pantalla solo navega con
  `safeRedirectTarget` (`@platform/oauth-as/redirects`, sin node).
- **consent**: `page` recibe `{ kind: 'consent', detail }` (cliente, antigüedad del dcr, destino,
  audiencia, usuario y csrf) o `{ kind: 'code' }` de la página out-of-band. una spa lee
  `GET /oauth/authorize/requests/:id` y decide con `POST /oauth/authorize/decision`
  (`{ request, action, csrf, choice? }` en json → `{ redirectTo }`, o form → 303). el csrf es de
  (consent, usuario): solo vale en la sesión que leyó el detalle; un `sec-fetch-site` ajeno da 403.
- **metadata rfc 9728**: una por audiencia en `/.well-known/oauth-protected-resource<path>`; las que solo acuña
  `issueRunToken` (el mcp de un run) salen sin `authorization_servers`, y el `resourceMetadataUrl` de su
  `createMcpEndpoint` apunta ahí.
- **tokens** (`TokenIssuer`, lo que usan runner-host y mcp-server): `validate(raw, audience)`,
  `issueRunToken(subject, { runId, segment, audience, ttlMs })`, `revokeRun(runId)`,
  `revokeClient(userId, clientId)` y `onConsent(listener)`: cada consent aprobado (usuario, cliente, audiencia) antes
  de emitir su code, para revocar lo anterior de ese cliente sin tocar la cadena nueva (runner-host desvincula ahí su
  máquina). un listener que lanza deja el consent sin code.

topes por ip: `registration.perIpPerHour` en el dcr, 60/h en `GET /oauth/authorize`, que crea
consents sin sesión, y 120/h en `POST /oauth/token` (`TOKEN_PER_IP_PER_HOUR`), antes de leer el cuerpo. la
ip es `x-real-ip`, que nginx-proxy sobrescribe con `$remote_addr` (nunca `x-forwarded-for`: su primer salto
lo pone el cliente); un ipv6 cuenta por su /64, que es lo mínimo que recibe un cliente, y un ipv4-mapped
como su ipv4: `rateLimitKey(ip)`, exportada para que los topes propios de una app agrupen igual. una app
sin un proxy delante que la sobrescriba debe pasar `clientIp(c)` (p. ej. la ip del socket).

oauth-as va en la raíz, fuera del tope de `/api` de core-api: register, token y la decisión ponen el suyo
(`OAUTH_BODY_MAX_BYTES`, 32 KiB; el dcr válido más grande ronda 21 KiB), 413 `invalid_request`.

los consents pendientes van en memoria, como mucho 5 por cliente dcr y 1000 en total, y nunca se
rechaza uno nuevo: cae el más viejo del propio cliente o, con el total lleno, uno caducado o el más
viejo del cliente con más pendientes. así un flood se pisa a sí mismo antes que a una vinculación real.

las apps que no lo usan lo excluyen de su workspace (`!platform/packages/oauth-as`): así su
lockfile congelado no ve sus dependencias.

## host del runner (runner-host) y mcp (mcp-server)

el kit de duckhunt que sirve el cable agent-runner/0 a un daemon byo (`duckhunt-runner`), para
cualquier app. P4a congela sus interfaces y su núcleo puro; el router v0, el sweeper,
`createRunnerHost` y el transporte de `createMcpEndpoint` llegan en P4b con la forma de sus tipos.

```ts
// db/schema.ts: las columnas del núcleo son las de duckhunt (RH_CORE_COLUMNS); las propias, en extend
export const rh = defineRunnerHostTables({ userId: () => users.id, extend: { run: { subjectId: integer('subject_id') } } });

// la política de la app: qué máquina trabaja, qué run toma y con qué toolset
const policy: HostPolicy<Kind, RunnerHostExtOf<typeof rh>> = {
  machine: (m) => (m.confirmedAt ? 'ok' : 'pending'),
  choose: (queue) => …,                           // índice del run de la cola, o null
  segment: (run, m) => ({ profile: 'read', isolation: 'worktree', toolset, timeoutMs }),
};

// las tools del mcp de la app: allow() decide en cada list y en cada call
const tools = [defineTool({ name: 'get_context', description, input: z.object({}), access: 'read', handler })];
const registry = createToolRegistry({ tools, allow: (principal, scope) => …, inputSchemaOf });
```

- **composeRunV0(spec, features)**: puro, claves en el orden de `RunV0`; `spec.host` nunca viaja.
  reproduce byte a byte los 109 fixtures v0 de duckhunt (`fixtures/duckhunt/`, copia fijada con su
  candado).
- **createFakeHost** (`@platform/runner-host/testing`): la misma política, prompts y `composeRunV0`
  en memoria, con un daemon que se conduce a mano (claim, lease, events, result, unpair). sin http,
  oauth ni db (ver `src/testing/types.ts`).

la caja de secretos de `@platform/auth` cifra columnas (tokens de terceros):
`createSecretBox({ k1: key }, 'k1')` → `seal(texto, aad?)`, `open(sellado, aad?)` e
`isCurrent(sellado)`. aes-256-gcm con el kid delante: rotar es añadir la clave nueva como actual y
re-sellar al leer lo que no sea `isCurrent`.

## backups

```bash
tooling/backup/backup-sqlite.sh --app sis --mode docker --container sis-sis-1 \
    --db /app/data/sis.db --dest ~/dev/sis/data/backups
```

rotación: `recent/` últimas 4 (cada 6h = 24h) + `weekly/` últimas 4 (1 mes).
cada app tiene un wrapper en `scripts/backup.sh` invocado por cron.

`--exclude-table <t>` (repetible) vacía cachés regenerables en la copia (conserva el
esquema) y `--compress` la guarda como `.db.zst` (restaurar: `zstd -d`).

## acceso a la db en caliente

consulta/modifica la sqlite de una app **en marcha** (lee el wal en su sitio).
salida json estructurada para que un agente la consuma; `--format table|csv` y
`--pretty` para humanos. el sql viaja por env (DBQ_*), nunca interpolado.

```bash
# orientarse
tooling/db/db-sqlite.sh --container sis-sis-1 --db /app/data/sis.db tables
tooling/db/db-sqlite.sh --container sis-sis-1 --db /app/data/sis.db schema albums

# leer (--readonly = candado de seguridad contra mutaciones accidentales)
tooling/db/db-sqlite.sh --container sis-sis-1 --db /app/data/sis.db --readonly \
    query "select id, name from artists limit 20"

# escribir (acceso total por defecto); '-' lee el sql de stdin
echo "update flags set on=1 where k='beta'" | \
    tooling/db/db-sqlite.sh --container sis-sis-1 --db /app/data/sis.db query -

# local (host python3) sobre un fichero suelto, sin docker
tooling/db/db-sqlite.sh --mode local --db ./packages/api/data/duckhunt.db count users
```

comandos: `query` · `exec` (multi-sentencia) · `tables` · `schema [tabla]` ·
`count <tabla>`. modo `docker` (node+better-sqlite3 dentro del contenedor) o
`local` (python3 stdlib en el host); `docker` se infiere si pasas `--container`.

## ios en un mac local

para enseñar una app en el simulador sin pasar por ci. el proyecto `packages/web/ios/` no se
commitea (ci lo regenera en cada run), así que el script lo scaffoldea igual que
`ios-release.yml` (cocoapods, deployment target, url scheme, icono y splash, con la config del
caller de la app) y compila sin firma. sin widgets ni intents: piden firma.

```bash
# una vez por mac: Xcode 27.1+ con su runtime de simulador, node 22, pnpm, cocoapods
platform/tooling/mobile/ios-sim.sh                  # desde la raíz de la app: install, build, lanzar
platform/tooling/mobile/ios-sim.sh --skip-web       # solo nativo (~5s si nada cambió)
platform/tooling/mobile/ios-sim.sh --device "iPhone 18 Pro" --fresh
```

## runners propios (mac studio del clúster ia01)

los workflows móviles corren en un runner de github por defecto o en los dos Mac Studio del clúster ia01
(`mac-1` = `macstudkm5u2561`, `mac-2` = `macstudkm5u2562`) si el caller pasa la etiqueta:

```yaml
uses: miermontoto/platform/.github/workflows/ios-release.yml@main   # y android-release, ios-simulator
with:
  runner: ia01-macos
```

- **por qué**: los minutos de macOS de github se facturan ×10 en un repo privado (el cupo del mes se agotó el
  2026-11-05) y un M5 Ultra compila más rápido. sin un mac encendido el job espera en cola (hasta 24 h): para
  volver a github basta quitar `runner` del caller.
- **un runner por repo y mac**: en una cuenta personal de github no hay runners de cuenta, solo de repo (hoy
  duckhunt, sis y carreterinas, 3 por mac). cada uno corre un job a la vez, todos como el usuario `adm-juan`
  (administrador con contraseña propia: los jobs no tienen sudo), con `Nice` 5 para ceder cpu a exo.
- **LaunchAgent del dominio `user/<uid>`, no LaunchDaemon**: en el dominio System codesign muere con
  `errSecInternalComponent` aunque el daemon lleve `UserName` y `SessionCreate`; en el de usuario (sesión
  Background, la de una sesión ssh) firma. sin login ese dominio no existe: un LaunchDaemon de arranque
  (`actions.runner.bootstrap.<usuario>`) le carga los agentes.
- **lo que asumen los workflows de un mac propio**: nada de `sudo` ni `xcode-select` (Xcode por
  `DEVELOPER_DIR`, action `xcode`), keychain de firma antepuesto al search list (otra app puede estar firmando a
  la vez), secretos en `RUNNER_TEMP` (el runner lo vacía al acabar) y pasos portables entre linux y macos en
  android (`sed -i.bak`, sin `grep -P`). la caché de pnpm de github solo en sus runners: en el mac el store ya
  persiste. un paso nuevo cumple lo mismo.
- **repo público** (sis): un fork podría lanzar código en el mac con un pull request que añada un workflow con
  la etiqueta, así que exige aprobación de todo colaborador externo (Settings → Actions → Fork pull request
  workflows; hecho el 2026-11-23).

alta o mantenimiento de un mac (idempotente: añade repos, rehace `.env`/`.path`, actualiza el toolchain y solo
recarga un servicio si su plist cambia), como el dueño de homebrew (`ia`), con `ssh -t` para que sudo pida su
contraseña:

```bash
# token solo para los repos que aún no tienen runner en ese mac (caduca en 1 h)
# (el fichero lleva los tokens: 600, en el home del administrador, y el script lo borra al leerlo)
REPOS=$(umask 077; mktemp)
for r in duckhunt sis carreterinas; do
  echo "miermontoto/$r $(gh api -X POST repos/miermontoto/$r/actions/runners/registration-token -q .token)"
done > "$REPOS"
scp -p "$REPOS" mac-1-prep:runner-repos && scp platform/tooling/ci/macos-runner.sh mac-1-prep: && rm "$REPOS"
ssh -t mac-1-prep 'bash macos-runner.sh --user adm-juan --name mac-1 --repos ~/runner-repos; rm macos-runner.sh'
```

pone homebrew `ruby`, `openjdk@21` y `android-commandlinetools`; para `adm-juan`, cocoapods en `~/.gem` y el
android sdk en `~/Library/Android/sdk` (`ANDROID_HOME` en el `.env` de cada runner); y el runner de cada repo en
`~adm-juan/actions-runner/<repo>` (agente en `~adm-juan/Library/LaunchAgents`, logs en
`~adm-juan/Library/Logs/actions.runner.*`). node, pnpm y el jdk los pone cada job. una app nueva: su línea en el bucle y `runner: ia01-macos` en sus callers.

## capturas de tienda

cada app replica sus pantallas en html en `assets/store/` (`index.html` + `screens.js`, que
también se publica como artifact para revisarlas) y las exporta con el renderer compartido desde
un `assets/store/render.mjs` fino:

```js
import { renderStore } from '../../platform/tooling/store/render.mjs';
renderStore({ dir: HERE, fonts: { families: ['Inter', 'JetBrains Mono'] } });
// fuentes locales: fonts: { dir, files: { Geist: 'Geist-Variable.woff2' } } · extra: routes,
// pages, chromeArgs y modes ({ maps: async (page) => … } se lanza con --maps)
```

```bash
node assets/store/render.mjs [filtro]   # exporta a assets/<tienda>/<idioma>/<slot>/ y valida
node assets/store/render.mjs --check    # solo valida los png ya exportados
node assets/store/render.mjs --serve    # galería en local
```

contrato: `window.STORE.manifest()` devuelve `[{ hash: 'x.<marco>.<n>.<lang>', w, h, outputs:
[{ path, scale }] }]` (px css × scale = px de tienda); la página pinta ese marco con `#<hash>`. las
rutas siguen `<tienda>/<idioma>/<slot>/<nn>-<slug>.png`, un slot por casilla de subida (p.ej.
`app-store/es/iphone-duo/`, `app-store/es/creative/header.png`, `play-store/en/tablet-7in/`), con
los textos de la ficha en `<tienda>/<idioma>/*.txt`. el iPhone Duo es un solo slot: exterior e
interior suman como máximo 10. el checker (`tooling/store/specs.mjs` es la fuente de tamaños) falla si un png no lo aceptaría la
tienda, si tiene alpha, si un slot pasa del máximo por idioma (10 app store, 8 play) o si falta
uno obligatorio (iphone dynamic island mediano 1206×2622, ipad 13"). en los creative de ios 27
(header 21:9 3840×1646, búsqueda 3:2 hasta 3840×2560) lo que marca `[data-safe]` debe caer en la
safe area de las plantillas de apple, que es pequeña y centrada: el fondo va a sangre.

composición: `tooling/store/kit` (`window.StoreKit`, servido en `/platform/kit/`) pone la geometría
de cada marco (`StoreKit.frames({ '<marco>': { slides, out, screen? } })`) y pinta cada slide
(`StoreKit.slide(frame, slide, i, n)`) con su layout: `rise` (titular arriba, dispositivo que sangra
por abajo), `fall` (el dispositivo entra por arriba, titular al pie), `lens` (un fragmento de la ui
ampliado), `poster` (una cifra enorme) o `scene` (sin dispositivo). la app pone la dirección de
arte: tono (`.tone-<x>` con `--kit-bg/ink/em`), tipografía (`--kit-head-*`), arte de fondo y
`StoreKit.panorama()` para un motivo que cruza toda la serie (la curva de escuchas de sis, el radar
de duckhunt, la carretera de carreterinas). así las apps comparten la mecánica y no el aspecto.

## convenciones

- comentarios en español lowercase, código en inglés (igual que las apps)
- node 22 (.nvmrc) + pnpm
- pruebas con `node:test` donde las hay: `pnpm --filter @platform/<paquete> test`
- pendiente (roadmap): billing/entitlements cuando exista pricing, scaffolder
  de apps nuevas

### convenciones web (móvil/tablet)

las apps con shell capacitor (spa empaquetada) comparten estas señales. NO las
confundas: cada una responde a una pregunta distinta.

**1. navegación → `html.compact`** (¿layout de navegación móvil?). compact =
viewport estrecho (`<= breakpoint`) **O** app nativa, salvo un tablet en horizontal
(`TABLET_LANDSCAPE_QUERY`: apaisado, ≥800px de ancho y ≥600px de alto — el alto deja
al móvil en horizontal en compacto; el ancho incluye la pantalla interior de los plegables). el tablet nativo en vertical se queda compacto (con
bottombar), igual que la densidad. lo gestiona `@platform/mobile/compact`:

```ts
// root +layout (post-hidratación): marca .native + mantiene .compact
import { installCompact } from '@platform/mobile/compact';
onMount(() => installCompact({ breakpoint: 720 }));
```

```html
<!-- app.html <head> (pre-paint, evita FOUC en web estrecha). app.html es estático,
     no puede importar el módulo: pegar el snippet con el MISMO breakpoint. -->
<script>(function(){var r=document.documentElement;r.classList.toggle('compact',window.matchMedia('(max-width:720px)').matches);})();</script>
```

en css, la croma de navegación keya de `html.compact` (`html.compact .bottombar`, y
en componentes svelte `:global(html.compact) .x`).

**2. densidad de contenido → `@media`** (¿cuánto cabe?). por ancho/orientación real,
NO por `html.compact` (un tablet apaisado es ancho de verdad → densidad de escritorio):

```css
@media (max-width: 720px), (orientation: portrait) and (max-width: 1024px) {
  /* tarjetas en vez de tablas, modales fullscreen, etc. móvil o tablet en vertical. */
}
```

el `1024px` inclusivo cubre el iPad Pro 12.9" en vertical; la orientación lo distingue
del iPad apaisado (que se queda en desktop).

**3. interacción táctil → `@media (hover: none)`** (¿hay hover?). en táctil no existe
hover: los affordances que en desktop se revelan al pasar el ratón (acciones de fila,
checks) deben ir siempre visibles. el hide-on-hover va dentro de `@media (hover: hover)`.

**4. app de ios en un mac → `html.mac`** (¿es el binario del iPad en un escritorio?). la
marca `MacDesktopPlugin` (`@platform/capacitor-native-tabs`) antes del primer paint, en iOS
Apps on Mac y en catalyst, y compensa con `pageZoom` el 77% al que macos pinta el idiom iPad
(1px css = 1pt del mac, como en safari). ahí manda el escritorio: `installCompact` no marca
`.native` y solo pone compact por ancho, y `nativeTabBar` no monta la barra nativa. un estilo
táctil keya de `.native`, nunca de `Capacitor.isNativePlatform()`, para que el mac no lo herede.

**primitivas css compartidas** (`@platform/ui/base.css`, importar al principio del
app.css): sin inflado de texto de iOS en `html` (`text-size-adjust: 100%`; webkit
agranda solo los bloques de varias líneas según el ancho), anti-zoom de iOS en inputs
(`<16px` dispara zoom al enfocar), utilidad `.u-safe-px` (safe-area lateral en
landscape) y `.u-touch-show` (reveal-en-táctil).

**páginas secundarias** (`/privacy`, `/support`, guías, documentación): todas sobre
`@platform/ui/DocPage.svelte` (barra con marca, cabecera, índice fijo en escritorio y chips en
móvil, secciones `DocSection` numeradas, pie con las demás páginas). lo común de la app se fija
una vez en el layout de un grupo de rutas `(doc)` con `setDocShell` (`@platform/ui/doc-shell`):
nombre, contacto, idioma, marca, acciones de la barra, enlaces del pie y el `afterNavigate` de
sveltekit (inyectado: con él, el enlace de la barra vuelve a la vista de la que se vino). `PrivacyPolicy` y
`Support` ya montan el armazón; lo propio de la app va en `extra` (secciones con su entrada en
el índice). el tema sale de los tokens `--ui-*` (además de los de siempre: `--ui-text-strong`,
`--ui-font-mono`, `--ui-bg-sunken`), y la prosa del contenido tiene especificidad de una clase,
así que las clases scoped de la página ganan. ningún bloque lleva margen: cada `DocSection` es
una columna con hueco (`.ui-doc-flow`) y las listas apilan sus `li` igual, así que un bloque de
prosa anidado en un `div` de la página lleva `class="ui-doc-flow"` (o su propio flex con `gap`) y
un `h3` va agrupado con lo suyo (su sección o `li`) en vez de esperar un margen encima.

**drag & drop**: el drag HTML5 (`draggable`/`dataTransfer`) **no existe en iOS
Safari/WKWebView**. si una vista lo usa, dale una alternativa táctil (menú/acciones);
no asumas que el drag funciona en la app nativa.

## licencia

[CC BY-NC-SA 4.0](./LICENSE) (Creative Commons Attribution-NonCommercial-ShareAlike
4.0 International). puedes usar, adaptar y redistribuir el código con fines **no
comerciales**, citando la autoría y compartiendo las obras derivadas bajo la misma
licencia. © Juan Mier.

`packages/runner-protocol`, `packages/oauth-as` y `packages/runner-host` tienen su propia licencia,
[PolyForm Noncommercial 1.0.0](./packages/runner-protocol/LICENSE) (el `LICENSE` de cada uno).
