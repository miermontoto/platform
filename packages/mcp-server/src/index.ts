// barrel de @platform/mcp-server: el endpoint mcp sin estado de una app. hoy (P4a) la definición de tools, el núcleo
// puro (qué se lista y qué devuelve una llamada, con allow en cada una) y los bloques de contenido; el transporte http
// (createMcpEndpoint) llega en P4b con la forma de McpEndpointOptions.
export { defineTool } from './define-tool.js';
export { createToolRegistry, inputIssuesText } from './registry.js';
export { imageContent, isRawContent, rawContent, textContent, toolError, type RawContent } from './content.js';
export { MCP_HTTP_ALLOWED_METHODS, MCP_INPUT_ISSUES_MAX, MCP_INVALID_ARGUMENTS, MCP_JSON_INDENT, MCP_TOOL_NAME_RE, TOOL_ACCESS } from './constants.js';
export type * from './types.js';
