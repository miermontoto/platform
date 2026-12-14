// el núcleo del endpoint, sin http: qué tools ve quien llama y qué devuelve una llamada. el transporte (P4b) solo
// autentica, valida el cuerpo y delega aquí.
// decisiones:
// - allow() decide en cada list y en cada call (el gate de la app puede cambiar entre dos llamadas): una tool que no
//   permite no se lista, y llamarla es «desconocida», igual que una que no existe (no se revela el catálogo).
// - todo fallo es un resultado isError (status 200): desconocida, entrada inválida, el handler lanza.
// - un dato viaja como json con sangría en un bloque de texto; un RawContent, tal cual.
// - el texto de un handler que lanza lo decide errorText (por defecto el message del Error).

import { MCP_INPUT_ISSUES_MAX, MCP_INVALID_ARGUMENTS, MCP_JSON_INDENT, TOOL_ACCESS } from './constants.js';
import { isRawContent, resultOfRaw, toolError } from './content.js';
import type { McpInputIssue, McpTool, McpToolDescriptor, McpToolResult, ToolRegistry, ToolRegistryOptions } from './types.js';

const scopeOf = <P>(tool: McpTool<P>): string => tool.scope ?? tool.access;
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** una línea por problema (`ruta: mensaje`), los MCP_INPUT_ISSUES_MAX primeros y cuántos quedan. */
export function inputIssuesText(issues: ReadonlyArray<McpInputIssue>): string {
  const lines = issues.slice(0, MCP_INPUT_ISSUES_MAX).map((i) => (i.path.length > 0 ? `${i.path.map(String).join('.')}: ${i.message}` : i.message));
  const more = issues.length - lines.length;
  return `${MCP_INVALID_ARGUMENTS}: ${lines.join('; ')}${more > 0 ? `; …and ${more} more` : ''}`;
}

export function createToolRegistry<P>(opts: ToolRegistryOptions<P>): ToolRegistry<P> {
  const byName = new Map(opts.tools.map((t) => [t.name, t] as const));
  if (byName.size !== opts.tools.length) throw new Error('nombres de tool repetidos');
  const schemaOf = (tool: McpTool<P>) => {
    if (tool.inputSchema) return tool.inputSchema;
    if (!opts.inputSchemaOf) throw new Error(`la tool ${tool.name} no trae inputSchema y el registro no sabe derivarlo`);
    return opts.inputSchemaOf(tool.input);
  };
  // al arrancar, no en el primer list: una tool sin esquema es un error de la app.
  const descriptors = new Map(
    opts.tools.map((t) => [
      t.name,
      { name: t.name, description: t.description, inputSchema: schemaOf(t), annotations: { ...t.annotations, readOnlyHint: t.access === TOOL_ACCESS.read } } satisfies McpToolDescriptor,
    ]),
  );
  const visible = (principal: P, tool: McpTool<P> | undefined): tool is McpTool<P> => !!tool && opts.allow(principal, scopeOf(tool), tool.name);
  const errorText = opts.errorText ?? messageOf;

  return {
    list: (principal) => opts.tools.filter((t) => visible(principal, t)).map((t) => descriptors.get(t.name)!),
    async call(principal, name, args) {
      const tool = byName.get(name);
      if (!visible(principal, tool)) return resultOfRaw(toolError(`tool desconocida: ${name}`));
      const parsed = tool.input.safeParse(args ?? {});
      if (!parsed.success) return resultOfRaw(toolError(inputIssuesText(parsed.error.issues)));
      try {
        const out = await tool.handler({ principal, input: parsed.data, name });
        return isRawContent(out) ? resultOfRaw(out) : ({ content: [{ type: 'text', text: JSON.stringify(out ?? null, null, MCP_JSON_INDENT) }] } satisfies McpToolResult);
      } catch (err) {
        return resultOfRaw(toolError(errorText(err)));
      }
    },
  };
}
