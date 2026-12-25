// Candidate scoring shared by resolvers. Ported verbatim from the desktop app.
// A wrong match is worse than "not found": thresholds are conservative.

export const DURATION_TOLERANCE_SEC = 10;

export function norm(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
    .replace(/\b(?:feat\.?|featuring|ft\.?)\b/g, 'feat')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function tokens(value) {
  return norm(value).split(/\s+/).filter(Boolean);
}

function tokenOverlap(aTokens, bTokens) {
  if (!aTokens.length || !bTokens.length) return 0;
  const bSet = new Set(bTokens);
  let hit = 0;
  for (const t of aTokens) if (bSet.has(t)) hit++;
  const recall = hit / aTokens.length;
  const precision = hit / Math.max(bTokens.length, aTokens.length);
  return Math.min(1, recall * 0.85 + precision * 0.15 + (hit > 0 ? 0.12 : 0));
}

function stripPromo(value) {
  return norm(value)
    .replace(/\b(remaster(ed)?|remastered \d{4}|official (audio|video)|lyrics?|lyric video|hd|hq|premiere|clip officiel|visualizer)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const B_NL = '(?:^|[^a-zа-яё0-9])';
const B_NR = '(?:[^a-zа-яё0-9]|$)';
export const BAD_MARKERS = [
  ['cover', new RegExp(`${B_NL}(cover|кавер|кавер-версия|перепевка|tribute|трибьют|parody|пародия)${B_NR}`, 'i')],
  ['karaoke', new RegExp(`${B_NL}(karaoke|караоке|минус|минусовка|instrumental|инструментал|backing track)${B_NR}`, 'i')],
  ['remix', new RegExp(`${B_NL}(remix|rmx|ремикс|mashup|mash-up|megamix|bootleg|rework|re-edit|flip|vip|extended|extended mix|extended version|radio edit|radio mix|club mix|club edit|dance mix|dj mix|микс)${B_NR}`, 'i')],
  ['slowed', new RegExp(`${B_NL}(slowed|sped up|speed up|speedup|nightcore|reverb|bass boosted|bass boost|8d|daycore|slowed down)${B_NR}`, 'i')],
  ['live', new RegExp(`${B_NL}live${B_NR}|(^|[^a-zа-яё0-9])(концерт|лайв)${B_NR}`, 'i')],
  ['teaser', new RegExp(`${B_NL}(teaser|тизер|snippet|отрывок|preview|demo|фрагмент|shorts)${B_NR}`, 'i')],
  ['compilation', new RegExp(`${B_NL}(compilation|сборник|best of|greatest hits|playlist|плейлист|loop|nonstop|нон-стоп|mixtape|микстейп|\\d+\\s*hours?)${B_NR}`, 'i')],
];

export function markerFor(value) {
  const text = String(value || '');
  for (const [name, re] of BAD_MARKERS) {
    if (re.test(text)) return name;
  }
  return null;
}

export function isBadVersion(wantedTitle, candidateTitle) {
  const cand = markerFor(candidateTitle);
  if (!cand) return false;
  if (markerFor(wantedTitle) === cand) return false;
  if (BAD_MARKERS.some(([name, re]) => name === cand && re.test(String(wantedTitle || '')))) return false;
  return true;
}

function penaltyFor(wantedTitle, candidateTitle) {
  const wanted = norm(wantedTitle);
  let penalty = 0;
  for (const [name, re] of BAD_MARKERS) {
    if (re.test(candidateTitle) && !re.test(wanted) && !wanted.includes(name)) penalty += 0.22;
  }
  return penalty;
}

export function titleScore(wantedTitle, candidateTitle) {
  const a = tokens(stripPromo(wantedTitle));
  const b = tokens(stripPromo(candidateTitle));
  if (!a.length || !b.length) return 0;
  const overlap = tokenOverlap(a, b);
  const joinedA = a.join(' ');
  const joinedB = b.join(' ');
  const substring = joinedB.includes(joinedA) ? 1 : 0;
  const score = Math.max(overlap, substring * 0.95);
  return Math.max(0, Math.min(1, score - penaltyFor(wantedTitle, candidateTitle)));
}

export function artistScore(wantedArtist, candidateArtist) {
  const wanted = tokens(wantedArtist);
  const cand = tokens(candidateArtist);
  if (!wanted.length) return 0.5;
  if (!cand.length) return 0.2;
  return Math.max(0, Math.min(1, tokenOverlap(wanted, cand)));
}

export function durationScore(wantedMs, candidateSec) {
  if (!wantedMs || !candidateSec) return 0.5;
  const diff = Math.abs(wantedMs / 1000 - candidateSec);
  if (diff <= 4) return 1;
  if (diff <= 10) return 0.8;
  if (diff <= 20) return 0.5;
  if (diff <= 40) return 0.2;
  return 0;
}

export function durationFits(wantedMs, candidateSec, toleranceSec = DURATION_TOLERANCE_SEC) {
  const wanted = Number(wantedMs);
  if (!Number.isFinite(wanted) || wanted <= 0) return true;
  const cand = Number(candidateSec);
  if (!Number.isFinite(cand) || cand <= 0) return false;
  return Math.abs(wanted / 1000 - cand) <= toleranceSec;
}

export function scoreCandidate(track, candidate, opts = {}) {
  const t = titleScore(track.title, candidate.title || '');
  let a = artistScore(track.artist, candidate.artist || '');
  if (opts.artistInTitle) {
    // Cross-provider matches (YouTube rows backed by a SoundCloud track):
    // uploaders often put the artist into the title instead of the author
    // field ("Artist - Song" uploaded by a fan account).
    const inTitle = artistScore(track.artist, candidate.title || '');
    if (inTitle > a) a = Number((inTitle * 0.9).toFixed(4));
  }
  const d = durationScore(track.durationMs, candidate.durationSec);
  if (t < 0.45) return { score: Number((t * 0.4).toFixed(4)), title: t, artist: a, duration: d };
  const score = t * 0.6 + a * 0.25 + d * 0.15;
  return { score: Number(Math.max(0, Math.min(1, score)).toFixed(4)), title: t, artist: a, duration: d };
}

export function pickBest(track, candidates, threshold = 0.7, opts = {}) {
  let best = null;
  let rejectedVersion = 0;
  let rejectedDuration = 0;
  let rejectedPreview = 0;
  for (const cand of candidates || []) {
    const candSec = Number(cand && cand.durationSec) || 0;
    const wantedSec = (Number(track && track.durationMs) || 0) / 1000;
    // A 30-35 s SoundCloud candidate is a SNIP preview even when an older
    // proxy did not send the preview flag: reject it unless the wanted track
    // itself is that short.
    const shortClip = candSec > 0 && candSec <= 35 && !(wantedSec > 0 && wantedSec <= 35);
    if (cand && (cand.preview === true || shortClip)) { rejectedPreview++; continue; }
    if (isBadVersion(track.title, cand.title || '')) { rejectedVersion++; continue; }
    if (!durationFits(track.durationMs, cand.durationSec)) { rejectedDuration++; continue; }
    const s = scoreCandidate(track, cand, opts);
    if (!best || s.score > best.s.score) best = { candidate: cand, s };
  }
  const rejected = { version: rejectedVersion, duration: rejectedDuration, preview: rejectedPreview };
  if (!best) return { best: null, score: 0, rejected };
  return { best: best.s.score >= threshold ? best.candidate : null, score: best.s.score, detail: best.s, rejected };
}
