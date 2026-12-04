import { qualityLabel } from './format';

export type Quality = 'auto' | 'lossless' | 'flac16' | 'aac256' | 'aac128';
export type TranscodeQuality = 'aac256' | 'aac128';
export type EffectiveQuality = 'lossless' | 'flac16' | TranscodeQuality;
export type AdaptiveReason = 'network' | 'stall' | null;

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

export const QUALITY_LADDER: readonly EffectiveQuality[] = [
  'lossless',
  'flac16',
  'aac256',
  'aac128'
];

export const PREFETCH_BYTES_CONSTRAINED = 512 * 1024;
export const PREFETCH_BYTES_FAST = 1024 * 1024;
const FLAC16_PASSTHROUGH_BPS = 1_200_000;

/**
 * Lossless and cached `flac16` streams are backed by real files with
 * `Accept-Ranges: bytes` and native browser seeking. ADTS AAC streams
 * (`aac256`/`aac128`) are live-piped and seek via `?t=` reloads.
 */
export function isSeekableQuality(q: EffectiveQuality): boolean {
  return q === 'lossless' || q === 'flac16';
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

function isAlreadyStandardFlac(track?: QualityTrackHint | null): boolean {
  if (!track) return false;
  if ((track.codec ?? '').toUpperCase() !== 'FLAC') return false;
  if (!track.bit_depth || track.bit_depth > 16) return false;
  if (!track.sample_rate || track.sample_rate > 48000) return false;
  const avgBps =
    track.file_size && track.duration && track.duration > 1
      ? (track.file_size * 8) / track.duration
      : track.bitrate ?? null;
  if (avgBps !== null && avgBps > FLAC16_PASSTHROUGH_BPS) return false;
  return true;
}

function pickFlac16RateLabel(sampleRate?: number | null): string {
  if (!sampleRate || !Number.isFinite(sampleRate) || sampleRate <= 0) return '44.1';
  const target = sampleRate <= 48000 ? Math.round(sampleRate) : sampleRate % 48000 === 0 ? 48000 : 44100;
  return (target / 1000).toFixed(target % 1000 === 0 ? 0 : 1);
}

export function resolveAutoQuality(
  net: NetworkSnapshot,
  adaptiveCeiling?: EffectiveQuality | null
): { quality: EffectiveQuality; reason: AdaptiveReason } {
  let quality: EffectiveQuality = 'lossless';
  let reason: AdaptiveReason = null;

  if (net.saveData === true) {
    quality = 'aac256';
    reason = 'network';
  } else if (
    net.effectiveType === 'slow-2g' ||
    net.effectiveType === '2g' ||
    (net.downlink !== undefined && net.downlink > 0 && net.downlink < 0.6)
  ) {
    quality = 'aac128';
    reason = 'network';
  } else if (
    net.effectiveType === '3g' ||
    (net.downlink !== undefined && net.downlink > 0 && net.downlink < 1.8)
  ) {
    quality = 'aac256';
    reason = 'network';
  } else if (
    net.type === 'cellular' ||
    (net.downlink !== undefined && net.downlink > 0 && net.downlink < 5) ||
    (net.isMobile && net.type !== 'wifi' && net.type !== 'ethernet')
  ) {
    // Stay lossless on normal 4G / mobile by capping Hi-Res & uncompressed WAV
    // to 16-bit CD FLAC (~700-900 kbps). Standard 16/44.1 FLAC passes through untouched.
    quality = 'flac16';
    reason = 'network';
  }

  if (adaptiveCeiling) {
    const netRank = QUALITY_LADDER.indexOf(quality);
    const ceilRank = QUALITY_LADDER.indexOf(adaptiveCeiling);
    if (ceilRank > netRank) {
      return { quality: adaptiveCeiling, reason: 'stall' };
    }
  }

  return { quality, reason };
}

export function resolveEffectiveQuality(
  pref: Quality,
  opts: {
    track?: QualityTrackHint | null;
    serverTranscoding: boolean;
    net: NetworkSnapshot;
    adaptiveCeiling?: EffectiveQuality | null;
  }
): { quality: EffectiveQuality; reason: AdaptiveReason } {
  if ((opts.track && !opts.track.transcodable) || !opts.serverTranscoding) {
    return { quality: 'lossless', reason: null };
  }
  if (pref === 'lossless' || pref === 'flac16' || pref === 'aac256' || pref === 'aac128') {
    return { quality: pref, reason: null };
  }
  return resolveAutoQuality(opts.net, opts.adaptiveCeiling);
}

/**
 * Step down one rung on the quality ladder when playback stalls repeatedly.
 * If the track is already an efficient 16-bit <=48kHz FLAC, skip `flac16`
 * (which would be a passthrough no-op) and move directly to `aac256`.
 */
export function stepDownQuality(
  current: EffectiveQuality,
  opts: { track?: QualityTrackHint | null; serverTranscoding: boolean }
): EffectiveQuality | null {
  if (!opts.serverTranscoding) return null;
  if (opts.track && !opts.track.transcodable) return null;

  if (current === 'lossless') {
    return isAlreadyStandardFlac(opts.track) ? 'aac256' : 'flac16';
  }
  if (current === 'flac16') return 'aac256';
  if (current === 'aac256') return 'aac128';
  return null;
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

  const constrained =
    net.type === 'cellular' ||
    (net.downlink !== undefined && net.downlink > 0 && net.downlink < 10) ||
    (net.isMobile && net.type !== 'wifi' && net.type !== 'ethernet');

  return {
    allow: true,
    rangeBytes: constrained ? PREFETCH_BYTES_CONSTRAINED : PREFETCH_BYTES_FAST
  };
}

export function activeQualityLabel(
  track: QualityTrackHint,
  activeQuality: EffectiveQuality,
  adaptiveReason: AdaptiveReason = null
): string {
  const autoTag = adaptiveReason === 'stall' ? ' · 自适应' : '';
  if (activeQuality === 'aac256') return `AAC 256k${autoTag}`;
  if (activeQuality === 'aac128') return `AAC 128k${autoTag}`;
  if (activeQuality === 'flac16') {
    if (isAlreadyStandardFlac(track)) return qualityLabel(track);
    return `FLAC 16/${pickFlac16RateLabel(track.sample_rate)}${autoTag}`;
  }
  return qualityLabel(track);
}
