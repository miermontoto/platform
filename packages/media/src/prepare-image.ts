// una imagen subida lista para guardar, sin i/o: tope de bytes → tipo por la firma (lo declarado no cuenta) → `allow`
// → estructura recorrida entera (sin decodificar) → tope de dimensiones contra bombas → metadatos fuera sin pérdida →
// sha256 de lo que se guarda. el tope (a la imagen y a cada pieza que se decodifica aparte) va antes de limpiar: una
// bomba no cuesta más que su recorrido.

import { createHash } from 'node:crypto';
import { IMAGE_MIME, MEDIA_ERROR, MEDIA_MAX_ANIMATION_PIXELS, MEDIA_MAX_FRAMES, MEDIA_MAX_PIXELS, type ImageMime } from './constants.js';
import { MediaError, malformed } from './errors.js';
import { parseGif } from './gif.js';
import { parseIsoBmff } from './isobmff.js';
import { parseJpeg } from './jpeg.js';
import { parsePng } from './png.js';
import { sniffImage } from './sniff.js';
import type { ImageDimensions, ImageParser, PreparedImage, PrepareImageOptions } from './types.js';
import { parseWebp } from './webp.js';

const PARSERS: Record<ImageMime, ImageParser> = {
  [IMAGE_MIME.jpeg]: parseJpeg,
  [IMAGE_MIME.png]: parsePng,
  [IMAGE_MIME.webp]: parseWebp,
  [IMAGE_MIME.gif]: parseGif,
  [IMAGE_MIME.heic]: parseIsoBmff(IMAGE_MIME.heic),
  [IMAGE_MIME.heif]: parseIsoBmff(IMAGE_MIME.heif),
  [IMAGE_MIME.avif]: parseIsoBmff(IMAGE_MIME.avif),
};

const PIXELS_PER_MP = 1_000_000;

const assertLimit = (name: string, value: number): void => {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`prepareImage: ${name} must be a positive integer, got ${value}`);
};

/**
 * prepara una subida (ver cabecera). nunca muta la entrada. lanza MediaError: too_large (> maxBytes), unsupported_type
 * (sin firma de imagen), type_not_allowed (fuera de `allow`), malformed (estructura que no se recorre entera) o
 * too_many_pixels (> maxPx por lado o > MEDIA_MAX_PIXELS en la imagen o una de sus piezas, > MEDIA_MAX_FRAMES piezas o
 * > MEDIA_MAX_ANIMATION_PIXELS entre todas). caso de uso: el paso previo a guardar una foto.
 */
export function prepareImage(input: Uint8Array, opts: PrepareImageOptions): PreparedImage {
  assertLimit('maxPx', opts.maxPx);
  assertLimit('maxBytes', opts.maxBytes);
  if (input.byteLength > opts.maxBytes) throw new MediaError(MEDIA_ERROR.tooLarge, `the file is ${input.byteLength} bytes: the limit is ${opts.maxBytes}`);
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const mime = sniffImage(bytes);
  if (!mime) throw new MediaError(MEDIA_ERROR.unsupportedType, 'the file is not a recognised image');
  if (!opts.allow.includes(mime)) throw new MediaError(MEDIA_ERROR.typeNotAllowed, `${mime} is not accepted here`, mime);
  try {
    const image = PARSERS[mime](bytes);
    const { width, height } = image;
    const fits = (d: ImageDimensions): boolean => d.width <= opts.maxPx && d.height <= opts.maxPx && d.width * d.height <= MEDIA_MAX_PIXELS;
    const tooMany = (what: string, d: ImageDimensions): MediaError =>
      new MediaError(
        MEDIA_ERROR.tooManyPixels,
        `${what} is ${d.width}×${d.height} px: the limit is ${opts.maxPx} px per side and ${MEDIA_MAX_PIXELS / PIXELS_PER_MP} MP`,
        mime,
      );
    if (!fits(image)) throw tooMany('the image', image);
    const oversized = image.parts.find((p) => !fits(p));
    if (oversized) throw tooMany('a frame, tile or layer of the image', oversized);
    if (image.parts.length > MEDIA_MAX_FRAMES) {
      throw new MediaError(MEDIA_ERROR.tooManyPixels, `the image has ${image.parts.length} frames or tiles: the limit is ${MEDIA_MAX_FRAMES}`, mime);
    }
    const decoded = image.parts.reduce((sum, p) => sum + p.width * p.height, 0);
    if (decoded > MEDIA_MAX_ANIMATION_PIXELS) {
      throw new MediaError(
        MEDIA_ERROR.tooManyPixels,
        `the image decodes ${decoded} px across its ${image.parts.length} frames or tiles: the limit is ${MEDIA_MAX_ANIMATION_PIXELS / PIXELS_PER_MP} MP`,
        mime,
      );
    }
    const stripped = image.strip();
    return { bytes: stripped, mime, width, height, sha256: createHash('sha256').update(stripped).digest('hex') };
  } catch (err) {
    // una lectura fuera del buffer es una longitud que miente que un parser no vio: también se rechaza, tipada.
    if (err instanceof RangeError) throw malformed(mime, err.message);
    throw err;
  }
}
