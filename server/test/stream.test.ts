import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';

// Isolate DATA_DIR before importing any server module (config.ts reads env at load time).
const workDir = mkdtempSync(path.join(tmpdir(), 'lumen-stream-test-'));
const dataDir = path.join(workDir, 'data');
process.env.LUMEN_DATA_DIR = dataDir;

const {
  MAX_OPEN_RANGE_BYTES,
  needsBitExactFlacTranscode,
  parseByteRange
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
});

describe('stream route + bit-exact flac cache integration', () => {
  const wavPath = path.join(workDir, 'hires-24-96.wav');
  const flacPath = path.join(workDir, 'hires-24-96.flac');
  let app: ReturnType<typeof Fastify>;
  let wavTrackId = 0;
  let flacTrackId = 0;
  let wavSize = 0;
  let flacSize = 0;
  let wavPcmMd5 = '';

  before(async () => {
    // Generate a 5s 24-bit 96kHz stereo WAV (~2.88 MB, > default 2 MiB chunk cap)
    // and a 3s 24-bit 96kHz stereo FLAC using ffmpeg.
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=96000:duration=5',
      '-ac', '2', '-c:a', 'pcm_s24le', wavPath
    ]);
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=523:sample_rate=96000:duration=3',
      '-ac', '2', '-c:a', 'flac', '-sample_fmt', 's32', '-bits_per_raw_sample', '24', flacPath
    ]);
    wavSize = statSync(wavPath).size;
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
    flacTrackId = Number(insertTrack.run(
      flacPath, 'Hi-Res FLAC', 3, 'FLAC', 1_800_000, 96_000, 24, flacSize, now, now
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

  it('transcodes 24/96 WAV to bit-exact cached 24/96 FLAC on quality=flac', async () => {
    const first = await app.inject({
      method: 'GET',
      url: `/api/stream/${wavTrackId}?quality=flac`,
      headers: { range: 'bytes=0-' }
    });
    assert.equal(first.statusCode, 206);
    assert.equal(first.headers['content-type'], 'audio/flac');
    assert.equal(first.headers['accept-ranges'], 'bytes');
    assert.equal(first.headers['x-lumen-quality'], 'flac');
    const cr = String(first.headers['content-range']);
    const totalMatch = cr.match(/\/(\d+)$/);
    assert.ok(totalMatch);
    const cachedFlacSize = Number(totalMatch[1]);
    assert.ok(cachedFlacSize < wavSize, `expected flac (${cachedFlacSize}) < raw WAV (${wavSize})`);
    assert.equal(first.rawPayload.subarray(0, 4).toString('ascii'), 'fLaC');

    // Fetch full cached FLAC (no Range) and verify bit-depth, sample rate, and decoded PCM MD5
    const full = await app.inject({
      method: 'GET',
      url: `/api/stream/${wavTrackId}?quality=flac`
    });
    assert.equal(full.statusCode, 200);
    const outFlac = path.join(workDir, 'served.flac');
    writeFileSync(outFlac, full.rawPayload);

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
    assert.equal(servedMd5, wavPcmMd5, 'decoded PCM must be bit-exact with source WAV');

    // ETag stays stable across cache hits and supports 304
    const etag = String(first.headers['etag']);
    const notMod = await app.inject({
      method: 'GET',
      url: `/api/stream/${wavTrackId}?quality=flac`,
      headers: { 'if-none-match': etag }
    });
    assert.equal(notMod.statusCode, 304);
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
