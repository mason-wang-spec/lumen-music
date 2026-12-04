import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { Track } from '../api/types';
import { api, streamUrl } from '../api';
import {
  PREFETCH_NEXT_WINDOW_SEC,
  WARM_NEXT_WINDOW_SEC,
  canBitExactFlac,
  isSeekableQuality,
  readNetworkSnapshot,
  resolveEffectiveQuality,
  shouldPrefetchNext,
  shouldWarmNextFlac,
  type EffectiveQuality,
  type Quality
} from '../lib/quality';

export type { Quality, EffectiveQuality };

type Repeat = 'off' | 'one' | 'all';

interface PlayerState {
  queue: Track[];
  index: number;
  isPlaying: boolean;
  isBuffering: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  muted: boolean;
  repeat: Repeat;
  shuffle: boolean;
  quality: Quality;
  activeQuality: EffectiveQuality;
  flacPending: boolean;
  shuffleOrder: number[]; // queue indices in shuffled order
  shuffleCursor: number;

  playNow: (track: Track, queue?: Track[]) => void;
  playQueue: (queue: Track[], startIndex?: number) => void;
  toggle: () => void;
  next: (auto?: boolean) => void;
  prev: () => void;
  seek: (t: number) => void;
  setVolume: (v: number) => void;
  toggleMute: () => void;
  cycleRepeat: () => void;
  toggleShuffle: () => void;
  setQuality: (q: Quality) => void;
  addNext: (tracks: Track[]) => void;
  enqueue: (tracks: Track[]) => void;
  removeAt: (idx: number) => void;
  clearQueue: () => void;

  // internal
  _setTime: (t: number) => void;
  _setDuration: (d: number) => void;
  _setIsPlaying: (p: boolean) => void;
  _setBuffering: (b: boolean) => void;
  _setActiveQuality: (q: EffectiveQuality, flacPending?: boolean) => void;
}

export const audio = new Audio();
// Use 'metadata' rather than 'auto' so paused/idle tracks don't greedily pull
// tens of MB of lossless audio in the background on metered cellular links.
audio.preload = 'metadata';
audio.crossOrigin = 'anonymous';

// --- Web Audio analyser (lazy, single instance) ---
let audioCtx: AudioContext | null = null;
let analyser: AnalyserNode | null = null;
let mediaSource: MediaElementAudioSourceNode | null = null;
let freqData: Uint8Array<ArrayBuffer> | null = null;

/**
 * Mobile browsers (iOS Safari especially) suspend the AudioContext when the
 * tab goes to background or the phone locks. Once `createMediaElementSource`
 * has rerouted our <audio> through that context, suspension means silence —
 * defeating the whole point of the lock-screen MediaSession controls.
 *
 * On those platforms we skip the analyser entirely. The audio element plays
 * straight to the speakers and the OS happily keeps it going in background.
 * The eq-bars visualizer just stays at its idle scale on mobile, which is a
 * fair trade for working background playback.
 */
export const isMobile = (() => {
  if (typeof navigator === 'undefined') return false;
  if (/iPhone|iPad|iPod|Android|Mobile|Tablet|Silk|Kindle/i.test(navigator.userAgent)) return true;
  // iPadOS reports as Mac in the UA but has touch
  return navigator.maxTouchPoints > 1 && /Mac/i.test(navigator.userAgent);
})();

export const hasAnalyser = () => analyser !== null;

export function ensureAudioGraph() {
  if (isMobile) return; // see comment above
  if (audioCtx) {
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return;
  }
  const Ctor: typeof AudioContext | undefined =
    (window as any).AudioContext ?? (window as any).webkitAudioContext;
  if (!Ctor) return;
  try {
    audioCtx = new Ctor();
    mediaSource = audioCtx.createMediaElementSource(audio);
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 64;
    analyser.smoothingTimeConstant = 0.78;
    mediaSource.connect(analyser);
    analyser.connect(audioCtx.destination);
    freqData = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
  } catch {
    audioCtx = null;
    analyser = null;
    mediaSource = null;
    freqData = null;
  }
}

// Returns N normalized [0..1] band values, or zero-filled if graph not ready.
const emptyBands = (n: number) => new Array(n).fill(0);
export function getFrequencyBands(bands: number): number[] {
  if (!analyser || !freqData) return emptyBands(bands);
  analyser.getByteFrequencyData(freqData);
  const result = emptyBands(bands);
  const len = freqData.length;
  // Skip the lowest bin (often DC noise) and use a log-ish bucket distribution.
  const usable = len - 1;
  const bandSize = Math.max(1, Math.floor(usable / bands));
  for (let i = 0; i < bands; i++) {
    let sum = 0;
    const start = 1 + i * bandSize;
    const end = i === bands - 1 ? len : start + bandSize;
    for (let j = start; j < end; j++) sum += freqData[j];
    result[i] = sum / (end - start) / 255;
  }
  return result;
}

