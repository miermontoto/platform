// consents pendientes en memoria: el GET /authorize valida y guarda su query bajo un id opaco; la
// pantalla del host lo pinta y la decisión lo consume una sola vez y re-valida esa query (nunca params
// del body). nacen sin usuario (el login va en medio): el csrf de la decisión es un hmac de (id,
// usuario) con una clave del proceso, así que solo vale para la sesión que leyó el detalle. un reinicio
// invalida los pendientes y el usuario repite el flujo. los topes se reparten por cliente dcr: un flood
// (que con ipv6 puede esquivar el tope por ip) se pisa a sí mismo antes que al consent de otro cliente.
import { createHmac, randomBytes } from 'node:crypto';
import { CONSENT_MAX_PENDING, CONSENT_MAX_PENDING_PER_CLIENT, OAUTH_TTL_MS, SECRET_BYTES } from './constants.js';
import { safeEqual } from './crypto.js';

interface Pending {
  query: string;
  clientId: string;
  expiresAt: number;
}

const oldestOf = (ids: Set<string>): string => ids.values().next().value as string;

export class PendingConsents {
  private readonly pending = new Map<string, Pending>();
  // ids pendientes de cada cliente en orden de inserción (el del set): su más viejo sin recorrer el mapa.
  private readonly byClient = new Map<string, Set<string>>();
  private readonly csrfKey = randomBytes(SECRET_BYTES);

  /** id del consent nuevo. sobre el tope del cliente cae su propio más viejo; sobre el global, el primero
   * si ya caducó y si no el más viejo del cliente con más pendientes: una vinculación real (1 consent en
   * su propio cliente) es la última en caer. */
  create(clientId: string, query: string): string {
    const own = this.byClient.get(clientId) ?? new Set<string>();
    if (own.size >= CONSENT_MAX_PENDING_PER_CLIENT) this.drop(oldestOf(own));
    else if (this.pending.size >= CONSENT_MAX_PENDING && !this.dropExpiredHead()) this.drop(oldestOf(this.busiest()));
    const id = randomBytes(SECRET_BYTES).toString('base64url');
    this.pending.set(id, { query, clientId, expiresAt: Date.now() + OAUTH_TTL_MS.consent });
    this.byClient.set(clientId, own.add(id));
    return id;
  }

  peek(id: string): string | null {
    const entry = this.pending.get(id);
    return entry && entry.expiresAt > Date.now() ? entry.query : null;
  }

  /** single-use: de dos decisiones simultáneas solo una consume. */
  consume(id: string): boolean {
    const live = this.peek(id) !== null;
    this.drop(id);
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
    expired.forEach((id) => this.drop(id));
    return expired.length;
  }

  // el más viejo de todos, si ya caducó: con un ttl único es el primero en caducar.
  private dropExpiredHead(): boolean {
    const [head] = this.pending;
    if (!head || head[1].expiresAt > Date.now()) return false;
    this.drop(head[0]);
    return true;
  }

  /** el cliente con más pendientes; a igualdad, el que lleva más tiempo con alguno (primero en el map). */
  private busiest(): Set<string> {
    return [...this.byClient.values()].reduce((top, ids) => (ids.size > top.size ? ids : top));
  }

  private drop(id: string): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    const ids = this.byClient.get(entry.clientId);
    ids?.delete(id);
    if (ids?.size === 0) this.byClient.delete(entry.clientId);
  }
}
