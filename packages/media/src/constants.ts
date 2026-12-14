// constantes de @platform/media.

/** tipos que reconoce prepareImage por sus bytes; `allow` elige cuáles acepta cada app. */
export const IMAGE_MIME = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  heic: 'image/heic',
  heif: 'image/heif',
  avif: 'image/avif',
} as const;
export type ImageMime = (typeof IMAGE_MIME)[keyof typeof IMAGE_MIME];

/** códigos estables de MediaError: la app los traduce (i18n) y decide el status. */
export const MEDIA_ERROR = {
  // sin firma de imagen conocida (vacío, texto, otro binario).
  unsupportedType: 'unsupported_type',
  // una imagen reconocida que la app no admite (`allow`): MediaError.mime dice cuál.
  typeNotAllowed: 'type_not_allowed',
  tooLarge: 'too_large',
  tooManyPixels: 'too_many_pixels',
  // la estructura no se recorre entera (truncada, longitudes que mienten, cabecera ilegible).
  malformed: 'malformed',
} as const;
export type MediaErrorCode = (typeof MEDIA_ERROR)[keyof typeof MEDIA_ERROR];

/** tope de ancho × alto contra bombas de descompresión, además del maxPx por lado de cada app. */
export const MEDIA_MAX_PIXELS = 50_000_000;
/** tope de frames de una animación (gif, webp, apng): cada uno es un decode. */
export const MEDIA_MAX_FRAMES = 1000;
/** tope de la suma de ancho × alto de todas las piezas que se decodifican (frames de una animación, teselas heif). */
export const MEDIA_MAX_ANIMATION_PIXELS = 4 * MEDIA_MAX_PIXELS;

/** nombre de un blob: sha256 en hex minúsculas (nunca una ruta). */
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
