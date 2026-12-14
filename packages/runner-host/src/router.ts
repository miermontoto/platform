// el cable v0 por http (claim, lease, events, result, unpair y la bajada de adjuntos) sobre el núcleo del host
// (host.ts): aquí solo la puerta y la forma; lo que pasa con cada petición es del núcleo.
// puerta de toda ruta, en este orden (la de duckhunt, routes/runner-v0.ts): la cabecera de versión (exigida y devuelta,
// también en los errores); el bearer de la audiencia del runner (un token per-run no vale aquí); el tope de bytes TRAS el
// bearer (sin token no se lee el cuerpo); el json y su forma (jsonShapeError) antes de cualquier zod; y el esquema.
// todo error va en el sobre `{ error: { code, message } }`, también el de un fallo de la app (500 unavailable).
// decisiones:
// - las rutas cuelgan de RUNNER_HOST_MOUNT y su middleware solo de `/v0/*`: la app puede montar más cosas en el mismo
//   path (la extensión de duckhunt) sin pasar por esta puerta.
// - un run de otro usuario, de otra máquina o de otro segmento en la bajada de un adjunto es 404, nunca 403.

import { Hono, type Context, type Env, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { jsonShapeError } from '@platform/mcp-server';
import type { TokenIssuer } from '@platform/oauth-as';
import {
  RUN_ATTACHMENTS_MAX,
  RUN_ID_V0_RE,
  RUNNER_PROTOCOL_HEADER,
  RUNNER_PROTOCOL_V0,
  V0_ATTACHMENT_N_PLACEHOLDER,
  V0_ENDPOINT,
  V0_ERROR_CODE,
  V0_OPTIONAL_ENDPOINT,
  V0_REQUEST_BYTES_MAX,
  V0_RUN_ID_PLACEHOLDER,
  type ClaimResponseV0,
  type EventsRequestV0,
  type EventsResponseV0,
  type LeaseRequestV0,
  type LeaseResponseV0,
  type ResultRequestV0,
  type ResultResponseV0,
  type UnpairResponseV0,
} from '@platform/runner-protocol';
import type { ZodType, ZodTypeDef } from 'zod/v3';
import { RUNNER_HOST_MOUNT } from './constants.js';
import { claimBodyV0, eventsBodyV0, leaseBodyV0, resultBodyV0, type ClaimBodyV0 } from './wire.js';

/** quien llama al cable: el usuario y la credencial del bearer del daemon, con lo que concedió en el consent. */
export interface V0Caller<G> {
  userId: number;
  clientId: string;
  scope: string;
  grant: G;
}

/** lo que responde el núcleo: el cuerpo, o el error del sobre de v0. */
export type V0Outcome<T> = { ok: true; body: T } | { ok: false; status: 403 | 404 | 409; code: string; message: string };

/** los bytes de un adjunto (AttachmentStore.open). */
export interface V0AttachmentBody {
  body: Uint8Array | ReadableStream<Uint8Array>;
  size: number;
  mimeType?: string;
}

/** el núcleo que sirve el cable (host.ts). */
export interface V0Core<G, E extends Env> {
  runnerAudience: string;
  tokens: TokenIssuer<G>;
  claim(c: Context<E>, caller: V0Caller<G>, body: ClaimBodyV0): Promise<V0Outcome<ClaimResponseV0>>;
  lease(caller: V0Caller<G>, publicId: string, body: LeaseRequestV0): V0Outcome<LeaseResponseV0>;
  events(caller: V0Caller<G>, publicId: string, body: EventsRequestV0): V0Outcome<EventsResponseV0>;
  result(caller: V0Caller<G>, publicId: string, body: ResultRequestV0): Promise<V0Outcome<ResultResponseV0>>;
  unpair(caller: V0Caller<G>): UnpairResponseV0;
  // null = la app no sirve adjuntos (la ruta no existe ni sale en el discovery).
  attachment: ((caller: V0Caller<G>, publicId: string, n: number) => Promise<V0AttachmentBody | null>) | null;
}

type V0Env<G> = { Variables: { rhCaller: V0Caller<G> } };
type V0Context<G> = Context<V0Env<G>>;
type Parsed<T> = { ok: true; value: T } | { ok: false; res: Response };

const HTTP = { badRequest: 400, unauthorized: 401, notFound: 404, payloadTooLarge: 413, internal: 500 } as const;
const BEARER_RE = /^Bearer\s+(\S+)$/i;
const N_RE = /^[1-9]\d*$/;
const NO_STORE = 'no-store';
const OCTET_STREAM = 'application/octet-stream';
// la ruta del router (montado en RUNNER_HOST_MOUNT) de un endpoint del cable, con sus parámetros de hono.
const routeOf = (endpoint: string) => endpoint.slice(RUNNER_HOST_MOUNT.length).replace(V0_RUN_ID_PLACEHOLDER, ':id').replace(V0_ATTACHMENT_N_PLACEHOLDER, ':n');
const V0_SCOPE = `${routeOf(V0_ENDPOINT.claim).split('/').slice(0, 2).join('/')}/*`;

const fail = (c: Context, status: ContentfulStatusCode, code: string, message: string, retryable?: boolean): Response =>
  c.json({ error: { code, message, ...(retryable ? { retryable } : {}) } }, status);
const respond = <T>(c: Context, out: V0Outcome<T>): Response => (out.ok ? c.json(out.body as object) : fail(c, out.status, out.code, out.message));

// el cuerpo con su forma y su esquema, o la respuesta del 400 con el primer problema.
async function parsed<T>(c: Context, schema: ZodType<T, ZodTypeDef, unknown>): Promise<Parsed<T>> {
  const text = await c.req.text();
  let json: unknown;
  try {
    json = text.trim() ? JSON.parse(text) : {};
  } catch {
    return { ok: false, res: fail(c, HTTP.badRequest, V0_ERROR_CODE.invalidRequest, 'json ilegible') };
  }
  const shape = jsonShapeError(json);
  if (shape !== null) return { ok: false, res: fail(c, HTTP.badRequest, V0_ERROR_CODE.invalidRequest, shape) };
  const out = schema.safeParse(json);
  if (!out.success) {
    const issue = out.error.issues[0];
    return { ok: false, res: fail(c, HTTP.badRequest, V0_ERROR_CODE.invalidRequest, issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'payload inválido') };
  }
  return { ok: true, value: out.data };
}

// el id público de la ruta (opaco, RUN_ID_V0_RE), o el 400.
const runIdOf = (c: Context): string | null => {
  const id = c.req.param('id') ?? '';
  return RUN_ID_V0_RE.test(id) ? id : null;
};

export function createV0Router<G, E extends Env>(core: V0Core<G, E>): Hono<E> {
  const gate: MiddlewareHandler<V0Env<G>> = async (c, next) => {
    c.header(RUNNER_PROTOCOL_HEADER, RUNNER_PROTOCOL_V0);
    if (c.req.header(RUNNER_PROTOCOL_HEADER) !== RUNNER_PROTOCOL_V0) {
      return fail(c, HTTP.badRequest, V0_ERROR_CODE.protocolVersionUnsupported, `${RUNNER_PROTOCOL_HEADER}: ${RUNNER_PROTOCOL_V0} requerida`);
    }
    const raw = (c.req.header('Authorization') ?? '').match(BEARER_RE)?.[1];
    const token = raw ? core.tokens.validate(raw, core.runnerAudience) : null;
    if (!token || token.runId !== null) return fail(c, HTTP.unauthorized, V0_ERROR_CODE.unauthorized, 'access token ausente, inválido, caducado o de otra audiencia');
    c.set('rhCaller', { userId: token.userId, clientId: token.clientId, scope: token.scope, grant: token.grant });
    await next();
    c.res.headers.set(RUNNER_PROTOCOL_HEADER, RUNNER_PROTOCOL_V0);
  };
  // tras la puerta: sin cabecera o sin token, 400/401 sin leer el cuerpo.
  const limit = bodyLimit({
    maxSize: V0_REQUEST_BYTES_MAX,
    onError: (c) => fail(c, HTTP.payloadTooLarge, V0_ERROR_CODE.payloadTooLarge, `más de ${V0_REQUEST_BYTES_MAX} bytes`),
  });

  const router = new Hono<V0Env<G>>();
  router.use(V0_SCOPE, gate, limit);
  router.onError((err, c) => {
    console.error(`[runner-host] ${c.req.method} ${c.req.path} falló: ${err.message}`);
    c.header(RUNNER_PROTOCOL_HEADER, RUNNER_PROTOCOL_V0);
    return fail(c, HTTP.internal, V0_ERROR_CODE.unavailable, 'error interno de la plataforma', true);
  });
  const caller = (c: V0Context<G>) => c.get('rhCaller');
  const badId = (c: Context) => fail(c, HTTP.badRequest, V0_ERROR_CODE.invalidRequest, 'id de run inválido');

  router.post(routeOf(V0_ENDPOINT.claim), async (c) => {
    const body = await parsed(c, claimBodyV0);
    return body.ok ? respond(c, await core.claim(c as unknown as Context<E>, caller(c), body.value)) : body.res;
  });

  router.post(routeOf(V0_ENDPOINT.lease), async (c) => {
    const id = runIdOf(c);
    if (!id) return badId(c);
    const body = await parsed(c, leaseBodyV0);
    return body.ok ? respond(c, core.lease(caller(c), id, body.value as LeaseRequestV0)) : body.res;
  });

  router.post(routeOf(V0_ENDPOINT.events), async (c) => {
    const id = runIdOf(c);
    if (!id) return badId(c);
    const body = await parsed(c, eventsBodyV0);
    return body.ok ? respond(c, core.events(caller(c), id, body.value as EventsRequestV0)) : body.res;
  });

  router.post(routeOf(V0_ENDPOINT.result), async (c) => {
    const id = runIdOf(c);
    if (!id) return badId(c);
    const body = await parsed(c, resultBodyV0);
    return body.ok ? respond(c, await core.result(caller(c), id, body.value as ResultRequestV0)) : body.res;
  });

  router.post(routeOf(V0_ENDPOINT.unpair), (c) => c.json(core.unpair(caller(c))));

  const attachment = core.attachment;
  if (attachment) {
    router.get(routeOf(V0_OPTIONAL_ENDPOINT.attachment), async (c) => {
      const id = runIdOf(c);
      const raw = c.req.param('n') ?? '';
      const n = N_RE.test(raw) ? Number(raw) : 0;
      if (!id || n > RUN_ATTACHMENTS_MAX || n < 1) return fail(c, HTTP.badRequest, V0_ERROR_CODE.invalidRequest, 'id de run o adjunto inválido');
      const file = await attachment(caller(c), id, n);
      if (!file) return fail(c, HTTP.notFound, V0_ERROR_CODE.runNotFound, `adjunto ${n} de ${id} no encontrado`);
      return c.body(file.body as Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>, 200, { 'Content-Type': file.mimeType ?? OCTET_STREAM, 'Content-Length': String(file.size), 'Cache-Control': NO_STORE });
    });
  }
  // una ruta del cable que no existe, también en el sobre (el notFound de un sub-router no se usa al montarlo).
  router.all(V0_SCOPE, (c) => fail(c, HTTP.notFound, V0_ERROR_CODE.invalidRequest, `${c.req.method} ${c.req.path} no existe`));
  return router as unknown as Hono<E>;
}
