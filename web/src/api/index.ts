import type {
  AlbumSummary, ArtistSummary, AuthStatus, Candidate, EnrichBatchState, LibraryDir,
  PlaylistSummary, Role, ScanState, SearchResult, Stats, Track, User
} from './types';

// Single subscriber that AuthProvider hooks up — when ANY API call returns
// 401 (session expired / nuked), it kicks the app back to the login screen.
let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: (() => void) | null) {
  onUnauthorized = fn;
}

async function handle<T>(r: Response, url: string): Promise<T> {
  if (r.status === 401) {
    onUnauthorized?.();
    throw new Error('unauthorized');
  }
  if (!r.ok) {
    const err = await r.json().catch(() => ({} as any));
    throw new Error(err?.message ?? err?.error ?? `${r.status} ${url}`);
  }
  return r.json() as Promise<T>;
}

async function jget<T>(url: string): Promise<T> {
  const r = await fetch(url, { credentials: 'same-origin' });
  return handle<T>(r, url);
}
async function jpost<T>(url: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method: 'POST', credentials: 'same-origin' };
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const r = await fetch(url, init);
  return handle<T>(r, url);
}
async function jdel<T>(url: string): Promise<T> {
  const r = await fetch(url, { method: 'DELETE', credentials: 'same-origin' });
  return handle<T>(r, url);
}

