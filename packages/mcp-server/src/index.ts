// barrel de @platform/mcp-server: el endpoint mcp sin estado de una app. la definición de tools, el núcleo puro (qué se
// lista y qué devuelve una llamada, con allow en cada una), los bloques de contenido, el transporte http
// (createMcpEndpoint: json-rpc sobre POST) y la guarda estructural del json de fuera, que comparte con runner-host.
export { defineTool } from './define-tool.js';
export { createToolRegistry, inputIssuesText } from './registry.js';
export { createMcpEndpoint } from './endpoint.js';
export { jsonShapeError } from './json-shape.js';
export { imageContent, isRawContent, rawContent, textContent, toolError, type RawContent } from './content.js';
export {
  JSON_SHAPE_ERROR,
  JSON_SHAPE_MAX_DEPTH,
  JSON_SHAPE_MAX_VALUES,
  JSONRPC_ERROR,
  MCP_HTTP_ALLOWED_METHODS,
  MCP_INPUT_ISSUES_MAX,
  MCP_INVALID_ARGUMENTS,
  MCP_JSON_INDENT,
  MCP_METHOD,
  MCP_PROTOCOL_VERSION_HEADER,
  MCP_PROTOCOL_VERSIONS,
  MCP_TOOL_NAME_RE,
  TOOL_ACCESS,
} from './constants.js';
export type * from './types.js';
