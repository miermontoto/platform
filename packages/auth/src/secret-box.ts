// caja de secretos para columnas cifradas (tokens de terceros y similares): aes-256-gcm con el kid
// delante del texto cifrado. sella siempre con la clave actual y abre con cualquiera conocida, así
// rotar es añadir una clave nueva, marcarla actual y re-sellar lo viejo cuando se lea.
// formato: `<kid>.<base64url(iv ‖ cifrado ‖ tag)>`; el kid y el aad del llamador van como aad de gcm.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const SEPARATOR = '.';
// sin el separador: el kid se lee hasta el primer punto.
const KID_RE = /^[A-Za-z0-9_-]{1,32}$/;

export type SecretKey = Uint8Array | string;

export interface SecretBox {
  /** cifra con la clave actual. `aad` liga el texto a su contexto (columna, fila): abrirlo en otro falla. */
  seal(plaintext: string, aad?: string): string;
  /** descifra con la clave de su kid; lanza si el kid no se conoce, el formato no vale o no autentica. */
  open(sealed: string, aad?: string): string;
  /** false si se selló con una clave que ya no es la actual: toca re-sellarlo. */
  isCurrent(sealed: string): boolean;
}

// clave en bytes o en base64 (estándar o url); siempre 32 bytes.
function keyBytes(kid: string, key: SecretKey): Buffer {
  if (!KID_RE.test(kid)) throw new Error(`secret-box: kid inválido "${kid}"`);
  const bytes = typeof key === 'string' ? Buffer.from(key, 'base64') : Buffer.from(key);
  if (bytes.length !== KEY_BYTES) throw new Error(`secret-box: la clave ${kid} debe tener ${KEY_BYTES} bytes`);
  return bytes;
}

const aadOf = (kid: string, aad = ''): Buffer => Buffer.from(`${kid}${SEPARATOR}${aad}`);

export function createSecretBox(keys: Record<string, SecretKey>, currentKid: string): SecretBox {
  const ring = new Map(Object.entries(keys).map(([kid, key]) => [kid, keyBytes(kid, key)] as const));
  const current = ring.get(currentKid);
  if (!current) throw new Error(`secret-box: la clave actual ${currentKid} no está entre las claves`);
  const prefix = `${currentKid}${SEPARATOR}`;

  return {
    seal(plaintext, aad) {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv(ALGORITHM, current, iv, { authTagLength: TAG_BYTES }).setAAD(aadOf(currentKid, aad));
      const body = Buffer.concat([iv, cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()]);
      return `${prefix}${body.toString('base64url')}`;
    },

    open(sealed, aad) {
      const at = sealed.indexOf(SEPARATOR);
      const kid = at > 0 ? sealed.slice(0, at) : '';
      const key = ring.get(kid);
      if (!key) throw new Error('secret-box: kid desconocido o formato inválido');
      const body = Buffer.from(sealed.slice(at + 1), 'base64url');
      if (body.length < IV_BYTES + TAG_BYTES) throw new Error('secret-box: texto sellado truncado');
      const decipher = createDecipheriv(ALGORITHM, key, body.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES })
        .setAAD(aadOf(kid, aad))
        .setAuthTag(body.subarray(body.length - TAG_BYTES));
      return Buffer.concat([decipher.update(body.subarray(IV_BYTES, body.length - TAG_BYTES)), decipher.final()]).toString('utf8');
    },

    isCurrent: (sealed) => sealed.startsWith(prefix),
  };
}