export const api = {
  stats: () => jget<Stats>('/api/stats'),
  albums: (params: { sort?: string; q?: string; page?: number; pageSize?: number } = {}) => {
    const u = new URL('/api/albums', location.origin);
    if (params.sort) u.searchParams.set('sort', params.sort);
    if (params.q) u.searchParams.set('q', params.q);
    if (params.page) u.searchParams.set('page', String(params.page));
    if (params.pageSize) u.searchParams.set('pageSize', String(params.pageSize));
    return jget<{ items: AlbumSummary[]; total: number; page: number; pageSize: number }>(u.pathname + u.search);
  },
  album: (id: number) => jget<{ album: any; tracks: Track[] }>(`/api/albums/${id}`),
  artists: (sort: 'name' | 'albums' | 'tracks' = 'name') => jget<ArtistSummary[]>(`/api/artists?sort=${sort}`),
  artist: (id: number) => jget<{ artist: ArtistSummary; albums: AlbumSummary[]; topTracks: any[] }>(`/api/artists/${id}`),
  track: (id: number) => jget<Track & { has_cover: number }>(`/api/tracks/${id}`),
  search: (q: string) => jget<SearchResult>(`/api/search?q=${encodeURIComponent(q)}`),
  recentAlbums: () => jget<AlbumSummary[]>('/api/recent/albums'),

  scanDirs: () => jget<LibraryDir[]>('/api/scan/dirs'),
  addScanDir: (path: string) => jpost<{ id: number; path: string }>('/api/scan/dirs', { path }),
  removeScanDir: (id: number) => jdel<{ ok: true }>(`/api/scan/dirs/${id}`),
  runScan: () => jpost<{ ok: true; started: true }>('/api/scan/run'),
  scanStatus: () => jget<ScanState>('/api/scan/status'),

  favorites: () => jget<Track[]>('/api/favorites'),
  favoriteIds: () => jget<number[]>('/api/favorites/ids'),
  addFavorite: (id: number) => jpost<{ ok: true }>(`/api/favorites/${id}`),
  removeFavorite: (id: number) => jdel<{ ok: true }>(`/api/favorites/${id}`),

  playlists: () => jget<PlaylistSummary[]>('/api/playlists'),
  createPlaylist: (name: string) => jpost<{ id: number; name: string }>('/api/playlists', { name }),
  playlist: (id: number) => jget<{ playlist: PlaylistSummary; tracks: any[] }>(`/api/playlists/${id}`),
  addTracksToPlaylist: (id: number, trackIds: number[]) => jpost<{ ok: true; added: number }>(`/api/playlists/${id}/tracks`, { trackIds }),
  removeFromPlaylist: (id: number, ptId: number) => jdel<{ ok: true }>(`/api/playlists/${id}/tracks/${ptId}`),
  deletePlaylist: (id: number) => jdel<{ ok: true }>(`/api/playlists/${id}`),

  lyrics: (id: number) => jget<{ source: string; content: string }>(`/api/lyrics/${id}`),

  enrichCandidates: (trackId: number) =>
    jget<{ track: any; candidates: Candidate[] }>(`/api/enrich/candidates/${trackId}`),
  enrichApply: (trackId: number, candidate: Candidate) =>
    jpost<{ ok: true }>(`/api/enrich/apply/${trackId}`, { candidate }),
  enrichRun: (opts: { minScore?: number; onlyWeak?: boolean } = {}) =>
    jpost<{ ok: true; started: true }>('/api/enrich/run', opts),
  enrichStatus: () => jget<EnrichBatchState>('/api/enrich/status'),
  enrichAlbum: (albumId: number, opts: { minScore?: number } = {}) =>
    jpost<{
      album: string;
      total: number;
      applied: number;
      skipped: number;
      noMatch: number;
      failed: number;
      consolidated: number;
      results: Array<{ track_id: number; title: string; status: 'applied' | 'skipped' | 'no-match' | 'failed'; chosen?: Candidate; topScore?: number }>;
    }>(`/api/enrich/album/${albumId}`, opts),
  cleanupDuplicateAlbums: () =>
    jpost<{ mergedAlbums: number; movedTracks: number; groups: number; report: Array<{ kept: { id: number; name: string; album_artist: string }; merged: number[] }> }>('/api/enrich/cleanup-duplicates', {}),

  getConfig: () => jget<{ transcoding: boolean }>('/api/config'),
  streamVariant: (id: number, opts?: { quality?: 'flac' | 'aac256' | 'aac128'; sid?: string }) => {
    const params = new URLSearchParams();
    if (opts?.quality) params.set('quality', opts.quality);
    if (opts?.sid) params.set('sid', opts.sid);
    const qs = params.toString();
    return jget<{ quality: 'lossless' | 'flac' | 'aac256' | 'aac128'; eligible: boolean; cached: boolean }>(
      `/api/stream/${id}/variant${qs ? `?${qs}` : ''}`
    );
  },
  warmStream: (id: number) =>
    jpost<{ ok: true; eligible: boolean; status: 'passthrough' | 'cached' | 'warming'; quality: 'lossless' | 'flac' }>(
      `/api/stream/${id}/warm`
    ),

  authStatus: () => jget<AuthStatus>('/api/auth/status'),
  authSetup: (pin: string, username = 'admin') => jpost<{ ok: true; user: User }>('/api/auth/setup', { pin, username }),
  authLogin: (pin: string) => jpost<{ ok: true; user: User }>('/api/auth/login', { pin }),
  authLogout: () => jpost<{ ok: true }>('/api/auth/logout', {}),
  authChangePin: (current: string, next: string) =>
    jpost<{ ok: true }>('/api/auth/pin', { current, next }),

  // admin-only
  listUsers: () => jget<User[]>('/api/users'),
  createUser: (username: string, pin: string, role: Role = 'listener') =>
    jpost<{ ok: true; user: User }>('/api/users', { username, pin, role }),
  resetUserPin: (id: number, pin: string) =>
    jpost<{ ok: true }>(`/api/users/${id}/pin`, { pin }),
  deleteUser: (id: number) => jdel<{ ok: true }>(`/api/users/${id}`)
};

export type CoverSize = 96 | 320 | 800;

export const coverUrl = (albumId: number | null | undefined, has?: number | boolean, size?: CoverSize) =>
  albumId && has ? `/api/cover/album/${albumId}${size ? `?size=${size}` : ''}` : '';

export const trackCoverUrl = (trackId: number, size?: CoverSize) =>
  `/api/cover/track/${trackId}${size ? `?size=${size}` : ''}`;

export interface StreamUrlOptions {
  quality?: 'flac' | 'aac256' | 'aac128';
  variant?: 'raw' | 'flac';
  sid?: string;
  t?: number;
}

export const streamUrl = (trackId: number, opts?: StreamUrlOptions) => {
  const params = new URLSearchParams();
  if (opts?.quality) params.set('quality', opts.quality);
  if (opts?.variant) params.set('variant', opts.variant);
  if (opts?.sid) params.set('sid', opts.sid);
  if (opts?.t) params.set('t', String(opts.t));
  const qs = params.toString();
  return `/api/stream/${trackId}${qs ? `?${qs}` : ''}`;
};
