// tope por clave en ventana fija (el dcr por ip). en memoria: un reinicio lo resetea, aceptable para un
// endpoint que solo frena el abuso. con el mapa lleno se barren las ventanas cerradas y, si no basta, la
// clave más antigua.
import { RATE_LIMIT_MAX_KEYS, RATE_LIMIT_WINDOW_MS } from './constants.js';

export class WindowLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs = RATE_LIMIT_WINDOW_MS,
  ) {}

  /** gasta un intento de `key`: 0 si cabe; si no, los ms hasta que se abra la ventana. */
  take(key: string): number {
    const now = Date.now();
    const hit = this.hits.get(key);
    if (hit && hit.resetAt > now) {
      if (hit.count >= this.max) return hit.resetAt - now;
      hit.count += 1;
      return 0;
    }
    this.hits.delete(key);
    if (this.hits.size >= RATE_LIMIT_MAX_KEYS && this.sweep() === 0) this.hits.delete(this.hits.keys().next().value as string);
    this.hits.set(key, { count: 1, resetAt: now + this.windowMs });
    return 0;
  }

  sweep(): number {
    const now = Date.now();
    const closed = [...this.hits].filter(([, hit]) => hit.resetAt <= now).map(([key]) => key);
    closed.forEach((key) => this.hits.delete(key));
    return closed.length;
  }
}
