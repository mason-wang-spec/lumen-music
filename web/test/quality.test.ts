import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  PREFETCH_BYTES_CONSTRAINED,
  PREFETCH_BYTES_FAST,
  activeQualityLabel,
  isSeekableQuality,
  resolveAutoQuality,
  resolveEffectiveQuality,
  shouldPrefetchNext,
  stepDownQuality,
  type NetworkSnapshot,
  type QualityTrackHint
} from '../src/lib/quality.js';

function makeTrack(overrides: Partial<QualityTrackHint> = {}): QualityTrackHint {
  return {
    lossless: 1,
    codec: 'FLAC',
    bitrate: 3_000_000,
    bit_depth: 24,
    sample_rate: 96_000,
    file_size: 90 * 1024 * 1024,
    duration: 240,
    transcodable: 1,
    ...overrides
  };
}

const WIFI_DESKTOP: NetworkSnapshot = {
  type: 'wifi',
  effectiveType: '4g',
  downlink: 50,
  saveData: false,
  isMobile: false
};

const CELLULAR_4G: NetworkSnapshot = {
  type: 'cellular',
  effectiveType: '4g',
  downlink: 8,
  saveData: false,
  isMobile: true
};

const IOS_MOBILE_UNKNOWN_NET: NetworkSnapshot = {
  saveData: false,
  isMobile: true
};

const SLOW_3G: NetworkSnapshot = {
  type: 'cellular',
  effectiveType: '3g',
  downlink: 1.2,
  saveData: false,
  isMobile: true
};

const VERY_SLOW_2G: NetworkSnapshot = {
  type: 'cellular',
  effectiveType: '2g',
  downlink: 0.3,
  saveData: false,
  isMobile: true
};

