const MIN_CHUNK_BYTES = 256 * 1024;
const MAX_CHUNK_BYTES = 16 * 1024 * 1024;
const DEFAULT_OPEN_RANGE_BYTES = 2 * 1024 * 1024; // 2 MiB (~18s of CD FLAC, ~5.5s of 24/96)

export function resolveOpenRangeBytes(envValue = process.env.LUMEN_STREAM_CHUNK_BYTES): number {
  const n = Number(envValue);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_OPEN_RANGE_BYTES;
  return Math.min(MAX_CHUNK_BYTES, Math.max(MIN_CHUNK_BYTES, Math.floor(n)));
}

export const MAX_OPEN_RANGE_BYTES = resolveOpenRangeBytes();

// PCM lossless formats that convert bit-exact to FLAC at the exact same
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

/**
 * True when `Range: bytes=start-end` starts past byte 0 (i.e. an in-flight
 * mid-track continuation chunk or seek rather than a fresh load from byte 0).
 */
export function isMidStreamRange(rangeHeader: string | undefined): boolean {
  if (!rangeHeader) return false;
  const m = /bytes=(\d+)-/.exec(rangeHeader);
  if (!m) return false;
  const start = Number(m[1]);
  return Number.isFinite(start) && start > 0;
}

export type LosslessVariant = 'lossless' | 'flac';

export function formatStreamEtag(
  variant: LosslessVariant,
  servedSize: number,
  srcMtimeMs: number
): string {
  return `"${variant}-${servedSize.toString(36)}-${Math.floor(srcMtimeMs).toString(36)}"`;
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

interface PinEntry {
  variant: LosslessVariant;
  mtimeKey: number;
  expiresAt: number;
}

export interface ResolveVariantInput {
  trackId: number;
  srcMtimeMs: number;
  rawEtag: string;
  flacAvailable: boolean;
  flacEtag?: string | null;
  explicitVariant?: string;
  sid?: string;
  clientKey?: string;
  rangeHeader?: string;
  ifRangeHeader?: string;
  nowMs?: number;
}

export interface ResolveVariantResult {
  variant: LosslessVariant;
  ignoreRange: boolean;
  reason:
    | 'explicit-raw'
    | 'explicit-flac'
    | 'explicit-flac-fallback'
    | 'if-range-raw'
    | 'if-range-flac'
    | 'if-range-mismatch'
    | 'sid-pinned'
    | 'sid-new'
    | 'implicit-continuation'
    | 'implicit-fresh';
}

const DEFAULT_PIN_MAX_ENTRIES = 2048;
const DEFAULT_PIN_TTL_MS = 6 * 3600_000;

function normalizeToken(value: string | undefined, maxLen = 128): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  return trimmed;
}

/**
 * Prevents mid-playback stream corruption when a cold `quality=flac` playback
 * starts on the raw lossless source file while background FLAC transcoding
 * finishes mid-song.
 *
 * Combines four complementary defenses:
 * 1. Explicit `?variant=raw|flac` URL pinning (used once the client knows FLAC is warm).
 * 2. `If-Range` ETag matching (`"lossless-..."` vs `"flac-..."`).
 * 3. Per-playback session token (`?sid=<token>`), keeping Safari's `bytes=0-1`
 *    probe, initial chunk, seeks, and subsequent Range slices locked to one variant.
 * 4. Implicit `(clientKey, trackId)` continuation tracking so even bare URLs
 *    without `sid` or `If-Range` stay pinned across `start > 0` Range requests
 *    and switch to cached FLAC only on a fresh `start === 0` playback.
 */
export class StreamVariantPinStore {
  private readonly sidPins = new Map<string, PinEntry>();
  private readonly implicitPins = new Map<string, PinEntry>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;

  constructor(opts?: { maxEntries?: number; ttlMs?: number }) {
    this.maxEntries = Math.max(16, opts?.maxEntries ?? DEFAULT_PIN_MAX_ENTRIES);
    this.ttlMs = Math.max(1_000, opts?.ttlMs ?? DEFAULT_PIN_TTL_MS);
  }

  private getPin(map: Map<string, PinEntry>, key: string, mtimeKey: number, now: number): LosslessVariant | null {
    const entry = map.get(key);
    if (!entry) return null;
    if (entry.mtimeKey !== mtimeKey || now >= entry.expiresAt) {
      map.delete(key);
      return null;
    }
    // Refresh LRU position and sliding TTL.
    map.delete(key);
    map.set(key, { variant: entry.variant, mtimeKey, expiresAt: now + this.ttlMs });
    return entry.variant;
  }

