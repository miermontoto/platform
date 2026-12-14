// el transporte http del endpoint mcp: json-rpc 2.0 a mano sobre POST, sin estado, sin sse y sin sesiones (streamable
// http con respuesta json). sin el sdk oficial: así no hay transporte ni server por petición, y lo que queda del
// protocolo son cuatro métodos. el resto (qué se lista, qué devuelve una llamada) es del registro (registry.ts).
// orden de las puertas: 405 en GET y DELETE antes de nada; autenticar (401 con www-authenticate, rfc 9728); el tope de
// llamadas de quien llama (429); el de bytes tras autenticar (413: sin token no se lee el cuerpo); el json y su forma
// (json-shape.ts) antes de que lo mire ningún esquema; y el despacho.
// decisiones:
// - todo fallo de una tool es isError a 200 (registry.ts); json-rpc solo lleva lo que no es de una tool: método
//   desconocido, params sin forma, cuerpo ilegible.
// - initialize responde la versión que pide el cliente si la entiende y la más nueva si no; una cabecera
//   mcp-protocol-version desconocida fuera de initialize es un 400, como en el sdk.
// - un lote (array) se despacha mensaje a mensaje; notificaciones y respuestas no contestan (202 sin cuerpo si no queda
//   nada que responder).

import { Hono, type Context, type Env, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { JSONRPC_ERROR, JSONRPC_VERSION, MCP_HTTP_ALLOWED_METHODS, MCP_METHOD, MCP_PROTOCOL_VERSION_HEADER, MCP_PROTOCOL_VERSIONS } from './constants.js';
import { jsonShapeError } from './json-shape.js';
import { WindowLimiter } from './rate-limit.js';
import { createToolRegistry } from './registry.js';
import type { McpEndpoint, McpEndpointOptions } from './types.js';

const HTTP = { accepted: 202, badRequest: 400, unauthorized: 401, methodNotAllowed: 405, payloadTooLarge: 413, tooMany: 429 } as const;
const MS_PER_S = 1000;
const BEARER_RE = /^Bearer\s+\S/i;
const SUPPORTED: readonly string[] = MCP_PROTOCOL_VERSIONS;

type RpcId = string | number;
type Params = Record<string, unknown>;
type Vars<P> = { Variables: { mcpPrincipal: P } };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is RpcId => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));
const rpcError = (id: RpcId | null, code: number, message: string) => ({ jsonrpc: JSONRPC_VERSION, id, error: { code, message } });

/** un error json-rpc de un método (params sin forma). */
class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

function assertOptions<P, E extends Env>(opts: McpEndpointOptions<P, E>): void {
  const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
  if (!positive(opts.bodyLimitBytes)) throw new Error('mcp-server: bodyLimitBytes entero positivo');
  if (!positive(opts.rateLimit.max) || !positive(opts.rateLimit.windowMs)) throw new Error('mcp-server: rateLimit con max y windowMs enteros positivos');
}

