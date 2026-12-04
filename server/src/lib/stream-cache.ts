import { mkdir, readdir, rename, stat, unlink, utimes } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { DATA_DIR } from '../config.js';
import { ffmpegPath, hasFfmpeg } from './ffmpeg.js';

const DEFAULT_CACHE_MB = 512;
const DEFAULT_BG_MAX_CONCURRENT = 1;
const DEFAULT_BG_MAX_QUEUE = 8;
const DEFAULT_TRANSCODE_TIMEOUT_MS = 5 * 60_000;

export function resolveStreamCacheBytes(envValue = process.env.LUMEN_STREAM_CACHE_MB): number {
  if (envValue === undefined || envValue === '') return DEFAULT_CACHE_MB * 1024 * 1024;
  const mb = Number(envValue);
  if (!Number.isFinite(mb) || mb < 0) return DEFAULT_CACHE_MB * 1024 * 1024;
  return Math.floor(mb * 1024 * 1024);
}

export function resolveBgTranscodeConcurrency(
  envValue = process.env.LUMEN_FFMPEG_BG_CONCURRENT
): number {
  if (envValue === undefined || envValue === '') return DEFAULT_BG_MAX_CONCURRENT;
  const n = Number(envValue);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_BG_MAX_CONCURRENT;
  return Math.min(8, Math.floor(n));
}

export function resolveBgTranscodeQueueCap(
  envValue = process.env.LUMEN_FFMPEG_BG_QUEUE
): number {
  if (envValue === undefined || envValue === '') return DEFAULT_BG_MAX_QUEUE;
  const n = Number(envValue);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_BG_MAX_QUEUE;
  return Math.min(64, Math.floor(n));
}

const STREAM_CACHE_DIR = join(DATA_DIR, 'cache', 'streams');
const MAX_CACHE_BYTES = resolveStreamCacheBytes();
const BG_MAX_CONCURRENT = resolveBgTranscodeConcurrency();
const BG_MAX_QUEUE = resolveBgTranscodeQueueCap();

export type TranscodeRunner = (args: string[], timeoutMs: number) => Promise<boolean>;

export interface FlacCacheOptions {
  cacheDir?: string;
  maxBytes?: number;
  maxConcurrent?: number;
  maxQueue?: number;
  timeoutMs?: number;
  runner?: TranscodeRunner;
}

export interface CachedFlacHit {
  path: string;
  size: number;
}

export function buildFlacCacheName(
  trackId: number,
  srcStats: { size: number; mtimeMs: number }
): string {
  return `${trackId}-flac-${srcStats.size.toString(36)}-${Math.floor(srcStats.mtimeMs).toString(36)}.flac`;
}

export const defaultFfmpegRunner: TranscodeRunner = async (args, timeoutMs) => {
  if (!hasFfmpeg()) return false;
  return new Promise<boolean>((resolve) => {
    let child;
    try {
      child = spawn(ffmpegPath!, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch {
      resolve(false);
      return;
    }

    // Drain stderr so large warning output can never fill the OS pipe buffer
    // and deadlock ffmpeg.
    child.stderr?.resume();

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
    }, timeoutMs);

    child.on('error', () => done(false));
    child.on('close', (code) => done(code === 0));
  });
};

interface QueuedWaiter {
  grant: () => void;
  cancel: () => void;
}

/**
 * Bounded background transcode coordinator.
 *
 * Defaults to `maxConcurrent = 1` so background WAV→FLAC caching on a 2 vCPU
 * host never starves active HTTP playback or Fastify's event loop, deduplicates
 * concurrent triggers for the same `(trackId, size, mtime)` output path, and
 * evicts the oldest not-yet-started queued job if rapid track-skipping exceeds
 * `maxQueue`.
 */
export class BackgroundFlacCache {
  private running = 0;
  private readonly waitQueue: QueuedWaiter[] = [];
  private readonly inflight = new Map<string, Promise<string | null>>();
  private readonly idleResolvers: Array<() => void> = [];

  private readonly defaultCacheDir: string;
  private readonly defaultMaxBytes: number;
  private readonly defaultMaxConcurrent: number;
  private readonly defaultMaxQueue: number;
  private readonly defaultTimeoutMs: number;
  private readonly defaultRunner: TranscodeRunner;

