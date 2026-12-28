// Artist playlists for Home: group library tracks by performer and rank each
// artist with the same signals the wave uses (favorites, likes, completions).
// Pure functions so the grouping/ranking is testable without the DOM.
import { buildAffinity, isPreviewTrack, trackWeight } from './wave.js?v=81';

export function artistKey(name) {
  return String(name || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Build per-artist playlists from the library.
 * @param {{ tracks?: Record<string, object>, favorites?: string[], waveStats?: object,
 *   dislikes?: string[], waveDisliked?: string[] }} data
 * @param {{ limit?: number, now?: number, maxTracksPerArtist?: number }} options
 * @returns {Array<{ artist: string, key: string, title: string, cover: string,
 *   tracks: object[], trackIds: string[], count: number, score: number }>}
 */
export function buildArtistPlaylists(data, { limit = 12, now = Date.now(), maxTracksPerArtist = 50 } = {}) {
  const tracks = (data && data.tracks) || {};
  const stats = (data && data.waveStats) || {};
  const dislikes = new Set(
    [...((data && data.dislikes) || []), ...((data && data.waveDisliked) || [])].map(String)
  );
  const affinity = buildAffinity(data || {});
  const groups = new Map();

  for (const [id, raw] of Object.entries(tracks)) {
    if (!raw || typeof raw !== 'object') continue;
    const track = { ...raw, id: raw.id || id };
    if (!track.id || isPreviewTrack(track)) continue;
    if (dislikes.has(String(track.id))) continue;
    const key = artistKey(track.artist);
    if (!key) continue;
    let group = groups.get(key);
    if (!group) {
      group = { key, labels: new Map(), tracks: [] };
      groups.set(key, group);
    }
    const label = String(track.artist || '').replace(/\s+/g, ' ').trim();
    group.labels.set(label, (group.labels.get(label) || 0) + 1);
    group.tracks.push(track);
  }

  const out = [];
  for (const group of groups.values()) {
    let artist = '';
    let bestCount = -1;
    for (const [label, count] of group.labels) {
      if (count > bestCount || (count === bestCount && label.localeCompare(artist) < 0)) {
        artist = label;
        bestCount = count;
      }
    }
    const ranked = group.tracks
      .map((track) => ({
        track,
        weight: trackWeight(track, data || {}, affinity, now),
        favorite: (data && Array.isArray(data.favorites) && data.favorites.includes(track.id)) || false,
        plays: Number((stats[track.id] || {}).plays) || 0,
      }))
      .sort(
        (a, b) =>
          b.weight - a.weight ||
          Number(b.favorite) - Number(a.favorite) ||
          b.plays - a.plays ||
          String(a.track.id).localeCompare(String(b.track.id))
      )
      .slice(0, Math.max(1, Number(maxTracksPerArtist) || 50));
    const list = ranked.map((r) => r.track);
    const total = ranked.reduce((sum, r) => sum + r.weight, 0);
    // Average relevance with a mild library-size bonus: a single favorite
    // should outrank a prolific but unplayed artist.
    const score = (total / list.length) * (1 + Math.log2(1 + list.length) * 0.15);
    const coverTrack = list.find((t) => t && t.cover);
    out.push({
      artist,
      key: group.key,
      title: artist,
      cover: coverTrack ? coverTrack.cover : '',
      tracks: list,
      trackIds: list.map((t) => t.id),
      count: list.length,
      score,
    });
  }

  out.sort((a, b) => b.score - a.score || a.artist.localeCompare(b.artist));
  return out.slice(0, Math.max(0, Number(limit) || 0));
}
