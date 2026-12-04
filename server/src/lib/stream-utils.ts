const MIN_CHUNK_BYTES = 256 * 1024;
const MAX_CHUNK_BYTES = 16 * 1024 * 1024;
const DEFAULT_OPEN_RANGE_BYTES = 2 * 1024 * 1024; // 2 MiB (~18s of CD FLAC, ~5.5s of 24/96)

export function resolveOpenRangeBytes(envValue = process.env.LUMEN_STREAM_CHUNK_BYTES): number {
  const n = Number(envValue);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_OPEN_RANGE_BYTES;
  return Math.min(MAX_CHUNK_BYTES, Math.max(MIN_CHUNK_BYTES, Math.floor(n)));
}

export const MAX_OPEN_RANGE_BYTES = resolveOpenRangeBytes();

// PCM lossless formats that convert bit-exactly to FLAC at the exact same
// bit depth and sample rate (up to 24-bit, which is standard FLAC's ceiling).
// DSD (.dsf/.dff) is explicitly excluded because converting 1-bit PDM to PCM
// changes bit depth and sample rate and is NOT bit-exact.
export const BIT_EXACT_FLAC_SOURCE_EXTENSIONS = new Set([
  '.wav', '.aif', '.aiff', '.alac', '.ape', '.wv'
]);

// Minimum non-audio overhead (e.g. multi-MB embedded PNG cover art) before
// stripping artwork from an existing .flac is worthwhile.
const FLAC_BLOAT_MIN_BYTES = 512 * 1024;
const FLAC_BLOAT_RATIO = 0.15;

export type ByteRangeResult =
  | { kind: 'range'; start: number; end: number }
  | { kind: 'unsatisfiable' }
  | { kind: 'none' };

/**
 * Parse a single HTTP `Range: bytes=start-end` header.
 *
 * Explicit bounded ranges (e.g. Safari's `bytes=0-1` probe or a prefetch
 * slice) are honored verbatim up to `total - 1`. Open-ended ranges
 * (`bytes=start-`) are capped to `maxOpenRangeBytes` so a single `<audio>`
 * request never floods a 4G connection with a 100 MB lossless file and
 * completed 206 chunks can be cached cleanly by the browser.
 */
export function parseByteRange(
  rangeHeader: string | undefined,
  total: number,
  maxOpenRangeBytes: number = MAX_OPEN_RANGE_BYTES
): ByteRangeResult {
  if (!rangeHeader) return { kind: 'none' };
  const m = /bytes=(\d+)-(\d*)/.exec(rangeHeader);
  if (!m) return { kind: 'none' };

  const start = Number(m[1]);
  const hasExplicitEnd = m[2].length > 0;
  if (!Number.isFinite(start) || start < 0 || start >= total) {
    return { kind: 'unsatisfiable' };
  }

  let end: number;
  if (hasExplicitEnd) {
    const requestedEnd = Number(m[2]);
    if (!Number.isFinite(requestedEnd) || requestedEnd < start) {
      return { kind: 'unsatisfiable' };
    }
    end = Math.min(requestedEnd, total - 1);
  } else {
    const cap = Math.max(1, Math.floor(maxOpenRangeBytes));
    end = Math.min(start + cap - 1, total - 1);
  }

  return { kind: 'range', start, end };
}

export interface TrackAudioMeta {
  ext: string;
  bitDepth?: number | null;
  sampleRate?: number | null;
  bitrate?: number | null;
  fileSize?: number | null;
  duration?: number | null;
}

/**
 * Decide whether a `quality=flac` request should convert to a cached,
 * bit-exact FLAC preserving the exact source bit depth and sample rate.
 *
 * Never reduces bit depth or sample rate:
 * - DSD (.dsf/.dff) returns false (PDM→PCM is not bit-exact).
 * - >24-bit PCM (e.g. 32-bit float/int WAV) returns false (standard FLAC is max 24-bit).
 * - Standard .flac files pass straight through unless they carry substantial
 *   non-audio overhead (e.g. multi-MB embedded cover art).
 */
export function needsBitExactFlacTranscode(meta: TrackAudioMeta): boolean {
  const ext = meta.ext.toLowerCase();

  // Standard FLAC supports integer PCM up to 24-bit; never truncate 32-bit.
  if (meta.bitDepth && meta.bitDepth > 24) return false;

  if (BIT_EXACT_FLAC_SOURCE_EXTENSIONS.has(ext)) {
    return true;
  }

  if (ext === '.flac') {
    if (meta.fileSize && meta.bitrate && meta.duration && meta.duration > 1) {
      const expectedAudioBytes = (meta.bitrate * meta.duration) / 8;
      const overhead = meta.fileSize - expectedAudioBytes;
      if (overhead > FLAC_BLOAT_MIN_BYTES && overhead / meta.fileSize > FLAC_BLOAT_RATIO) {
        return true;
      }
    }
    return false;
  }

  return false;
}