export function createMcpEndpoint<P, E extends Env = Env>(opts: McpEndpointOptions<P, E>): McpEndpoint<E> {
  assertOptions(opts);
  const registry = createToolRegistry(opts);
  const limiter = new WindowLimiter(opts.rateLimit.max, opts.rateLimit.windowMs);

  const methods: Record<string, (params: Params, principal: P) => unknown> = {
    [MCP_METHOD.initialize]: (params, principal) => ({
      protocolVersion: typeof params.protocolVersion === 'string' && SUPPORTED.includes(params.protocolVersion) ? params.protocolVersion : SUPPORTED[0],
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: opts.name, version: opts.version },
      ...(opts.instructions ? { instructions: opts.instructions(principal) } : {}),
    }),
    [MCP_METHOD.ping]: () => ({}),
    [MCP_METHOD.toolsList]: (_, principal) => ({ tools: registry.list(principal) }),
    [MCP_METHOD.toolsCall]: (params, principal) => {
      if (typeof params.name !== 'string') throw new RpcError(JSONRPC_ERROR.invalidParams, 'Invalid params: name requerido');
      return registry.call(principal, params.name, params.arguments);
    },
  };

  // la respuesta a un mensaje; null = no contesta (notificación o una respuesta del cliente).
  async function answer(msg: unknown, principal: P): Promise<object | null> {
    if (!isObject(msg) || msg.jsonrpc !== JSONRPC_VERSION) return rpcError(null, JSONRPC_ERROR.invalidRequest, 'Invalid Request');
    if (msg.method === undefined && ('result' in msg || 'error' in msg)) return null;
    if (typeof msg.method !== 'string') return rpcError(isId(msg.id) ? msg.id : null, JSONRPC_ERROR.invalidRequest, 'Invalid Request');
    if (!('id' in msg)) return null;
    if (!isId(msg.id)) return rpcError(null, JSONRPC_ERROR.invalidRequest, 'Invalid Request: id');
    const id = msg.id;
    if (!Object.hasOwn(methods, msg.method)) return rpcError(id, JSONRPC_ERROR.methodNotFound, `Method not found: ${msg.method}`);
    const params = msg.params ?? {};
    if (!isObject(params)) return rpcError(id, JSONRPC_ERROR.invalidParams, 'Invalid params');
    try {
      return { jsonrpc: JSONRPC_VERSION, id, result: await methods[msg.method]!(params, principal) };
    } catch (err) {
      if (err instanceof RpcError) return rpcError(id, err.code, err.message);
      console.error(`[mcp] ${msg.method} falló: ${(err as Error).message}`);
      return rpcError(id, JSONRPC_ERROR.internal, 'Internal error');
    }
  }

  const authenticate: MiddlewareHandler<Vars<P>> = async (c, next) => {
    const principal = await opts.authenticate(c as unknown as Context<E>);
    if (principal === null) {
      const presented = BEARER_RE.test(c.req.header('Authorization') ?? '');
      const metadata = opts.resourceMetadataUrl(c as unknown as Context<E>);
      c.header('WWW-Authenticate', `Bearer resource_metadata="${metadata}"${presented ? ', error="invalid_token"' : ''}`);
      return c.json({ error: 'invalid_token', error_description: presented ? 'access token inválido, caducado o de otro recurso' : 'access token requerido' }, HTTP.unauthorized);
    }
    const waitMs = limiter.take(opts.rateLimit.key(principal));
    if (waitMs > 0) {
      c.header('Retry-After', String(Math.ceil(waitMs / MS_PER_S)));
      return c.json(rpcError(null, JSONRPC_ERROR.server, 'Too Many Requests'), HTTP.tooMany);
    }
    c.set('mcpPrincipal', principal);
    await next();
  };

  const limit = bodyLimit({
    maxSize: opts.bodyLimitBytes,
    onError: (c) => c.json(rpcError(null, JSONRPC_ERROR.server, `Payload Too Large: más de ${opts.bodyLimitBytes} bytes`), HTTP.payloadTooLarge),
  });

  const router = new Hono<Vars<P>>();
  router.on(['GET', 'DELETE'], '/', (c) => c.body(null, HTTP.methodNotAllowed, { Allow: MCP_HTTP_ALLOWED_METHODS }));
  router.post('/', authenticate, limit, async (c) => {
    let body: unknown;
    try {
      body = JSON.parse(await c.req.text());
    } catch {
      return c.json(rpcError(null, JSONRPC_ERROR.parse, 'Parse error: Invalid JSON'), HTTP.badRequest);
    }
    const shape = jsonShapeError(body);
    if (shape !== null) return c.json(rpcError(null, JSONRPC_ERROR.invalidRequest, `Invalid Request: ${shape}`), HTTP.badRequest);
    const messages = Array.isArray(body) ? body : [body];
    if (messages.length === 0) return c.json(rpcError(null, JSONRPC_ERROR.invalidRequest, 'Invalid Request: lote vacío'), HTTP.badRequest);
    const version = c.req.header(MCP_PROTOCOL_VERSION_HEADER);
    const initializing = messages.some((m) => isObject(m) && m.method === MCP_METHOD.initialize);
    if (version !== undefined && !initializing && !SUPPORTED.includes(version)) {
      return c.json(rpcError(null, JSONRPC_ERROR.invalidRequest, `Bad Request: versión del protocolo no soportada (${version})`), HTTP.badRequest);
    }
    const principal = c.get('mcpPrincipal');
    const replies = (await Promise.all(messages.map((msg) => answer(msg, principal)))).filter((r): r is object => r !== null);
    if (replies.length === 0) return c.body(null, HTTP.accepted);
    return c.json(Array.isArray(body) ? replies : replies[0]);
  });
  return { router: router as unknown as Hono<E> };
}