function shuffled(n: number, except?: number): number[] {
  const arr = Array.from({ length: n }, (_, i) => i);
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  if (except !== undefined) {
    const k = arr.indexOf(except);
    if (k > 0) [arr[0], arr[k]] = [arr[k], arr[0]];
  }
  return arr;
}

// --- Server transcode capability (lazy, memoized) ---
let serverTranscoding: boolean | null = null; // null = not asked yet / ask failed
let configPromise: Promise<void> | null = null;

export function ensureConfig(): Promise<void> {
  if (serverTranscoding !== null) return Promise.resolve();
  if (!configPromise) {
    configPromise = api.getConfig()
      .then((cfg) => { serverTranscoding = cfg.transcoding; })
      .catch(() => {
        // e.g. 401 before login — behave as "no transcoding" for now and
        // re-ask on the next track load.
        configPromise = null;
      });
  }
  return configPromise;
}

// Tracks whose bit-exact FLAC cache is known to be warm on the server so warm
// plays and Chromium byte-range prefetches can use stable `?quality=flac&variant=flac` URLs.
const knownCachedFlacIds = new Set<number>();
let sidCounter = 0;
function createPlaybackSid(): string {
  return `${Date.now().toString(36)}-${(++sidCounter).toString(36)}`;
}

// Tracks the most-recent track id we tried to play so stale `play()` promises
// from rapid track-switching can be ignored when they finally resolve/reject.
let loadGeneration = 0;

// ADTS AAC streams (?quality=aac256|aac128) are not seekable — seeking
// re-requests the stream with ?t=<seconds> and the element reports time
// relative to that offset. `lossless` and cached bit-exact `flac` streams are
// real Range-seekable files with baseOffset === 0.
let baseOffset = 0;
let activeQuality: EffectiveQuality = 'lossless';

// Tracks whether we already tried a non-destructive in-place Range nudge for
// the current stall before falling back to a full element reload at position.
let nudgedCurrentStall = false;

function setSource(
  trackId: number,
  quality: EffectiveQuality,
  offset: number,
  gen: number
) {
  // Tear down the previous load FIRST. Without this, rapid track switches
  // can leave the prior fetch + media decoder in mid-teardown when we kick
  // off the next one — after enough cycles the browser hits its 6-per-origin
  // concurrent-connection cap and new tracks just stop loading.
  try { audio.pause(); } catch { /* not in any state, fine */ }
  // empty src + load() is the spec-defined "reset" sequence for an
  // HTMLMediaElement; clears the network task and resource and keeps the
  // element addressable.
  audio.removeAttribute('src');
  try { audio.load(); } catch { /* */ }
  baseOffset = isSeekableQuality(quality) ? 0 : offset;
  nudgedCurrentStall = false;

  if (quality === 'lossless') {
    activeQuality = 'lossless';
    usePlayer.getState()._setActiveQuality('lossless', false);
    audio.src = streamUrl(trackId);
    return;
  }

  if (quality === 'flac') {
    if (knownCachedFlacIds.has(trackId)) {
      activeQuality = 'flac';
      usePlayer.getState()._setActiveQuality('flac', false);
      audio.src = streamUrl(trackId, { quality: 'flac', variant: 'flac' });
      // Verify asynchronously in case server LRU cache evicted this track.
      api.streamVariant(trackId, { quality: 'flac' })
        .then((info) => {
          if (gen !== loadGeneration) return;
          if (!info.cached) {
            knownCachedFlacIds.delete(trackId);
            activeQuality = 'lossless';
            usePlayer.getState()._setActiveQuality('lossless', info.eligible);
          }
        })
        .catch(() => {});
      return;
    }

    // Cold/unknown FLAC cache state: assign a unique per-playback `sid` so the
    // server pins every Range chunk of this playback (including iOS Safari's
    // initial `bytes=0-1` probe and mid-track continuations) to one consistent
    // byte representation even when background FLAC transcoding finishes mid-song.
    // Keep `audio.src` + `audio.play()` synchronous so mobile user-activation
    // and lock-screen background auto-advance never get blocked by a network await.
    const sid = createPlaybackSid();
    activeQuality = 'lossless';
    usePlayer.getState()._setActiveQuality('lossless', false);
    audio.src = streamUrl(trackId, { quality: 'flac', sid });

    api.streamVariant(trackId, { quality: 'flac', sid })
      .then((info) => {
        if (gen !== loadGeneration) return;
        if (info.quality === 'flac') {
          knownCachedFlacIds.add(trackId);
          activeQuality = 'flac';
          usePlayer.getState()._setActiveQuality('flac', false);
        } else {
          activeQuality = 'lossless';
          usePlayer.getState()._setActiveQuality('lossless', info.eligible);
        }
      })
      .catch(() => {});
    return;
  }

  activeQuality = quality;
  usePlayer.getState()._setActiveQuality(quality, false);
  audio.src = streamUrl(trackId, { quality, t: offset });
}

