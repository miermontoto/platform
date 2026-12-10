// factoría del hono base de la plataforma: proxy del rum de la web, telemetría http
// (span + access log), cors y tope de body en /api/* y errores estructurados con trace id
import { Hono } from 'hono';
import type { Context, Env } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { METHOD_NAME_ALL } from 'hono/router';
import { PatternRouter } from 'hono/router/pattern-router';
import { trace } from '@opentelemetry/api';
import { createLogger, currentTraceId } from '@platform/observability';
import { mountRumProxy, type ClientTelemetryOptions } from './rum-proxy.js';
import { DEFAULT_QUIET_PATHS, TRACE_HEADER, httpTelemetry, loggablePath } from './http-telemetry.js';

export interface PlatformAppOptions {
  // prefijos de mensaje que indican fallo de config/dependencia externa → 503 en vez de 500
  configErrorPrefixes?: RegExp;
  // rutas sin span ni access log (default: assets estáticos de la spa y sondas de salud)
  quietPaths?: RegExp;
  // proxy del rum de la web y las apps nativas hacia openobserve (RUM_PROXY_PATH). activo por
  // defecto; `identify` pone el usr.id de la sesión en cada evento. false lo desmonta
  clientTelemetry?: ClientTelemetryOptions | false;
  // tope del body en /api/* (1 MiB por defecto): acota lo que cualquier ruta parsea antes de validarlo.
  // corre antes que las rutas y que el gate de sesión de la app: un body sin content-length se lee hasta
  // él sin autenticar, así que no sube por ruta. la que acepte más va en `exempt`. false lo quita
  bodyLimit?: ApiBodyLimitOptions | false;
}

export interface ApiBodyLimitOptions {
  maxBytes?: number;
  // patrones de ruta de hono (`/api/media/*`, `/api/runs/:id/events`) que este tope salta, sea cual sea el
  // método: cada uno pone su propio bodyLimit DESPUÉS de autenticar (o el suyo, más estricto, si es pre-auth)
  exempt?: string[];
}

const log = createLogger('api');
// el origin por defecto de cors(); explícito porque hasta hono 4.12.6 es obligatorio en las opciones
const ANY_ORIGIN = '*';
const API_PATHS = '/api/*';
const DEFAULT_BODY_LIMIT_BYTES = 1024 * 1024;
const PAYLOAD_TOO_LARGE = 413;
const PAYLOAD_TOO_LARGE_ERROR = 'cuerpo demasiado grande';

// desde hono 4.12.16 un body sin content-length (chunked) se lee entero, hasta el tope, antes de la ruta:
// al pasarlo responde esto sin llegar a ella ni al onError
const payloadTooLarge = (c: Context) => c.json({ error: PAYLOAD_TOO_LARGE_ERROR }, PAYLOAD_TOO_LARGE);

/**
 * crea el hono base con el middleware estándar. las rutas, el gate de sesión
 * y la spa los registra cada app encima.
 */
export function createPlatformApp<E extends Env>(opts: PlatformAppOptions = {}): Hono<E> {
  const app = new Hono<E>();

  // antes que todo lo demás: responde sin pasar por el span http, cors ni el gate de la app
  if (opts.clientTelemetry !== false) mountRumProxy(app, opts.clientTelemetry);
  app.use('*', httpTelemetry(opts.quietPaths ?? DEFAULT_QUIET_PATHS));
  // x-trace-id expuesto a los clientes cross-origin (app nativa contra la api remota)
  app.use(API_PATHS, cors({ origin: ANY_ORIGIN, exposeHeaders: [TRACE_HEADER] }));
  if (opts.bodyLimit !== false) {
    const { maxBytes = DEFAULT_BODY_LIMIT_BYTES, exempt = [] } = opts.bodyLimit ?? {};
    const exempted = new PatternRouter<true>();
    exempt.forEach((path) => exempted.add(METHOD_NAME_ALL, path, true));
    const limit = bodyLimit({ maxSize: maxBytes, onError: payloadTooLarge });
    app.use(API_PATHS, (c, next) => (exempted.match(METHOD_NAME_ALL, c.req.path)[0].length ? next() : limit(c, next)));
  }

  // traduce errores no capturados a respuestas estructuradas en /api/*, con el trace id
  // para saltar a la traza. fuera de /api responde como el handler por defecto de hono
  // (relanzar haría que hono reinvocara este handler en cada nivel de middleware).
  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    const msg = err instanceof Error ? err.message : String(err);
    trace.getActiveSpan()?.recordException(err);
    log.error(`${c.req.method} ${loggablePath(c)}:`, err);
    if (!c.req.path.startsWith('/api/')) return c.text('Internal Server Error', 500);
    const isConfig = opts.configErrorPrefixes?.test(msg) ?? false;
    return c.json({ error: msg, traceId: currentTraceId() }, isConfig ? 503 : 500);
  });

  return app;
}
