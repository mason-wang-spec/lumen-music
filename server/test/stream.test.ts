import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';

// Isolate DATA_DIR before importing any server module (config.ts reads env at load time).
const workDir = mkdtempSync(path.join(tmpdir(), 'lumen-stream-test-'));
const dataDir = path.join(workDir, 'data');
process.env.LUMEN_DATA_DIR = dataDir;

const {
  MAX_OPEN_RANGE_BYTES,
  StreamVariantPinStore,
  formatStreamEtag,
  isMidStreamRange,
  needsBitExactFlacTranscode,
  parseByteRange
} = await import('../src/lib/stream-utils.js');

const {
  BackgroundFlacCache,
  defaultFfmpegRunner
} = await import('../src/lib/stream-cache.js');

describe('stream-utils', () => {
  describe('parseByteRange & isMidStreamRange', () => {
    const FIFTY_MB = 50 * 1024 * 1024;
    const TWO_MB = 2 * 1024 * 1024;

    it('preserves explicit bounded ranges verbatim (e.g. Safari 0-1 probe)', () => {
      assert.deepEqual(parseByteRange('bytes=0-1', FIFTY_MB, TWO_MB), { kind: 'range', start: 0, end: 1 });
      assert.deepEqual(
        parseByteRange('bytes=0-1048575', FIFTY_MB, TWO_MB),
        { kind: 'range', start: 0, end: 1_048_575 }
      );
      assert.deepEqual(
        parseByteRange('bytes=4096-8191', FIFTY_MB, TWO_MB),
        { kind: 'range', start: 4096, end: 8191 }
      );
    });

    it('caps open-ended ranges to maxOpenRangeBytes', () => {
      assert.deepEqual(
        parseByteRange('bytes=0-', FIFTY_MB, TWO_MB),
        { kind: 'range', start: 0, end: TWO_MB - 1 }
      );
      assert.deepEqual(
        parseByteRange('bytes=10485760-', FIFTY_MB, TWO_MB),
        { kind: 'range', start: 10_485_760, end: 10_485_760 + TWO_MB - 1 }
      );
    });

    it('clamps end to fileSize - 1 near EOF', () => {
      const nearEnd = FIFTY_MB - 500_000;
      assert.deepEqual(
        parseByteRange(`bytes=${nearEnd}-`, FIFTY_MB, TWO_MB),
        { kind: 'range', start: nearEnd, end: FIFTY_MB - 1 }
      );
      assert.deepEqual(
        parseByteRange('bytes=0-999999999', 1000, TWO_MB),
        { kind: 'range', start: 0, end: 999 }
      );
    });

    it('returns unsatisfiable or none for invalid / missing ranges', () => {
      assert.deepEqual(parseByteRange('bytes=5000-4000', FIFTY_MB, TWO_MB), { kind: 'unsatisfiable' });
      assert.deepEqual(parseByteRange(`bytes=${FIFTY_MB}-`, FIFTY_MB, TWO_MB), { kind: 'unsatisfiable' });
      assert.deepEqual(parseByteRange('bytes=0-1', 0, TWO_MB), { kind: 'unsatisfiable' });
      assert.deepEqual(parseByteRange('bytes=abc-def', FIFTY_MB, TWO_MB), { kind: 'none' });
      assert.deepEqual(parseByteRange(undefined, FIFTY_MB, TWO_MB), { kind: 'none' });
    });

    it('detects mid-stream ranges (start > 0)', () => {
      assert.equal(isMidStreamRange(undefined), false);
      assert.equal(isMidStreamRange('bytes=0-1'), false);
      assert.equal(isMidStreamRange('bytes=0-'), false);
      assert.equal(isMidStreamRange('bytes=2-1024'), true);
      assert.equal(isMidStreamRange('bytes=2097152-'), true);
    });
  });

  describe('needsBitExactFlacTranscode', () => {
    it('transcodes bit-exact PCM lossless formats up to 24-bit', () => {
      assert.equal(needsBitExactFlacTranscode({ ext: '.wav', bitDepth: 16, sampleRate: 44100 }), true);
      assert.equal(needsBitExactFlacTranscode({ ext: '.wav', bitDepth: 24, sampleRate: 96000 }), true);
      assert.equal(needsBitExactFlacTranscode({ ext: '.aiff', bitDepth: 24, sampleRate: 192000 }), true);
      assert.equal(needsBitExactFlacTranscode({ ext: '.alac', bitDepth: 24, sampleRate: 96000 }), true);
      assert.equal(needsBitExactFlacTranscode({ ext: '.ape', bitDepth: 16, sampleRate: 44100 }), true);
      assert.equal(needsBitExactFlacTranscode({ ext: '.wv', bitDepth: 24, sampleRate: 88200 }), true);
    });

    it('never transcodes DSD or >24-bit PCM (not bit-exact in standard FLAC)', () => {
      assert.equal(needsBitExactFlacTranscode({ ext: '.dsf', bitDepth: 1, sampleRate: 2822400 }), false);
      assert.equal(needsBitExactFlacTranscode({ ext: '.dff', bitDepth: 1, sampleRate: 5644800 }), false);
      assert.equal(needsBitExactFlacTranscode({ ext: '.wav', bitDepth: 32, sampleRate: 96000 }), false);
      assert.equal(needsBitExactFlacTranscode({ ext: '.wv', bitDepth: 32, sampleRate: 48000 }), false);
    });

    it('passes normal 16-bit and 24-bit FLAC straight through untouched', () => {
      assert.equal(
        needsBitExactFlacTranscode({
          ext: '.flac',
          bitDepth: 24,
          sampleRate: 96000,
          bitrate: 3_000_000,
          fileSize: 90 * 1024 * 1024,
          duration: 240
        }),
        false
      );
      assert.equal(
        needsBitExactFlacTranscode({
          ext: '.flac',
          bitDepth: 16,
          sampleRate: 44100,
          bitrate: 850_000,
          fileSize: 25 * 1024 * 1024,
          duration: 240
        }),
        false
      );
    });

    it('re-packs FLAC carrying substantial non-audio bloat (multi-MB embedded cover art)', () => {
      assert.equal(
        needsBitExactFlacTranscode({
          ext: '.flac',
          bitDepth: 24,
          sampleRate: 96000,
          bitrate: 850_000,
          fileSize: 20 * 1024 * 1024,
          duration: 30
        }),
        true
      );
    });

    it('never transcodes lossy files', () => {
      assert.equal(needsBitExactFlacTranscode({ ext: '.mp3', bitrate: 320_000 }), false);
      assert.equal(needsBitExactFlacTranscode({ ext: '.m4a', bitrate: 256_000 }), false);
      assert.equal(needsBitExactFlacTranscode({ ext: '.opus', bitrate: 160_000 }), false);
    });
  });

  describe('StreamVariantPinStore', () => {
    const mtime = 1_700_000_000_000;
    const rawEtag = formatStreamEtag('lossless', 328_000_000, mtime);
    const flacEtag = formatStreamEtag('flac', 197_000_000, mtime);

    it('pins per-playback sid to raw lossless across Safari 0-1 probe and mid-track ranges even after FLAC finishes', () => {
      const store = new StreamVariantPinStore();

      const probe = store.resolve({
        trackId: 42,
        srcMtimeMs: mtime,
        rawEtag,
        flacAvailable: false,
        sid: 'play-cold',
        rangeHeader: 'bytes=0-1'
      });
      assert.equal(probe.variant, 'lossless');
      assert.equal(probe.reason, 'sid-new');

      // Background FLAC finishes before the browser requests chunk 2!
      const chunk2 = store.resolve({
        trackId: 42,
        srcMtimeMs: mtime,
        rawEtag,
        flacAvailable: true,
        flacEtag,
        sid: 'play-cold',
        rangeHeader: 'bytes=2097152-'
      });
      assert.equal(chunk2.variant, 'lossless');
      assert.equal(chunk2.reason, 'sid-pinned');

      // Even a rewind to byte 0 within the SAME playback session stays consistent.
      const rewindSameSession = store.resolve({
        trackId: 42,
        srcMtimeMs: mtime,
        rawEtag,
        flacAvailable: true,
        flacEtag,
        sid: 'play-cold',
        rangeHeader: 'bytes=0-'
      });
      assert.equal(rewindSameSession.variant, 'lossless');

      // A fresh playback (`play-warm`) immediately gets the cached FLAC!
      const freshPlay = store.resolve({
        trackId: 42,
        srcMtimeMs: mtime,
        rawEtag,
        flacAvailable: true,
        flacEtag,
        sid: 'play-warm',
        rangeHeader: 'bytes=0-1'
      });
      assert.equal(freshPlay.variant, 'flac');
      assert.equal(freshPlay.reason, 'sid-new');
    });

    it('honors If-Range ETag pinning and RFC 9110 §14.5 mismatch fallback', () => {
      const store = new StreamVariantPinStore();

      const pinnedRaw = store.resolve({
        trackId: 7,
        srcMtimeMs: mtime,
        rawEtag,
        flacAvailable: true,
        flacEtag,
        rangeHeader: 'bytes=2097152-',
        ifRangeHeader: rawEtag
      });
      assert.equal(pinnedRaw.variant, 'lossless');
      assert.equal(pinnedRaw.ignoreRange, false);
      assert.equal(pinnedRaw.reason, 'if-range-raw');

      const pinnedFlac = store.resolve({
        trackId: 7,
        srcMtimeMs: mtime,
        rawEtag,
        flacAvailable: true,
        flacEtag,
        rangeHeader: 'bytes=2097152-',
        ifRangeHeader: flacEtag
      });
      assert.equal(pinnedFlac.variant, 'flac');
      assert.equal(pinnedFlac.ignoreRange, false);
      assert.equal(pinnedFlac.reason, 'if-range-flac');

      const stale = store.resolve({
        trackId: 7,
        srcMtimeMs: mtime,
        rawEtag,
        flacAvailable: true,
        flacEtag,
        rangeHeader: 'bytes=2097152-',
        ifRangeHeader: '"stale-etag"'
      });
      assert.equal(stale.variant, 'flac');
      assert.equal(stale.ignoreRange, true);
      assert.equal(stale.reason, 'if-range-mismatch');
    });

    it('pins bare-URL mid-stream continuations per client and invalidates on mtime change', () => {
      const store = new StreamVariantPinStore();
      const clientKey = 'c:session-abc';

      const start = store.resolve({
        trackId: 99,
        srcMtimeMs: mtime,
        rawEtag,
        flacAvailable: false,
        clientKey,
        rangeHeader: 'bytes=0-'
      });
      assert.equal(start.variant, 'lossless');

      // FLAC becomes available mid-song; start > 0 stays pinned to lossless.
      const mid = store.resolve({
        trackId: 99,
        srcMtimeMs: mtime,
        rawEtag,
        flacAvailable: true,
        flacEtag,
        clientKey,
        rangeHeader: 'bytes=2097152-'
      });
      assert.equal(mid.variant, 'lossless');
      assert.equal(mid.reason, 'implicit-continuation');

      // Fresh start=0 request upgrades to cached FLAC.
      const replay = store.resolve({
        trackId: 99,
        srcMtimeMs: mtime,
        rawEtag,
        flacAvailable: true,
        flacEtag,
        clientKey,
        rangeHeader: 'bytes=0-'
      });
      assert.equal(replay.variant, 'flac');
      assert.equal(replay.reason, 'implicit-fresh');

      // Underlying file mtime change invalidates old sid pins.
      store.resolve({
        trackId: 99,
        srcMtimeMs: mtime,
        rawEtag,
        flacAvailable: false,
        sid: 's-old',
        rangeHeader: 'bytes=0-1'
      });
      const afterReplace = store.resolve({
        trackId: 99,
        srcMtimeMs: mtime + 5000,
        rawEtag: formatStreamEtag('lossless', 328_000_000, mtime + 5000),
        flacAvailable: true,
        flacEtag: formatStreamEtag('flac', 197_000_000, mtime + 5000),
        sid: 's-old',
        rangeHeader: 'bytes=0-1'
      });
      assert.equal(afterReplace.variant, 'flac');
      assert.equal(afterReplace.reason, 'sid-new');
    });
  });
});