function resolveQualityForTrack(track?: Track | null): EffectiveQuality {
  const pref = usePlayer.getState().quality;
  return resolveEffectiveQuality(pref, {
    track,
    serverTranscoding: serverTranscoding === true,
    net: readNetworkSnapshot(isMobile)
  });
}

function startTrackSource(track: Track, gen: number) {
  const quality = resolveQualityForTrack(track);
  setSource(track.id, quality, 0, gen);
  // Don't keep retrying on stale errors — only the latest load wins.
  audio.play().catch((err) => {
    if (gen !== loadGeneration) return; // a newer track is already underway
    // AbortError shows up legitimately when the user paused before we got
    // here; it's not actionable.
    if ((err as DOMException)?.name === 'AbortError') return;
    // Anything else: we'll surface via the audio element's own error event.
  });
}

function loadAndPlay(track: Track) {
  ensureAudioGraph();
  const gen = ++loadGeneration;
  resetRecovery();
  warmedThisTrack = false;
  prefetchedThisTrack = false;
  checkedPrefetchFlacThisTrack = false;

  // If server transcoding capability hasn't resolved yet and the user's mode
  // can use bit-exact FLAC or explicit AAC, wait for /api/config before picking
  // track #1's URL so it doesn't accidentally bypass server compression.
  if (serverTranscoding === null && usePlayer.getState().quality !== 'lossless') {
    usePlayer.getState()._setBuffering(true);
    void ensureConfig().then(() => {
      if (gen !== loadGeneration) return;
      startTrackSource(track, gen);
    });
    return;
  }

  void ensureConfig();
  startTrackSource(track, gen);
}

// Reload the current track at `pos` seconds in a new quality (used for
// transcode-mode seeking, immediate quality switching, and lossless FLAC switch).
function reloadAtPosition(
  track: Track,
  quality: EffectiveQuality,
  pos: number,
  resume: boolean
) {
  const gen = ++loadGeneration;
  resetRecovery();
  if (isSeekableQuality(quality)) {
    setSource(track.id, quality, 0, gen);
    if (pos > 0 && Number.isFinite(pos)) {
      usePlayer.setState({ currentTime: pos });
      const restore = () => {
        audio.removeEventListener('loadedmetadata', restore);
        if (gen !== loadGeneration) return;
        try { audio.currentTime = pos; } catch { /* */ }
      };
      audio.addEventListener('loadedmetadata', restore);
    }
  } else {
    setSource(track.id, quality, pos, gen);
    // No timeupdate until data arrives — reflect the target position right away.
    usePlayer.setState({ currentTime: pos });
  }
  if (!resume) return;
  usePlayer.getState()._setBuffering(true);
  audio.play().catch((err) => {
    if (gen !== loadGeneration) return;
    if ((err as DOMException)?.name === 'AbortError') return;
  });
}

// --- Network resilience ---
// Cellular connections drop mid-song all the time (tunnels, parking garages).
// Instead of stopping silently or restarting from byte 0, first try an in-place
// Range nudge at the current timestamp, and if needed retry with backoff from
// the saved position (never downgrading bit depth or sample rate).
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15000];
let retryAttempt = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let onlineListener: (() => void) | null = null;
let recoveryWasPlaying = false;
let recoveryPosition = 0;

function cancelRecovery() {
  if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null; }
  if (onlineListener) { window.removeEventListener('online', onlineListener); onlineListener = null; }
}

function resetRecovery() {
  retryAttempt = 0;
  nudgedCurrentStall = false;
  cancelRecovery();
}

function beginRecovery() {
  const track = currentTrack();
  if (!track) return;
  if (retryTimer !== null || onlineListener !== null) return; // already recovering
  if (retryAttempt === 0) {
    // Fresh incident — capture where we were and whether to resume. Later
    // attempts reset the element, so these would read as zero/paused then.
    recoveryWasPlaying = usePlayer.getState().isPlaying || !audio.paused;
    recoveryPosition = baseOffset + audio.currentTime;
  }
  scheduleRetry(track);
}

function scheduleRetry(track: Track) {
  // A failed attempt can surface twice (error event + play() rejection) —
  // never arm a second timer on top of a pending one.
  if (retryTimer !== null || onlineListener !== null) return;
  const gen = loadGeneration;
  if (retryAttempt >= RETRY_DELAYS_MS.length) {
    // Budget spent — self-heal the moment connectivity returns.
    onlineListener = () => {
      onlineListener = null;
      if (gen !== loadGeneration) return;
      retryAttempt = 0;
      scheduleRetry(track);
    };
    window.addEventListener('online', onlineListener, { once: true });
    return;
  }
  const delay = RETRY_DELAYS_MS[retryAttempt++];
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (gen !== loadGeneration) return; // user moved on; recovery is moot
    retryLoad(track, gen);
  }, delay);
}

