// tope de llamadas por clave en ventana fija (McpRateLimit). en memoria: un reinicio lo resetea, aceptable para un
// tope que solo frena el abuso. con el mapa lleno se barren las ventanas cerradas y, si no basta, la clave más antigua.
import { MCP_RATE_LIMIT_MAX_KEYS } from './constants.js';

export class WindowLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly maxKeys = MCP_RATE_LIMIT_MAX_KEYS,
  ) {}

  /** gasta un intento de `key`: 0 si cabe; si no, los ms hasta que se abra la ventana. */
  take(key: string, now = Date.now()): number {
    const hit = this.hits.get(key);
    if (hit && hit.resetAt > now) {
      if (hit.count >= this.max) return hit.resetAt - now;
      hit.count += 1;
      return 0;
    }
    this.hits.delete(key);
    if (this.hits.size >= this.maxKeys && this.sweep(now) === 0) this.hits.delete(this.hits.keys().next().value as string);
    this.hits.set(key, { count: 1, resetAt: now + this.windowMs });
    return 0;
  }

  sweep(now = Date.now()): number {
    const closed = [...this.hits].filter(([, hit]) => hit.resetAt <= now).map(([key]) => key);
    closed.forEach((key) => this.hits.delete(key));
    return closed.length;
  }
}