describe('BackgroundFlacCache concurrency, deduplication, and failure handling', () => {
  it('deduplicates concurrent requests for the same track/mtime and enforces maxConcurrent=1 with -threads 1', async () => {
    const unitCacheDir = path.join(workDir, 'unit-cache-1');
    const srcA = path.join(workDir, 'unit-a.wav');
    const srcB = path.join(workDir, 'unit-b.wav');
    const srcC = path.join(workDir, 'unit-c.wav');
    writeFileSync(srcA, Buffer.alloc(1024, 1));
    writeFileSync(srcB, Buffer.alloc(1024, 2));
    writeFileSync(srcC, Buffer.alloc(1024, 3));
    const statsA = statSync(srcA);
    const statsB = statSync(srcB);
    const statsC = statSync(srcC);

    let active = 0;
    let maxObservedActive = 0;
    let runnerCalls = 0;
    const seenArgs: string[][] = [];
    const gates: Array<() => void> = [];

    const cache = new BackgroundFlacCache({
      cacheDir: unitCacheDir,
      maxConcurrent: 1,
      maxQueue: 1,
      runner: async (args) => {
        runnerCalls++;
        seenArgs.push(args);
        active++;
        maxObservedActive = Math.max(maxObservedActive, active);
        await new Promise<void>((resolve) => {
          const keepAlive = setInterval(() => {}, 1000);
          gates.push(() => {
            clearInterval(keepAlive);
            resolve();
          });
        });
        active--;
        const outPath = args[args.length - 1];
        await writeFile(outPath, Buffer.from('fLaC-mock-data'));
        return true;
      }
    });

    // Duplicate concurrent schedule calls for track 1 share the exact same promise/job.
    const p1a = cache.schedule(1, srcA, statsA);
    const p1b = cache.schedule(1, srcA, statsA);
    assert.equal(p1a, p1b);

    // Wait a tick so job 1 acquires the single worker slot.
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(cache.stats().running, 1);

    // Queue capacity is 1: scheduling track 2 then track 3 evicts queued track 2
    // so rapid skipping prioritizes track 3 while track 1 finishes cleanly.
    const p2 = cache.schedule(2, srcB, statsB);
    const p3 = cache.schedule(3, srcC, statsC);

    assert.equal(await p2, null, 'oldest queued job should be evicted when maxQueue=1 overflows');

    // Release job 1, then wait for job 3 to start and release job 3.
    assert.equal(gates.length, 1);
    gates.shift()!();
    const res1 = await p1a;
    assert.ok(res1 && res1.endsWith('.flac'));
    assert.equal(await p1b, res1);

    await new Promise((r) => setTimeout(r, 15));
    assert.equal(gates.length, 1);
    gates.shift()!();
    const res3 = await p3;
    assert.ok(res3 && res3.endsWith('.flac'));

    await cache.waitForIdle();
    assert.equal(maxObservedActive, 1, 'must never exceed maxConcurrent=1');
    assert.equal(runnerCalls, 2, 'deduplicated job 1 + surviving job 3 = 2 runner invocations');

    // Verify `-threads 1` was passed to protect the 2 vCPU host.
    const firstArgs = seenArgs[0];
    const threadIdx = firstArgs.indexOf('-threads');
    assert.ok(threadIdx >= 0 && firstArgs[threadIdx + 1] === '1', 'ffmpeg must be invoked with -threads 1');
  });

  it('cleans up temporary files and resolves null gracefully when source is missing or runner fails', async () => {
    const failCacheDir = path.join(workDir, 'unit-cache-fail');
    const src = path.join(workDir, 'unit-fail.wav');
    writeFileSync(src, Buffer.alloc(512, 7));
    const stats = statSync(src);

    const cache = new BackgroundFlacCache({
      cacheDir: failCacheDir,
      runner: async (args) => {
        const tmpOut = args[args.length - 1];
        await writeFile(tmpOut, Buffer.from('partial-corrupt-output'));
        return false; // simulate ffmpeg failure
      }
    });

    const failed = await cache.schedule(10, src, stats);
    assert.equal(failed, null);

    const missing = await cache.schedule(11, path.join(workDir, 'does-not-exist.wav'), stats);
    assert.equal(missing, null);

    const leftovers = readdirSync(failCacheDir);
    assert.deepEqual(leftovers, [], 'failed transcodes must not leave .tmp files behind');
  });
});

