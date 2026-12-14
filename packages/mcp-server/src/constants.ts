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
