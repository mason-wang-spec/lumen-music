import { mkdir, readdir, rename, stat, unlink, utimes } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { DATA_DIR } from '../config.js';
import { ffmpegPath, hasFfmpeg } from './ffmpeg.js';
import { pickFlac16SampleRate } from './stream-utils.js';

const DEFAULT_CACHE_MB = 512;
const FFMPEG_MAX_CONCURRENT = 2;
const TRANSCODE_TIMEOUT_MS = 90_000;

export function resolveStreamCacheBytes(envValue = process.env.LUMEN_STREAM_CACHE_MB): number {
  if (envValue === undefined || envValue === '') return DEFAULT_CACHE_MB * 1024 * 1024;
  const mb = Number(envValue);
  if (!Number.isFinite(mb) || mb < 0) return DEFAULT_CACHE_MB * 1024 * 1024;
  return Math.floor(mb * 1024 * 1024);
}

const STREAM_CACHE_DIR = join(DATA_DIR, 'cache', 'streams');
const MAX_CACHE_BYTES = resolveStreamCacheBytes();

let ffmpegRunning = 0;
const ffmpegWaiters: Array<() => void> = [];
const inflight = new Map<string, Promise<string | null>>();

async function runFfmpeg(args: string[]): Promise<boolean> {
  if (!hasFfmpeg()) return false;
  if (ffmpegRunning >= FFMPEG_MAX_CONCURRENT) {
    await new Promise<void>((resolve) => ffmpegWaiters.push(resolve));
  }
  ffmpegRunning++;
  try {
    return await new Promise((resolve) => {
      let child;
      try {
        child = spawn(ffmpegPath!, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      } catch {
        resolve(false);
        return;
      }
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* */ }
        done(false);
      }, TRANSCODE_TIMEOUT_MS);

      child.on('error', () => done(false));
      child.on('close', (code) => done(code === 0));
    });
  } finally {
    ffmpegRunning--;
    ffmpegWaiters.shift()?.();
  }
}

async function evictCacheIfNeeded(cacheDir: string, maxBytes: number, keepName: string): Promise<void> {
  if (maxBytes <= 0) return;
  try {
    const names = await readdir(cacheDir);
    const entries: Array<{ name: string; full: string; size: number; mtimeMs: number }> = [];
    let total = 0;
    for (const name of names) {
      if (name.startsWith('.tmp-')) continue;
      const full = join(cacheDir, name);
      try {
        const s = await stat(full);
        if (!s.isFile()) continue;
        entries.push({ name, full, size: s.size, mtimeMs: s.mtimeMs });
        total += s.size;
      } catch {
        // vanished concurrently
      }
    }
    if (total <= maxBytes) return;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const entry of entries) {
      if (total <= maxBytes) break;
      if (entry.name === keepName) continue;
      try {
        await unlink(entry.full);
        total -= entry.size;
      } catch {
        // ignore
      }
    }
  } catch {
    // best-effort eviction
  }
}

export interface Flac16CacheOptions {
  cacheDir?: string;
  maxBytes?: number;
}

/**
 * Return the path to a cached 16-bit CD-quality FLAC file for `trackId`,
 * generating it on demand with ffmpeg if not yet cached.
 *
 * Unlike piped ADTS transcoding, serving a cached `.flac` file preserves full
 * `Content-Length`, `Accept-Ranges: bytes`, ETag caching, and native iOS
 * Safari / Chromium seeking without re-running ffmpeg on seeks or reconnects.
 */
export async function getCachedFlac16(
  trackId: number,
  srcPath: string,
  srcStats: { size: number; mtimeMs: number },
  sampleRate?: number | null,
  opts?: Flac16CacheOptions
): Promise<string | null> {
  const maxBytes = opts?.maxBytes ?? MAX_CACHE_BYTES;
  if (maxBytes <= 0 || !hasFfmpeg()) return null;

  const cacheDir = opts?.cacheDir ?? STREAM_CACHE_DIR;
  const name = `${trackId}-flac16-${srcStats.size.toString(36)}-${Math.floor(srcStats.mtimeMs).toString(36)}.flac`;
  const dest = join(cacheDir, name);

  try {
    await stat(dest);
    // Touch mtime on hit so LRU eviction keeps frequently replayed tracks warm.
    const now = new Date();
    utimes(dest, now, now).catch(() => {});
    return dest;
  } catch {
    // cache miss
  }

  const pending = inflight.get(dest);
  if (pending) return pending;

  const job = generateFlac16(trackId, srcPath, sampleRate, cacheDir, name, dest, maxBytes);
  inflight.set(dest, job);
  try {
    return await job;
  } finally {
    inflight.delete(dest);
  }
}

async function generateFlac16(
  trackId: number,
  srcPath: string,
  sampleRate: number | null | undefined,
  cacheDir: string,
  name: string,
  dest: string,
  maxBytes: number
): Promise<string | null> {
  try {
    await mkdir(cacheDir, { recursive: true });
  } catch {
    return null;
  }

  const targetRate = pickFlac16SampleRate(sampleRate);
  const tmp = join(cacheDir, `.tmp-${randomBytes(4).toString('hex')}-${name}`);
  const ok = await runFfmpeg([
    '-i', srcPath,
    '-map', 'a:0',
    '-vn',
    '-map_metadata', '-1',
    '-c:a', 'flac',
    '-sample_fmt', 's16',
    '-ar', String(targetRate),
    '-compression_level', '5',
    '-hide_banner',
    '-loglevel', 'error',
    '-y', tmp
  ]);

  if (!ok) {
    unlink(tmp).catch(() => {});
    return null;
  }

  try {
    await rename(tmp, dest);
  } catch {
    unlink(tmp).catch(() => {});
    return null;
  }

  // Drop older variants for this track (e.g., source file replaced on disk)
  // and enforce the total cache cap in the background.
  void (async () => {
    try {
      const prefix = `${trackId}-flac16-`;
      for (const f of await readdir(cacheDir)) {
        if (f !== name && f.startsWith(prefix)) {
          unlink(join(cacheDir, f)).catch(() => {});
        }
      }
    } catch { /* best-effort */ }
    await evictCacheIfNeeded(cacheDir, maxBytes, name);
  })();

  return dest;
}