describe('stream route + non-blocking bit-exact flac cache integration', () => {
  const wavPath = path.join(workDir, 'hires-24-96.wav');
  const wavWarmPath = path.join(workDir, 'hires-24-96-next.wav');
  const flacPath = path.join(workDir, 'hires-24-96.flac');
  const routeCacheDir = path.join(workDir, 'route-flac-cache');

  let app: ReturnType<typeof Fastify>;
  let wavTrackId = 0;
  let wavWarmTrackId = 0;
  let flacTrackId = 0;
  let wavBytes: Buffer;
  let wavSize = 0;
  let flacSize = 0;
  let wavPcmMd5 = '';

  // Optional gate to hold background ffmpeg before completion so tests can
  // deterministically verify non-blocking cold responses and mid-song pinning.
  let holdTranscodeGate: Promise<void> | null = null;
  let notifyTranscodeStarted: (() => void) | null = null;

  before(async () => {
    // Generate two 5s 24-bit 96kHz stereo WAVs (~2.88 MB each, > default 2 MiB chunk cap)
    // and a 3s 24-bit 96kHz stereo FLAC using real ffmpeg.
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=96000:duration=5',
      '-ac', '2', '-c:a', 'pcm_s24le', wavPath
    ]);
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=96000:duration=5',
      '-ac', '2', '-c:a', 'pcm_s24le', wavWarmPath
    ]);
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=523:sample_rate=96000:duration=3',
      '-ac', '2', '-c:a', 'flac', '-sample_fmt', 's32', '-bits_per_raw_sample', '24', flacPath
    ]);

    wavBytes = readFileSync(wavPath);
    wavSize = wavBytes.length;
    flacSize = statSync(flacPath).size;
    wavPcmMd5 = execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error',
      '-i', wavPath, '-f', 'md5', '-c:a', 'pcm_s24le', '-'
    ], { encoding: 'utf8' }).trim();

    const { db } = await import('../src/db.js');
    const { streamRoutes } = await import('../src/routes/stream.js');

    const insertTrack = db.prepare(`
      INSERT INTO tracks (
        path, title, artist_name, album_name, album_artist,
        duration, codec, lossless, bitrate, sample_rate, bit_depth,
        file_size, mtime, scanned_at
      ) VALUES (?, ?, 'Test Artist', 'Test Album', 'Test Artist', ?, ?, 1, ?, ?, ?, ?, ?, ?)
    `);

    const now = Date.now();
    wavTrackId = Number(insertTrack.run(
      wavPath, 'Hi-Res WAV', 5, 'PCM', 4_608_000, 96_000, 24, wavSize, now, now
    ).lastInsertRowid);
    wavWarmTrackId = Number(insertTrack.run(
      wavWarmPath, 'Next Hi-Res WAV', 5, 'PCM', 4_608_000, 96_000, 24, statSync(wavWarmPath).size, now, now
    ).lastInsertRowid);
    flacTrackId = Number(insertTrack.run(
      flacPath, 'Hi-Res FLAC', 3, 'FLAC', 1_800_000, 96_000, 24, flacSize, now, now
    ).lastInsertRowid);

    const gatedRunner = async (args: string[], timeoutMs: number) => {
      notifyTranscodeStarted?.();
      if (holdTranscodeGate) {
        await holdTranscodeGate;
      }
      return defaultFfmpegRunner(args, timeoutMs);
    };

    app = Fastify();
    await app.register(streamRoutes, {
      flacCache: {
        cacheDir: routeCacheDir,
        runner: (args, timeoutMs) => gatedRunner(args, timeoutMs)
      }
    });
    await app.ready();
  });

  after(async () => {
    const { waitForFlacCacheIdle } = await import('../src/lib/stream-cache.js');
    await waitForFlacCacheIdle();
    await app?.close();
    rmSync(workDir, { recursive: true, force: true });
  });

  it('caps open-ended Range: bytes=0- to MAX_OPEN_RANGE_BYTES', async () => {
    assert.ok(wavSize > MAX_OPEN_RANGE_BYTES, 'fixture WAV must exceed MAX_OPEN_RANGE_BYTES');
    const res = await app.inject({
      method: 'GET',
      url: `/api/stream/${wavTrackId}`,
      headers: { range: 'bytes=0-' }
    });
    assert.equal(res.statusCode, 206);
    assert.equal(res.headers['accept-ranges'], 'bytes');
    assert.equal(res.headers['x-lumen-quality'], 'lossless');
    assert.equal(Number(res.headers['content-length']), MAX_OPEN_RANGE_BYTES);
    assert.equal(
      res.headers['content-range'],
      `bytes 0-${MAX_OPEN_RANGE_BYTES - 1}/${wavSize}`
    );
  });

  it('honors explicit bounded ranges (Safari 0-1 probe) and rejects invalid ranges with 416', async () => {
    const probe = await app.inject({
      method: 'GET',
      url: `/api/stream/${wavTrackId}`,
      headers: { range: 'bytes=0-1' }
    });
    assert.equal(probe.statusCode, 206);
    assert.equal(probe.rawPayload.length, 2);
    assert.equal(probe.headers['content-range'], `bytes 0-1/${wavSize}`);

    const bad = await app.inject({
      method: 'GET',
      url: `/api/stream/${wavTrackId}`,
      headers: { range: 'bytes=999999999-' }
    });
    assert.equal(bad.statusCode, 416);
    assert.equal(bad.headers['content-range'], `bytes */${wavSize}`);
  });

  it('serves cold quality=flac immediately from original WAV without waiting for ffmpeg, pins mid-track Range chunks after FLAC finishes, and serves bit-exact FLAC on fresh playback', async () => {
    const { waitForFlacCacheIdle } = await import('../src/lib/stream-cache.js');

    let releaseGate!: () => void;
    holdTranscodeGate = new Promise<void>((resolve) => {
      const keepAlive = setInterval(() => {}, 1000);
      releaseGate = () => {
        clearInterval(keepAlive);
        resolve();
      };
    });
    const transcodeStarted = new Promise<void>((resolve) => {
      notifyTranscodeStarted = resolve;
    });

    // 1. Client variant check + Safari 2-byte probe on cold cache miss:
    //    MUST respond immediately while `holdTranscodeGate` is still locked!
    const coldVariant = await app.inject({
      method: 'GET',
      url: `/api/stream/${wavTrackId}/variant?quality=flac&sid=play-1`
    });
    assert.equal(coldVariant.statusCode, 200);
    assert.deepEqual(coldVariant.json(), {
      quality: 'lossless',
      eligible: true,
      cached: false
    });

    const safariProbe = await app.inject({
      method: 'GET',
      url: `/api/stream/${wavTrackId}?quality=flac&sid=play-1`,
      headers: { range: 'bytes=0-1' }
    });
    assert.equal(safariProbe.statusCode, 206);
    assert.equal(safariProbe.headers['content-type'], 'audio/wav');
    assert.equal(safariProbe.headers['x-lumen-quality'], 'lossless');
    assert.equal(safariProbe.headers['cache-control'], 'private, no-cache');
    assert.equal(safariProbe.headers['content-range'], `bytes 0-1/${wavSize}`);
    assert.equal(safariProbe.rawPayload.toString('ascii'), 'RI');

    // Also start an implicit (no `sid`, no `If-Range`) client session before FLAC finishes.
    const implicitChunk1 = await app.inject({
      method: 'GET',
      url: `/api/stream/${wavTrackId}?quality=flac`,
      headers: {
        range: 'bytes=0-',
        'user-agent': 'ImplicitBrowser/1.0'
      }
    });
    assert.equal(implicitChunk1.statusCode, 206);
    assert.equal(implicitChunk1.headers['x-lumen-quality'], 'lossless');
    const rawEtag = String(implicitChunk1.headers['etag']);

    // First 2 MiB chunk of `sid=play-1` also returns immediately while ffmpeg is still held!
    const coldChunk1 = await app.inject({
      method: 'GET',
      url: `/api/stream/${wavTrackId}?quality=flac&sid=play-1`,
      headers: { range: 'bytes=0-' }
    });
    assert.equal(coldChunk1.statusCode, 206);
    assert.equal(coldChunk1.headers['content-type'], 'audio/wav');
    assert.equal(coldChunk1.headers['x-lumen-quality'], 'lossless');
    assert.equal(coldChunk1.rawPayload.length, MAX_OPEN_RANGE_BYTES);
    assert.equal(coldChunk1.rawPayload.subarray(0, 4).toString('ascii'), 'RIFF');

    await transcodeStarted;

    // 2. Now let background ffmpeg complete the bit-exact 24/96 FLAC cache!
    holdTranscodeGate = null;
    notifyTranscodeStarted = null;
    releaseGate();
    await waitForFlacCacheIdle();

    // 3. CRITICAL: Mid-playback Range requests for `sid=play-1` MUST stay pinned
    //    to the original WAV so bytes 2097152..end match the WAV header from chunk 1!
    const coldChunk2 = await app.inject({
      method: 'GET',
      url: `/api/stream/${wavTrackId}?quality=flac&sid=play-1`,
      headers: { range: `bytes=${MAX_OPEN_RANGE_BYTES}-` }
    });
    assert.equal(coldChunk2.statusCode, 206);
    assert.equal(coldChunk2.headers['content-type'], 'audio/wav');
    assert.equal(coldChunk2.headers['x-lumen-quality'], 'lossless');
    assert.equal(
      coldChunk2.headers['content-range'],
      `bytes ${MAX_OPEN_RANGE_BYTES}-${wavSize - 1}/${wavSize}`
    );

    const reassembledWav = Buffer.concat([coldChunk1.rawPayload, coldChunk2.rawPayload]);
    assert.equal(reassembledWav.length, wavSize);
    assert.equal(Buffer.compare(reassembledWav, wavBytes), 0, 'reassembled mid-stream chunks must match original WAV byte-for-byte');

    // Verify `If-Range: <rawEtag>` without `sid` also stays pinned to WAV:
    const ifRangeCont = await app.inject({
      method: 'GET',
      url: `/api/stream/${wavTrackId}?quality=flac`,
      headers: {
        range: `bytes=${MAX_OPEN_RANGE_BYTES}-`,
        'if-range': rawEtag,
        'user-agent': 'OtherBrowser/1.0'
      }
    });
    assert.equal(ifRangeCont.statusCode, 206);
    assert.equal(ifRangeCont.headers['content-type'], 'audio/wav');
    assert.equal(ifRangeCont.headers['x-lumen-quality'], 'lossless');
    assert.equal(Buffer.compare(ifRangeCont.rawPayload, coldChunk2.rawPayload), 0);

    // Verify implicit client continuation (no `sid`, no `If-Range`) also stays pinned to WAV:
    const implicitChunk2 = await app.inject({
      method: 'GET',
      url: `/api/stream/${wavTrackId}?quality=flac`,
      headers: {
        range: `bytes=${MAX_OPEN_RANGE_BYTES}-`,
        'user-agent': 'ImplicitBrowser/1.0'
      }
    });
    assert.equal(implicitChunk2.statusCode, 206);
    assert.equal(implicitChunk2.headers['content-type'], 'audio/wav');
    assert.equal(implicitChunk2.headers['x-lumen-quality'], 'lossless');
    assert.equal(Buffer.compare(implicitChunk2.rawPayload, coldChunk2.rawPayload), 0);

    // 4. Subsequent FRESH playback (`sid=play-2`) immediately serves the cached bit-exact 24/96 FLAC!
    const warmVariant = await app.inject({
      method: 'GET',
      url: `/api/stream/${wavTrackId}/variant?quality=flac&sid=play-2`
    });
    assert.equal(warmVariant.statusCode, 200);
    assert.deepEqual(warmVariant.json(), {
      quality: 'flac',
      eligible: true,
      cached: true
    });

    const warmFirst = await app.inject({
      method: 'GET',
      url: `/api/stream/${wavTrackId}?quality=flac&sid=play-2`,
      headers: { range: 'bytes=0-' }
    });
    assert.equal(warmFirst.statusCode, 206);
    assert.equal(warmFirst.headers['content-type'], 'audio/flac');
    assert.equal(warmFirst.headers['accept-ranges'], 'bytes');
    assert.equal(warmFirst.headers['x-lumen-quality'], 'flac');
    assert.equal(warmFirst.headers['cache-control'], 'private, max-age=3600');
    const cr = String(warmFirst.headers['content-range']);
    const totalMatch = cr.match(/\/(\d+)$/);
    assert.ok(totalMatch);
    const cachedFlacSize = Number(totalMatch[1]);
    assert.ok(cachedFlacSize < wavSize, `expected flac (${cachedFlacSize}) < raw WAV (${wavSize})`);
    assert.equal(warmFirst.rawPayload.subarray(0, 4).toString('ascii'), 'fLaC');

    // Fetch full cached FLAC and verify exact 24-bit/96kHz format + PCM MD5 bit-exactness
    const fullFlac = await app.inject({
      method: 'GET',
      url: `/api/stream/${wavTrackId}?quality=flac&variant=flac`
    });
    assert.equal(fullFlac.statusCode, 200);
    assert.equal(fullFlac.headers['x-lumen-quality'], 'flac');
    const outFlac = path.join(workDir, 'served.flac');
    writeFileSync(outFlac, fullFlac.rawPayload);

    const probeOut = execFileSync('ffprobe', [
      '-v', 'error', '-select_streams', 'a:0',
      '-show_entries', 'stream=codec_name,sample_rate,bits_per_raw_sample,channels',
      '-of', 'csv=p=0', outFlac
    ], { encoding: 'utf8' }).trim();
    assert.equal(probeOut, 'flac,96000,2,24');

    const servedMd5 = execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error',
      '-i', outFlac, '-f', 'md5', '-c:a', 'pcm_s24le', '-'
    ], { encoding: 'utf8' }).trim();
    assert.equal(servedMd5, wavPcmMd5, 'decoded PCM must be 100% bit-exact with source WAV');

    // ETag stays stable across cache hits and supports 304 Not Modified
    const flacEtag = String(warmFirst.headers['etag']);
    const notMod = await app.inject({
      method: 'GET',
      url: `/api/stream/${wavTrackId}?quality=flac&variant=flac`,
      headers: { 'if-none-match': flacEtag }
    });
    assert.equal(notMod.statusCode, 304);
  });

  it('warms next-track FLAC cache in background via POST /api/stream/:id/warm without transferring audio bytes', async () => {
    const { waitForFlacCacheIdle } = await import('../src/lib/stream-cache.js');

    const warmKick = await app.inject({
      method: 'POST',
      url: `/api/stream/${wavWarmTrackId}/warm`
    });
    assert.equal(warmKick.statusCode, 200);
    assert.deepEqual(warmKick.json(), {
      ok: true,
      eligible: true,
      status: 'warming',
      quality: 'lossless'
    });

    await waitForFlacCacheIdle();

    const warmReady = await app.inject({
      method: 'POST',
      url: `/api/stream/${wavWarmTrackId}/warm`
    });
    assert.equal(warmReady.statusCode, 200);
    assert.deepEqual(warmReady.json(), {
      ok: true,
      eligible: true,
      status: 'cached',
      quality: 'flac'
    });

    // First actual playback of the warmed track now serves FLAC immediately on chunk 1!
    const playWarmed = await app.inject({
      method: 'GET',
      url: `/api/stream/${wavWarmTrackId}?quality=flac&sid=next-track-play`,
      headers: { range: 'bytes=0-1' }
    });
    assert.equal(playWarmed.statusCode, 206);
    assert.equal(playWarmed.headers['content-type'], 'audio/flac');
    assert.equal(playWarmed.headers['x-lumen-quality'], 'flac');
    assert.equal(playWarmed.rawPayload.toString('ascii'), 'fL');

    // Non-eligible native FLAC reports passthrough without spawning ffmpeg
    const passthroughWarm = await app.inject({
      method: 'POST',
      url: `/api/stream/${flacTrackId}/warm`
    });
    assert.equal(passthroughWarm.statusCode, 200);
    assert.deepEqual(passthroughWarm.json(), {
      ok: true,
      eligible: false,
      status: 'passthrough',
      quality: 'lossless'
    });
  });

  it('passes 24/96 FLAC straight through on quality=flac and never downconverts on legacy quality=flac16', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/stream/${flacTrackId}?quality=flac`,
      headers: { range: 'bytes=0-' }
    });
    assert.equal(res.statusCode, 206);
    assert.equal(res.headers['content-type'], 'audio/flac');
    assert.equal(res.headers['x-lumen-quality'], 'lossless');
    assert.equal(res.headers['content-range'], `bytes 0-${flacSize - 1}/${flacSize}`);

    const legacy = await app.inject({
      method: 'GET',
      url: `/api/stream/${wavTrackId}?quality=flac16`,
      headers: { range: 'bytes=0-' }
    });
    assert.equal(legacy.statusCode, 206);
    assert.equal(legacy.headers['x-lumen-quality'], 'lossless');
    assert.equal(legacy.headers['content-type'], 'audio/wav');
  });
});
