// constantes de @platform/mcp-server.

/** qué hace una tool: read no cambia nada (readOnlyHint en tools/list); write crea o cambia algo del host. */
export const TOOL_ACCESS = {
  read: 'read',
  write: 'write',
} as const;

/** nombre de una tool: el que la spec de mcp recomienda (y aceptan los clientes). */
export const MCP_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/** sin estado: solo POST. GET (stream sse) y DELETE (fin de sesión) responden 405 con este Allow. */
export const MCP_HTTP_ALLOWED_METHODS = 'POST';

/** problemas de validación de la entrada que lista un isError (el resto se cuenta). */
export const MCP_INPUT_ISSUES_MAX = 20;

/** sangría del json con el que un resultado de datos viaja como texto. */
export const MCP_JSON_INDENT = 2;

/** prefijo del texto de un isError por entrada inválida (el de duckhunt, que los agentes ya conocen). */
export const MCP_INVALID_ARGUMENTS = 'invalid arguments';

// --- guarda estructural del json de fuera (json-shape.ts): antes de todo zod, en /mcp y en las rutas v0 del runner ---
// el 400 de un json que rebasa un tope.
export const JSON_SHAPE_ERROR = { tooManyValues: 'cuerpo json con demasiados valores', tooDeep: 'cuerpo json demasiado anidado' } as const;
// valores json (escalares, arrays y objetos) de un cuerpo antes del zod. zod 3 recorre un array entero pasado su .max()
// y crea un issue por elemento (GHSA-mrhx-c7xc-m3w5): su coste va con los valores, no con los bytes (~1,2 µs cada uno).
// el mayor legítimo es el claim de un runner con todos sus recortes llenos (~33,6k); ~2× de margen.
export const JSON_SHAPE_MAX_VALUES = 65_536;
// arrays/objetos anidados: el más hondo legítimo es 7 (con el sobre json-rpc de /mcp). un blob libre va a JSON.stringify,
// que revienta la pila a unos miles de niveles.
export const JSON_SHAPE_MAX_DEPTH = 32;

// --- transporte (endpoint.ts) ---
/** versiones del protocolo mcp que entiende el endpoint, la más nueva primero (las del sdk oficial 1.32). */
export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'] as const;
/** cabecera con la versión negociada en toda petición tras initialize. */
export const MCP_PROTOCOL_VERSION_HEADER = 'mcp-protocol-version';
export const JSONRPC_VERSION = '2.0';
/** códigos de error json-rpc 2.0 (más el de servidor del sdk para el 413 y el 429). */
export const JSONRPC_ERROR = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  server: -32000,
} as const;
export const MCP_METHOD = {
  initialize: 'initialize',
  ping: 'ping',
  toolsList: 'tools/list',
  toolsCall: 'tools/call',
} as const;
/** claves vivas del tope de llamadas; lleno, se barren las ventanas cerradas y, si no basta, la más antigua. */
export const MCP_RATE_LIMIT_MAX_KEYS = 10_000;
