import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { extname } from 'node:path';
import { spawn } from 'node:child_process';
import { db } from '../db.js';
import { TRANSCODABLE_EXTENSIONS } from '../config.js';
import { ffmpegPath, hasFfmpeg } from '../lib/ffmpeg.js';
import {
  StreamVariantPinStore,
  formatStreamEtag,
  needsBitExactFlacTranscode,
  parseByteRange,
  type LosslessVariant
} from '../lib/stream-utils.js';
import {
  peekCachedBitExactFlac,
  scheduleBitExactFlacTranscode,
  type FlacCacheOptions
} from '../lib/stream-cache.js';

const MIME: Record<string, string> = {
  '.flac': 'audio/flac',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.alac': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.wav': 'audio/wav',
  '.aif': 'audio/aiff',
  '.aiff': 'audio/aiff',
  '.ape': 'audio/x-ape',
  '.wv': 'audio/x-wavpack',
  '.dsf': 'audio/x-dsd',
  '.dff': 'audio/x-dsd'
};

const TRANSCODABLE = TRANSCODABLE_EXTENSIONS;

interface TrackStreamRow {
  path: string;
  bitrate: number | null;
  sample_rate: number | null;
  bit_depth: number | null;
  duration: number | null;
}

export interface StreamRoutesOptions {
  flacCache?: FlacCacheOptions;
}

function deriveClientKey(req: FastifyRequest): string {
  const sessionCookie = (req as any).cookies?.lumen_session;
  if (typeof sessionCookie === 'string' && sessionCookie.length > 0) {
    return `c:${sessionCookie}`;
  }
  return `ip:${req.ip ?? 'local'}|${req.headers['user-agent'] ?? ''}`;
}