describe('web quality selection & adaptive fallback', () => {
  it('never silently drops lossless when user explicitly selects lossless', () => {
    const hiRes = makeTrack();
    assert.deepEqual(
      resolveEffectiveQuality('lossless', {
        track: hiRes,
        serverTranscoding: true,
        net: VERY_SLOW_2G,
        adaptiveCeiling: 'aac128'
      }),
      { quality: 'lossless', reason: null }
    );
    assert.deepEqual(
      resolveEffectiveQuality('lossless', {
        track: hiRes,
        serverTranscoding: true,
        net: { ...WIFI_DESKTOP, saveData: true },
        adaptiveCeiling: 'aac128'
      }),
      { quality: 'lossless', reason: null }
    );
  });

  it('falls back to lossless when server lacks ffmpeg or track is not transcodable', () => {
    const mp3 = makeTrack({ codec: 'MP3', lossless: 0, transcodable: 0, bitrate: 320_000 });
    assert.deepEqual(
      resolveEffectiveQuality('auto', {
        track: mp3,
        serverTranscoding: true,
        net: CELLULAR_4G,
        adaptiveCeiling: 'aac128'
      }),
      { quality: 'lossless', reason: null }
    );
    assert.deepEqual(
      resolveEffectiveQuality('flac16', {
        track: makeTrack(),
        serverTranscoding: false,
        net: CELLULAR_4G,
        adaptiveCeiling: null
      }),
      { quality: 'lossless', reason: null }
    );
  });

  it('picks lossless on Wi-Fi desktop, flac16 on 4G/iOS mobile, aac256 on 3G/saveData, aac128 on 2G', () => {
    assert.deepEqual(resolveAutoQuality(WIFI_DESKTOP, null), { quality: 'lossless', reason: null });
    assert.deepEqual(resolveAutoQuality(CELLULAR_4G, null), { quality: 'flac16', reason: 'network' });
    assert.deepEqual(resolveAutoQuality(IOS_MOBILE_UNKNOWN_NET, null), { quality: 'flac16', reason: 'network' });
    assert.deepEqual(resolveAutoQuality(SLOW_3G, null), { quality: 'aac256', reason: 'network' });
    assert.deepEqual(resolveAutoQuality({ ...WIFI_DESKTOP, saveData: true }, null), { quality: 'aac256', reason: 'network' });
    assert.deepEqual(resolveAutoQuality(VERY_SLOW_2G, null), { quality: 'aac128', reason: 'network' });
  });

  it('respects an active stall ceiling in auto mode', () => {
    assert.deepEqual(
      resolveAutoQuality(WIFI_DESKTOP, 'aac256'),
      { quality: 'aac256', reason: 'stall' }
    );
    // Network already picks aac128, which is lower than flac16 ceiling -> stays aac128
    assert.deepEqual(
      resolveAutoQuality(VERY_SLOW_2G, 'flac16'),
      { quality: 'aac128', reason: 'network' }
    );
  });

  it('steps down through flac16 for Hi-Res/WAV, but skips flac16 for normal 16-bit FLAC', () => {
    const hiRes = makeTrack({ codec: 'FLAC', bit_depth: 24, sample_rate: 96_000 });
    assert.equal(stepDownQuality('lossless', { track: hiRes, serverTranscoding: true }), 'flac16');
    assert.equal(stepDownQuality('flac16', { track: hiRes, serverTranscoding: true }), 'aac256');
    assert.equal(stepDownQuality('aac256', { track: hiRes, serverTranscoding: true }), 'aac128');
    assert.equal(stepDownQuality('aac128', { track: hiRes, serverTranscoding: true }), null);

    const wav = makeTrack({ codec: 'PCM', bit_depth: 16, sample_rate: 44_100 });
    assert.equal(stepDownQuality('lossless', { track: wav, serverTranscoding: true }), 'flac16');

    const cdFlac = makeTrack({
      codec: 'FLAC',
      bit_depth: 16,
      sample_rate: 44_100,
      bitrate: 850_000,
      file_size: 25 * 1024 * 1024,
      duration: 240
    });
    assert.equal(stepDownQuality('lossless', { track: cdFlac, serverTranscoding: true }), 'aac256');

    const bloatedFlac = makeTrack({
      codec: 'FLAC',
      bit_depth: 16,
      sample_rate: 44_100,
      bitrate: 850_000,
      file_size: 20 * 1024 * 1024,
      duration: 30
    });
    assert.equal(stepDownQuality('lossless', { track: bloatedFlac, serverTranscoding: true }), 'flac16');
  });

  it('marks lossless and flac16 as seekable, aac256/aac128 as non-seekable', () => {
    assert.equal(isSeekableQuality('lossless'), true);
    assert.equal(isSeekableQuality('flac16'), true);
    assert.equal(isSeekableQuality('aac256'), false);
    assert.equal(isSeekableQuality('aac128'), false);
  });

  it('gates next-track prefetch on buffering, runway, and network quality', () => {
    assert.deepEqual(
      shouldPrefetchNext(WIFI_DESKTOP, {
        isBuffering: true,
        bufferedAheadSec: 20,
        effectiveNextQuality: 'lossless',
        cachesPartialResponses: true
      }),
      { allow: false, rangeBytes: 0 }
    );
    assert.deepEqual(
      shouldPrefetchNext(WIFI_DESKTOP, {
        isBuffering: false,
        bufferedAheadSec: 4,
        effectiveNextQuality: 'lossless',
        cachesPartialResponses: true
      }),
      { allow: false, rangeBytes: 0 }
    );
    assert.deepEqual(
      shouldPrefetchNext(SLOW_3G, {
        isBuffering: false,
        bufferedAheadSec: 20,
        effectiveNextQuality: 'flac16',
        cachesPartialResponses: true
      }),
      { allow: false, rangeBytes: 0 }
    );
    assert.deepEqual(
      shouldPrefetchNext({ ...WIFI_DESKTOP, saveData: true }, {
        isBuffering: false,
        bufferedAheadSec: 20,
        effectiveNextQuality: 'flac16',
        cachesPartialResponses: true
      }),
      { allow: false, rangeBytes: 0 }
    );
    assert.deepEqual(
      shouldPrefetchNext(CELLULAR_4G, {
        isBuffering: false,
        bufferedAheadSec: 15,
        effectiveNextQuality: 'flac16',
        cachesPartialResponses: true
      }),
      { allow: true, rangeBytes: PREFETCH_BYTES_CONSTRAINED }
    );
    assert.deepEqual(
      shouldPrefetchNext(WIFI_DESKTOP, {
        isBuffering: false,
        bufferedAheadSec: 15,
        effectiveNextQuality: 'lossless',
        cachesPartialResponses: true
      }),
      { allow: true, rangeBytes: PREFETCH_BYTES_FAST }
    );
    // Live-piped AAC should never be prefetched
    assert.deepEqual(
      shouldPrefetchNext(WIFI_DESKTOP, {
        isBuffering: false,
        bufferedAheadSec: 20,
        effectiveNextQuality: 'aac256',
        cachesPartialResponses: true
      }),
      { allow: false, rangeBytes: 0 }
    );
  });

  it('formats activeQualityLabel truthfully for transcoded and adaptive streams', () => {
    const hiRes = makeTrack({ codec: 'FLAC', bit_depth: 24, sample_rate: 96_000 });
    assert.equal(activeQualityLabel(hiRes, 'lossless', null), '24/96');
    assert.equal(activeQualityLabel(hiRes, 'flac16', 'network'), 'FLAC 16/48');
    assert.equal(activeQualityLabel(hiRes, 'flac16', 'stall'), 'FLAC 16/48 · 自适应');
    assert.equal(activeQualityLabel(hiRes, 'aac256', 'stall'), 'AAC 256k · 自适应');
    assert.equal(activeQualityLabel(hiRes, 'aac128', null), 'AAC 128k');
  });
});
