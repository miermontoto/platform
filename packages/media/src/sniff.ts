// tipo real de una imagen por sus primeros bytes (magic numbers): el nombre del fichero y el tipo declarado nunca
// cuentan. jpeg, png, gif y webp tienen firma fija; heic, heif y avif son iso-bmff y se distinguen por las marcas de
// su caja ftyp (la mayor o alguna compatible, dentro del tamaño declarado de la caja).

import { IMAGE_MIME, type ImageMime } from './constants.js';

const SIGNATURES: readonly { mime: ImageMime; parts: readonly { at: number; bytes: Buffer }[] }[] = [
  { mime: IMAGE_MIME.png, parts: [{ at: 0, bytes: Buffer.from('89504e470d0a1a0a', 'hex') }] },
  { mime: IMAGE_MIME.jpeg, parts: [{ at: 0, bytes: Buffer.from('ffd8ff', 'hex') }] },
  // GIF87a · GIF89a
  { mime: IMAGE_MIME.gif, parts: [{ at: 0, bytes: Buffer.from('GIF87a', 'latin1') }] },
  { mime: IMAGE_MIME.gif, parts: [{ at: 0, bytes: Buffer.from('GIF89a', 'latin1') }] },
  // RIFF....WEBP
  { mime: IMAGE_MIME.webp, parts: [{ at: 0, bytes: Buffer.from('RIFF', 'latin1') }, { at: 8, bytes: Buffer.from('WEBP', 'latin1') }] },
];

// caja ftyp: tamaño (u32 big-endian) en 0, `ftyp` en 4, marca mayor en 8, versión en 12 y las compatibles desde 16.
const FTYP_TAG = Buffer.from('ftyp', 'latin1');
const FTYP_TAG_AT = 4;
const FTYP_MAJOR_AT = 8;
const FTYP_COMPATIBLE_AT = 16;
const FTYP_BRAND_BYTES = 4;
// por orden: una marca avif gana a mif1 (lo habitual en un avif es mayor avif o mif1 con avif compatible).
const FTYP_BRANDS: readonly { mime: ImageMime; brands: ReadonlySet<string> }[] = [
  { mime: IMAGE_MIME.avif, brands: new Set(['avif', 'avis']) },
  { mime: IMAGE_MIME.heic, brands: new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx']) },
  { mime: IMAGE_MIME.heif, brands: new Set(['mif1', 'msf1']) },
];

const matchesAt = (data: Buffer, at: number, bytes: Buffer): boolean =>
  data.length >= at + bytes.length && data.subarray(at, at + bytes.length).equals(bytes);

// marcas de la caja ftyp (la mayor y las compatibles dentro de su tamaño); [] = no empieza por ftyp.
function ftypBrands(data: Buffer): string[] {
  if (data.length < FTYP_COMPATIBLE_AT || !matchesAt(data, FTYP_TAG_AT, FTYP_TAG)) return [];
  const end = Math.min(data.readUInt32BE(0), data.length);
  const compatible = Math.max(0, Math.floor((end - FTYP_COMPATIBLE_AT) / FTYP_BRAND_BYTES));
  const offsets = [FTYP_MAJOR_AT, ...Array.from({ length: compatible }, (_, i) => FTYP_COMPATIBLE_AT + i * FTYP_BRAND_BYTES)];
  return offsets.map((o) => data.toString('latin1', o, o + FTYP_BRAND_BYTES));
}

/** tipo de imagen por su firma; null = no es una imagen conocida. no recorre la estructura (eso es de cada parser). */
export function sniffImage(data: Uint8Array): ImageMime | null {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const signed = SIGNATURES.find((s) => s.parts.every((p) => matchesAt(bytes, p.at, p.bytes)));
  if (signed) return signed.mime;
  const brands = ftypBrands(bytes);
  return FTYP_BRANDS.find((f) => brands.some((b) => f.brands.has(b)))?.mime ?? null;
}