export const streamRoutes: FastifyPluginAsync<StreamRoutesOptions> = async (app, pluginOpts) => {
  const flacOpts = pluginOpts?.flacCache;
  const pinStore = new StreamVariantPinStore();

  const lookupTrack = (rawId: string): { id: number; track: TrackStreamRow } | null => {
    const id = Number(rawId);
    if (!Number.isFinite(id)) return null;
    const track = db.prepare(
      'SELECT path, bitrate, sample_rate, bit_depth, duration FROM tracks WHERE id = ?'
    ).get(id) as TrackStreamRow | undefined;
    if (!track) return null;
    return { id, track };
  };

  const canTranscodeBitExactFlac = (track: TrackStreamRow, ext: string, fileSize: number): boolean =>
    hasFfmpeg() &&
    needsBitExactFlacTranscode({
      ext,
      bitDepth: track.bit_depth,
      sampleRate: track.sample_rate,
      bitrate: track.bitrate,
      fileSize,
      duration: track.duration
    });

  // Lets the client decide whether requesting transcoded streams is useful.
  app.get('/api/config', async () => ({ transcoding: hasFfmpeg() }));

  // Lightweight variant inspection / session-consistent check so the UI badge
  // truthfully reflects whether an active `quality=flac` playback is streaming
  // cached bit-exact FLAC (`flac`) or raw original lossless (`lossless`).
  app.get<{ Params: { id: string }; Querystring: { quality?: string; sid?: string } }>(
    '/api/stream/:id/variant',
    async (req, reply) => {
      const found = lookupTrack(req.params.id);
      if (!found) return reply.code(404).send({ error: 'Not found' });
      const { id, track } = found;

      let stats;
      try {
        stats = await stat(track.path);
      } catch {
        return reply.code(404).send({ error: 'File missing on disk' });
      }
      const ext = extname(track.path).toLowerCase();
      reply.header('Cache-Control', 'no-store');

      const quality = req.query.quality;
      if ((quality === 'aac256' || quality === 'aac128') && hasFfmpeg() && TRANSCODABLE.has(ext)) {
        return { quality, eligible: false, cached: false };
      }

      const eligible = canTranscodeBitExactFlac(track, ext, stats.size);
      if (quality === 'flac' && eligible) {
        const cached = await peekCachedBitExactFlac(id, stats, flacOpts);
        if (req.query.sid) {
          const rawEtag = formatStreamEtag('lossless', stats.size, stats.mtimeMs);
          const flacEtag = cached ? formatStreamEtag('flac', cached.size, stats.mtimeMs) : null;
          const resolved = pinStore.resolve({
            trackId: id,
            srcMtimeMs: stats.mtimeMs,
            rawEtag,
            flacAvailable: Boolean(cached),
            flacEtag,
            sid: req.query.sid,
            clientKey: deriveClientKey(req)
          });
          if (!cached) {
            void scheduleBitExactFlacTranscode(id, track.path, stats, flacOpts);
          }
          return {
            quality: resolved.variant,
            eligible: true,
            cached: Boolean(cached)
          };
        }
        return {
          quality: cached ? 'flac' : 'lossless',
          eligible: true,
          cached: Boolean(cached)
        };
      }

      return { quality: 'lossless', eligible, cached: false };
    }
  );

  // Zero-audio-byte next-track cache warmer: triggers background bit-exact FLAC
  // caching before track transition without downloading the WAV to the browser.
  app.post<{ Params: { id: string } }>(
    '/api/stream/:id/warm',
    async (req, reply) => {
      const found = lookupTrack(req.params.id);
      if (!found) return reply.code(404).send({ error: 'Not found' });
      const { id, track } = found;

      let stats;
      try {
        stats = await stat(track.path);
      } catch {
        return reply.code(404).send({ error: 'File missing on disk' });
      }
      const ext = extname(track.path).toLowerCase();
      reply.header('Cache-Control', 'no-store');

      if (!canTranscodeBitExactFlac(track, ext, stats.size)) {
        return { ok: true as const, eligible: false, status: 'passthrough' as const, quality: 'lossless' as const };
      }

      const cached = await peekCachedBitExactFlac(id, stats, flacOpts);
      if (cached) {
        return { ok: true as const, eligible: true, status: 'cached' as const, quality: 'flac' as const };
      }

      void scheduleBitExactFlacTranscode(id, track.path, stats, flacOpts);
      return { ok: true as const, eligible: true, status: 'warming' as const, quality: 'lossless' as const };
    }
  );

  app.get<{
    Params: { id: string };
    Querystring: { quality?: string; variant?: string; sid?: string; t?: string };
  }>(
    '/api/stream/:id',
    async (req, reply) => {
      const found = lookupTrack(req.params.id);
      if (!found) return reply.code(404).send({ error: 'Not found' });
      const { id, track } = found;

      let stats;
      try {
        stats = await stat(track.path);
      } catch {
        return reply.code(404).send({ error: 'File missing on disk' });
      }
      const ext = extname(track.path).toLowerCase();

      // On-the-fly AAC transcode for lossless sources — cuts cellular
      // bandwidth ~10x. Output length is unknowable up front, so no ranges
      // and no caching; the client seeks by re-requesting with ?t=<seconds>.
      const quality = req.query.quality;
      if ((quality === 'aac256' || quality === 'aac128') && hasFfmpeg() && TRANSCODABLE.has(ext)) {
        const t = Number(req.query.t);
        const seek = Number.isFinite(t) && t > 0 ? t : 0;
        let child;
        try {
          child = spawn(ffmpegPath!, [
            ...(seek > 0 ? ['-ss', String(seek)] : []),
            '-i', track.path,
            '-map', 'a:0',
            '-vn',
            '-c:a', 'aac',
            '-b:a', quality === 'aac256' ? '256k' : '128k',
            '-f', 'adts',
            '-hide_banner',
            '-loglevel', 'error',
            'pipe:1'
          ], { stdio: ['ignore', 'pipe', 'pipe'] });
        } catch {
          child = null; // spawn failed synchronously — fall back to raw bytes
        }
        if (child) {
          const proc = child;
          let killIssued = false;
          const killChild = () => {
            if (killIssued || proc.exitCode !== null) return;
            killIssued = true;
            proc.kill('SIGKILL');
          };

          let stderrBuf = '';
          proc.stderr.setEncoding('utf8');
          proc.stderr.on('data', (chunk: string) => {
            if (stderrBuf.length < 8192) stderrBuf += chunk;
          });
          proc.on('error', (err) => {
            req.log.warn({ err, trackId: id }, 'ffmpeg transcode process error');
            killChild();
          });
          proc.on('close', (code) => {
            // code is null when we SIGKILL'd it (client went away) — only a
            // genuine nonzero exit mid-stream is worth logging.
            if (code !== null && code !== 0) {
              req.log.warn({ trackId: id, code, stderr: stderrBuf.trim() }, 'ffmpeg transcode exited nonzero');
            }
          });

          // Same writableFinished distinction as the raw branch below: kill
          // ffmpeg only when the response got cut off. A finished response
          // means stdout already ended, but reap a straggling child anyway —
          // killChild guards against double-kill.
          reply.raw.once('close', () => {
            if (!reply.raw.writableFinished) {
              killChild();
            } else if (proc.exitCode === null) {
              killChild();
            }
          });

          reply.code(200);
          reply.header('Content-Type', 'audio/aac');
          reply.header('Accept-Ranges', 'none');
          reply.header('Cache-Control', 'no-store');
          reply.header('X-Lumen-Quality', quality);
          return reply.send(proc.stdout);
        }
      }

      // Bit-exact lossless FLAC (`quality=flac`):
      // - Warm hit: immediately serves the cached bit-exact FLAC.
      // - Cold miss: NEVER blocks waiting for ffmpeg. Schedules background
      //   single-thread transcoding, pins this in-flight playback session to
      //   the raw lossless file so subsequent Range requests cannot mix WAV
      //   and FLAC bytes mid-song, and immediately serves bounded 2 MiB chunks
      //   of the original lossless file.
      let servePath = track.path;
      let total = stats.size;
      let contentType = MIME[ext] ?? 'application/octet-stream';
      let servedQuality: LosslessVariant = 'lossless';
      let isColdFlacFallback = false;
      let ignoreRange = false;

      const rawEtag = formatStreamEtag('lossless', stats.size, stats.mtimeMs);
      const explicitVariant = req.query.variant;
      const eligibleForFlac = canTranscodeBitExactFlac(track, ext, stats.size);
      const ifRangeHeader = typeof req.headers['if-range'] === 'string' ? req.headers['if-range'] : undefined;

      if (
        eligibleForFlac &&
        (quality === 'flac' || explicitVariant === 'flac') &&
        explicitVariant !== 'raw' &&
        explicitVariant !== 'lossless'
      ) {
        const cached = await peekCachedBitExactFlac(id, stats, flacOpts);
        const flacEtag = cached ? formatStreamEtag('flac', cached.size, stats.mtimeMs) : null;

        const resolved = pinStore.resolve({
          trackId: id,
          srcMtimeMs: stats.mtimeMs,
          rawEtag,
          flacAvailable: Boolean(cached),
          flacEtag,
          explicitVariant,
          sid: req.query.sid,
          clientKey: deriveClientKey(req),
          rangeHeader: req.headers.range,
          ifRangeHeader
        });

        ignoreRange = resolved.ignoreRange;

        if (!cached) {
          void scheduleBitExactFlacTranscode(id, track.path, stats, flacOpts);
        }

        if (resolved.variant === 'flac' && cached) {
          servePath = cached.path;
          total = cached.size;
          contentType = 'audio/flac';
          servedQuality = 'flac';
        } else {
          isColdFlacFallback = true;
        }
      } else if (req.headers.range && ifRangeHeader && ifRangeHeader.trim() !== rawEtag) {
        ignoreRange = true;
      }

      const etag = formatStreamEtag(servedQuality, total, stats.mtimeMs);
      if (req.headers['if-none-match'] === etag && !req.headers.range) {
        return reply.code(304).send();
      }
      reply.header('ETag', etag);
      reply.header('X-Lumen-Quality', servedQuality);
      // Cold `quality=flac` fallback responses use `private, no-cache` so the
      // browser keeps its media buffer for the active song without caching WAV
      // chunks across future plays once the background FLAC finishes.
      reply.header('Cache-Control', isColdFlacFallback ? 'private, no-cache' : 'private, max-age=3600');

      const attachAbortCleanup = (s: NodeJS.ReadableStream) => {
        const onClose = () => {
          if (!reply.raw.writableFinished && !(s as any).destroyed) {
            (s as any).destroy?.();
          }
        };
        reply.raw.once('close', onClose);
        return s;
      };

      const effectiveRange = ignoreRange ? undefined : req.headers.range;
      const parsedRange = parseByteRange(effectiveRange, total);
      if (parsedRange.kind === 'unsatisfiable') {
        reply.code(416);
        reply.header('Content-Range', `bytes */${total}`);
        return reply.send();
      }
      if (parsedRange.kind === 'range') {
        const { start, end } = parsedRange;
        const chunkSize = end - start + 1;
        reply.code(206);
        reply.header('Content-Range', `bytes ${start}-${end}/${total}`);
        reply.header('Accept-Ranges', 'bytes');
        reply.header('Content-Length', chunkSize);
        reply.header('Content-Type', contentType);
        return reply.send(attachAbortCleanup(createReadStream(servePath, { start, end })));
      }
      reply.header('Content-Length', total);
      reply.header('Accept-Ranges', 'bytes');
      reply.header('Content-Type', contentType);
      return reply.send(attachAbortCleanup(createReadStream(servePath)));
    }
  );
};