function retryLoad(track: Track, gen: number) {
  const pos = recoveryPosition;
  // Re-resolve desired quality so a full element reset after a cellular drop
  // can seamlessly adopt a newly completed cached FLAC at `pos`.
  const q = resolveQualityForTrack(track);
  if (!isSeekableQuality(q)) {
    setSource(track.id, q, pos, gen);
  } else {
    setSource(track.id, q, 0, gen);
    // With preload='metadata' and 2 MiB bounded Range chunks, seeking on
    // loadedmetadata immediately jumps to a Range request at `pos` instead of
    // re-downloading the track from byte 0.
    const restore = () => {
      audio.removeEventListener('loadedmetadata', restore);
      if (gen !== loadGeneration) return;
      if (pos > 0 && Number.isFinite(pos)) {
        try { audio.currentTime = pos; } catch { /* */ }
      }
    };
    audio.addEventListener('loadedmetadata', restore);
  }
  if (!recoveryWasPlaying) return;
  usePlayer.getState()._setBuffering(true);
  audio.play().catch((err) => {
    if (gen !== loadGeneration) return;
    if ((err as DOMException)?.name === 'AbortError') return;
    scheduleRetry(track); // play() refused — burn the next attempt
  });
}

// Full detach (clear queue / remove last track): kill any pending recovery
// and forget transcode state so the next load starts clean.
function resetPlaybackState() {
  loadGeneration++;
  resetRecovery();
  warmedThisTrack = false;
  prefetchedThisTrack = false;
  checkedPrefetchFlacThisTrack = false;
  baseOffset = 0;
  activeQuality = 'lossless';
  usePlayer.getState()._setActiveQuality('lossless', false);
}

// --- Next-track cache warming & prefetch ---
// 1. `warmedThisTrack`: <45s left, zero-audio-byte `POST /api/stream/:id/warm`
//    on all browsers (including iOS Safari) so the server pre-transcodes the
//    next track's bit-exact FLAC before the current song ends.
// 2. `prefetchedThisTrack`: <20s left on Chromium, HTTP 206 byte-range prefetch
//    of the first 512 KiB / 1 MiB once the target file is ready.
let warmedThisTrack = false;
let prefetchedThisTrack = false;
let checkedPrefetchFlacThisTrack = false;

function peekNextTrack(): Track | null {
  const { queue, index, repeat, shuffle, shuffleOrder, shuffleCursor } = usePlayer.getState();
  if (queue.length === 0 || repeat === 'one') return null;
  if (shuffle) {
    const cur = shuffleCursor + 1;
    if (cur >= shuffleOrder.length) return null; // wrap reshuffles — unpredictable
    return queue[shuffleOrder[cur]] ?? null;
  }
  const nextIdx = index + 1;
  if (nextIdx >= queue.length) return repeat === 'all' ? queue[0] : null;
  return queue[nextIdx];
}

function bufferedAheadSeconds(): number {
  const t = audio.currentTime;
  const buf = audio.buffered;
  for (let i = 0; i < buf.length; i++) {
    if (buf.start(i) <= t + 0.5 && buf.end(i) >= t) {
      return Math.max(0, buf.end(i) - t);
    }
  }
  return 0;
}

