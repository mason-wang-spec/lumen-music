import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  PREFETCH_BYTES_CONSTRAINED,
  PREFETCH_BYTES_FAST,
  activeQualityLabel,
  canBitExactFlac,
  isSeekableQuality,
  resolveAutoQuality,
  resolveEffectiveQuality,
  shouldPrefetchNext,
  shouldWarmNextFlac,
  type NetworkSnapshot,
  type QualityTrackHint
} from '../src/lib/quality.js';
import { streamUrl } from '../src/api/index.js';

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

describe('web bit-exact lossless quality selection', () => {
  it('auto never downgrades bit depth, sample rate, or codec to lossy on any network', () => {
    const hiResFlac = makeTrack({ codec: 'FLAC', bit_depth: 24, sample_rate: 96_000 });
    const dsd = makeTrack({ codec: 'DSD', bit_depth: 1, sample_rate: 2_822_400 });
    const wav32 = makeTrack({ codec: 'WAV', bit_depth: 32, sample_rate: 96_000 });

    for (const net of [
      WIFI_DESKTOP,
      CELLULAR_4G,
      IOS_MOBILE_UNKNOWN_NET,
      SLOW_3G,
      VERY_SLOW_2G,
      { ...WIFI_DESKTOP, saveData: true }
    ]) {
      assert.equal(resolveAutoQuality(net, hiResFlac), 'lossless');
      assert.equal(resolveAutoQuality(net, dsd), 'lossless');
      assert.equal(resolveAutoQuality(net, wav32), 'lossless');
    }
  });

  it('auto uses bit-exact FLAC on cellular/mobile only for eligible PCM lossless or bloated FLAC', () => {
    const wav24 = makeTrack({ codec: 'PCM', bit_depth: 24, sample_rate: 96_000 });
    const alac24 = makeTrack({ codec: 'ALAC', bit_depth: 24, sample_rate: 192_000 });
    const bloatedFlac = makeTrack({
      codec: 'FLAC',
      bit_depth: 24,
      sample_rate: 96_000,
      bitrate: 850_000,
      file_size: 20 * 1024 * 1024,
      duration: 30
    });

    assert.equal(canBitExactFlac(wav24), true);
    assert.equal(canBitExactFlac(alac24), true);
    assert.equal(canBitExactFlac(bloatedFlac), true);

    // Wi-Fi desktop passes original file straight through
    assert.equal(resolveAutoQuality(WIFI_DESKTOP, wav24), 'lossless');

    // Cellular / mobile / saveData uses bit-exact FLAC (preserving exact bit depth & sample rate)
    assert.equal(resolveAutoQuality(CELLULAR_4G, wav24), 'flac');
    assert.equal(resolveAutoQuality(IOS_MOBILE_UNKNOWN_NET, alac24), 'flac');
    assert.equal(resolveAutoQuality(SLOW_3G, wav24), 'flac');
    assert.equal(resolveAutoQuality(VERY_SLOW_2G, bloatedFlac), 'flac');
  });

  it('honors explicit lossless and explicit manual AAC choices, and falls back to lossless without ffmpeg', () => {
    const wav24 = makeTrack({ codec: 'PCM', bit_depth: 24, sample_rate: 96_000 });

    assert.equal(
      resolveEffectiveQuality('lossless', { track: wav24, serverTranscoding: true, net: CELLULAR_4G }),
      'lossless'
    );
    assert.equal(
      resolveEffectiveQuality('aac256', { track: wav24, serverTranscoding: true, net: CELLULAR_4G }),
      'aac256'
    );
    assert.equal(
      resolveEffectiveQuality('aac128', { track: wav24, serverTranscoding: true, net: CELLULAR_4G }),
      'aac128'
    );
    assert.equal(
      resolveEffectiveQuality('aac256', { track: wav24, serverTranscoding: false, net: CELLULAR_4G }),
      'lossless'
    );

    // Legacy persisted 'flac16' normalizes to bit-exact auto behavior
    assert.equal(
      resolveEffectiveQuality('flac16', { track: makeTrack(), serverTranscoding: true, net: CELLULAR_4G }),
      'lossless'
    );
    assert.equal(
      resolveEffectiveQuality('flac16', { track: wav24, serverTranscoding: true, net: CELLULAR_4G }),
      'flac'
    );
  });

  it('marks lossless and bit-exact flac as seekable, aac256/aac128 as non-seekable', () => {
    assert.equal(isSeekableQuality('lossless'), true);
    assert.equal(isSeekableQuality('flac'), true);
    assert.equal(isSeekableQuality('aac256'), false);
    assert.equal(isSeekableQuality('aac128'), false);
  });

  it('warms next-track server FLAC cache across Safari/mobile when <45s remain without contesting active buffering', () => {
    // Eligible WAV on iOS Safari with <45s remaining and healthy buffer
    assert.equal(
      shouldWarmNextFlac(IOS_MOBILE_UNKNOWN_NET, {
        isBuffering: false,
        bufferedAheadSec: 6,
        remainingSec: 38,
        effectiveNextQuality: 'flac',
        canTranscodeFlac: true
      }),
      true
    );

    // Too early (>= 45s remaining)
    assert.equal(
      shouldWarmNextFlac(IOS_MOBILE_UNKNOWN_NET, {
        isBuffering: false,
        bufferedAheadSec: 20,
        remainingSec: 60,
        effectiveNextQuality: 'flac',
        canTranscodeFlac: true
      }),
      false
    );

    // Never warm while current track is actively buffering
    assert.equal(
      shouldWarmNextFlac(CELLULAR_4G, {
        isBuffering: true,
        bufferedAheadSec: 12,
        remainingSec: 30,
        effectiveNextQuality: 'flac',
        canTranscodeFlac: true
      }),
      false
    );

    // On 2G, skip warming mid-buffer, but allow once current track is buffered to the end
    assert.equal(
      shouldWarmNextFlac(VERY_SLOW_2G, {
        isBuffering: false,
        bufferedAheadSec: 10,
        remainingSec: 30,
        effectiveNextQuality: 'flac',
        canTranscodeFlac: true
      }),
      false
    );
    assert.equal(
      shouldWarmNextFlac(VERY_SLOW_2G, {
        isBuffering: false,
        bufferedAheadSec: 18,
        remainingSec: 18,
        effectiveNextQuality: 'flac',
        canTranscodeFlac: true
      }),
      true
    );

    // Non-FLAC-target or standard FLAC passthrough does not need server warming
    assert.equal(
      shouldWarmNextFlac(WIFI_DESKTOP, {
        isBuffering: false,
        bufferedAheadSec: 20,
        remainingSec: 30,
        effectiveNextQuality: 'lossless',
        canTranscodeFlac: true
      }),
      false
    );
  });

  it('gates next-track byte prefetch on buffering, runway, network quality, and FLAC cache readiness', () => {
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
    // Near track end (buffered to EOF), 4s left is completely buffered so prefetch is allowed
    assert.deepEqual(
      shouldPrefetchNext(WIFI_DESKTOP, {
        isBuffering: false,
        bufferedAheadSec: 4,
        remainingSec: 4,
        effectiveNextQuality: 'lossless',
        cachesPartialResponses: true
      }),
      { allow: true, rangeBytes: PREFETCH_BYTES_FAST }
    );
    // Never byte-prefetch quality=flac into Chromium HTTP cache before server FLAC is ready
    assert.deepEqual(
      shouldPrefetchNext(CELLULAR_4G, {
        isBuffering: false,
        bufferedAheadSec: 15,
        effectiveNextQuality: 'flac',
        cachesPartialResponses: true,
        nextFlacCached: false
      }),
      { allow: false, rangeBytes: 0 }
    );
    assert.deepEqual(
      shouldPrefetchNext(SLOW_3G, {
        isBuffering: false,
        bufferedAheadSec: 20,
        effectiveNextQuality: 'flac',
        cachesPartialResponses: true
      }),
      { allow: false, rangeBytes: 0 }
    );
    assert.deepEqual(
      shouldPrefetchNext({ ...WIFI_DESKTOP, saveData: true }, {
        isBuffering: false,
        bufferedAheadSec: 20,
        effectiveNextQuality: 'flac',
        cachesPartialResponses: true
      }),
      { allow: false, rangeBytes: 0 }
    );
    assert.deepEqual(
      shouldPrefetchNext(CELLULAR_4G, {
        isBuffering: false,
        bufferedAheadSec: 15,
        effectiveNextQuality: 'flac',
        cachesPartialResponses: true,
        nextFlacCached: true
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

  it('formats activeQualityLabel truthfully for cold raw lossless vs cached FLAC and builds pinned streamUrls', () => {
    const hiResFlac = makeTrack({ codec: 'FLAC', bit_depth: 24, sample_rate: 96_000 });
    const hiResWav = makeTrack({ codec: 'PCM', bit_depth: 24, sample_rate: 192_000 });

    // Cold cache miss on WAV: activeQuality='lossless' shows raw 24/192 (not FLAC)
    assert.equal(activeQualityLabel(hiResWav, 'lossless'), '24/192');
    // Warm cache hit on WAV: activeQuality='flac' shows FLAC 24/192
    assert.equal(activeQualityLabel(hiResWav, 'flac'), 'FLAC 24/192');
    assert.equal(activeQualityLabel(hiResFlac, 'lossless'), '24/96');
    assert.equal(activeQualityLabel(hiResFlac, 'flac'), '24/96');
    assert.equal(activeQualityLabel(hiResFlac, 'aac256'), 'AAC 256k');
    assert.equal(activeQualityLabel(hiResFlac, 'aac128'), 'AAC 128k');

    assert.equal(streamUrl(12), '/api/stream/12');
    assert.equal(streamUrl(12, { quality: 'flac', sid: 's1' }), '/api/stream/12?quality=flac&sid=s1');
    assert.equal(streamUrl(12, { quality: 'flac', variant: 'flac' }), '/api/stream/12?quality=flac&variant=flac');
  });
});
