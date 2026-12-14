import { MEDIA_ERROR, type ImageMime, type MediaErrorCode } from './constants.js';

// el rechazo de una subida: `code` estable para la app (i18n), mensaje en inglés para logs y agentes, y el tipo
// olfateado si lo hubo.
export class MediaError extends Error {
  constructor(
    readonly code: MediaErrorCode,
    message: string,
    readonly mime: ImageMime | null = null,
  ) {
    super(message);
    this.name = 'MediaError';
  }
}

/** una estructura que no se recorre entera: se rechaza (guardarla dejaría dentro lo que no se pudo quitar). */
export const malformed = (mime: ImageMime, why: string): MediaError => new MediaError(MEDIA_ERROR.malformed, `${mime}: ${why}`, mime);
