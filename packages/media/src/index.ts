// barrel de @platform/media: prepareImage (subida → bytes sin metadatos, tipo real, dimensiones y sha256).
export { prepareImage } from './prepare-image.js';
export { sniffImage } from './sniff.js';
export { MediaError } from './errors.js';
export { IMAGE_MIME, MEDIA_ERROR, MEDIA_MAX_PIXELS, SHA256_HEX_RE, type ImageMime, type MediaErrorCode } from './constants.js';
export type { PreparedImage, PrepareImageOptions } from './types.js';