export const usePlayer = create<PlayerState>()(
  persist(
    (set, get) => ({
      queue: [],
      index: -1,
      isPlaying: false,
      isBuffering: false,
      currentTime: 0,
      duration: 0,
      volume: 0.85,
      muted: false,
      repeat: 'off',
      shuffle: false,
      // Smart bit-exact lossless by default: never downgrades bit depth or
      // sample rate; uses cached bit-exact FLAC on cellular/mobile for
      // uncompressed/non-FLAC PCM lossless sources.
      quality: 'auto',
      activeQuality: 'lossless',
      flacPending: false,
      shuffleOrder: [],
      shuffleCursor: 0,

      playNow(track, queue) {
        const q = queue ?? [track];
        const idx = Math.max(0, q.findIndex(t => t.id === track.id));
        set({
          queue: q,
          index: idx,
          shuffleOrder: get().shuffle ? shuffled(q.length, idx) : [],
          shuffleCursor: 0
        });
        loadAndPlay(q[idx]);
      },

      playQueue(queue, startIndex = 0) {
        if (queue.length === 0) return;
        const idx = Math.min(startIndex, queue.length - 1);
        set({
          queue,
          index: idx,
          shuffleOrder: get().shuffle ? shuffled(queue.length, idx) : [],
          shuffleCursor: 0
        });
        loadAndPlay(queue[idx]);
      },

      toggle() {
        ensureAudioGraph();
        if (audio.paused) {
          audio.play().catch(() => {});
        } else {
          // An explicit pause ends any in-flight network recovery — otherwise
          // a pending retry (or the armed 'online' listener, hours later)
          // would force playback back on against the user's intent.
          audio.pause();
          recoveryWasPlaying = false;
          resetRecovery();
        }
      },

      next(auto = false) {
        const { queue, index, repeat, shuffle, shuffleOrder, shuffleCursor } = get();
        if (queue.length === 0) return;

        if (auto && repeat === 'one') {
          // Rewind in place instead of tearing down and re-downloading.
          const q = activeQuality;
          if (isSeekableQuality(q)) {
            audio.currentTime = 0;
            audio.play().catch(() => {});
          } else {
            reloadAtPosition(queue[index], q, 0, true);
          }
          return;
        }

        let nextIdx: number;
        if (shuffle) {
          const cur = shuffleCursor + 1;
          if (cur >= shuffleOrder.length) {
            if (repeat === 'all') {
              const order = shuffled(queue.length);
              set({ shuffleOrder: order, shuffleCursor: 0 });
              nextIdx = order[0];
            } else {
              audio.pause();
              return;
            }
          } else {
            set({ shuffleCursor: cur });
            nextIdx = shuffleOrder[cur];
          }
        } else {
          nextIdx = index + 1;
          if (nextIdx >= queue.length) {
            if (repeat === 'all') nextIdx = 0;
            else { audio.pause(); return; }
          }
        }
        set({ index: nextIdx });
        loadAndPlay(queue[nextIdx]);
      },

      prev() {
        const { queue, index, currentTime, shuffle, shuffleOrder, shuffleCursor } = get();
        if (queue.length === 0) return;
        if (currentTime > 3) {
          get().seek(0);
          return;
        }
        let prevIdx: number;
        if (shuffle) {
          const cur = Math.max(0, shuffleCursor - 1);
          set({ shuffleCursor: cur });
          prevIdx = shuffleOrder[cur] ?? index;
        } else {
          prevIdx = Math.max(0, index - 1);
        }
        set({ index: prevIdx });
        loadAndPlay(queue[prevIdx]);
      },

      seek(t) {
        if (!Number.isFinite(t)) return;
        const q = activeQuality;
        if (!isSeekableQuality(q)) {
          // ADTS transcoded streams aren't seekable — re-request from the offset.
          const track = currentTrack();
          if (!track) return;
          // ffmpeg -ss at/past EOF yields a zero-byte stream and a fatal
          // media error instead of 'ended' — stop just short of the end so
          // the track finishes (and advances) naturally.
          const dur = resolveDuration();
          const target = Number.isFinite(dur) && dur > 1
            ? Math.min(Math.max(0, t), dur - 0.5)
            : Math.max(0, t);
          reloadAtPosition(track, q, target, get().isPlaying);
          return;
        }
        audio.currentTime = t;
      },

      setVolume(v) {
        const vol = Math.min(1, Math.max(0, v));
        audio.volume = vol;
        if (vol > 0 && get().muted) audio.muted = false;
        set({ volume: vol, muted: vol === 0 ? false : get().muted });
      },

      toggleMute() {
        const m = !get().muted;
        audio.muted = m;
        set({ muted: m });
      },

      cycleRepeat() {
        const r = get().repeat;
        const next: Repeat = r === 'off' ? 'all' : r === 'all' ? 'one' : 'off';
        set({ repeat: next });
      },

      toggleShuffle() {
        const s = !get().shuffle;
        const { queue, index } = get();
        set({
          shuffle: s,
          shuffleOrder: s ? shuffled(queue.length, index) : [],
          shuffleCursor: 0
        });
      },

      setQuality(q) {
        set({ quality: q });
        const track = currentTrack();
        if (!track) return;

        const applySwitch = () => {
          if (currentTrack()?.id !== track.id) return;
          const resolved = resolveQualityForTrack(track);
          if (resolved === activeQuality) {
            if (resolved === 'lossless') set({ flacPending: false });
            return;
          }
          // When switching from raw lossless to `flac` while FLAC isn't cached
          // yet, trigger background warming first and only reload `<audio>`
          // immediately if the FLAC cache is already ready (avoiding a needless
          // glitch back onto raw lossless).
          if (resolved === 'flac' && activeQuality === 'lossless' && !knownCachedFlacIds.has(track.id)) {
            api.warmStream(track.id)
              .then((res) => {
                if (currentTrack()?.id !== track.id) return;
                if (resolveQualityForTrack(track) !== 'flac') return;
                if (res.status === 'cached') {
                  knownCachedFlacIds.add(track.id);
                  const pos = baseOffset + audio.currentTime;
                  const resume = get().isPlaying || !audio.paused;
                  reloadAtPosition(track, 'flac', pos, resume);
                } else if (res.status === 'warming') {
                  set({ flacPending: true });
                }
              })
              .catch(() => {});
            return;
          }
          const pos = baseOffset + audio.currentTime;
          const resume = get().isPlaying || !audio.paused;
          reloadAtPosition(track, resolved, pos, resume);
        };

        if (serverTranscoding === null && q !== 'lossless') {
          void ensureConfig().then(applySwitch);
        } else {
          applySwitch();
        }
      },

      addNext(tracks) {
        const { queue, index } = get();
        const newQueue = [...queue.slice(0, index + 1), ...tracks, ...queue.slice(index + 1)];
        set({ queue: newQueue });
      },

      enqueue(tracks) {
        const { queue, shuffle } = get();
        const newQueue = [...queue, ...tracks];
        set({ queue: newQueue, shuffleOrder: shuffle ? shuffled(newQueue.length, get().index) : [] });
        if (get().index === -1 && tracks.length > 0) {
          set({ index: 0 });
          loadAndPlay(newQueue[0]);
        }
      },

      removeAt(idx) {
        const { queue, index } = get();
        if (idx < 0 || idx >= queue.length) return;
        const newQueue = queue.filter((_, i) => i !== idx);
        let newIndex = index;
        if (idx === index) {
          if (newQueue.length === 0) {
            audio.pause();
            audio.removeAttribute('src');
            resetPlaybackState();
            set({ queue: [], index: -1, isBuffering: false });
            return;
          }
          newIndex = Math.min(index, newQueue.length - 1);
          set({ queue: newQueue, index: newIndex });
          loadAndPlay(newQueue[newIndex]);
          return;
        }
        if (idx < index) newIndex = index - 1;
        set({ queue: newQueue, index: newIndex });
      },

      clearQueue() {
        audio.pause();
        audio.removeAttribute('src');
        resetPlaybackState();
        set({ queue: [], index: -1, currentTime: 0, duration: 0, isPlaying: false, isBuffering: false });
      },

      _setTime(t) { set({ currentTime: t }); },
      _setDuration(d) { set({ duration: d }); },
      _setIsPlaying(p) { set({ isPlaying: p }); },
      _setBuffering(b) { set({ isBuffering: b }); },
      _setActiveQuality(q, flacPending = false) { set({ activeQuality: q, flacPending }); }
    }),
    {
      name: 'lumen-player',
      partialize: (s) => ({
        volume: s.volume,
        muted: s.muted,
        repeat: s.repeat,
        shuffle: s.shuffle,
        quality: s.quality
      })
    }
  )
);