  constructor(defaults?: FlacCacheOptions) {
    this.defaultCacheDir = defaults?.cacheDir ?? STREAM_CACHE_DIR;
    this.defaultMaxBytes = defaults?.maxBytes ?? MAX_CACHE_BYTES;
    this.defaultMaxConcurrent = defaults?.maxConcurrent ?? BG_MAX_CONCURRENT;
    this.defaultMaxQueue = defaults?.maxQueue ?? BG_MAX_QUEUE;
    this.defaultTimeoutMs = defaults?.timeoutMs ?? DEFAULT_TRANSCODE_TIMEOUT_MS;
    this.defaultRunner = defaults?.runner ?? defaultFfmpegRunner;
  }

  stats(): { running: number; queued: number; inflight: number } {
    return {
      running: this.running,
      queued: this.waitQueue.length,
      inflight: this.inflight.size
    };
  }

  waitForIdle(): Promise<void> {
    if (this.running === 0 && this.waitQueue.length === 0 && this.inflight.size === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.idleResolvers.push(resolve);
    });
  }

  private notifyIfIdle(): void {
    if (this.running === 0 && this.waitQueue.length === 0 && this.inflight.size === 0) {
      const resolvers = this.idleResolvers.splice(0, this.idleResolvers.length);
      for (const r of resolvers) r();
    }
  }

  async peek(
    trackId: number,
    srcStats: { size: number; mtimeMs: number },
    opts?: FlacCacheOptions
  ): Promise<CachedFlacHit | null> {
    const maxBytes = opts?.maxBytes ?? this.defaultMaxBytes;
    if (maxBytes <= 0) return null;

    const cacheDir = opts?.cacheDir ?? this.defaultCacheDir;
    const dest = join(cacheDir, buildFlacCacheName(trackId, srcStats));
    try {
      const s = await stat(dest);
      if (!s.isFile() || s.size <= 0) return null;
      const now = new Date();
      utimes(dest, now, now).catch(() => {});
      return { path: dest, size: s.size };
    } catch {
      return null;
    }
  }

  schedule(
    trackId: number,
    srcPath: string,
    srcStats: { size: number; mtimeMs: number },
    opts?: FlacCacheOptions
  ): Promise<string | null> {
    const maxBytes = opts?.maxBytes ?? this.defaultMaxBytes;
    const runner = opts?.runner ?? this.defaultRunner;
    if (maxBytes <= 0 || (runner === defaultFfmpegRunner && !hasFfmpeg())) {
      return Promise.resolve(null);
    }

    const cacheDir = opts?.cacheDir ?? this.defaultCacheDir;
    const name = buildFlacCacheName(trackId, srcStats);
    const dest = join(cacheDir, name);

    const existing = this.inflight.get(dest);
    if (existing) return existing;

    const job = this.runScheduledJob(trackId, srcPath, cacheDir, name, dest, maxBytes, opts)
      .catch(() => null)
      .finally(() => {
        this.inflight.delete(dest);
        this.notifyIfIdle();
      });

    this.inflight.set(dest, job);
    return job;
  }

  private acquireSlot(maxConcurrent: number, maxQueue: number): Promise<boolean> {
    if (this.running < maxConcurrent) {
      this.running++;
      return Promise.resolve(true);
    }
    if (maxQueue <= 0) {
      return Promise.resolve(false);
    }
    if (this.waitQueue.length >= maxQueue) {
      // Evict the oldest not-yet-started request so rapid track-skipping
      // prioritizes the track the listener actually landed on.
      const evicted = this.waitQueue.shift();
      evicted?.cancel();
    }
    return new Promise<boolean>((resolve) => {
      this.waitQueue.push({
        grant: () => {
          this.running++;
          resolve(true);
        },
        cancel: () => resolve(false)
      });
    });
  }

  private releaseSlot(maxConcurrent: number): void {
    this.running = Math.max(0, this.running - 1);
    while (this.running < maxConcurrent && this.waitQueue.length > 0) {
      const next = this.waitQueue.shift();
      next?.grant();
    }
    this.notifyIfIdle();
  }

  private async runScheduledJob(
    trackId: number,
    srcPath: string,
    cacheDir: string,
    name: string,
    dest: string,
    maxBytes: number,
    opts?: FlacCacheOptions
  ): Promise<string | null> {
    const maxConcurrent = Math.max(1, opts?.maxConcurrent ?? this.defaultMaxConcurrent);
    const maxQueue = Math.max(0, opts?.maxQueue ?? this.defaultMaxQueue);
    const timeoutMs = opts?.timeoutMs ?? this.defaultTimeoutMs;
    const runner = opts?.runner ?? this.defaultRunner;

    // Acquire concurrency / queue position synchronously before any async I/O
    // so rapid sequential `schedule()` calls preserve exact arrival order and
    // evict older skipped tracks rather than racing on libuv `stat()` threads.
    const acquired = await this.acquireSlot(maxConcurrent, maxQueue);
    if (!acquired) return null;

    try {
      try {
        const s = await stat(dest);
        if (s.isFile() && s.size > 0) {
          const now = new Date();
          utimes(dest, now, now).catch(() => {});
          return dest;
        }
      } catch {
        // still uncached
      }

      try {
        await stat(srcPath);
        await mkdir(cacheDir, { recursive: true });
      } catch {
        return null;
      }

      const tmp = join(cacheDir, `.tmp-${randomBytes(4).toString('hex')}-${name}`);
      const ok = await runner([
        '-threads', '1',
        '-i', srcPath,
        '-map', 'a:0',
        '-vn',
        '-map_metadata', '-1',
        '-threads', '1',
        '-c:a', 'flac',
        '-compression_level', '5',
        '-hide_banner',
        '-loglevel', 'error',
        '-y', tmp
      ], timeoutMs);

      if (!ok) {
        await unlink(tmp).catch(() => {});
        return null;
      }

      let tmpStats;
      try {
        tmpStats = await stat(tmp);
      } catch {
        return null;
      }
      if (!tmpStats.isFile() || tmpStats.size <= 0 || tmpStats.size > maxBytes) {
        await unlink(tmp).catch(() => {});
        return null;
      }

      try {
        await rename(tmp, dest);
      } catch {
        await unlink(tmp).catch(() => {});
        return null;
      }

      try {
        const prefix = `${trackId}-flac-`;
        for (const f of await readdir(cacheDir)) {
          if (f !== name && f.startsWith(prefix)) {
            await unlink(join(cacheDir, f)).catch(() => {});
          }
        }
      } catch {
        // best-effort stale-variant cleanup
      }

      await evictCacheIfNeeded(cacheDir, maxBytes, name, timeoutMs);
      return dest;
    } finally {
      this.releaseSlot(maxConcurrent);
    }
  }
}

