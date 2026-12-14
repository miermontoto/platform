// la guarda estructural de un json de fuera, antes de cualquier zod (el cuerpo de /mcp y el de las rutas v0 del runner):
// zod 3 cuesta por valor, no por byte. pura y sin dependencias (la de duckhunt, routes/json-shape.ts).
import { JSON_SHAPE_ERROR, JSON_SHAPE_MAX_DEPTH, JSON_SHAPE_MAX_VALUES } from './constants.js';

const isContainer = (v: unknown): v is object => typeof v === 'object' && v !== null;

/**
 * null si el json cabe en JSON_SHAPE_MAX_VALUES valores y JSON_SHAPE_MAX_DEPTH niveles; si no, el error del 400. va antes
 * de cualquier zod sobre un json de fuera: iterativo (un cuerpo hondo no tumba la pila) y corta en cuanto rebasa.
 */
export function jsonShapeError(json: unknown): string | null {
  const stack: Array<[object, number]> = isContainer(json) ? [[json, 1]] : [];
  let values = 1;
  for (let top = stack.pop(); top; top = stack.pop()) {
    const [node, depth] = top;
    if (depth > JSON_SHAPE_MAX_DEPTH) return JSON_SHAPE_ERROR.tooDeep;
    const children: unknown[] = Array.isArray(node) ? node : Object.values(node);
    values += children.length;
    if (values > JSON_SHAPE_MAX_VALUES) return JSON_SHAPE_ERROR.tooManyValues;
    children.filter(isContainer).forEach((child) => stack.push([child, depth + 1]));
  }
  return null;
}