// In ADTS transcode mode the element's duration is unreliable (Infinity/NaN while
// streaming, or just the remainder after a ?t= offset) — fall back to the
// library's known duration so the seek bar and lyrics keep working.
function resolveDuration(): number {
  return Number.isFinite(audio.duration) && baseOffset === 0
    ? audio.duration
    : (currentTrack()?.duration ?? 0);
}

// Watchdog needs to know when the element last showed signs of life.
let lastMediaActivity = 0;

audio.addEventListener('timeupdate', () => {
  lastMediaActivity = performance.now();
  usePlayer.getState()._setTime(baseOffset + audio.currentTime);
});
audio.addEventListener('progress', () => {
  lastMediaActivity = performance.now();
});
audio.addEventListener('loadedmetadata', () => {
  usePlayer.getState()._setDuration(resolveDuration());
});
audio.addEventListener('durationchange', () => {
  usePlayer.getState()._setDuration(resolveDuration());
});
audio.addEventListener('play', () => usePlayer.getState()._setIsPlaying(true));
audio.addEventListener('pause', () => {
  usePlayer.getState()._setIsPlaying(false);
  usePlayer.getState()._setBuffering(false);
});
audio.addEventListener('waiting', () => {
  usePlayer.getState()._setBuffering(true);
});
audio.addEventListener('playing', () => {
  // Playback actually resumed — the incident (if any) is over.
  resetRecovery();
  usePlayer.getState()._setBuffering(false);
});
audio.addEventListener('ended', () => usePlayer.getState().next(true));

// Surface load / decode errors to the console so "playback freezes" becomes
// debuggable instead of a silent stop. MEDIA_ERR_ codes:
//   1 ABORTED   2 NETWORK   3 DECODE   4 SRC_NOT_SUPPORTED
audio.addEventListener('error', () => {
  const err = audio.error;
  if (!err) return;
  const codes = ['', 'ABORTED', 'NETWORK', 'DECODE', 'SRC_NOT_SUPPORTED'];
  console.warn(`[lumen] audio error: code=${err.code} (${codes[err.code] ?? '?'}) src=${audio.src}`, err.message);
  // Network / decode failures mid-stream are usually transient on cellular.
  if (err.code === MediaError.MEDIA_ERR_NETWORK || err.code === MediaError.MEDIA_ERR_DECODE) {
    beginRecovery();
  }
});

