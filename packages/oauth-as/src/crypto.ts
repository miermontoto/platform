// primitivas: secretos opacos, su hash de almacenamiento y la verificación pkce.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { SECRET_BYTES } from './constants.js';

export const sha256hex = (raw: string): string => createHash('sha256').update(raw).digest('hex');

export const randomSecret = (prefix = ''): string => `${prefix}${randomBytes(SECRET_BYTES).toString('base64url')}`;

export function safeEqual(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
}

// rfc 7636: challenge = base64url(sha256(verifier)).
export const verifyPkceS256 = (verifier: string, challenge: string): boolean =>
  safeEqual(createHash('sha256').update(verifier).digest('base64url'), challenge);