  private setPin(map: Map<string, PinEntry>, key: string, variant: LosslessVariant, mtimeKey: number, now: number): void {
    if (map.has(key)) map.delete(key);
    map.set(key, { variant, mtimeKey, expiresAt: now + this.ttlMs });
    while (map.size > this.maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  resolve(input: ResolveVariantInput): ResolveVariantResult {
    const now = input.nowMs ?? Date.now();
    const mtimeKey = Math.floor(input.srcMtimeMs);
    const sid = normalizeToken(input.sid, 128);
    const clientKey = normalizeToken(input.clientKey, 256);
    const ifRange = normalizeToken(input.ifRangeHeader, 256);
    const hasRange = Boolean(input.rangeHeader);

    const sidKey = sid ? `${input.trackId}:${sid}` : null;
    const implicitKey = clientKey ? `${clientKey}:${input.trackId}` : null;

    if (input.explicitVariant === 'raw' || input.explicitVariant === 'lossless') {
      const ignoreRange = Boolean(hasRange && ifRange && ifRange !== input.rawEtag);
      if (sidKey) this.setPin(this.sidPins, sidKey, 'lossless', mtimeKey, now);
      if (implicitKey) this.setPin(this.implicitPins, implicitKey, 'lossless', mtimeKey, now);
      return { variant: 'lossless', ignoreRange, reason: 'explicit-raw' };
    }

    if (input.explicitVariant === 'flac') {
      if (input.flacAvailable) {
        const ignoreRange = Boolean(
          hasRange && ifRange && input.flacEtag && ifRange !== input.flacEtag
        );
        if (sidKey) this.setPin(this.sidPins, sidKey, 'flac', mtimeKey, now);
        if (implicitKey) this.setPin(this.implicitPins, implicitKey, 'flac', mtimeKey, now);
        return { variant: 'flac', ignoreRange, reason: 'explicit-flac' };
      }
      const ignoreRange = Boolean(hasRange && ifRange && ifRange !== input.rawEtag);
      return { variant: 'lossless', ignoreRange, reason: 'explicit-flac-fallback' };
    }

    if (hasRange && ifRange) {
      if (ifRange === input.rawEtag) {
        if (sidKey) this.setPin(this.sidPins, sidKey, 'lossless', mtimeKey, now);
        if (implicitKey) this.setPin(this.implicitPins, implicitKey, 'lossless', mtimeKey, now);
        return { variant: 'lossless', ignoreRange: false, reason: 'if-range-raw' };
      }
      if (input.flacAvailable && input.flacEtag && ifRange === input.flacEtag) {
        if (sidKey) this.setPin(this.sidPins, sidKey, 'flac', mtimeKey, now);
        if (implicitKey) this.setPin(this.implicitPins, implicitKey, 'flac', mtimeKey, now);
        return { variant: 'flac', ignoreRange: false, reason: 'if-range-flac' };
      }
      // RFC 9110 §14.5: ETag mismatch (e.g. underlying file replaced on disk)
      // ignores Range and serves the full fresh representation with 200 OK.
      const fresh: LosslessVariant = input.flacAvailable ? 'flac' : 'lossless';
      if (sidKey) this.setPin(this.sidPins, sidKey, fresh, mtimeKey, now);
      if (implicitKey) this.setPin(this.implicitPins, implicitKey, fresh, mtimeKey, now);
      return { variant: fresh, ignoreRange: true, reason: 'if-range-mismatch' };
    }

    if (sidKey) {
      const pinned = this.getPin(this.sidPins, sidKey, mtimeKey, now);
      if (pinned) {
        const effective: LosslessVariant = pinned === 'flac' && !input.flacAvailable ? 'lossless' : pinned;
        if (effective !== pinned) {
          this.setPin(this.sidPins, sidKey, effective, mtimeKey, now);
        }
        return { variant: effective, ignoreRange: false, reason: 'sid-pinned' };
      }
      const initial: LosslessVariant = input.flacAvailable ? 'flac' : 'lossless';
      this.setPin(this.sidPins, sidKey, initial, mtimeKey, now);
      if (implicitKey) this.setPin(this.implicitPins, implicitKey, initial, mtimeKey, now);
      return { variant: initial, ignoreRange: false, reason: 'sid-new' };
    }

    const midStream = isMidStreamRange(input.rangeHeader);
    if (midStream && implicitKey) {
      const pinned = this.getPin(this.implicitPins, implicitKey, mtimeKey, now);
      if (pinned) {
        const effective: LosslessVariant = pinned === 'flac' && !input.flacAvailable ? 'lossless' : pinned;
        if (effective !== pinned) {
          this.setPin(this.implicitPins, implicitKey, effective, mtimeKey, now);
        }
        return { variant: effective, ignoreRange: false, reason: 'implicit-continuation' };
      }
    }

    const fresh: LosslessVariant = input.flacAvailable ? 'flac' : 'lossless';
    if (implicitKey) {
      this.setPin(this.implicitPins, implicitKey, fresh, mtimeKey, now);
    }
    return {
      variant: fresh,
      ignoreRange: false,
      reason: midStream ? 'implicit-continuation' : 'implicit-fresh'
    };
  }
}