// Starvation watchdog: Chrome fires 'stalled' spuriously, so never trust it
// alone. While the store says we're playing, poll for "element wants to play,
// has no runway, and showed no progress/timeupdate for 12s".
//
// Recovery never downgrades bit depth or sample rate and avoids restarting from
// byte 0:
// 1. In 'auto' mode on a raw uncompressed/bloated source (e.g. WAV), switch to
//    cached bit-exact FLAC at the exact current timestamp once ready.
// 2. On seekable streams with metadata already loaded, nudge `currentTime` in
//    place to trigger a fresh Range fetch at the current offset without tearing
//    down `<audio>`.
// 3. Only if still starved after the nudge, run backoff recovery at the saved
//    timestamp (resuming via Range seek on `loadedmetadata`).
const WATCHDOG_POLL_MS = 5000;
const STARVED_AFTER_MS = 12000;
let watchdogTimer: ReturnType<typeof setInterval> | null = null;

function startWatchdog() {
  if (watchdogTimer !== null) return;
  lastMediaActivity = performance.now();
  watchdogTimer = setInterval(() => {
    if (audio.paused) return;
    if (audio.readyState >= audio.HAVE_FUTURE_DATA) return;
    if (performance.now() - lastMediaActivity < STARVED_AFTER_MS) return;

    const track = currentTrack();
    if (
      track &&
      usePlayer.getState().quality === 'auto' &&
      activeQuality === 'lossless' &&
      serverTranscoding === true &&
      canBitExactFlac(track)
    ) {
      if (knownCachedFlacIds.has(track.id)) {
        const pos = baseOffset + audio.currentTime;
        reloadAtPosition(track, 'flac', pos, true);
        return;
      }
      // Probe/warm in background; if FLAC already finished caching, switch to
      // it immediately at the current timestamp. Otherwise fall through to the
      // non-destructive Range nudge so we don't tear down `<audio>` for nothing.
      const gen = loadGeneration;
      api.warmStream(track.id)
        .then((res) => {
          if (gen !== loadGeneration || currentTrack()?.id !== track.id) return;
          if (res.status === 'cached' && activeQuality === 'lossless' && usePlayer.getState().quality === 'auto') {
            knownCachedFlacIds.add(track.id);
            const pos = baseOffset + audio.currentTime;
            reloadAtPosition(track, 'flac', pos, true);
          }
        })
        .catch(() => {});
    }

    if (
      !nudgedCurrentStall &&
      isSeekableQuality(activeQuality) &&
      audio.readyState >= audio.HAVE_METADATA &&
      audio.currentTime > 0
    ) {
      nudgedCurrentStall = true;
      lastMediaActivity = performance.now();
      try {
        // Re-seeking to the current offset prompts a fresh Range request at
        // the current byte position without discarding the media element.
        audio.currentTime = audio.currentTime;
        audio.play().catch(() => {});
        return;
      } catch { /* fall through to beginRecovery */ }
    }

    beginRecovery();
  }, WATCHDOG_POLL_MS);
}
function stopWatchdog() {
  if (watchdogTimer === null) return;
  clearInterval(watchdogTimer);
  watchdogTimer = null;
}

usePlayer.subscribe((state, prev) => {
  if (state.isPlaying === prev.isPlaying) return;
  if (state.isPlaying) startWatchdog();
  else stopWatchdog();
});

audio.volume = usePlayer.getState().volume;
audio.muted = usePlayer.getState().muted;

if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('play', () => usePlayer.getState().toggle());
  navigator.mediaSession.setActionHandler('pause', () => usePlayer.getState().toggle());
  navigator.mediaSession.setActionHandler('previoustrack', () => usePlayer.getState().prev());
  navigator.mediaSession.setActionHandler('nexttrack', () => usePlayer.getState().next());
  try {
    navigator.mediaSession.setActionHandler('seekto', (details: any) => {
      if (typeof details?.seekTime === 'number') usePlayer.getState().seek(details.seekTime);
    });
    navigator.mediaSession.setActionHandler('seekbackward', (details: any) => {
      const offset = typeof details?.seekOffset === 'number' ? details.seekOffset : 10;
      usePlayer.getState().seek(Math.max(0, baseOffset + audio.currentTime - offset));
    });
    navigator.mediaSession.setActionHandler('seekforward', (details: any) => {
      const offset = typeof details?.seekOffset === 'number' ? details.seekOffset : 10;
      const dur = resolveDuration();
      const target = baseOffset + audio.currentTime + offset;
      usePlayer.getState().seek(dur > 0 ? Math.min(dur, target) : target);
    });
  } catch { /* older browsers without these handlers */ }
}

