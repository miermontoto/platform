// resultados ya formados de una tool: lo que el handler devuelve cuando no son datos que viajen como json.
import type { McpContent, McpToolResult } from './types.js';

// marca de un resultado ya formado: el registro lo pasa tal cual en vez de serializarlo (Symbol.for: vale entre copias
// del paquete).
const RAW_CONTENT = Symbol.for('@platform/mcp-server:raw-content');

export interface RawContent {
  readonly [RAW_CONTENT]: true;
  content: McpContent[];
  isError?: boolean;
}

/** bloques que el resultado lleva tal cual (imagen, recurso, varios textos). */
export const rawContent = (content: McpContent[]): RawContent => ({ [RAW_CONTENT]: true, content });

/** un error para el agente sin lanzar (p. ej. con bloques). */
export const toolError = (text: string): RawContent => ({ [RAW_CONTENT]: true, content: [{ type: 'text', text }], isError: true });

export const isRawContent = (v: unknown): v is RawContent => typeof v === 'object' && v !== null && (v as Record<symbol, unknown>)[RAW_CONTENT] === true;

export const textContent = (text: string): McpContent => ({ type: 'text', text });

/** una imagen (raster) en base64 para el cliente del agente. */
export const imageContent = (bytes: Uint8Array, mimeType: string): McpContent => ({ type: 'image', data: Buffer.from(bytes).toString('base64'), mimeType });

/** el resultado de un raw (sin la marca). */
export const resultOfRaw = (raw: RawContent): McpToolResult => ({ content: raw.content, ...(raw.isError ? { isError: true } : {}) });
