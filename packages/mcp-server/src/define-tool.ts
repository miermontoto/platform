// una tool = su descriptor y su handler tipados juntos: la entrada que valida `input` es la que recibe el handler.
import { MCP_TOOL_NAME_RE } from './constants.js';
import type { McpTool } from './types.js';

/** define una tool; un nombre que la spec de mcp no admite lanza al arrancar, no al listar. */
export function defineTool<P, I>(tool: McpTool<P, I>): McpTool<P, I> {
  if (!MCP_TOOL_NAME_RE.test(tool.name)) throw new Error(`nombre de tool inválido: ${tool.name}`);
  return tool;
}