// Keep the lock-screen progress bar in sync. Throttle the call: spec says it's
// fine to call once per second; calling on every timeupdate is wasteful.
let lastPositionUpdate = 0;
audio.addEventListener('timeupdate', () => {
  if (!('mediaSession' in navigator) || typeof navigator.mediaSession.setPositionState !== 'function') return;
  const now = performance.now();
  if (now - lastPositionUpdate < 750) return;
  lastPositionUpdate = now;
  const dur = resolveDuration();
  const pos = baseOffset + audio.currentTime;
  // setPositionState throws on NaN/Infinity or position > duration.
  if (!Number.isFinite(dur) || dur <= 0 || !Number.isFinite(pos)) return;
  try {
    navigator.mediaSession.setPositionState({
      duration: dur,
      playbackRate: audio.playbackRate || 1,
      position: Math.min(Math.max(0, pos), dur)
    });
  } catch { /* */ }
});

// Next-track server warming (<45s remaining, all browsers) and Chromium HTTP
// 206 byte-range prefetch (<20s remaining).
const cachesPartialResponses = typeof (window as any).chrome !== 'undefined';
audio.addEventListener('timeupdate', () => {
  if (warmedThisTrack && (prefetchedThisTrack || !cachesPartialResponses)) return;
  const dur = resolveDuration();
  if (!Number.isFinite(dur) || dur <= 0) return;
  const remainingSec = dur - (baseOffset + audio.currentTime);
  if (remainingSec >= WARM_NEXT_WINDOW_SEC) return;

  const cur = currentTrack();
  const next = peekNextTrack();
  if (!next || next.id === cur?.id) return;

  const net = readNetworkSnapshot(isMobile);
  const nextQ = resolveQualityForTrack(next);
  const isBuffering = usePlayer.getState().isBuffering;
  const bufferedAheadSec = bufferedAheadSeconds();

  if (
    !warmedThisTrack &&
    shouldWarmNextFlac(net, {
      isBuffering,
      bufferedAheadSec,
      remainingSec,
      effectiveNextQuality: nextQ,
      canTranscodeFlac: canBitExactFlac(next)
    })
  ) {
    warmedThisTrack = true;
    api.warmStream(next.id)
      .then((res) => {
        if (res.status === 'cached') {
          knownCachedFlacIds.add(next.id);
        }
      })
      .catch(() => {});
  }

  if (prefetchedThisTrack || !cachesPartialResponses || remainingSec >= PREFETCH_NEXT_WINDOW_SEC) {
    return;
  }

  // If `warmStream` at t-45s was still warming, check once at t-20s whether the
  // server finished caching FLAC so Chromium can byte-prefetch the FLAC header.
  if (nextQ === 'flac' && !knownCachedFlacIds.has(next.id) && !checkedPrefetchFlacThisTrack) {
    checkedPrefetchFlacThisTrack = true;
    api.streamVariant(next.id, { quality: 'flac' })
      .then((info) => {
        if (!info.cached || prefetchedThisTrack) return;
        knownCachedFlacIds.add(next.id);
        const freshDecision = shouldPrefetchNext(readNetworkSnapshot(isMobile), {
          isBuffering: usePlayer.getState().isBuffering,
          bufferedAheadSec: bufferedAheadSeconds(),
          remainingSec: resolveDuration() - (baseOffset + audio.currentTime),
          effectiveNextQuality: 'flac',
          cachesPartialResponses,
          nextFlacCached: true
        });
        if (!freshDecision.allow) return;
        prefetchedThisTrack = true;
        fetch(streamUrl(next.id, { quality: 'flac', variant: 'flac' }), {
          headers: { Range: `bytes=0-${freshDecision.rangeBytes - 1}` },
          credentials: 'include'
        }).catch(() => {});
      })
      .catch(() => {});
    return;
  }

  const decision = shouldPrefetchNext(net, {
    isBuffering,
    bufferedAheadSec,
    remainingSec,
    effectiveNextQuality: nextQ,
    cachesPartialResponses,
    nextFlacCached: nextQ === 'flac' ? knownCachedFlacIds.has(next.id) : true
  });
  if (!decision.allow) return;

  prefetchedThisTrack = true;
  const url = nextQ === 'flac'
    ? streamUrl(next.id, { quality: 'flac', variant: 'flac' })
    : streamUrl(next.id);
  fetch(url, {
    headers: { Range: `bytes=0-${decision.rangeBytes - 1}` },
    credentials: 'include'
  }).catch(() => {});
});

export function currentTrack(): Track | null {
  const s = usePlayer.getState();
  return s.queue[s.index] ?? null;
}

export function effectiveQuality(track?: Track | null): EffectiveQuality {
  return resolveQualityForTrack(track);
}
