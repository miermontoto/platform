// tipos públicos de @platform/mcp-server (P4, congelados el 15-dic): lo que una app declara de sus tools y de su
// endpoint /mcp. `P` es quien llama (lo que devuelve authenticate: en runner-host, el principal de un token per-run).
// decisiones:
// - allow(principal, scope, tool) en cada tools/list (lo que no permite no se lista) y en cada tools/call.
// - todo lo que falla en una tool (desconocida, no permitida, entrada inválida, el handler lanza) es un resultado
//   isError con status 200, nunca un error json-rpc: el agente lo lee y puede reintentar.
// - la entrada la valida cualquier esquema con safeParse (zod 3 o 4) antes del handler; el json schema publicado
//   es `inputSchema` si la tool lo trae (mismo orden de claves) o el que derive el endpoint (inputSchemaOf).
// - el endpoint http (createMcpEndpoint, endpoint.ts): sin estado, json-rpc sobre POST, 405 en GET y DELETE.

import type { Context, Env, Hono } from 'hono';
import type { TOOL_ACCESS } from './constants.js';

type MaybePromise<T> = T | Promise<T>;

export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };

export type ToolAccess = (typeof TOOL_ACCESS)[keyof typeof TOOL_ACCESS];

/** un problema de validación de la entrada (la forma de zod 3 y 4). */
export interface McpInputIssue {
  path: ReadonlyArray<PropertyKey>;
  message: string;
}

/** el esquema de la entrada de una tool: cualquiera con safeParse (un esquema zod lo es). */
export interface McpInput<I> {
  safeParse(input: unknown): { success: true; data: I } | { success: false; error: { issues: ReadonlyArray<McpInputIssue> } };
}

/** bloques de contenido de un resultado (el subset del protocolo mcp que usan las apps). */
export type McpContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'resource'; resource: { uri: string; mimeType: string; text: string } }
  | { type: 'resource'; resource: { uri: string; mimeType: string; blob: string } };

/** el resultado de tools/call. */
export interface McpToolResult {
  content: McpContent[];
  isError?: boolean;
}

/** anotaciones publicadas de una tool (readOnlyHint lo pone `access`). */
export interface McpToolAnnotations {
  title?: string;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** lo que recibe un handler: quien llama (ya con allow) y la entrada ya validada. */
export interface McpToolCall<P, I> {
  principal: P;
  input: I;
  name: string;
}

/**
 * una tool. el handler devuelve datos (viajan como json en un bloque de texto) o un resultado ya formado
 * (rawContent, toolError); si lanza, isError con su mensaje.
 */
export interface McpTool<P, I = unknown> {
  name: string;
  description: string;
  input: McpInput<I>;
  inputSchema?: JsonObject;
  access: ToolAccess;
  // lo que se le pregunta a allow(); omitido = `access`.
  scope?: string;
  annotations?: McpToolAnnotations;
  handler(call: McpToolCall<P, I>): unknown;
}

/** lo que publica tools/list de una tool. */
export interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema: JsonObject;
  annotations: McpToolAnnotations & { readOnlyHint: boolean };
}

/** el host decide en cada list y cada call: quién llama, el scope de la tool y su nombre. */
export type McpAllow<P> = (principal: P, scope: string, tool: string) => boolean;

export interface ToolRegistryOptions<P> {
  tools: ReadonlyArray<McpTool<P>>;
  allow: McpAllow<P>;
  // el json schema de una tool sin `inputSchema` (p. ej. zod-to-json-schema); sin él, toda tool lo trae.
  inputSchemaOf?(input: McpInput<unknown>): JsonObject;
  // el texto del isError de un handler que lanza; por defecto el message del Error (la convención de duckhunt: el
  // handler lanza con un mensaje para el agente). una app que no quiere filtrar internos solo deja pasar los suyos.
  errorText?(err: unknown): string;
}

/** el núcleo puro del endpoint: lo que lista y lo que ejecuta para quien llama. */
export interface ToolRegistry<P> {
  list(principal: P): McpToolDescriptor[];
  call(principal: P, name: string, args: unknown): Promise<McpToolResult>;
}

/** tope de llamadas por ventana y por clave de quien llama (p. ej. el usuario). */
export interface McpRateLimit<P> {
  windowMs: number;
  max: number;
  key(principal: P): string;
}

export interface McpEndpointOptions<P, E extends Env = Env> extends ToolRegistryOptions<P> {
  name: string;
  version: string;
  // null = 401 con www-authenticate (rfc 9728) apuntando a resourceMetadataUrl.
  authenticate(c: Context<E>): MaybePromise<P | null>;
  resourceMetadataUrl(c: Context<E>): string;
  bodyLimitBytes: number;
  rateLimit: McpRateLimit<P>;
  instructions?(principal: P): string;
}

export interface McpEndpoint<E extends Env = Env> {
  // montado donde la app sirve su mcp (p. ej. app.route('/mcp', endpoint.router)).
  router: Hono<E>;
}

/** createMcpEndpoint (endpoint.ts). */
export type CreateMcpEndpoint = <P, E extends Env = Env>(opts: McpEndpointOptions<P, E>) => McpEndpoint<E>;
