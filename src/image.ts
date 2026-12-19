/** Image formats `read_image` can hand to a vision-capable model. */
export const IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export type ImageMime = (typeof IMAGE_MIME_TYPES)[number];

/** Max image size for `read_image` (5 MB). */
export const MAX_IMAGE_SIZE = 5 * 1024 * 1024;

/**
 * Identify an image by its magic bytes (the file extension is not trusted).
 * Returns undefined for anything that is not PNG, JPEG, GIF or WebP.
 */
export function detectImageMime(buf: Uint8Array): ImageMime | undefined {
  const at = (offset: number, ascii: string) =>
    buf.length >= offset + ascii.length && [...ascii].every((ch, i) => buf[offset + i] === ch.charCodeAt(0));

  if (buf.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => buf[i] === b)) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (at(0, 'GIF87a') || at(0, 'GIF89a')) return 'image/gif';
  if (at(0, 'RIFF') && at(8, 'WEBP')) return 'image/webp';
  return undefined;
}