async function evictCacheIfNeeded(
  cacheDir: string,
  maxBytes: number,
  keepName: string,
  timeoutMs: number
): Promise<void> {
  if (maxBytes <= 0) return;
  try {
    const names = await readdir(cacheDir);
    const entries: Array<{ name: string; full: string; size: number; mtimeMs: number }> = [];
    const staleTmpCutoff = Date.now() - (timeoutMs + 60_000);
    let total = 0;
    for (const name of names) {
      const full = join(cacheDir, name);
      if (name.startsWith('.tmp-')) {
        try {
          const s = await stat(full);
          if (s.mtimeMs < staleTmpCutoff) {
            await unlink(full).catch(() => {});
          }
        } catch {
          // vanished concurrently
        }
        continue;
      }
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

export const defaultFlacCache = new BackgroundFlacCache();

export function peekCachedBitExactFlac(
  trackId: number,
  srcStats: { size: number; mtimeMs: number },
  opts?: FlacCacheOptions
): Promise<CachedFlacHit | null> {
  return defaultFlacCache.peek(trackId, srcStats, opts);
}

export function scheduleBitExactFlacTranscode(
  trackId: number,
  srcPath: string,
  srcStats: { size: number; mtimeMs: number },
  opts?: FlacCacheOptions
): Promise<string | null> {
  return defaultFlacCache.schedule(trackId, srcPath, srcStats, opts);
}

export async function getCachedBitExactFlac(
  trackId: number,
  srcPath: string,
  srcStats: { size: number; mtimeMs: number },
  opts?: FlacCacheOptions
): Promise<string | null> {
  const hit = await defaultFlacCache.peek(trackId, srcStats, opts);
  if (hit) return hit.path;
  return defaultFlacCache.schedule(trackId, srcPath, srcStats, opts);
}

export function waitForFlacCacheIdle(): Promise<void> {
  return defaultFlacCache.waitForIdle();
}

export function getFlacCacheStats(): { running: number; queued: number; inflight: number } {
  return defaultFlacCache.stats();
}
