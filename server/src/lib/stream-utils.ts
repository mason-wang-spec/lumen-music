import { TRANSCODABLE_EXTENSIONS } from '../config.js';

const MIN_CHUNK_BYTES = 256 * 1024;
const MAX_CHUNK_BYTES = 16 * 1024 * 1024;
const DEFAULT_OPEN_RANGE_BYTES = 2 * 1024 * 1024; // 2 MiB (~18s of CD FLAC, ~5.5s of 24/96)

export function resolveOpenRangeBytes(envValue = process.env.LUMEN_STREAM_CHUNK_BYTES): number {
  const n = Number(envValue);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_OPEN_RANGE_BYTES;
  return Math.min(MAX_CHUNK_BYTES, Math.max(MIN_CHUNK_BYTES, Math.floor(n)));
}

export const MAX_OPEN_RANGE_BYTES = resolveOpenRangeBytes();

// Average bitrate above which even a 16-bit <=48kHz .flac benefits from
// stripping embedded artwork / re-compressing for cellular delivery.
export const FLAC16_MAX_PASSTHROUGH_BPS = 1_200_000;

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
 * Decide whether a `quality=flac16` request needs ffmpeg conversion or can
 * serve the original file directly with zero CPU overhead.
 */
export function needsFlac16Transcode(meta: TrackAudioMeta): boolean {
  const ext = meta.ext.toLowerCase();
  if (!TRANSCODABLE_EXTENSIONS.has(ext)) return false;

  // Uncompressed PCM (WAV/AIFF) and non-FLAC lossless formats (ALAC/APE/WV/DSD)
  // always shrink significantly or gain native browser playback as FLAC.
  if (ext !== '.flac') return true;

  if (meta.bitDepth && meta.bitDepth > 16) return true;
  if (meta.sampleRate && meta.sampleRate > 48000) return true;

  // Estimate average total file bitrate (including embedded cover art) so a
  // 16/44.1 FLAC carrying a 10 MB embedded PNG still gets stripped & compressed.
  const avgFileBps =
    meta.fileSize && meta.duration && meta.duration > 1
      ? (meta.fileSize * 8) / meta.duration
      : null;
  const effectiveBps = avgFileBps ?? meta.bitrate ?? null;
  if (effectiveBps !== null && effectiveBps > FLAC16_MAX_PASSTHROUGH_BPS) {
    return true;
  }

  return false;
}

/**
 * Pick the target sample rate for `flac16` output, preserving integer
 * decimation ratios (96/192/384 kHz → 48 kHz; 88.2/176.4/DSD → 44.1 kHz).
 */
export function pickFlac16SampleRate(sampleRate?: number | null): number {
  if (!sampleRate || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    return 44100;
  }
  if (sampleRate <= 48000) return Math.round(sampleRate);
  return sampleRate % 48000 === 0 ? 48000 : 44100;
}
