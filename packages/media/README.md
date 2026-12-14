# @platform/media

imágenes subidas listas para guardar, sin dependencias ni decodificar un píxel: el tipo real por los bytes, los
metadatos fuera sin pérdida (exif con gps, xmp, textos), un tope de dimensiones contra bombas de descompresión y un
almacén de blobs por contenido. sale del código de media de duckhunt (que conserva su copia hasta D3).

```ts
import { createBlobStore, IMAGE_MIME, MEDIA_ERROR, MediaError, prepareImage } from '@platform/media';

const photo = prepareImage(upload, { allow: [IMAGE_MIME.jpeg, IMAGE_MIME.png, IMAGE_MIME.webp], maxPx: 4096, maxBytes: 10 << 20 });
// → { bytes, mime, width, height, sha256 }: bytes ya limpios; sha256 es el suyo

const blobs = createBlobStore({ root: '/data/media' });
await blobs.put(photo.bytes); // → el mismo sha256; root/ab/cd/<sha>, 0600 en directorios 0700
```

## prepareImage(bytes, { allow, maxPx, maxBytes })

por orden: `too_large` (> maxBytes, antes de mirar nada) → tipo por la firma (`unsupported_type` si no es una imagen
conocida; el nombre y el tipo declarado nunca cuentan) → `type_not_allowed` si no está en `allow` (con `err.mime`:
heic, heif y avif se rechazan salvo que la app los admita) → la estructura recorrida entera sin decodificar
(`malformed` si está truncada, una longitud miente o algo no se puede recorrer: fail closed) → `too_many_pixels` si un
lado pasa de maxPx o ancho × alto de `MEDIA_MAX_PIXELS` (50 MP), en la imagen o en cualquier pieza que se decodifique
aparte (los frames de una animación; las teselas y el alfa de una rejilla heif), si hay más de `MEDIA_MAX_FRAMES` (1000)
piezas o si entre todas suman más de `MEDIA_MAX_ANIMATION_PIXELS` (200 MP) → limpieza → sha256. todo rechazo es un `MediaError`
con un `code` estable (`MEDIA_ERROR`) para traducirlo; unas opciones absurdas son un `RangeError`. nunca muta la
entrada. `width`/`height` son las que se ven (orientación exif o `irot` aplicadas).

lo que se quita y lo que se queda:

- **jpeg**: fuera APP1 (exif, gps, xmp), el resto de APPn (iptc, mpf, jumbf/c2pa, fabricante), COM, los JPGn y lo de
  tras el EOI (secundarias mpf, mapas de ganancia). se quedan las tablas y los scans, el APP0 jfif sin su miniatura, el
  perfil icc (APP2) y APP14 Adobe: los dos cambian cómo se pinta (display p3 saldría lavado como srgb; un cmyk, con los
  colores invertidos) y no llevan nada de la toma. si la orientación exif era ≠ 1, se re-inserta un APP1 mínimo con
  SOLO ella, o la foto saldría girada.
- **png**: fuera `eXIf`, `tEXt`, `iTXt`, `zTXt`, `tIME`, los privados y lo de tras IEND; se quedan los críticos y los
  auxiliares de color, transparencia, densidad y apng. el crc de cada chunk que se queda se comprueba.
- **webp**: fuera `EXIF`, `XMP ` y cualquier chunk desconocido, con el tamaño RIFF rehecho y los bits exif/xmp del VP8X
  apagados.
- **gif**: fuera comentarios y extensiones de aplicación salvo la del bucle; lo de tras el trailer tampoco.
- **animaciones**: cada frame cabe en el lienzo (el descriptor de un gif en su pantalla lógica, un `ANMF` de webp en el
  VP8X, un `fcTL` de apng en el IHDR) o es `malformed`. un webp fijo tiene un solo bitstream que llena el lienzo; dentro
  de un `ANMF` (que se copia entero) solo van su alfa y un bitstream de su tamaño. el `acTL` cuenta exactamente los
  `fcTL`.
- **heic, heif, avif**: se quedan el item primario (`pitm`), sus teselas (`dimg`) y su alfa (`auxl` con el urn de
  alfa); los datos de cualquier otro item (Exif, xmp, la miniatura `thmb`, mapas de profundidad o de ganancia, mattes)
  se ponen a cero en su sitio: sus offsets los fija `iloc` y quitarlos movería todo. sin primario, con un item que se
  queda y no se localiza, uno fuera de un `mdat` o el `idat` o uno que se va y comparte bytes con uno que se queda:
  `malformed`. cajas de primer nivel fuera de ftyp, meta, mdat, free y skip (las secuencias, con `moov`) se rechazan.
  la medida es la del primario: la salida de su `grid` (teselas iguales que la cubren sin filas ni columnas de más) o
  su `ispe`; un derivado que no se sabe medir (`iovl`, `iden`, `tmap`) o una `ispe` corta: `malformed`.

non-goals: decodificar (los píxeles no se tocan; un jpeg puede llevar lo que quiera en sus datos de entropía), svg, las
secuencias heif.

## createBlobStore({ root })

`put(bytes)` → sha256 hex: escribe `root/ab/cd/<sha>` con un temporal en el mismo directorio, fsync y rename (y fsync
del directorio); si ya existe no escribe nada. `get(sha)` → bytes o null, `has`, `delete` (true si existía) y `list()`,
un iterador async de todos los sha para que la app barra los que ya no cita: nada se borra solo. todo sha se valida
contra `SHA256_HEX_RE` antes de tocar el disco.

## licencia

[CC BY-NC-SA 4.0](./LICENSE). requiere node ≥ 22.2 (`zlib.crc32`).
