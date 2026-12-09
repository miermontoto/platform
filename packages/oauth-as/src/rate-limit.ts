// tope por clave en ventana fija (dcr y authorize por ip). en memoria: un reinicio lo resetea, aceptable
// para un endpoint que solo frena el abuso. con el mapa lleno se barren las ventanas cerradas y, si no
// basta, la clave más antigua.
import { isIPv4, isIPv6 } from 'node:net';
import { RATE_LIMIT_MAX_KEYS, RATE_LIMIT_WINDOW_MS } from './constants.js';

const IPV6_HEXTETS = 8;
// un /64 es lo mínimo que recibe un cliente ipv6: sus 2^64 direcciones son una sola ip para el tope.
const IPV6_PREFIX_HEXTETS = 4;
const V4_MAPPED_PREFIX = [0, 0, 0, 0, 0, 0xffff] as const;
const ZONE_SEPARATOR = '%';
const BYTE_BITS = 8;
const BYTE_MASK = 0xff;
const HEXTET_BITS = 16;
const HEXTET_MASK = 0xffff;
const HEX = 16;

// hextets de un trozo de ipv6; un ipv4 embebido al final cuenta como dos.
const hextetsOf = (part: string): number[] =>
  part === ''
    ? []
    : part.split(':').flatMap((h) => {
        if (!h.includes('.')) return [parseInt(h, HEX)];
        const n = h.split('.').reduce((acc, octet) => (acc << BYTE_BITS) + Number(octet), 0) >>> 0;
        return [n >>> HEXTET_BITS, n & HEXTET_MASK];
      });

const expandIpv6 = (ip: string): number[] => {
  const [head = '', tail] = ip.split('::');
  const left = hextetsOf(head);
  if (tail === undefined) return left;
  const right = hextetsOf(tail);
  return [...left, ...Array<number>(IPV6_HEXTETS - left.length - right.length).fill(0), ...right];
};

/** clave del tope para una ip: ipv4 tal cual, ipv4-mapped como su ipv4, otro ipv6 por su /64 y lo que no
 * parsea, crudo. */
export function rateLimitKey(ip: string): string {
  if (isIPv4(ip)) return ip;
  const bare = ip.split(ZONE_SEPARATOR)[0] ?? ip;
  if (!isIPv6(bare)) return ip;
  const hextets = expandIpv6(bare);
  if (V4_MAPPED_PREFIX.every((h, i) => hextets[i] === h)) {
    return hextets.slice(V4_MAPPED_PREFIX.length).flatMap((h) => [h >>> BYTE_BITS, h & BYTE_MASK]).join('.');
  }
  return `${hextets.slice(0, IPV6_PREFIX_HEXTETS).map((h) => h.toString(HEX)).join(':')}::/64`;
}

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
