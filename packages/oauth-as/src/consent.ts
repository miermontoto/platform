// consents pendientes en memoria: el GET /authorize valida y guarda su query bajo un id opaco; la
// pantalla del host lo pinta y la decisión lo consume una sola vez y re-valida esa query (nunca params
// del body). nacen sin usuario (el login va en medio): el csrf de la decisión es un hmac de (id,
// usuario) con una clave del proceso, así que solo vale para la sesión que leyó el detalle. un reinicio
// invalida los pendientes y el usuario repite el flujo.
import { createHmac, randomBytes } from 'node:crypto';
import { CONSENT_MAX_PENDING, OAUTH_TTL_MS, SECRET_BYTES } from './constants.js';
import { safeEqual } from './crypto.js';

export class PendingConsents {
  private readonly pending = new Map<string, { query: string; expiresAt: number }>();
  private readonly csrfKey = randomBytes(SECRET_BYTES);

  /** id del consent nuevo; con el mapa lleno cae el más viejo (orden de inserción), que con un ttl único es
   * también el primero en caducar: un flood desplaza consents, no le cierra la puerta a nadie. */
  create(query: string): string {
    if (this.pending.size >= CONSENT_MAX_PENDING) this.pending.delete(this.pending.keys().next().value as string);
    const id = randomBytes(SECRET_BYTES).toString('base64url');
    this.pending.set(id, { query, expiresAt: Date.now() + OAUTH_TTL_MS.consent });
    return id;
  }

  peek(id: string): string | null {
    const entry = this.pending.get(id);
    return entry && entry.expiresAt > Date.now() ? entry.query : null;
  }

  /** single-use: de dos decisiones simultáneas solo una consume. */
  consume(id: string): boolean {
    const live = this.peek(id) !== null;
    this.pending.delete(id);
    return live;
  }

  csrf(id: string, userId: number): string {
    return createHmac('sha256', this.csrfKey).update(`${id}:${userId}`).digest('base64url');
  }

  checkCsrf(id: string, userId: number, token: string): boolean {
    return safeEqual(this.csrf(id, userId), token);
  }

  sweep(): number {
    const now = Date.now();
    const expired = [...this.pending].filter(([, entry]) => entry.expiresAt <= now).map(([id]) => id);
    expired.forEach((id) => this.pending.delete(id));
    return expired.length;
  }
}
