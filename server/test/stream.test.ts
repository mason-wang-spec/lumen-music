import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';

// Isolate DATA_DIR before importing any server module (config.ts reads env at load time).
const workDir = mkdtempSync(path.join(tmpdir(), 'lumen-stream-test-'));
const dataDir = path.join(workDir, 'data');
process.env.LUMEN_DATA_DIR = dataDir;

const {
  MAX_OPEN_RANGE_BYTES,
  needsFlac16Transcode,
  parseByteRange,
  pickFlac16SampleRate
} = await import('../src/lib/stream-utils.js');

describe('stream-utils', () => {
  describe('parseByteRange', () => {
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
  });

  describe('pickFlac16SampleRate', () => {
    it('preserves clean integer decimation ratios', () => {
      assert.equal(pickFlac16SampleRate(96_000), 48_000);
      assert.equal(pickFlac16SampleRate(192_000), 48_000);
      assert.equal(pickFlac16SampleRate(384_000), 48_000);
      assert.equal(pickFlac16SampleRate(88_200), 44_100);
      assert.equal(pickFlac16SampleRate(176_400), 44_100);
      assert.equal(pickFlac16SampleRate(2_822_400), 44_100); // DSD64
      assert.equal(pickFlac16SampleRate(48_000), 48_000);
      assert.equal(pickFlac16SampleRate(44_100), 44_100);
      assert.equal(pickFlac16SampleRate(null), 44_100);
    });
  });

  describe('needsFlac16Transcode', () => {
    it('always transcodes uncompressed and non-FLAC lossless formats', () => {
      assert.equal(needsFlac16Transcode({ ext: '.wav', bitDepth: 16, sampleRate: 44100 }), true);
      assert.equal(needsFlac16Transcode({ ext: '.aiff', bitDepth: 16, sampleRate: 44100 }), true);
      assert.equal(needsFlac16Transcode({ ext: '.alac', bitDepth: 16, sampleRate: 44100 }), true);
      assert.equal(needsFlac16Transcode({ ext: '.dsf', bitDepth: 1, sampleRate: 2822400 }), true);
    });

    it('transcodes Hi-Res FLAC (>16-bit or >48kHz)', () => {
      assert.equal(needsFlac16Transcode({ ext: '.flac', bitDepth: 24, sampleRate: 96000 }), true);
      assert.equal(needsFlac16Transcode({ ext: '.flac', bitDepth: 24, sampleRate: 44100 }), true);
      assert.equal(needsFlac16Transcode({ ext: '.flac', bitDepth: 16, sampleRate: 96000 }), true);
    });

    it('passes standard 16-bit <=48kHz FLAC straight through', () => {
      assert.equal(
        needsFlac16Transcode({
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

    it('transcodes standard FLAC with bloated embedded art (avg >1.2 Mbps)', () => {
      assert.equal(
        needsFlac16Transcode({
          ext: '.flac',
          bitDepth: 16,
          sampleRate: 44100,
          bitrate: 850_000,
          fileSize: 20 * 1024 * 1024,
          duration: 30
        }),
        true
      );
    });

    it('never transcodes lossy files', () => {
      assert.equal(needsFlac16Transcode({ ext: '.mp3', bitrate: 320_000 }), false);
      assert.equal(needsFlac16Transcode({ ext: '.m4a', bitrate: 256_000 }), false);
      assert.equal(needsFlac16Transcode({ ext: '.opus', bitrate: 160_000 }), false);
    });
  });
});

describe('stream route + flac16 cache integration', () => {
  const wavPath = path.join(workDir, 'hires-24-96.wav');
  const flacPath = path.join(workDir, 'cd-16-44.flac');
  let app: ReturnType<typeof Fastify>;
  let wavTrackId = 0;
  let flacTrackId = 0;
  let wavSize = 0;
  let flacSize = 0;

  before(async () => {
    // Generate a 5s 24-bit 96kHz stereo WAV (~2.88 MB, > default 2 MiB chunk cap)
    // and a 3s 16-bit 44.1kHz stereo FLAC using ffmpeg.
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=96000:duration=5',
      '-ac', '2', '-c:a', 'pcm_s24le', wavPath
    ]);
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=523:sample_rate=44100:duration=3',
      '-ac', '2', '-c:a', 'flac', '-sample_fmt', 's16', flacPath
    ]);
    wavSize = statSync(wavPath).size;
    flacSize = statSync(flacPath).size;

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
    flacTrackId = Number(insertTrack.run(
      flacPath, 'Standard FLAC', 3, 'FLAC', 200_000, 44_100, 16, flacSize, now, now
    ).lastInsertRowid);

    app = Fastify();
    await app.register(streamRoutes);
    await app.ready();
  });

  after(async () => {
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

  it('transcodes 24/96 WAV to cached seekable 16-bit FLAC on quality=flac16', async () => {
    const first = await app.inject({
      method: 'GET',
      url: `/api/stream/${wavTrackId}?quality=flac16`,
      headers: { range: 'bytes=0-' }
    });
    assert.equal(first.statusCode, 206);
    assert.equal(first.headers['content-type'], 'audio/flac');
    assert.equal(first.headers['accept-ranges'], 'bytes');
    assert.equal(first.headers['x-lumen-quality'], 'flac16');
    const cr = String(first.headers['content-range']);
    const totalMatch = cr.match(/\/(\d+)$/);
    assert.ok(totalMatch);
    const cachedFlacSize = Number(totalMatch[1]);
    assert.ok(cachedFlacSize < wavSize * 0.5, `expected flac16 (${cachedFlacSize}) << raw WAV (${wavSize})`);
    // Starts with FLAC magic bytes "fLaC"
    assert.equal(first.rawPayload.subarray(0, 4).toString('ascii'), 'fLaC');

    // Second request reuses cached file and supports ETag 304
    const etag = String(first.headers['etag']);
    const second = await app.inject({
      method: 'GET',
      url: `/api/stream/${wavTrackId}?quality=flac16`,
      headers: { 'if-none-match': etag }
    });
    assert.equal(second.statusCode, 304);
  });

  it('passes standard 16/44.1 FLAC straight through on quality=flac16 without transcoding', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/stream/${flacTrackId}?quality=flac16`,
      headers: { range: 'bytes=0-' }
    });
    assert.equal(res.statusCode, 206);
    assert.equal(res.headers['content-type'], 'audio/flac');
    assert.equal(res.headers['x-lumen-quality'], 'lossless');
    assert.equal(res.headers['content-range'], `bytes 0-${flacSize - 1}/${flacSize}`);
  });
});
