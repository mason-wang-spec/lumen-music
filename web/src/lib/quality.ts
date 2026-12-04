import { qualityLabel } from './format';

export type Quality = 'auto' | 'lossless' | 'aac256' | 'aac128';
export type TranscodeQuality = 'aac256' | 'aac128';
export type EffectiveQuality = 'lossless' | 'flac' | TranscodeQuality;

export interface QualityTrackHint {
  lossless?: number | boolean;
  codec?: string | null;
  bitrate?: number | null;
  bit_depth?: number | null;
  sample_rate?: number | null;
  file_size?: number | null;
  duration?: number | null;
  transcodable?: number | boolean | null;
}

export interface NetworkSnapshot {
  saveData?: boolean;
  type?: string;
  effectiveType?: string;
  downlink?: number;
  isMobile: boolean;
}

export const PREFETCH_BYTES_CONSTRAINED = 512 * 1024;
export const PREFETCH_BYTES_FAST = 1024 * 1024;

const BIT_EXACT_NON_FLAC_CODECS = new Set([
  'WAV', 'PCM', 'AIFF', 'ALAC', 'APE', 'MONKEY', "MONKEY'S AUDIO", 'WAVPACK', 'WV'
]);
const FLAC_BLOAT_MIN_BYTES = 512 * 1024;
const FLAC_BLOAT_RATIO = 0.15;

/**
 * Lossless and cached bit-exact `flac` streams are backed by real files with
 * `Accept-Ranges: bytes` and native browser seeking. ADTS AAC streams
 * (`aac256`/`aac128`) are live-piped and seek via `?t=` reloads.
 */
export function isSeekableQuality(q: EffectiveQuality): boolean {
  return q === 'lossless' || q === 'flac';
}

export function readNetworkSnapshot(isMobile: boolean): NetworkSnapshot {
  const conn = typeof navigator !== 'undefined' ? (navigator as any).connection : undefined;
  return {
    saveData: conn?.saveData === true,
    type: typeof conn?.type === 'string' ? conn.type : undefined,
    effectiveType: typeof conn?.effectiveType === 'string' ? conn.effectiveType : undefined,
    downlink: typeof conn?.downlink === 'number' && Number.isFinite(conn.downlink) ? conn.downlink : undefined,
    isMobile
  };
}

/**
 * True when the server can convert `track` to a smaller cached FLAC with
 * 100% bit-exact output matching the source's exact bit depth and sample rate.
 *
 * Excludes DSD (1-bit PDM → PCM is not bit-exact) and >24-bit PCM (standard
 * FLAC caps at 24-bit). Standard FLACs pass through unless carrying >512 KiB
 * and >15% non-audio overhead (e.g. multi-MB embedded cover art).
 */
export function canBitExactFlac(track?: QualityTrackHint | null): boolean {
  if (!track || !track.transcodable) return false;
  if (track.bit_depth && track.bit_depth > 24) return false;

  const codec = (track.codec ?? '').toUpperCase();
  if (codec === 'DSD' || codec === 'DSF' || codec === 'DFF') return false;
  if (BIT_EXACT_NON_FLAC_CODECS.has(codec)) return true;

  if (codec === 'FLAC') {
    if (track.file_size && track.bitrate && track.duration && track.duration > 1) {
      const expectedAudioBytes = (track.bitrate * track.duration) / 8;
      const overhead = track.file_size - expectedAudioBytes;
      if (overhead > FLAC_BLOAT_MIN_BYTES && overhead / track.file_size > FLAC_BLOAT_RATIO) {
        return true;
      }
    }
    return false;
  }

  return false;
}

function isConstrainedNetwork(net: NetworkSnapshot): boolean {
  return (
    net.saveData === true ||
    net.type === 'cellular' ||
    net.effectiveType === 'slow-2g' ||
    net.effectiveType === '2g' ||
    net.effectiveType === '3g' ||
    (net.downlink !== undefined && net.downlink > 0 && net.downlink < 10) ||
    (net.isMobile && net.type !== 'wifi' && net.type !== 'ethernet')
  );
}

/**
 * Resolve `'auto'` mode. Always stays bit-exact lossless — never reduces bit
 * depth, never reduces sample rate, and never falls back to lossy AAC on any
 * network. On cellular / mobile / constrained links, uses cached bit-exact FLAC
 * for uncompressed or non-FLAC PCM lossless sources (and bloated FLACs) while
 * passing standard FLAC, DSD, and >24-bit sources straight through.
 */
export function resolveAutoQuality(
  net: NetworkSnapshot,
  track?: QualityTrackHint | null
): EffectiveQuality {
  if (isConstrainedNetwork(net) && canBitExactFlac(track)) {
    return 'flac';
  }
  return 'lossless';
}

export function resolveEffectiveQuality(
  pref: Quality | string,
  opts: {
    track?: QualityTrackHint | null;
    serverTranscoding: boolean;
    net: NetworkSnapshot;
  }
): EffectiveQuality {
  if ((opts.track && !opts.track.transcodable) || !opts.serverTranscoding) {
    return 'lossless';
  }
  if (pref === 'lossless' || pref === 'aac256' || pref === 'aac128') {
    return pref;
  }
  // 'auto' (or any legacy unrecognized persisted value) stays bit-exact lossless.
  return resolveAutoQuality(opts.net, opts.track);
}

export function shouldPrefetchNext(
  net: NetworkSnapshot,
  opts: {
    isBuffering: boolean;
    bufferedAheadSec: number;
    effectiveNextQuality: EffectiveQuality;
    cachesPartialResponses: boolean;
  }
): { allow: boolean; rangeBytes: number } {
  if (!opts.cachesPartialResponses) return { allow: false, rangeBytes: 0 };
  if (!isSeekableQuality(opts.effectiveNextQuality)) return { allow: false, rangeBytes: 0 };
  if (net.saveData === true) return { allow: false, rangeBytes: 0 };
  if (opts.isBuffering || opts.bufferedAheadSec < 8) return { allow: false, rangeBytes: 0 };
  if (
    net.effectiveType === 'slow-2g' ||
    net.effectiveType === '2g' ||
    net.effectiveType === '3g' ||
    (net.downlink !== undefined && net.downlink > 0 && net.downlink < 2)
  ) {
    return { allow: false, rangeBytes: 0 };
  }

  return {
    allow: true,
    rangeBytes: isConstrainedNetwork(net) ? PREFETCH_BYTES_CONSTRAINED : PREFETCH_BYTES_FAST
  };
}

export function activeQualityLabel(
  track: QualityTrackHint,
  activeQuality: EffectiveQuality
): string {
  if (activeQuality === 'aac256') return 'AAC 256k';
  if (activeQuality === 'aac128') return 'AAC 128k';
  if (activeQuality === 'flac') {
    const codec = (track.codec ?? '').toUpperCase();
    if (codec === 'FLAC') return qualityLabel(track);
    if (track.bit_depth && track.sample_rate) {
      const khz = (track.sample_rate / 1000).toFixed(track.sample_rate % 1000 === 0 ? 0 : 1);
      return `FLAC ${track.bit_depth}/${khz}`;
    }
    return 'FLAC';
  }
  return qualityLabel(track);
}
