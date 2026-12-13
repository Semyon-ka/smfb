import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { CommandError } from '../platform/commands.js';

// Local foundation ceilings, not the promised store/holiday load profile or a PD retention policy.
export const MEDIA_LIMITS = Object.freeze({ inputBytes: 10 * 1024 * 1024, outputBytes: 10 * 1024 * 1024,
  pixels: 24_000_000, dimension: 12_000, decoders: 2, decodeSeconds: 5,
  reservedBytesPerTenant: 512 * 1024 * 1024, pendingPerActor: 16, temporaryTtlMs: 24 * 60 * 60 * 1000 });
export const digest = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
export type CheckedImage = Readonly<{ bytes: Buffer; hash: string; mime: 'image/webp'; width: number; height: number }>;
let decoding = 0;

export async function normalizeImage(input: Buffer): Promise<CheckedImage> {
  if (!Buffer.isBuffer(input) || input.length < 12 || input.length > MEDIA_LIMITS.inputBytes) throw new CommandError('VALIDATION_ERROR');
  if (decoding >= MEDIA_LIMITS.decoders) throw new CommandError('TEMPORARILY_BUSY');
  decoding++;
  try {
    // Owned copy before the first await; caller mutation cannot change the image being validated.
    const bytes = Buffer.from(input);
    const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    const png = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const webp = bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
    if (!jpeg && !png && !webp) throw new Error(); // No SVG/PDF/HEIF or path/URL decoder inputs.
    const image = sharp(bytes, { failOn: 'warning', limitInputPixels: MEDIA_LIMITS.pixels,
      limitInputChannels: 4, unlimited: false, sequentialRead: true }).timeout({ seconds: MEDIA_LIMITS.decodeSeconds });
    const meta = await image.metadata();
    if (!['jpeg', 'png', 'webp'].includes(meta.format) || !meta.width || !meta.height ||
        meta.width > MEDIA_LIMITS.dimension || meta.height > MEDIA_LIMITS.dimension ||
        meta.width * meta.height > MEDIA_LIMITS.pixels || (meta.pages ?? 1) !== 1) throw new Error();
    // Full pixel decode + new static raster. No original bytes, EXIF/GPS/XMP/ICC or appended payloads persist.
    const output = await image.autoOrient().webp({ quality: 95, effort: 1 }).toBuffer({ resolveWithObject: true });
    if (output.data.length === 0 || output.data.length > MEDIA_LIMITS.outputBytes ||
        output.info.width * output.info.height > MEDIA_LIMITS.pixels) throw new Error();
    return { bytes: output.data, hash: digest(output.data), mime: 'image/webp', width: output.info.width, height: output.info.height };
  } catch {
    // Decoder errors/filenames/metadata never cross the application boundary or diagnostics.
    throw new CommandError('VALIDATION_ERROR');
  } finally { decoding--; }
}
