// "Моя волна" selection engine. Ported from the desktop app; pure functions.
//
// Signals, in the order they move the weight:
//  - favorites (catalog + online) and source likes;
//  - VK/Yandex recommendation pool (wavePool);
//  - chart/listener/playlist metrics and freshness;
//  - artist / genre affinity aggregated from the whole library;
//  - playlist co-occurrence with liked seeds;
//  - plays/completions/skips in the wave and explicit dislikes;
//  - recency damping so the same track does not loop back immediately;
//  - a novelty bonus for never-played tracks (tuned by the Знакомое/Новое mode).

const MAX_WEIGHT = 60;
// Mode profiles mirror the Yandex/VK wave controls: how much of the queue is
// allowed to be new-to-the-listener material vs. familiar favourites/plays.
export const WAVE_MODE_PROFILES = {
  familiar: { novelty: 0.15, freshShare: 0.16, discoveryShare: 0.18, diversity: 0.25 },
  balanced: { novelty: 0.5, freshShare: 0.5, discoveryShare: 0.5, diversity: 0.55 },
  fresh: { novelty: 0.85, freshShare: 0.84, discoveryShare: 0.82, diversity: 0.88 },
};
export const WAVE_MODE_KEYS = Object.keys(WAVE_MODE_PROFILES);
export function normalizeWaveMode(mode) {
  return typeof mode === 'string' && WAVE_MODE_PROFILES[mode] ? mode : '';
}
// Engine identity + reference weights so UI diagnostics and tests can explain
// which signal moved a recommendation. ARGUS-style decomposition: taste graph,
// short-term session state, context, seed intent, social layer, exploration.
export const WAVE_ENGINE_VERSION = 'argus-hybrid-5';
export const WAVE_SIGNAL_WEIGHTS = Object.freeze({
  favorite: 12,
  sourceLike: 5,
  seedTrackBoost: 6,
  seedQuotaShare: 0.6,
  socialArtist: 0.45,
  socialTrack: 0.4,
  socialGenre: 0.25,
  skipWeightStrong: 1.5,
  skipWeightSoft: 0.5,
  embedding: 2.2,
  learned: 1.2,
  recentShowDamping: 0.3,
  // VK-style popularity / social / freshness / length channels added in v0.9.19.
  popularity: 1.5,
  metricsHeat: 1.2,
  socialDirect: 1.4,
  durationFit: 0.8,
  freshness: 0.5,
});
const WAVE_FILTER_LANGS = new Set(['any', 'ru', 'en', 'other', 'none']);
const WAVE_FILTER_SOURCES = new Set(['vk', 'yandex', 'soundcloud', 'youtube']);
const REMIX_TITLE_RE = /\b(remix|rmx|mashup|slowed|sped\s*up|speed\s*up|nightcore|bass\s*boosted|8d(?:\s+audio)?|reverb|karaoke)\b/i;

// VK/Yandex-style wave filters: genre, mood and release era. Tracks imported
// from VK carry metrics.genreId; Yandex/search tracks fall back to genre names
// and title heuristics because their providers expose no mood field.
export const WAVE_GENRE_KEYS = ['pop', 'rap', 'rock', 'electronic', 'indie', 'metal', 'folk', 'phonk', 'jazz', 'funk', 'ambient', 'punk'];
export const WAVE_MOOD_KEYS = ['energetic', 'calm', 'happy', 'sad', 'romantic', 'focus', 'night'];
export const WAVE_ERA_KEYS = ['fresh', '2020s', '2010s', '2000s', '90s'];

const VK_GENRE_WAVE_KEYS = {
  1: ['pop'], 2: ['rap'], 3: ['rock', 'indie'], 4: ['rock'], 5: ['electronic'], 6: ['electronic'], 7: ['electronic'],
  8: [], 9: [], 10: ['metal'], 11: ['indie'], 14: ['jazz'], 16: ['folk'], 18: ['pop'], 19: ['electronic'],
  20: ['jazz'], 21: ['folk'], 22: ['rock', 'metal'], 24: ['electronic'], 27: ['electronic'], 28: ['electronic'],
  30: ['electronic'], 31: ['electronic'], 32: ['electronic'], 33: ['funk'], 34: ['electronic'], 35: ['jazz'],
  36: ['ambient'], 37: ['ambient'], 38: ['ambient'], 39: ['ambient', 'electronic'], 40: ['rock', 'indie'],
  41: ['rock', 'indie'], 42: ['jazz'], 43: ['rock', 'indie'], 44: ['rock', 'indie'], 46: ['rock', 'indie'],
  47: ['rock', 'indie'], 48: ['punk'], 49: ['punk'], 50: ['electronic'], 51: ['punk'], 59: ['pop', 'rock'],
  60: ['rock'], 64: ['metal'], 66: ['metal'], 72: ['metal'], 73: ['metal', 'punk'], 74: ['metal'],
};

const GENRE_NAME_RULES = [
  [/phonk|фонк/i, 'phonk'],
  [/\bpop\b|поп/i, 'pop'],
  [/\brap\b|\bhip[\s-]?hop\b|рэп|хип[\s-]?хоп|\btrap\b/i, 'rap'],
  [/metal|метал/i, 'metal'],
  [/punk|панк/i, 'punk'],
  [/indie|инди/i, 'indie'],
  [/rock|рок/i, 'rock'],
  [/electronic|electro|\bhouse\b|techno|\bdance\b|\bedm\b|trance|drum[\s-]?and[\s-]?bass|\bdnb\b|dubstep|synth|электрон/i, 'electronic'],
  [/jazz|джаз|blues|блюз|soul|соул/i, 'jazz'],
  [/funk|фанк/i, 'funk'],
  [/ambient|chill|эмбиент|lounge|downtempo/i, 'ambient'],
  [/folk|фолк|country/i, 'folk'],
];

const MOOD_GENRE_IDS = {
  energetic: [1, 2, 4, 5, 6, 7, 10, 18, 19, 22, 24, 27, 28, 31, 32, 33, 34, 48, 49, 50, 59, 64, 72, 73, 74],
  calm: [9, 14, 15, 16, 17, 20, 35, 36, 37, 38, 39, 54],
  happy: [1, 6, 18, 32, 33, 48, 59],
  sad: [20, 38, 39],
  romantic: [8, 9, 14, 35, 42],
  focus: [9, 15, 17, 36, 37, 38, 39, 54],
  night: [5, 24, 34, 36, 37, 38, 39],
};

const MOOD_KEYWORD_RULES = {
  energetic: [/(?:^|[\s([{«"'-])(?:dance|dancing|party|energy|power|run|workout|gym|fire|burn|jump)(?=$|[\s)\]}"'-])|танц|энерг|бег|спорт|огонь|прыг/i],
  calm: [/calm|relax|chill|sleep|dream|ocean|rain|soft|slow|acoustic|тих|спокой|расслаб|сон|дожд|мечт|мягк/i],
  happy: [/happy|sunshine|summer|smile|joy|holiday|celebrat|весел|радост|лето|солнц|улыб|счасть|праздн/i],
  sad: [/sad|lonely|tears?|crying|pain|hurt|miss(?:ing)?|goodbye|sorrow|lost|груст|печал|слез|боль|одинок|тоск|прощай|потер/i],
  romantic: [/love|kiss|heart|romance|darling|beloved|любов|любим|сердц|поцел|романт|милый|родн/i],
  focus: [/focus|study|work|lo[\s-]?fi|piano|concentrat|reading|учёб|учеб|работ|концентрац|пиано/i],
  night: [/night|midnight|moon|stars|nocturn|dark|ноч|полноч|луна|звезд|тёмн|темн/i],
};

const MOOD_LABEL_KEYS = {
  энергич: 'energetic', бодр: 'energetic', весёл: 'happy', весел: 'happy', радост: 'happy',
  спокой: 'calm', тих: 'calm', груст: 'sad', печал: 'sad', романт: 'romantic', любов: 'romantic',
  работ: 'focus', учёб: 'focus', учеб: 'focus', сосредоточ: 'focus', ноч: 'night', танц: 'energetic',
};

const INSTRUMENTAL_EN_RE = /instrumental|(?:^|\s|\()inst\.?(?=$|\s|\))|off[\s-]?vocal|no\s+vocals?|karaoke/i;
const INSTRUMENTAL_RU_RE = /без\s+слов|минус(?:овка)?|караоке/i;
// 30-second SoundCloud SNIP previews and VK/Yandex snippets are shorter than
// any real track the wave should play; discovery already uses the same floor.
export const MIN_WAVE_DURATION_MS = 45_000;

/**
 * True for preview/snippet entries: explicit preview flag, a duration that is
 * far below the full length, or a clip shorter than MIN_WAVE_DURATION_MS.
 * Unknown duration (0) stays eligible so old imported catalogs keep working.
 */
export function isPreviewTrack(track) {
  if (!track || typeof track !== 'object') return false;
  if (track.preview === true || (track.metrics && track.metrics.preview === true)) return true;
  const ms = Number(track.durationMs) || 0;
  const full = Number(track.fullDurationMs) || 0;
  if (full > 0 && ms > 0 && full - ms > 5000) return true;
  return ms > 0 && ms < MIN_WAVE_DURATION_MS;
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

/** Script-based language guess: ru (Cyrillic), en (Latin), other (rest). */
export function trackLanguage(track) {
  const explicit = String(
    (track && (track.language || track.lang || (track.metrics && (track.metrics.language || track.metrics.lang)))) || ''
  )
    .trim()
    .toLowerCase();
  if (explicit) {
    const head = explicit.split(/[-_]/)[0];
    if (head === 'ru' || head === 'rus' || head === 'russian' || head === 'рус' || head === 'русский') return 'ru';
    if (head === 'en' || head === 'eng' || head === 'english' || head === 'англ' || head === 'английский') return 'en';
    return 'other';
  }
  const countScript = (text) => {
    const out = { cyrillic: 0, latin: 0, other: 0 };
    for (const ch of String(text || '')) {
      const cp = ch.codePointAt(0);
      if (cp === undefined) continue;
      if ((cp >= 0x0400 && cp <= 0x052f) || (cp >= 0x2de0 && cp <= 0x2dff) || (cp >= 0xa640 && cp <= 0xa69f)) out.cyrillic++;
      else if ((cp >= 0x0041 && cp <= 0x005a) || (cp >= 0x0061 && cp <= 0x007a) || (cp >= 0x00c0 && cp <= 0x024f)) out.latin++;
      else if (
        (cp >= 0x0370 && cp <= 0x03ff) ||
        (cp >= 0x0530 && cp <= 0x058f) ||
        (cp >= 0x0590 && cp <= 0x05ff) ||
        (cp >= 0x0600 && cp <= 0x06ff) ||
        (cp >= 0x0900 && cp <= 0x097f) ||
        (cp >= 0x0e00 && cp <= 0x0e7f) ||
        (cp >= 0x10a0 && cp <= 0x10ff) ||
        (cp >= 0x3040 && cp <= 0x30ff) ||
        (cp >= 0x3400 && cp <= 0x4dbf) ||
        (cp >= 0x4e00 && cp <= 0x9fff) ||
        (cp >= 0xac00 && cp <= 0xd7af) ||
        (cp >= 0x1100 && cp <= 0x11ff)
      ) {
        out.other++;
      }
    }
    return out;
  };
  // Title carries the song's language; the artist name is often a Latin
  // transliteration (YOASOBI, Scriptonite) and only breaks ties. Technical
  // tags like "(Explicit)" or "(Remix)" are metadata, not song language.
  const titleText = String((track && track.title) || '').replace(
    /[([{][^)\]}]*(?:explicit|clean|remaster(?:ed)?|remix|rmx|cover|live|version|edit|mix|extended|radio|acoustic|instrumental|demo|bonus|deluxe|mono|stereo|slowed|sped\s*up|speed\s*up|nightcore|reverb|bass\s*boosted|official|video|audio|lyrics?|visualizer|hd|hq|4k)[^)\]}]*[)\]}]/gi,
    ' '
  );
  const titleCounts = countScript(titleText);
  const artistCounts = countScript(track && track.artist);
  const cyrillic = titleCounts.cyrillic * 3 + artistCounts.cyrillic;
  const latin = titleCounts.latin * 3 + artistCounts.latin;
  const other = titleCounts.other * 3 + artistCounts.other;
  const total = cyrillic + latin + other;
  if (!total) return 'other';
  if (cyrillic >= latin && cyrillic >= other) return 'ru';
  if (latin >= other) return 'en';
  return 'other';
}

function genreNames(track) {
  const m = (track && track.metrics) || {};
  const raw = [m.genre, m.genres, track && track.genre, track && track.genres];
  const out = [];
  for (const item of raw) {
    if (Array.isArray(item)) {
      for (const x of item) if (x) out.push(String(x));
    } else if (item) {
      out.push(String(item));
    }
  }
  return out;
}

/** Canonical VK-style genre keys for a track, from genreId/name/title heuristics. */
export function trackGenres(track) {
  if (!track || typeof track !== 'object') return [];
  const out = new Set();
  const m = track.metrics || {};
  const gid = Number(m.genreId);
  if (Number.isFinite(gid) && VK_GENRE_WAVE_KEYS[gid]) {
    for (const key of VK_GENRE_WAVE_KEYS[gid]) out.add(key);
  }
  for (const name of genreNames(track)) {
    for (const [re, key] of GENRE_NAME_RULES) if (re.test(name)) out.add(key);
  }
  if (/\bphonk\b|фонк/i.test(String(track.title || ''))) out.add('phonk');
  return [...out];
}

/** "Без слов": explicit flag, instrumental genre, or title/album markers. */
export function isInstrumentalTrack(track) {
  if (!track || typeof track !== 'object') return false;
  const m = track.metrics || {};
  if (track.instrumental === true || m.instrumental === true) return true;
  const lang = String(track.language || track.lang || m.language || m.lang || '').trim().toLowerCase();
  if (/^(inst|inst\.|instrumental|none|no[\s_-]?vocal|без\s+слов)$/.test(lang)) return true;
  if (Number(m.genreId) === 54) return true;
  for (const name of genreNames(track)) if (/instrumental|без слов/i.test(name)) return true;
  const title = String(track.title || '');
  return INSTRUMENTAL_EN_RE.test(title) || INSTRUMENTAL_RU_RE.test(title);
}

/** Canonical mood keys (VK/Yandex: energetic, calm, happy, sad, romantic, focus, night). */
export function trackMoods(track) {
  if (!track || typeof track !== 'object') return [];
  const out = new Set();
  const m = track.metrics || {};
  const gid = Number(m.genreId);
  if (Number.isFinite(gid)) {
    for (const [mood, ids] of Object.entries(MOOD_GENRE_IDS)) {
      if (ids.includes(gid)) out.add(mood);
    }
  }
  const genres = trackGenres(track);
  if (genres.includes('phonk')) {
    out.add('energetic');
    out.add('night');
  }
  if (genres.includes('metal') || genres.includes('rock') || genres.includes('rap') || genres.includes('punk') || genres.includes('electronic')) {
    out.add('energetic');
  }
  if (genres.includes('ambient')) {
    out.add('calm');
    out.add('focus');
    out.add('night');
  }
  if (genres.includes('jazz')) {
    out.add('calm');
    out.add('romantic');
  }
  if (genres.includes('folk') || genres.includes('indie')) out.add('calm');
  if (genres.includes('pop') || genres.includes('funk')) out.add('happy');
  const text = `${track.title || ''} ${track.album || ''}`;
  for (const [mood, res] of Object.entries(MOOD_KEYWORD_RULES)) {
    if (res.some((re) => re.test(text))) out.add(mood);
  }
  const explicitRaw = [m.mood, m.moods, track.mood, track.moods];
  for (const raw of explicitRaw) {
    const items = Array.isArray(raw) ? raw : raw ? [raw] : [];
    for (const item of items) {
      const value = String(item || '').trim().toLowerCase();
      if (!value) continue;
      if (WAVE_MOOD_KEYS.includes(value)) out.add(value);
      for (const [needle, mood] of Object.entries(MOOD_LABEL_KEYS)) {
        if (value.includes(needle)) out.add(mood);
      }
    }
  }
  return [...out];
}

/** Release year from metrics.year or metrics.date (unix seconds or ms), or 0. */
export function trackYear(track) {
  if (!track || typeof track !== 'object') return 0;
  const m = track.metrics || {};
  const explicit = Number(m.year ?? track.year);
  if (Number.isFinite(explicit) && explicit >= 1900 && explicit <= 2100) return Math.floor(explicit);
  const date = Number(m.date);
  if (Number.isFinite(date) && date > 0) {
    const ms = date > 1e12 ? date : date * 1000;
    const year = new Date(ms).getUTCFullYear();
    if (year >= 1900 && year <= 2100) return year;
  }
  return 0;
}

function matchesWaveEra(track, eras, nowMs) {
  const year = trackYear(track);
  const date = Number((track.metrics || {}).date);
  for (const era of eras) {
    if (era === 'fresh') {
      if (date > 0) {
        const ms = date > 1e12 ? date : date * 1000;
        const ageDays = (nowMs - ms) / 86_400_000;
        if (ageDays >= -1 && ageDays <= 730) return true;
      } else if (year > 0) {
        const nowYear = new Date(nowMs).getUTCFullYear();
        if (year >= nowYear - 1) return true;
      }
    } else if (era === '2020s' && year >= 2020 && year <= 2029) return true;
    else if (era === '2010s' && year >= 2010 && year <= 2019) return true;
    else if (era === '2000s' && year >= 2000 && year <= 2009) return true;
    else if (era === '90s' && year > 0 && year <= 1999) return true;
  }
  return false;
}

function normalizeKeyList(value, valid) {
  const list = Array.isArray(value) ? value : [];
  const out = [];
  for (const raw of list) {
    const key = String(raw || '').trim().toLowerCase();
    if (valid.has(key) && !out.includes(key)) out.push(key);
  }
  return out;
}

export function normalizeWaveFilters(raw) {
  const f = raw && typeof raw === 'object' ? raw : {};
  const langRaw = String(f.language || f.lang || 'any').trim().toLowerCase();
  const language = WAVE_FILTER_LANGS.has(langRaw) ? langRaw : 'any';
  const rawSources = Array.isArray(f.sources) ? f.sources : [];
  const sources = [...new Set(rawSources.map((s) => String(s || '').trim().toLowerCase()).filter((s) => WAVE_FILTER_SOURCES.has(s)))];
  const maxRaw = Number(f.maxDurationMin);
  const maxDurationMin = Number.isFinite(maxRaw) && maxRaw > 0 ? maxRaw : 0;
  return {
    language,
    genres: normalizeKeyList(f.genres, new Set(WAVE_GENRE_KEYS)),
    moods: normalizeKeyList(f.moods, new Set(WAVE_MOOD_KEYS)),
    eras: normalizeKeyList(f.eras, new Set(WAVE_ERA_KEYS)),
    hideExplicit: !!f.hideExplicit,
    hideRemixes: !!f.hideRemixes,
    maxDurationMin,
    sources,
  };
}

function passesWaveFilters(track, filters, now = Date.now()) {
  if (!track) return false;
  if (isPreviewTrack(track)) return false;
  const instrumental = isInstrumentalTrack(track);
  if (filters.language === 'none') {
    if (!instrumental) return false;
  } else if (filters.language !== 'any') {
    if (instrumental || trackLanguage(track) !== filters.language) return false;
  }
  if (filters.genres.length) {
    const genres = trackGenres(track);
    if (!filters.genres.some((g) => genres.includes(g))) return false;
  }
  if (filters.moods.length) {
    const moods = trackMoods(track);
    if (!filters.moods.some((m) => moods.includes(m))) return false;
  }
  if (filters.eras.length && !matchesWaveEra(track, filters.eras, now)) return false;
  if (filters.hideExplicit) {
    const title = String(track.title || '');
    if (track.explicit === true || (track.metrics && track.metrics.explicit) || /\bexplicit\b/i.test(title)) return false;
  }
  if (filters.hideRemixes && REMIX_TITLE_RE.test(String(track.title || ''))) return false;
  if (filters.maxDurationMin > 0) {
    const ms = Number(track.durationMs) || 0;
    if (ms > 0 && ms > filters.maxDurationMin * 60_000) return false;
  }
  if (filters.sources.length) {
    const src = String(track.source || '').trim().toLowerCase();
    if (!filters.sources.includes(src)) return false;
  }
  return true;
}

export function matchesWaveFilters(track, filters, { now = Date.now() } = {}) {
  return passesWaveFilters(track, normalizeWaveFilters(filters), now);
}

// Progressive fallback tiers for "Моя волна". Mood is the softest signal, then
// era, genre, language, duration and the quality/source flags. Every tier keeps
// the constraints above it, so an impossible combination (rap + calm) still
// yields rap tracks instead of an empty queue, while the selected chips stay
// untouched in the UI and the hint names what was softened.
const WAVE_RELAX_STEPS = [
  { key: 'moods', active: (f) => f.moods.length > 0, clear: { moods: [] } },
  { key: 'eras', active: (f) => f.eras.length > 0, clear: { eras: [] } },
  { key: 'genres', active: (f) => f.genres.length > 0, clear: { genres: [] } },
  { key: 'language', active: (f) => f.language !== 'any', clear: { language: 'any' } },
  { key: 'maxDurationMin', active: (f) => f.maxDurationMin > 0, clear: { maxDurationMin: 0 } },
  { key: 'hideRemixes', active: (f) => f.hideRemixes, clear: { hideRemixes: false } },
  { key: 'sources', active: (f) => f.sources.length > 0, clear: { sources: [] } },
  { key: 'hideExplicit', active: (f) => f.hideExplicit, clear: { hideExplicit: false } },
];

/** Ordered filter relaxation tiers: index 0 is strict, each next drops one constraint. */
export function waveFilterTiers(filters) {
  const base = normalizeWaveFilters(filters);
  const tiers = [{ filter: base, dropped: [] }];
  let current = base;
  for (const step of WAVE_RELAX_STEPS) {
    if (!step.active(current)) continue;
    current = { ...current, ...step.clear };
    tiers.push({ filter: current, dropped: [...tiers[tiers.length - 1].dropped, step.key] });
  }
  return tiers;
}

/**
 * Choose the strictest tier that can play at least one non-disliked track.
 * Falls back to the first non-empty tier when every match is disliked, and to
 * the strict tier when the catalog has no playable tracks at all.
 */
export function pickWaveFilterTier(tracks, filters, { now = Date.now(), dislikes = [] } = {}) {
  const list = (Array.isArray(tracks) ? tracks : Object.values(tracks || {}))
    .filter((t) => t && typeof t === 'object')
    .map((t, i) => (t.id || t.id === 0 ? t : { ...t, id: `__idx_${i}` }));
  const disliked = new Set((dislikes || []).map(String));
  const tiers = waveFilterTiers(filters);
  let firstNonEmpty = null;
  for (const tier of tiers) {
    const matching = list.filter((t) => passesWaveFilters(t, tier.filter, now));
    if (!matching.length) continue;
    if (!firstNonEmpty) firstNonEmpty = tier;
    if (matching.some((t) => !disliked.has(String(t.id)))) return tier;
  }
  return firstNonEmpty || tiers[0];
}

/** 0..1 logarithmic normalization; values <= 0 give 0. */
function logNorm(value, scale) {
  const v = Number(value) || 0;
  if (v <= 0) return 0;
  const s = Math.max(2, Number(scale) || 2);
  return clamp(Math.log10(1 + v) / Math.log10(1 + s), 0, 1);
}

function artistKey(track) {
  return String((track && track.artist) || '').trim().toLowerCase();
}

function genreKey(track) {
  const g = track && track.metrics && track.metrics.genreId;
  return g === undefined || g === null || g === '' ? '' : String(g);
}

/** Every genre signal a track carries: VK genreId plus canonical keys from names/title. */
function genreKeysOf(track) {
  const out = [];
  const g = genreKey(track);
  if (g) out.push(g);
  for (const name of trackGenres(track)) {
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

/** Primary genre label used for diversity caps and sequence spacing. */
function primaryGenre(track) {
  return genreKey(track) || trackGenres(track)[0] || '';
}

function playlistTrackIds(playlist) {
  return Array.isArray(playlist && playlist.trackIds) ? playlist.trackIds : [];
}

function collectDislikes(data) {
  const out = new Set();
  for (const id of (data && data.dislikes) || []) {
    if (id !== undefined && id !== null && id !== '') out.add(String(id));
  }
  for (const id of (data && data.waveDisliked) || []) {
    if (id !== undefined && id !== null && id !== '') out.add(String(id));
  }
  return out;
}

/* ------------------------------------------------------------------ */
/*  ARGUS feature space: sparse track vectors + hashed embeddings       */
/* ------------------------------------------------------------------ */
const EMBEDDING_DIMS = 32;
const ENERGETIC_GENRES = new Set(['rock', 'metal', 'electronic', 'rap', 'punk', 'phonk', 'funk']);

/**
 * Sparse, named feature vector for one track: genre, mood, language, era,
 * artist, tempo and energy buckets, instrumental flag, length and provenance.
 * Values are fixed small numbers so a linear model can learn over them and
 * explanations can name exactly which feature moved the score.
 */
export function trackFeatureVector(track) {
  if (!track || typeof track !== 'object') return {};
  const m = track.metrics || {};
  const vec = {};
  const put = (key, value) => {
    if (!key || !Number.isFinite(value) || value === 0) return;
    vec[key] = (vec[key] || 0) + value;
  };
  for (const g of genreKeysOf(track)) put(`genre:${g}`, 1);
  const moods = trackMoods(track);
  for (const mood of moods) put(`mood:${mood}`, 0.8);
  const lang = trackLanguage(track);
  if (lang) put(`lang:${lang}`, 0.4);
  const year = trackYear(track);
  if (year) {
    const era = year >= 2023 ? 'fresh' : year >= 2020 ? '2020s' : year >= 2010 ? '2010s' : year >= 2000 ? '2000s' : '90s';
    put(`era:${era}`, 0.5);
  }
  const a = artistKey(track);
  if (a) put(`artist:${a}`, 0.6);

  let tempo = Number(m.bpm ?? m.tempo);
  if (Number.isFinite(tempo) && tempo > 0) tempo = clamp((tempo - 60) / 120, 0, 1);
  else if (moods.includes('energetic')) tempo = 0.78;
  else if (moods.includes('calm') || moods.includes('night')) tempo = 0.28;
  else if (moods.includes('happy')) tempo = 0.62;
  else tempo = 0.5;
  put('tempo', tempo);
  put('tempo:fast', tempo >= 0.66 ? 1 : 0);
  put('tempo:slow', tempo <= 0.34 ? 1 : 0);

  let energy = Number(m.energy);
  if (!Number.isFinite(energy)) {
    const gs = genreKeysOf(track);
    energy =
      0.5 +
      (moods.includes('energetic') ? 0.3 : 0) +
      (gs.some((g) => ENERGETIC_GENRES.has(g)) ? 0.15 : 0) -
      (moods.includes('calm') ? 0.3 : 0) -
      (gs.includes('ambient') ? 0.15 : 0);
  }
  energy = clamp(energy, 0, 1);
  put('energy', energy);
  put('energy:high', energy >= 0.66 ? 1 : 0);
  put('energy:low', energy <= 0.34 ? 1 : 0);
  if (isInstrumentalTrack(track)) put('instrumental', 0.5);
  const dur = Number(track && track.durationMs) || 0;
  if (dur > 0) put('length', clamp(dur / 600_000, 0, 1));
  if (m.recommended) put('source:recommended', 0.4);
  const tm = trackMetrics(track);
  if (tm.popularity) {
    put('popularity', tm.popularity);
    put('popularity:high', tm.popularity >= 0.66 ? 1 : 0);
    put('popularity:low', tm.popularity <= 0.2 ? 1 : 0);
  }
  if (tm.social) {
    put('social', tm.social);
    put('social:high', tm.social >= 0.5 ? 1 : 0);
  }
  if (tm.fresh) {
    put('fresh', tm.fresh);
    put('fresh:new', tm.fresh >= 0.6 ? 1 : 0);
  }
  if (tm.durationFit !== 0.5) put('duration', tm.durationFit);
  if (tm.sourceLiked) put('source:liked', 0.6);
  if (tm.hq) put('quality:hq', 0.3);
  if (tm.hasLyrics) put('lyrics', 0.3);
  return vec;
}

function fnv1a(text) {
  let hash = 2166136261;
  for (const ch of String(text)) {
    hash ^= ch.codePointAt(0);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

function normalizeVector(vec) {
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  return vec.map((v) => Math.round((v / norm) * 10000) / 10000);
}

/**
 * Deterministic 32-dimension hashed embedding from text metadata (title,
 * artist, album, genre words) projected with the sparse feature vector. No
 * external model: same track always gets the same vector, similar titles and
 * tags land near each other in cosine space.
 */
export function trackEmbedding(track, dims = EMBEDDING_DIMS) {
  const size = Math.max(4, Math.floor(Number(dims) || EMBEDDING_DIMS));
  const vec = new Array(size).fill(0);
  const m = (track && track.metrics) || {};
  const text = [track && track.title, track && track.artist, track && track.album, m.genre]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  for (const token of text.split(/[^a-zа-яё0-9]+/i)) {
    if (token.length < 2) continue;
    const h = fnv1a(token);
    vec[h % size] += h & 0x100 ? 1 : -1;
  }
  for (const [key, value] of Object.entries(trackFeatureVector(track))) {
    const h = fnv1a(key);
    vec[h % size] += (h & 0x100 ? 1 : -1) * value * 0.6;
  }
  return normalizeVector(vec);
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || !b.length) return 0;
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    const x = Number(a[i]) || 0;
    const y = Number(b[i]) || 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (!(na > 0) || !(nb > 0)) return 0;
  return dot / Math.sqrt(na * nb);
}

/**
 * Radio transition score between two tracks in [0, 1]. Cosine similarity in
 * the ARGUS embedding space is the base; explicit artist spacing, shared
 * genre/mood and language continuity polish the handoff so consecutive queue
 * rows flow like a VK radio stream instead of random weight order.
 */
export function trackTransitionScore(a, b) {
  if (!a || !b) return 0.5;
  if (a.id !== undefined && b.id !== undefined && String(a.id) === String(b.id)) return 0;
  const sim = cosineSimilarity(trackEmbedding(a), trackEmbedding(b));
  let score = clamp((sim + 1) / 2, 0, 1);
  const artistA = artistKey(a);
  const artistB = artistKey(b);
  if (artistA && artistB && artistA === artistB) score -= 0.55;
  const ga = genreKeysOf(a);
  const gb = genreKeysOf(b);
  if (ga.length && gb.length) score += ga.some((g) => gb.includes(g)) ? 0.12 : -0.08;
  const ma = trackMoods(a);
  const mb = trackMoods(b);
  if (ma.length && mb.length) score += ma.some((m) => mb.includes(m)) ? 0.08 : -0.04;
  const la = trackLanguage(a);
  const lb = trackLanguage(b);
  if (la !== lb && la !== 'none' && lb !== 'none') score -= 0.05;
  return clamp(score, 0, 1);
}

/**
 * Smooth a generated wave batch into a radio-like sequence. The greedy scan
 * looks `lookahead` rows ahead from the previous track (the queue tail anchor
 * for appended batches) and:
 *  - always pulls a different artist next when the current pick repeats the
 *    previous artist and any alternative exists in the window;
 *  - swaps in a clearly better transition (score margin 0.07) otherwise.
 * The batch itself is never dropped, extended or duplicated: same tracks,
 * better order. deterministic for tests.
 */
export function smoothWaveSequence(tracks, { anchor = null, lookahead = 6 } = {}) {
  const out = (Array.isArray(tracks) ? tracks : []).filter((t) => t && typeof t === 'object');
  if (out.length < 2) return out.slice();
  const win = Math.max(1, Math.min(12, Math.floor(Number(lookahead) || 6)));
  let prev = anchor && typeof anchor === 'object' ? anchor : null;
  for (let i = 0; i < out.length; i++) {
    const cur = out[i];
    if (!prev) {
      prev = cur;
      continue;
    }
    const prevArtist = artistKey(prev);
    const curArtist = artistKey(cur);
    const curRepeatsArtist = !!prevArtist && curArtist === prevArtist;
    const curScore = trackTransitionScore(prev, cur);
    let bestJ = -1;
    let bestScore = curScore;
    const end = Math.min(out.length, i + win + 1);
    for (let j = i + 1; j < end; j++) {
      const cand = out[j];
      const candArtist = artistKey(cand);
      if (prevArtist && candArtist === prevArtist) continue;
      const score = trackTransitionScore(prev, cand);
      if (score > bestScore) {
        bestScore = score;
        bestJ = j;
      }
    }
    if (
      bestJ >= 0 &&
      (curRepeatsArtist ? bestScore >= curScore || !curArtist : bestScore >= curScore + 0.07)
    ) {
      const tmp = out[i];
      out[i] = out[bestJ];
      out[bestJ] = tmp;
    }
    prev = out[i];
  }
  return out;
}

/* ------------------------------------------------------------------ */
/*  Online learning: per-user linear preference model over features     */
/* ------------------------------------------------------------------ */
export const WAVE_MODEL_VERSION = 1;
const WAVE_FEEDBACK_TARGETS = {
  like: 1,
  favorite: 1,
  completion: 1,
  complete: 1,
  trackFinished: 1,
  play: 0.65,
  skip: 0,
  earlySkip: 0,
  unlike: 0,
  dislike: 0,
};

export function defaultWaveModel() {
  return { v: WAVE_MODEL_VERSION, weights: {}, bias: 0, updates: 0, updatedAt: 0 };
}

export function normalizeWaveModel(raw) {
  const base = defaultWaveModel();
  if (!raw || typeof raw !== 'object') return base;
  const weights = {};
  const src = raw.weights && typeof raw.weights === 'object' ? raw.weights : {};
  for (const [key, value] of Object.entries(src)) {
    const n = Number(value);
    if (Number.isFinite(n) && n !== 0) weights[String(key)] = clamp(n, -4, 4);
  }
  const bias = Number(raw.bias);
  return {
    v: WAVE_MODEL_VERSION,
    weights,
    bias: Number.isFinite(bias) ? clamp(bias, -4, 4) : 0,
    updates: Math.max(0, Math.floor(Number(raw.updates) || 0)),
    updatedAt: Number(raw.updatedAt) || 0,
  };
}

function sigmoid(z) {
  return 1 / (1 + Math.exp(-clamp(z, -30, 30)));
}

function featureDot(weights, feature) {
  let z = 0;
  for (const [key, value] of Object.entries(feature)) z += (weights[key] || 0) * value;
  return z;
}

/** P(like) predicted by the learned per-user model for one track. */
export function waveModelPredict(model, track) {
  const m = normalizeWaveModel(model);
  const feature = trackFeatureVector(track);
  const logit = m.bias + featureDot(m.weights, feature);
  return { probability: sigmoid(logit), logit, trained: m.updates > 0, feature };
}

/** Signed learned contribution in -1..1 (0 when the model has no updates yet). */
export function waveModelContribution(model, track) {
  const p = waveModelPredict(model, track);
  if (!p.trained) return 0;
  return (p.probability - 0.5) * 2;
}

/**
 * One online gradient step (logistic loss): positive events pull weights
 * toward the track's features, skips/unlikes pull away. Early skips weigh more.
 * Pure: returns a new model object, never mutates the previous one.
 */
export function learnWaveFeedback(model, track, event, { strength = 1, lr = 0.06, ratio = null, now = Date.now() } = {}) {
  const base = normalizeWaveModel(model);
  const key = String(event || '').trim();
  if (!track || !Object.prototype.hasOwnProperty.call(WAVE_FEEDBACK_TARGETS, key)) return base;
  let target = WAVE_FEEDBACK_TARGETS[key];
  let scale = Math.max(0, Number(strength) || 0);
  if (key === 'play') scale *= 0.35;
  else if (key === 'dislike') scale *= 1.4;
  else if (key === 'unlike') scale *= 0.9;
  else if (key === 'like') scale *= 1.2;
  if (key === 'skip' || key === 'earlySkip') {
    const r = ratio === null || ratio === undefined || ratio === '' ? null : Number(ratio);
    const early = key === 'earlySkip' || (Number.isFinite(r) && r >= 0 && r < 0.25);
    target = 0;
    scale = Math.max(0.2, scale) * (early ? WAVE_SIGNAL_WEIGHTS.skipWeightStrong : WAVE_SIGNAL_WEIGHTS.skipWeightSoft + 0.3);
  }
  if (!(scale > 0)) return base;
  const feature = trackFeatureVector(track);
  const weights = { ...base.weights };
  let bias = base.bias;
  const pred = sigmoid(bias + featureDot(weights, feature));
  const delta = clamp((target - pred) * clamp(lr, 0.001, 0.5) * scale, -0.5, 0.5);
  bias = clamp(bias + delta, -4, 4);
  for (const [k, x] of Object.entries(feature)) {
    weights[k] = clamp((weights[k] || 0) + delta * x, -4, 4);
  }
  return { v: WAVE_MODEL_VERSION, weights, bias, updates: base.updates + 1, updatedAt: Number(now) || Date.now() };
}

/**
 * Build taste profile maps from catalog signals.
 * Returns { artist, genre, cooccurrence, moods, social, embedding } where
 * values are already scaled bonuses for a single track.
 */
function buildAffinity(data, nowMs = Date.now()) {
  const tracks = (data && data.tracks) || {};
  const playlists = (data && data.playlists) || [];
  const favorites = new Set((data && data.favorites) || []);
  const wavePool = (data && data.wavePool) || {};
  const stats = (data && data.waveStats) || {};
  const disliked = collectDislikes(data);
  const now = Number(nowMs) || Date.now();
  const social = buildSocialProfile(data);
  const embedRaw = new Array(EMBEDDING_DIMS).fill(0);
  let embedMass = 0;

  const artistRaw = new Map();
  const genreRaw = new Map();
  const moodRaw = new Map();
  const add = (map, key, value) => {
    if (!key || !value) return;
    map.set(key, (map.get(key) || 0) + value);
  };

  const seedIds = new Set();
  for (const [id, t] of Object.entries(tracks)) {
    if (!t) continue;
    const m = t.metrics || {};
    const st = stats[id] || {};
    const a = artistKey(t);
    const g = genreKey(t);
    let seed = 0;
    const isDisliked = disliked.has(id) || (Number(st.dislikes) || 0) > 0;
    if (!isDisliked) {
      if (favorites.has(id)) {
        seed += 4;
        seedIds.add(id);
      }
      if (m.sourceLiked || m.vkLike) {
        seed += 2.5;
        seedIds.add(id);
      }
    }
    if (m.chartPosition) seed += clamp(1 - (Number(m.chartPosition) || 100) / 100, 0, 1) * 1.2;
    const plays = Number(st.plays) || 0;
    const completions = Number(st.completions) || 0;
    const skips = Number(st.skips) || 0;
    const skipLoad = Math.max(skips, Number(st.skipWeight) || 0);
    if (completions) seed += Math.min(2, Math.log2(1 + completions) * 0.8);
    if (plays) seed += Math.min(1, Math.log2(1 + plays) * 0.35);
    // Finished-vs-started ratio is a stronger taste signal than raw plays:
    // an artist the listener completes lifts its neighbours, one that gets
    // skipped halfway drops them.
    if (plays >= 2) {
      const ratio = clamp(completions / plays, 0, 1);
      seed += (ratio - 0.5) * 1.8;
      seed -= clamp(skipLoad / plays, 0, 1) * 1.2;
    }
    if (wavePool[id]) seed += 0.4;
    // Skips say the artist is not a good fit; keep the contribution negative so it can reduce affinity.
    if (skipLoad) seed -= Math.min(2.5, skipLoad * 0.9);
    // Explicit unlike is a stronger negative reaction than a passive skip,
    // but it decays so a single mis-tap does not bury the artist forever.
    const lastUnlikedAt = Number(st.lastUnlikedAt) || 0;
    if (lastUnlikedAt) {
      const days = (now - lastUnlikedAt) / 86_400_000;
      if (days >= 0 && days < 2) seed -= 1.8;
      else if (days < 14) seed -= 0.7;
    }
    const lastLikedAt = Number(st.lastLikedAt) || 0;
    if (lastLikedAt) {
      const days = (now - lastLikedAt) / 86_400_000;
      if (days >= 0 && days < 3) seed += 0.7;
      else if (days < 14) seed += 0.25;
    }
    const lastSkippedAt = Number(st.lastSkippedAt) || 0;
    if (lastSkippedAt) {
      const days = (now - lastSkippedAt) / 86_400_000;
      if (days >= 0 && days < 1) seed -= 1.6;
      else if (days < 3) seed -= 0.8;
      else if (days < 7) seed -= 0.35;
    }
    const lastCompletedAt = Number(st.lastCompletedAt) || 0;
    if (lastCompletedAt) {
      const days = (now - lastCompletedAt) / 86_400_000;
      if (days >= 0 && days < 3) seed += 0.8;
      else if (days < 10) seed += 0.35;
    }
    const dislikeCount = (disliked.has(id) ? 1 : 0) + Math.max(0, Number(st.dislikes) || 0);
    if (dislikeCount) seed -= Math.min(7, dislikeCount * 3.5);
    add(artistRaw, a, seed);
    // Spread the genre signal across the VK genreId and canonical genre keys
    // so a rock track with no genreId still feeds the rock affinity map.
    for (const gk of genreKeysOf(t)) add(genreRaw, gk, seed * 0.6);
    // Mood affinity: completed/energetic tracks nudge the wave toward their moods.
    if (seed > 0) {
      for (const mood of trackMoods(t)) add(moodRaw, mood, seed * 0.25);
      // Taste centroid in embedding space: the weighted sum of tracks the
      // listener liked, completed or favourited. Cosine similarity to this
      // vector is the "sounds like your taste" signal.
      const emb = trackEmbedding(t);
      for (let i = 0; i < EMBEDDING_DIMS; i++) embedRaw[i] += emb[i] * seed;
      embedMass += seed;
    }
  }

  const artist = new Map();
  for (const [key, raw] of artistRaw) artist.set(key, clamp(raw * 0.4, -1.8, 4));
  const genre = new Map();
  for (const [key, raw] of genreRaw) genre.set(key, clamp(raw * 0.3, -1.2, 1.6));
  const moods = new Map();
  for (const [key, raw] of moodRaw) moods.set(key, clamp(raw * 0.2, -0.8, 0.8));

  // Co-occurrence: tracks sharing playlists with liked/favorite seeds get a bonus.
  const coocRaw = new Map();
  for (const p of playlists) {
    const ids = playlistTrackIds(p).filter((id) => tracks[id]);
    if (!ids.length) continue;
    const seedsInPlaylist = ids.filter((id) => (seedIds.has(id) || favorites.has(id)) && !disliked.has(id)).length;
    if (!seedsInPlaylist) continue;
    const quality = 0.5 + Math.min(1, Math.log2(1 + seedsInPlaylist) * 0.35);
    for (const id of ids) {
      if (disliked.has(id)) continue;
      coocRaw.set(id, (coocRaw.get(id) || 0) + quality);
    }
  }
  const cooccurrence = new Map();
  for (const [id, raw] of coocRaw) cooccurrence.set(id, clamp(raw * 0.55, 0, 2.6));

  const embedding = embedMass > 0 ? normalizeVector(embedRaw) : null;
  return { artist, genre, cooccurrence, moods, social, embedding };
}

/** Mood that fits the hour of the day for gentle time-of-day blending. */
export function moodForHour(hour) {
  if (hour === null || hour === undefined || hour === '') return '';
  const h = Number(hour);
  if (!Number.isFinite(h)) return '';
  const hh = ((Math.floor(h) % 24) + 24) % 24;
  if (hh >= 22 || hh < 6) return 'night';
  if (hh >= 6 && hh < 11) return 'energetic';
  if (hh >= 11 && hh < 17) return 'happy';
  if (hh >= 17 && hh < 20) return 'calm';
  return 'romantic';
}

/** Coarse daypart for contextual context vectors (ARGUS-style context signal). */
export function daypartForHour(hour) {
  if (hour === null || hour === undefined || hour === '') return '';
  const h = Number(hour);
  if (!Number.isFinite(h)) return '';
  const hh = ((Math.floor(h) % 24) + 24) % 24;
  if (hh >= 22 || hh < 6) return 'night';
  if (hh < 11) return 'morning';
  if (hh < 17) return 'day';
  return 'evening';
}

export function normalizeWaveContext(context) {
  const c = context && typeof context === 'object' ? context : {};
  let hour = null;
  if (c.hour !== null && c.hour !== undefined && c.hour !== '') {
    const h = Number(c.hour);
    if (Number.isFinite(h)) hour = ((Math.floor(h) % 24) + 24) % 24;
  }
  const skipStreak = Math.max(0, Math.floor(Number(c.skipStreak) || 0));
  const recentSkips = Math.max(0, Math.floor(Number(c.recentSkips) || 0));
  const recentCompletions = Math.max(0, Math.floor(Number(c.recentCompletions) || 0));
  const trend = skipStreak >= 3 ? 'stabilize' : recentCompletions >= 2 ? 'explore' : 'neutral';
  return {
    hour,
    daypart: hour === null ? '' : daypartForHour(hour),
    skipStreak,
    recentSkips,
    recentCompletions,
    trend,
    device: String(c.device || ''),
    lastTrackId: c.lastTrackId === undefined || c.lastTrackId === null ? '' : String(c.lastTrackId),
    lastArtist: String(c.lastArtist || '').trim().toLowerCase(),
    recentArtists: Array.isArray(c.recentArtists) ? c.recentArtists : [],
    weekday: c.weekday === undefined || c.weekday === null ? null : Number(c.weekday),
    isWeekend: c.isWeekend === true,
  };
}

function albumKey(track) {
  return String((track && track.album) || '').trim().toLowerCase();
}

function cleanText(value) {
  return String(value ?? '').trim();
}

/**
 * Normalize a wave seed to one of track | artist | album | playlist.
 * Accepts a raw track id, a stored seed object, or a partial object; resolves
 * artist/album/title metadata from the catalog when available.
 */
export function normalizeWaveSeed(seed, data = null) {
  if (!seed) return null;
  const tracks = (data && data.tracks) || {};
  let raw = seed;
  if (typeof raw === 'string' || typeof raw === 'number') raw = { kind: 'track', trackId: String(raw) };
  if (!raw || typeof raw !== 'object') return null;
  let kind = cleanText(raw.kind).toLowerCase();
  if (!['track', 'artist', 'album', 'playlist'].includes(kind)) {
    if (raw.trackId !== undefined && raw.trackId !== null && raw.trackId !== '') kind = 'track';
    else if (raw.playlistId !== undefined && raw.playlistId !== null && raw.playlistId !== '') kind = 'playlist';
    else if (cleanText(raw.album)) kind = 'album';
    else if (cleanText(raw.artist)) kind = 'artist';
    else return null;
  }
  const out = { kind };
  if (kind === 'track') {
    const trackId = cleanText(raw.trackId ?? raw.id);
    if (!trackId) return null;
    out.trackId = trackId;
    let t = tracks[trackId];
    if (!t) {
      for (const [key, value] of Object.entries(tracks)) {
        if (value && String(value.id || key) === trackId) {
          t = value;
          break;
        }
      }
    }
    const tr = t || {};
    out.artist = cleanText(raw.artist || tr.artist);
    out.album = cleanText(raw.album || tr.album);
    out.title = cleanText(raw.title || tr.title);
    out.albumId = cleanText(raw.albumId || (tr.metrics && tr.metrics.yandexAlbumId) || '');
    out.artistId = cleanText(
      raw.artistId || (tr.metrics && (tr.metrics.yandexArtistId || tr.metrics.vkArtistId || tr.metrics.artistId)) || ''
    );
    out.source = cleanText(raw.source || tr.source || '');
  } else if (kind === 'artist') {
    out.artist = cleanText(raw.artist || raw.title);
    if (!out.artist) return null;
    out.title = out.artist;
    out.artistId = cleanText(raw.artistId || '');
  } else if (kind === 'album') {
    out.album = cleanText(raw.album || raw.title);
    if (!out.album) return null;
    out.artist = cleanText(raw.artist);
    out.title = out.album;
    out.albumId = cleanText(raw.albumId || '');
  } else {
    const playlistId = cleanText(raw.playlistId ?? raw.id);
    if (!playlistId) return null;
    out.playlistId = playlistId;
    out.title = cleanText(raw.title || raw.playlistTitle || '');
  }
  return out;
}

export function waveSeedLabel(seed, data = null) {
  const s = normalizeWaveSeed(seed, data);
  if (!s) return '';
  if (s.kind === 'track') {
    const name = s.title && s.artist ? `${s.title} — ${s.artist}` : s.title || s.artist || 'трек';
    return `Волна от трека: ${name}`;
  }
  if (s.kind === 'artist') return `Волна от артиста: ${s.artist}`;
  if (s.kind === 'album') return `Волна от альбома: ${s.album}${s.artist ? ` — ${s.artist}` : ''}`;
  return `Волна от плейлиста${s.title ? `: ${s.title}` : ''}`;
}

function hasShared(listA, listB) {
  if (!listA || !listB || !listA.length || !listB.length) return false;
  for (const item of listA) if (listB.includes(item)) return true;
  return false;
}

function buildSeedContext(seed, data) {
  const s = normalizeWaveSeed(seed, data);
  if (!s) return null;
  const tracks = (data && data.tracks) || {};
  const all = Object.entries(tracks)
    .filter(([, t]) => t && typeof t === 'object')
    .map(([id, t]) => ({ ...t, id: t.id || id }));
  const byId = new Map(all.map((t) => [String(t.id), t]));
  const ctx = {
    ...s,
    artists: new Set(),
    albums: new Set(),
    playlistIds: new Set(),
    relatedIds: new Set(),
    genreKeys: [],
    moods: [],
  };
  const addGenresAndMoods = (t) => {
    for (const g of genreKeysOf(t)) if (g && !ctx.genreKeys.includes(g)) ctx.genreKeys.push(g);
    for (const m of trackMoods(t)) if (m && !ctx.moods.includes(m)) ctx.moods.push(m);
  };
  if (s.kind === 'track') {
    const t = byId.get(String(s.trackId));
    if (t) {
      addGenresAndMoods(t);
      const a = artistKey(t);
      if (a) ctx.artists.add(a);
      const al = albumKey(t);
      if (al) ctx.albums.add(al);
    }
    if (s.artist) ctx.artists.add(s.artist.toLowerCase());
    if (s.album) ctx.albums.add(s.album.toLowerCase());
    for (const p of (data && data.playlists) || []) {
      const ids = playlistTrackIds(p).map(String);
      if (ids.includes(String(s.trackId))) {
        for (const id of ids) if (id !== String(s.trackId)) ctx.playlistIds.add(id);
      }
    }
  } else if (s.kind === 'artist') {
    const key = s.artist.toLowerCase();
    ctx.artists.add(key);
    for (const t of all) {
      if (artistKey(t) === key) addGenresAndMoods(t);
    }
    for (const p of (data && data.playlists) || []) {
      const ids = playlistTrackIds(p).map(String);
      if (ids.some((id) => (artistKey(byId.get(id) || {}) || '') === key)) {
        for (const id of ids) {
          const t = byId.get(id);
          if (t && artistKey(t) !== key) ctx.relatedIds.add(id);
        }
      }
    }
  } else if (s.kind === 'album') {
    const al = s.album.toLowerCase();
    const artist = (s.artist || '').toLowerCase();
    ctx.albums.add(al);
    if (artist) ctx.artists.add(artist);
    for (const t of all) {
      if (albumKey(t) === al && (!artist || artistKey(t) === artist)) addGenresAndMoods(t);
    }
  } else if (s.kind === 'playlist') {
    const pl = ((data && data.playlists) || []).find((p) => p && String(p.id) === String(s.playlistId));
    if (pl) {
      for (const rawId of playlistTrackIds(pl)) {
        const id = String(rawId);
        ctx.playlistIds.add(id);
        const t = byId.get(id);
        if (!t) continue;
        const a = artistKey(t);
        if (a) ctx.artists.add(a);
        const al = albumKey(t);
        if (al) ctx.albums.add(al);
        addGenresAndMoods(t);
      }
    }
  }
  return ctx;
}

function seedContextScore(track, ctx) {
  if (!track || !ctx) return 0;
  const id = String(track.id ?? '');
  const a = artistKey(track);
  const al = albumKey(track);
  if (ctx.kind === 'track') {
    if (id === String(ctx.trackId)) return 1;
    let raw = 0;
    if (a && ctx.artists.has(a)) raw += 1;
    if (al && ctx.albums.has(al)) raw += 1;
    if (ctx.playlistIds.has(id)) raw += 0.9;
    if (hasShared(genreKeysOf(track), ctx.genreKeys)) raw += 0.55;
    if (hasShared(trackMoods(track), ctx.moods)) raw += 0.3;
    return clamp(raw / 2.2, 0, 1);
  }
  if (ctx.kind === 'artist') {
    if (a && ctx.artists.has(a)) return 1;
    let raw = 0;
    if (ctx.relatedIds.has(id)) raw += 0.55;
    if (hasShared(genreKeysOf(track), ctx.genreKeys)) raw += 0.55;
    if (hasShared(trackMoods(track), ctx.moods)) raw += 0.25;
    return clamp(raw, 0, 0.85);
  }
  if (ctx.kind === 'album') {
    if (al && ctx.albums.has(al) && (!ctx.artists.size || ctx.artists.has(a))) return 1;
    let raw = 0;
    if (a && ctx.artists.has(a)) raw += 0.75;
    if (hasShared(genreKeysOf(track), ctx.genreKeys)) raw += 0.35;
    if (hasShared(trackMoods(track), ctx.moods)) raw += 0.15;
    return clamp(raw, 0, 0.9);
  }
  if (ctx.kind === 'playlist') {
    if (ctx.playlistIds.has(id)) return 1;
    let raw = 0;
    if (a && ctx.artists.has(a)) raw += 0.7;
    if (hasShared(genreKeysOf(track), ctx.genreKeys)) raw += 0.4;
    if (hasShared(trackMoods(track), ctx.moods)) raw += 0.2;
    return clamp(raw, 0, 0.9);
  }
  return 0;
}

function seedContextRelated(track, ctx) {
  if (!track || !ctx) return false;
  const id = String(track.id ?? '');
  const a = artistKey(track);
  const al = albumKey(track);
  const sharesGenre = hasShared(genreKeysOf(track), ctx.genreKeys);
  const sharesMood = hasShared(trackMoods(track), ctx.moods);
  if (ctx.kind === 'track') {
    if (id === String(ctx.trackId)) return true;
    if (a && ctx.artists.has(a)) return true;
    if (al && ctx.albums.has(al)) return true;
    if (ctx.playlistIds.has(id)) return true;
    return sharesGenre || sharesMood;
  }
  if (ctx.kind === 'artist') {
    if (a && ctx.artists.has(a)) return true;
    if (ctx.relatedIds.has(id)) return true;
    return sharesGenre || sharesMood;
  }
  if (ctx.kind === 'album') {
    if (al && ctx.albums.has(al) && (!ctx.artists.size || ctx.artists.has(a))) return true;
    if (a && ctx.artists.has(a)) return true;
    return sharesGenre || sharesMood;
  }
  if (ctx.kind === 'playlist') {
    if (ctx.playlistIds.has(id)) return true;
    if (a && ctx.artists.has(a)) return true;
    return sharesGenre || sharesMood;
  }
  return false;
}

/** True when the track belongs to the seed's neighbourhood (artist/album/playlist/genre/mood). */
export function isWaveSeedRelated(track, seed, data = null) {
  return seedContextRelated(track, buildSeedContext(seed, data));
}

/** Seed relevance 0..1 for one track (track / artist / album / playlist seed). */
export function waveSeedScore(track, seed, data = null) {
  const ctx = buildSeedContext(seed, data);
  return seedContextScore(track, ctx);
}

/**
 * VK-style social layer: friend activity, community reach and the artist's
 * listener core. All inputs are optional metrics; without them the score is 0
 * and the wave behaves exactly as the local taste profile dictates.
 */
export function trackSocialSignals(track) {
  const m = (track && track.metrics) || {};
  const read = (...keys) => {
    for (const key of keys) {
      const n = Number(m[key]);
      if (Number.isFinite(n) && n > 0) return n;
    }
    return 0;
  };
  const friendListeners = read('friendListeners', 'friendsListeners', 'friends_listeners', 'friends_listen');
  const friendLikes = read('friendLikes', 'friends_likes');
  const trackLikes = read('likesCount', 'likes');
  const listens = read('listens', 'plays');
  const communityPlays = read('communityPlays', 'community_plays');
  const communityFollowers = read('communityFollowers', 'community_followers');
  const artistListeners = read('artistListeners', 'artist_listeners', 'listeners');
  const artistCore = clamp(read('artistCore', 'artist_core', 'coreListeners', 'core_listeners'), 0, 1);
  const score = clamp(
    logNorm(friendListeners, 25) * 1.4 +
      logNorm(friendLikes, 25) * 1.0 +
      logNorm(trackLikes, 50_000) * 0.6 +
      logNorm(listens, 1_000_000) * 0.5 +
      logNorm(communityPlays, 50_000) * 0.9 +
      logNorm(communityFollowers, 100_000) * 0.7 +
      logNorm(artistListeners, 500_000) * 1.1 +
      artistCore * 1.4,
    0,
    4.5
  );
  return { friendListeners, friendLikes, trackLikes, listens, communityPlays, communityFollowers, artistListeners, artistCore, score };
}

/**
 * Normalized VK-style track metrics used by the endless wave mixer.
 * Every field is derived from optional catalog metrics (likes, listens,
 * reposts, comments, friends/community/artist reach, chart, playlists, release
 * date, duration) and clamped to stable ranges so a single rich track cannot
 * swamp the whole ranking.
 */
export function trackMetrics(track, now = Date.now()) {
  const m = (track && track.metrics) || {};
  const nowMs = Number(now) || Date.now();
  const count = (...keys) => {
    for (const key of keys) {
      const raw = m[key];
      const n = Number(raw && typeof raw === 'object' ? raw.count ?? raw.value : raw);
      if (Number.isFinite(n) && n > 0) return n;
    }
    return 0;
  };
  const likes = count('likesCount', 'likes');
  const listens = count('listens', 'plays', 'playCount');
  const reposts = count('reposts', 'shares', 'repostsCount');
  const comments = count('comments', 'commentsCount');
  const friendListeners = count('friendListeners', 'friendsListeners', 'friends_listeners', 'friends_listen');
  const friendLikes = count('friendLikes', 'friends_likes');
  const communityPlays = count('communityPlays', 'community_plays');
  const communityFollowers = count('communityFollowers', 'community_followers');
  const artistListeners = count('artistListeners', 'artist_listeners', 'listeners');
  const artistCore = clamp(Number(m.artistCore ?? m.artist_core ?? m.coreListeners ?? m.core_listeners) || 0, 0, 1);
  const chartPosition = Math.max(0, Number(m.chartPosition) || 0);
  const chartListeners = count('chartListeners');
  const playlistPlays = count('playlistPlays');
  const playlistFollowers = count('playlistFollowers');
  const playlistLikes = count('playlistLikes');

  const socialDelta = trackSocialSignals(track).score;
  const social = clamp(socialDelta / 4.5, 0, 1);
  const popularity = clamp(
    logNorm(likes, 50_000) * 0.3 +
      logNorm(listens, 1_000_000) * 0.3 +
      logNorm(reposts, 10_000) * 0.12 +
      logNorm(comments, 5_000) * 0.08 +
      logNorm(chartListeners, 5_000_000) * 0.1 +
      (chartPosition > 0 ? Math.max(0, 1 - Math.min(chartPosition, 100) / 100) * 0.1 : 0),
    0,
    1
  );

  const year = trackYear(track) || 0;
  let ageDays = null;
  const date = Number(m.date);
  if (date > 0) {
    const ms = date > 1e12 ? date : date * 1000;
    ageDays = (nowMs - ms) / 86_400_000;
  } else if (year > 0) {
    ageDays = Math.max(0, (new Date(nowMs).getUTCFullYear() - year) * 365);
  }
  const fresh = ageDays === null ? 0.25 : clamp(1 - Math.max(0, ageDays) / 730, 0, 1);

  const durationMs = Number(track && track.durationMs) || 0;
  const durationSec = durationMs > 0 ? durationMs / 1000 : 0;
  const durationFit =
    durationSec <= 0
      ? 0.5
      : durationSec < 90
        ? clamp(durationSec / 90, 0.1, 1)
        : durationSec <= 360
          ? 1
          : clamp(1 - (durationSec - 360) / 600, 0.25, 1);

  const heat = clamp(popularity * 0.5 + social * 0.35 + fresh * 0.15, 0, 1);
  return {
    likes,
    listens,
    reposts,
    comments,
    friendListeners,
    friendLikes,
    communityPlays,
    communityFollowers,
    artistListeners,
    artistCore,
    chartPosition,
    chartListeners,
    playlistPlays,
    playlistFollowers,
    playlistLikes,
    year,
    ageDays,
    fresh,
    durationSec,
    durationFit,
    popularity,
    social,
    socialRaw: socialDelta,
    heat,
    sourceLiked: !!(m.sourceLiked || m.vkLike),
    recommended: !!m.recommended,
    hasLyrics: !!(m.hasLyrics || m.lyrics),
    hq: !!(m.hq || m.isHq || m.is_hq),
    explicit: !!(m.explicit || m.isExplicit),
    instrumental: isInstrumentalTrack(track),
    available: m.availableInSource !== false,
  };
}

function buildSocialProfile(data) {
  const tracks = (data && data.tracks) || {};
  const stats = (data && data.waveStats) || {};
  const favorites = new Set((data && data.favorites) || []);
  const trackScores = new Map();
  const artistRaw = new Map();
  const genreRaw = new Map();
  const artistAgg = new Map();
  for (const [id, raw] of Object.entries(tracks)) {
    if (!raw || typeof raw !== 'object') continue;
    const tid = String(raw.id || id);
    const sig = trackSocialSignals(raw);
    trackScores.set(tid, sig.score);
    const a = artistKey(raw);
    if (!a) continue;
    let agg = artistAgg.get(a);
    if (!agg) {
      agg = { plays: 0, completions: 0, favorites: 0, tracks: 0, social: 0 };
      artistAgg.set(a, agg);
    }
    const st = stats[tid] || stats[id] || {};
    agg.plays += Number(st.plays) || 0;
    agg.completions += Number(st.completions) || 0;
    agg.tracks += 1;
    agg.social += sig.score;
    if (favorites.has(tid) || favorites.has(id)) agg.favorites += 1;
    if (sig.score > 0) {
      artistRaw.set(a, (artistRaw.get(a) || 0) + sig.score);
      for (const g of genreKeysOf(raw)) genreRaw.set(g, (genreRaw.get(g) || 0) + sig.score * 0.4);
    }
  }
  for (const [a, agg] of artistAgg) {
    const ratio = agg.plays >= 2 ? clamp(agg.completions / agg.plays, 0, 1) : 0;
    const favShare = agg.tracks > 0 ? clamp(agg.favorites / agg.tracks, 0, 1) : 0;
    const core = clamp(ratio * 0.65 + favShare * 0.35, 0, 1);
    const raw = (artistRaw.get(a) || 0) + core * 1.2;
    artistRaw.set(a, raw);
  }
  const artist = new Map();
  for (const [key, value] of artistRaw) artist.set(key, clamp(value, 0, 5));
  const genre = new Map();
  for (const [key, value] of genreRaw) genre.set(key, clamp(value, 0, 3));
  return { track: trackScores, artist, genre };
}

function trackWeight(track, data, affinity, nowMs, context = null, seedCtx = null) {
  if (!track) return 0;
  const id = track.id;
  const m = track.metrics || {};
  const st = ((data && data.waveStats) || {})[id] || {};
  const favorites = new Set((data && data.favorites) || []);
  const wavePool = (data && data.wavePool) || {};
  const disliked = collectDislikes(data);
  const nowSec = Math.floor(nowMs / 1000);

  if (disliked.has(id)) return 0.15;

  let w = 1;
  if (favorites.has(id)) w += 12;
  if (m.sourceLiked || m.vkLike) w += 5;

  if (m.chartPosition) {
    const pos = Number(m.chartPosition) || 0;
    if (pos > 0) w += Math.max(0, 3 * (1 - Math.min(pos, 100) / 100));
  }
  if (m.chartListeners) w += logNorm(m.chartListeners, 5_000_000) * 1.5;
  if (m.playlistPlays) w += logNorm(m.playlistPlays, 1_000_000) * 2;
  if (m.playlistFollowers) w += logNorm(m.playlistFollowers, 100_000) * 1.5;
  if (m.playlistLikes) w += logNorm(m.playlistLikes, 50_000) * 1.5;
  if (m.date) {
    const ageDays = (nowSec - Number(m.date)) / 86400;
    if (ageDays >= 0 && ageDays < 730) w += 1.2 * (1 - ageDays / 730);
    else if (ageDays > 3650) w -= 0.15;
  }
  if (m.recommended) w += 2.5;
  if (wavePool[id]) w += 1;

  w += affinity.artist.get(artistKey(track)) || 0;
  for (const gk of genreKeysOf(track)) w += affinity.genre.get(gk) || 0;
  w += affinity.cooccurrence.get(id) || 0;
  if (affinity.moods) {
    for (const mood of trackMoods(track)) w += affinity.moods.get(mood) || 0;
  }
  if (affinity.social) {
    w += (affinity.social.artist.get(artistKey(track)) || 0) * WAVE_SIGNAL_WEIGHTS.socialArtist;
    w += (affinity.social.track.get(String(id)) || 0) * WAVE_SIGNAL_WEIGHTS.socialTrack;
    for (const gk of genreKeysOf(track)) w += (affinity.social.genre.get(gk) || 0) * WAVE_SIGNAL_WEIGHTS.socialGenre;
  }
  // VK-style release metrics: popularity, heat, direct social reach, freshness
  // and duration fit. Zero/unknown metrics contribute nothing, so imported
  // libraries without metrics keep their old ranking.
  const tm = trackMetrics(track, nowMs);
  if (tm.popularity) w += tm.popularity * WAVE_SIGNAL_WEIGHTS.popularity;
  if (tm.heat) w += tm.heat * WAVE_SIGNAL_WEIGHTS.metricsHeat;
  if (tm.social) w += tm.social * WAVE_SIGNAL_WEIGHTS.socialDirect;
  if (tm.fresh > 0.25) w += (tm.fresh - 0.25) * WAVE_SIGNAL_WEIGHTS.freshness;
  if (tm.durationFit !== 0.5) w += (tm.durationFit - 0.5) * WAVE_SIGNAL_WEIGHTS.durationFit;
  if (tm.hq) w += 0.05;
  if (seedCtx) w += seedContextScore(track, seedCtx) * WAVE_SIGNAL_WEIGHTS.seedTrackBoost;
  // ARGUS vector channel: cosine similarity between the track embedding and
  // the listener's taste centroid (favorites/likes/completions).
  if (affinity.embedding) {
    const sim = cosineSimilarity(affinity.embedding, trackEmbedding(track));
    if (sim > 0) w += sim * WAVE_SIGNAL_WEIGHTS.embedding;
  }
  // Online-learned user model: trained on like/unlike/completion/skip events.
  const learned = waveModelContribution(data && data.waveModel, track);
  if (learned) w *= clamp(1 + learned * 0.5 * WAVE_SIGNAL_WEIGHTS.learned, 0.5, 1.9);

  const plays = Number(st.plays) || 0;
  const completions = Number(st.completions) || 0;
  const skips = Number(st.skips) || 0;
  const skipLoad = Math.max(skips, Number(st.skipWeight) || 0);
  if (plays) w += Math.min(1.5, Math.log2(1 + plays) * 0.35);
  if (completions) w += Math.min(2, Math.log2(1 + completions) * 0.7);
  if (skipLoad) w -= Math.min(4.5, skipLoad * 1.2);
  if (st.dislikes) w -= Math.min(4, Number(st.dislikes) * 2.5);
  // Completion ratio and skip rate: a track finished 3/3 times climbs, one
  // skipped after 5 seconds drops even if it was started often.
  if (plays >= 2) {
    const ratio = clamp(completions / plays, 0, 1);
    w += (ratio - 0.5) * 2.2;
    w -= clamp(skipLoad / plays, 0, 1) * 1.6;
  }
  // Recent explicit feedback decay: a fresh skip fades the track for a few
  // days, a fresh completion gives a short boost. A skip in the first quarter
  // of the track is a stronger rejection than bailing near the end.
  const lastSkippedAt = Number(st.lastSkippedAt) || 0;
  if (lastSkippedAt) {
    const hours = (nowMs - lastSkippedAt) / 3600_000;
    const ratio = Number(st.lastSkipRatio);
    const early = Number.isFinite(ratio) && ratio >= 0 && ratio < 0.25;
    if (hours >= 0 && hours < 6) w *= early ? 0.34 : 0.42;
    else if (hours < 24) w *= 0.66;
    else if (hours < 72) w *= 0.82;
  }
  const lastCompletedAt = Number(st.lastCompletedAt) || 0;
  if (lastCompletedAt) {
    const hours = (nowMs - lastCompletedAt) / 3600_000;
    if (hours >= 0 && hours < 12) w *= 1.18;
    else if (hours < 48) w *= 1.08;
  }
  const lastUnlikedAt = Number(st.lastUnlikedAt) || 0;
  if (lastUnlikedAt) {
    const hours = (nowMs - lastUnlikedAt) / 3600_000;
    if (hours >= 0 && hours < 24) w *= 0.72;
    else if (hours < 168) w *= 0.88;
  }
  const lastLikedAt = Number(st.lastLikedAt) || 0;
  if (lastLikedAt) {
    const hours = (nowMs - lastLikedAt) / 3600_000;
    if (hours >= 0 && hours < 24) w *= 1.06;
  }
  // Context-aware adaptation: hour-of-day mood alignment plus session skip
  // streak damping of unfamiliar tracks (after a few skips lean familiar).
  if (context && typeof context === 'object') {
    const ctx = normalizeWaveContext(context);
    const mood = moodForHour(ctx.hour);
    if (mood && trackMoods(track).includes(mood)) w *= 1.1;
    if (ctx.skipStreak >= 2 && !plays && !favorites.has(id) && !m.sourceLiked && !m.vkLike) {
      w *= Math.max(0.65, 1 - ctx.skipStreak * 0.08);
    }
    if (ctx.recentCompletions >= 2 && !plays && !favorites.has(id)) w *= 1.08;
    // Session history: the artist/track that just played steps back so the
    // wave does not repeat the same name twice in a row.
    if (ctx.lastArtist && artistKey(track) === ctx.lastArtist && !favorites.has(id)) w *= 0.72;
    if (ctx.lastTrackId && String(id) === ctx.lastTrackId) w *= 0.6;
    if (ctx.recentArtists.length && !favorites.has(id)) {
      const a = artistKey(track);
      if (a && ctx.recentArtists.some((x) => String(x || '').trim().toLowerCase() === a)) w *= 0.86;
    }
    // Daypart trend: stabilizing sessions pull pool/discovery tracks down a
    // little; exploratory sessions lift unfamiliar corners.
    if (ctx.trend === 'stabilize' && wavePool[id]) w *= 0.88;
    else if (ctx.trend === 'explore' && !plays && !favorites.has(id)) w *= 1.05;
  }

  // Rotation memory: a track already shown in a wave recently must not win
  // the next top-up just because it is a favourite.
  const lastWaveAt = Number(st.lastWaveAt) || 0;
  if (lastWaveAt) {
    const hours = (nowMs - lastWaveAt) / 3600_000;
    if (hours >= 0 && hours < 6) w *= WAVE_SIGNAL_WEIGHTS.recentShowDamping;
    else if (hours < 24) w *= 0.55;
    else if (hours < 72) w *= 0.8;
  }

  if (st.lastPlayedAt) {
    const hours = (nowMs - st.lastPlayedAt) / 3600_000;
    if (hours >= 0 && hours < 2) w *= 0.35;
    else if (hours < 6) w *= 0.6;
    else if (hours < 24) w *= 0.8;
  }

  return clamp(w, 0.15, MAX_WEIGHT);
}

/** Score every catalog track; exported for tests and debugging. */
export function scoreTracks(data, { now = Date.now(), context = null, seed = null } = {}) {
  const tracks = (data && data.tracks) || {};
  const affinity = buildAffinity(data || {}, now);
  const seedCtx = buildSeedContext(seed, data || {});
  const scores = {};
  for (const [id, t] of Object.entries(tracks)) {
    if (t) scores[id] = trackWeight({ ...t, id: t.id || id }, data, affinity, now, context, seedCtx);
  }
  return scores;
}

/**
 * Weighted random sampling without replacement, with artist/genre diversity
 * damping. When the data includes a wavePool (VK/Yandex recommendations), a
 * share of the queue is drawn from it so the wave plays fresh tracks, not only
 * the imported library. Final mixed picks are shuffled so the order stays random.
 * @returns {string[]} ordered track ids
 */
export function buildWave(data, {
  count = 20,
  exclude = [],
  avoid = null,
  random = Math.random,
  now = Date.now(),
  discoveryShare = null,
  novelty = null,
  diversity = null,
  mode = null,
  dislikes = null,
  filters = null,
  fallback = false,
  context = null,
  seed = null,
  includeSeed = false,
} = {}) {
  const tracks = (data && data.tracks) || {};
  const stats = (data && data.waveStats) || {};
  const favorites = new Set((data && data.favorites) || []);
  const poolIds = new Set(Object.keys((data && data.wavePool) || {}));
  const disliked = collectDislikes(data);
  for (const id of dislikes || []) {
    if (id !== undefined && id !== null && id !== '') disliked.add(String(id));
  }
  const filter = normalizeWaveFilters(filters);
  const modeKey = normalizeWaveMode(mode);
  const modeProfile = modeKey ? WAVE_MODE_PROFILES[modeKey] : null;
  const seedCtx = buildSeedContext(seed, data || {});
  // null/undefined mean "use the mode profile (or engine default)" — plain
  // Number(null) would silently collapse everything to zero.
  const finiteOrNull = (value) => {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };
  const noveltyOverride = finiteOrNull(novelty);
  const shareOverride = finiteOrNull(discoveryShare);
  const diversityOverride = finiteOrNull(diversity);
  const nov = clamp(
    noveltyOverride !== null ? noveltyOverride : modeProfile ? modeProfile.novelty : 0.5,
    0,
    1
  );
  const shareBase = shareOverride !== null ? shareOverride : modeProfile ? modeProfile.discoveryShare : 0.6;
  const div = clamp(
    diversityOverride !== null ? diversityOverride : modeProfile ? modeProfile.diversity : nov,
    0,
    1
  );
  const all = Object.entries(tracks)
    .filter(([, t]) => t && typeof t === 'object')
    .map(([id, t]) => ({ ...t, id: t.id || id }));
  if (!all.length || count <= 0) return [];

  let filteredAll = all.filter((t) => passesWaveFilters(t, filter, now));
  // Tier rank per track: strict matches are rank 0, each relaxed tier one more.
  // Sampling always drains the lowest rank present before touching the next,
  // so strict matches fill the queue first and fallback only tops it up.
  const tierRank = new Map(filteredAll.map((t) => [String(t.id), 0]));
  if (fallback && filteredAll.length < count) {
    const seen = new Set(filteredAll.map((t) => String(t.id)));
    let tierIndex = 0;
    for (const tier of waveFilterTiers(filter).slice(1)) {
      tierIndex++;
      const added = [];
      for (const t of all) {
        if (seen.has(String(t.id))) continue;
        if (!passesWaveFilters(t, tier.filter, now)) continue;
        added.push(t);
      }
      if (!added.length) continue;
      for (const t of added) {
        seen.add(String(t.id));
        tierRank.set(String(t.id), tierIndex);
        filteredAll.push(t);
      }
      if (filteredAll.length >= count) break;
    }
  }
  if (!filteredAll.length) return [];
  const excluded = new Set((exclude || []).map(String));
  const seedTrackId = seedCtx && seedCtx.kind === 'track' && !includeSeed ? String(seedCtx.trackId) : '';
  if (seedTrackId) excluded.add(seedTrackId);
  const usable = filteredAll.filter((t) => !disliked.has(t.id));
  const isAllowed = (t) => !excluded.has(t.id) && String(t.id) !== seedTrackId;
  let candidates = usable.filter(isAllowed);
  // Tracks excluded by the caller (current queue, recent plays/shows) form a
  // second pass: they are only considered after every fresh candidate is used,
  // so a top-up rotates through the library before repeating anything. The
  // rotation damping in trackWeight prefers the least recently shown ones.
  let fallbackPool = usable.filter((t) => !isAllowed(t) && t.id !== avoid && String(t.id) !== seedTrackId);
  if (!candidates.length) {
    candidates = fallbackPool.filter((t) => String(t.id) !== seedTrackId);
    fallbackPool = [];
    if (!candidates.length) candidates = usable.filter((t) => t.id !== avoid);
    if (!candidates.length) candidates = usable;
    // Filters stay hard even when every matching track is disliked; only the
    // dislike floor is relaxed so an all-disliked library still plays.
    if (!candidates.length) candidates = filteredAll.filter((t) => t.id !== avoid);
    if (!candidates.length) candidates = filteredAll;
    if (seedTrackId) {
      const withoutSeed = candidates.filter((t) => String(t.id) !== seedTrackId);
      if (withoutSeed.length) candidates = withoutSeed;
    }
  }

  const ctx = context && typeof context === 'object' ? normalizeWaveContext(context) : null;
  const affinity = buildAffinity(data || {}, now);
  const buildWeighted = (list) => list
    .map((t) => {
      let weight = trackWeight(t, data || {}, affinity, now, ctx, seedCtx);
      const st = stats[t.id] || {};
      const m = t.metrics || {};
      const isNew = !st.plays && !st.lastPlayedAt && !favorites.has(t.id) && !m.sourceLiked && !m.vkLike;
      const seedMatch = seedCtx ? seedContextScore(t, seedCtx) : 0;
      // Never-played tracks get an exploration boost; Знакомое keeps it low,
      // Новое pushes the wave toward unfamiliar corners of the library.
      if (isNew && !m.recommended) {
        weight += 0.25 + nov * 1.35;
      }
      // Freshness nudge: tracks from the last couple of years and VK/Yandex
      // recommendations sit a little higher, matching the "wave" feel.
      const date = Number(m.date);
      if (date > 0) {
        const ageDays = (now / 1000 - date) / 86400;
        if (ageDays >= 0 && ageDays < 365) weight += 0.25;
      }
      if (m.recommended) weight += 0.2;
      if (modeKey) {
        // Familiar mode lifts heard/favourited material; fresh mode lifts
        // never-played tracks and recommendations. The quota below enforces
        // the mode even when the catalogue is small.
        weight *= isNew ? 0.78 + nov * 0.9 : 1.28 - nov * 0.62;
      }
      return {
        id: t.id,
        artist: artistKey(t),
        genre: primaryGenre(t),
        moods: trackMoods(t),
        pool: poolIds.has(String(t.id)),
        isNew,
        seedMatch,
        seedRelated: seedCtx ? seedContextRelated(t, seedCtx) : false,
        rank: tierRank.get(String(t.id)) || 0,
        weight: clamp(weight, 0.15, MAX_WEIGHT),
      };
    })
    // Descending order makes the RNG behaviour predictable for tests and tie-breaks stable.
    .sort((a, b) => b.weight - a.weight || String(a.id).localeCompare(String(b.id)));

  // Share of never-played tracks for this mode. Skip streaks pull the wave
  // back toward familiar ground; completed tracks reopen discovery a little.
  let freshQuota = null;
  if (modeKey) {
    let freshShare = modeProfile.freshShare;
    if (ctx) {
      const streak = Math.max(0, Number(ctx.skipStreak) || 0);
      const done = Math.max(0, Number(ctx.recentCompletions) || 0);
      freshShare -= Math.min(0.18, streak * 0.03);
      freshShare += Math.min(0.08, done * 0.02);
    }
    freshQuota = Math.round(count * clamp(freshShare, 0.05, 0.95));
  }

  const artistCap = Math.max(2, Math.round(count / (3 + div * 5)));
  const genreCap = Math.max(2, Math.ceil(count / (2 + div * 3)));
  const artistCounts = new Map();
  const genreCounts = new Map();
  const moodCounts = new Map();
  const picked = [];
  let lastArtist = null;
  let lastGenre = null;
  let lastMoods = [];

  // Effective weight of one candidate against what the sequence has already
  // played: same artist/genre/mood gets pulled down, caps soft-block repeats.
  const effectiveWeight = (c) => {
    let w = c.weight;
    if (lastArtist && c.artist === lastArtist) w *= 0.08;
    if ((artistCounts.get(c.artist) || 0) >= artistCap) w *= 0.05;
    if (c.genre) {
      if (lastGenre && c.genre === lastGenre) w *= 0.5;
      if ((genreCounts.get(c.genre) || 0) >= genreCap) w *= 0.35;
    }
    if (c.moods && c.moods.length && lastMoods.length) {
      const overlap = c.moods.some((m) => lastMoods.includes(m));
      if (overlap) w *= 0.78;
      for (const m of c.moods) {
        if ((moodCounts.get(m) || 0) >= Math.max(2, Math.ceil(count / 2))) w *= 0.7;
      }
    }
    return Math.max(0.005, w);
  };

  const chooseFrom = (list, allowed = null, onlyRank = null) => {
    let minRank = onlyRank;
    if (minRank === null) {
      minRank = Infinity;
      for (const c of list) {
        const rank = c.rank || 0;
        if (rank < minRank) minRank = rank;
      }
    }
    if (!Number.isFinite(minRank)) return null;
    let total = 0;
    const effective = new Array(list.length);
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      if ((allowed && !allowed(c)) || (c.rank || 0) !== minRank) {
        effective[i] = 0;
        continue;
      }
      const w = effectiveWeight(c);
      effective[i] = w;
      total += w;
    }
    if (!(total > 0)) {
      // Every remaining item was masked out: fall back to the first of the
      // lowest present tier so the queue still fills.
      let idx = list.findIndex((c) => (c.rank || 0) === minRank && (!allowed || allowed(c)));
      if (idx < 0) return null;
      return list.splice(idx, 1)[0];
    }
    let roll = clamp(Number(random()), 0, 0.999999999) * total;
    let idx = 0;
    for (; idx < list.length - 1; idx++) {
      roll -= effective[idx];
      if (roll < 0) break;
    }
    while (idx < list.length && !(effective[idx] > 0)) idx++;
    if (idx >= list.length) {
      for (let i = 0; i < list.length; i++) {
        if (effective[i] > 0) {
          idx = i;
          break;
        }
      }
    }
    return list.splice(idx, 1)[0];
  };

  const registerPick = (chosen) => {
    picked.push(chosen);
    artistCounts.set(chosen.artist, (artistCounts.get(chosen.artist) || 0) + 1);
    if (chosen.genre) genreCounts.set(chosen.genre, (genreCounts.get(chosen.genre) || 0) + 1);
    if (chosen.moods && chosen.moods.length) {
      for (const m of chosen.moods) moodCounts.set(m, (moodCounts.get(m) || 0) + 1);
    }
    lastArtist = chosen.artist;
    lastGenre = chosen.genre || null;
    lastMoods = chosen.moods || [];
  };

  let newTaken = 0;

  // Stepwise sequence builder: pool (VK/Yandex recommendations) and library
  // alternate toward the quota, and each pick updates the diversity state so
  // the next choice avoids the same artist/genre/mood. No final shuffle: the
  // order itself is the adaptive sequence. runPhase is called twice: fresh
  // candidates first, then the excluded/rotation pool only if slots remain.
  const runPhase = (list, limit) => {
    if (!list.length || limit <= 0) return;
    const weighted = buildWeighted(list);
    const poolWeighted = weighted.filter((c) => c.pool);
    const restWeighted = weighted.filter((c) => !c.pool);
    const hasPool = shareBase > 0 && poolWeighted.length > 0 && restWeighted.length > 0;
    let poolQuota = 0;
    let restQuota = 0;
    if (hasPool) {
      const streak = ctx ? Math.max(0, Number(ctx.skipStreak) || 0) : 0;
      const share = Math.max(0.15, Math.min(1, clamp(shareBase, 0, 1) - Math.min(0.25, streak * 0.06)));
      poolQuota = Math.min(poolWeighted.length, Math.min(limit, Math.max(1, Math.round(limit * share))));
      restQuota = limit - poolQuota;
    } else if (poolWeighted.length && !restWeighted.length && shareBase > 0) {
      poolQuota = limit;
      restQuota = 0;
    } else {
      poolQuota = 0;
      restQuota = limit;
    }
    const poolList = poolWeighted.slice();
    const restList = restWeighted.slice();
    const seedQuota = seedCtx
      ? Math.min(limit, Math.max(1, Math.round(limit * Math.min(0.75, WAVE_SIGNAL_WEIGHTS.seedQuotaShare + 0.08))))
      : 0;
    let poolTaken = 0;
    let restTaken = 0;
    let seedTaken = 0;
    const phaseStart = picked.length;
    while (picked.length - phaseStart < limit && (poolList.length || restList.length)) {
      const canPool = poolList.length > 0 && (poolTaken < poolQuota || restList.length === 0);
      const canRest = restList.length > 0 && (restTaken < restQuota || poolList.length === 0);
      let current = null;
      if (canPool && canRest) {
        if (poolTaken >= poolQuota) current = restList;
        else if (restTaken >= restQuota) current = poolList;
        else {
          const poolLeft = poolQuota - poolTaken;
          const restLeft = restQuota - restTaken;
          current = Number(random()) < poolLeft / (poolLeft + restLeft) ? poolList : restList;
        }
      } else if (canPool) current = poolList;
      else if (canRest) current = restList;
      else break;
      // Filters outrank the mode quota: always drain the strictest filter tier
      // first, then enforce the familiar/new balance inside that tier.
      let minRank = Infinity;
      for (const c of poolList) minRank = Math.min(minRank, c.rank || 0);
      for (const c of restList) minRank = Math.min(minRank, c.rank || 0);
      if (!Number.isFinite(minRank)) break;
      let allowed = null;
      if (freshQuota !== null) {
        const slotsLeft = count - picked.length;
        const newLeft = freshQuota - newTaken;
        if (newLeft >= slotsLeft) allowed = (c) => !!c.isNew;
        else if (newLeft <= 0) allowed = (c) => !c.isNew;
      }
      if (allowed) {
        const hasEligibleAtRank = (l, pred) => l.some((c) => (c.rank || 0) === minRank && pred(c));
        if (!hasEligibleAtRank(poolList, allowed) && !hasEligibleAtRank(restList, allowed)) {
          // The preferred quota bucket is empty in the current strict tier:
          // relax the mode quota, never the filter tier.
          allowed = null;
        }
      }
      // Seed intent outranks the familiar/new quota: a wave started from a
      // track/artist/album fills most of its slots with seed-related material
      // (still inside the strictest filter tier) before the mode quota resumes.
      if (seedCtx && seedTaken < seedQuota) {
        const seedPred = (c) => !!c.seedRelated;
        const hasSeedAtRank = (pred) =>
          poolList.some((c) => (c.rank || 0) === minRank && pred(c)) ||
          restList.some((c) => (c.rank || 0) === minRank && pred(c));
        if (hasSeedAtRank(seedPred)) {
          if (allowed) {
            const combined = (c) => seedPred(c) && allowed(c);
            allowed = hasSeedAtRank(combined) ? combined : seedPred;
          } else {
            allowed = seedPred;
          }
        }
      }
      let chosen = chooseFrom(current, allowed, minRank);
      if (!chosen) {
        const other = current === poolList ? restList : poolList;
        // Pool/rest quota picked a list with no strict-tier candidates: take
        // from the other list at the same rank so fallback tiers never jump in.
        chosen = chooseFrom(other, allowed, minRank) || chooseFrom(current, null, minRank) || chooseFrom(other, null, minRank);
      }
      if (!chosen) break;
      if (chosen.isNew) newTaken++;
      if (chosen.seedRelated) seedTaken++;
      if (chosen.pool) poolTaken++;
      else restTaken++;
      registerPick(chosen);
    }
  };

  runPhase(candidates, count);
  // Second pass: only excluded/rotation tracks remain, oldest-shown first is
  // handled by the lastWaveAt damping; never repeat a track already picked.
  if (picked.length < count && fallbackPool.length) {
    const used = new Set(picked.map((c) => String(c.id)));
    const extra = fallbackPool.filter((t) => !used.has(String(t.id)));
    if (extra.length) runPhase(extra, count - picked.length);
  }
  return picked.map((c) => c.id);
}

/**
 * Last-resort endless pool: ignores the active filters, dislikes and the seed
 * lock so a seed-only or one-track library can still extend a playing wave.
 * Tracks not already excluded/avoided come first, least recently played next,
 * then the weighted score. Never returns an empty array when the catalog has
 * at least one usable track.
 */
export function buildEmergencyWave(data, { count = 24, now = Date.now(), exclude = [], avoid = null, mode = null } = {}) {
  const tracks = (data && data.tracks) || {};
  const stats = (data && data.waveStats) || {};
  const entries = Object.entries(tracks)
    .filter(([, t]) => t && typeof t === 'object')
    .map(([id, t]) => ({ ...t, id: t.id || id }));
  if (!entries.length || count <= 0) return [];
  const playable = entries.filter((t) => !isPreviewTrack(t));
  const pool = playable.length ? playable : entries;
  const excluded = new Set((exclude || []).map(String));
  const avoidId = avoid === null || avoid === undefined || avoid === '' ? '' : String(avoid);
  const disliked = collectDislikes(data);
  const affinity = buildAffinity(data || {}, now);
  const modeKey = normalizeWaveMode(mode);
  const items = pool.map((t) => {
    const id = String(t.id);
    const st = stats[t.id] || stats[id] || {};
    return {
      t,
      id,
      excluded: excluded.has(id),
      avoid: id === avoidId,
      disliked: disliked.has(id),
      weight: trackWeight(t, data || {}, affinity, now, null, null) + (modeKey === 'fresh' && !st.plays ? 0.4 : 0),
      lastPlayed: Number(st.lastPlayedAt) || 0,
      lastWave: Number(st.lastWaveAt) || 0,
    };
  });
  items.sort((a, b) => {
    if (a.avoid !== b.avoid) return a.avoid ? 1 : -1;
    if (a.excluded !== b.excluded) return a.excluded ? 1 : -1;
    if (a.disliked !== b.disliked) return a.disliked ? 1 : -1;
    if (a.lastPlayed !== b.lastPlayed) return a.lastPlayed - b.lastPlayed;
    if (a.lastWave !== b.lastWave) return a.lastWave - b.lastWave;
    if (b.weight !== a.weight) return b.weight - a.weight;
    return a.id.localeCompare(b.id);
  });
  return items.slice(0, Math.min(count, items.length)).map((x) => x.t.id);
}

/**
 * Pick distinct seed tracks/artists for online discovery (SoundCloud related
 * chains + artist/genre searches). Favorites, source likes, completions and
 * online favorites dominate; skipped and disliked tracks drop out.
 */
export function pickDiscoverySeeds(data, {
  count = 3,
  random = Math.random,
  now = Date.now(),
  excludeArtists = [],
  filters = null,
} = {}) {
  const tracks = (data && data.tracks) || {};
  const stats = (data && data.waveStats) || {};
  const favorites = new Set((data && data.favorites) || []);
  const disliked = collectDislikes(data);
  const excluded = new Set((excludeArtists || []).map((a) => String(a || '').trim().toLowerCase()));
  const nowMs = Number(now) || Date.now();
  const affinity = buildAffinity(data || {}, nowMs);
  const filter = normalizeWaveFilters(filters);

  const bestByArtist = new Map();
  for (const [id, raw] of Object.entries(tracks)) {
    if (!raw || typeof raw !== 'object') continue;
    const track = { ...raw, id: raw.id || id };
    if (disliked.has(track.id)) continue;
    if (!passesWaveFilters(track, filter, nowMs)) continue;
    const a = artistKey(track);
    if (!a || excluded.has(a)) continue;
    const st = stats[track.id] || {};
    if ((Number(st.dislikes) || 0) > 0) continue;
    const m = track.metrics || {};
    let score = 0.5;
    if (favorites.has(track.id)) score += 6;
    if (m.sourceLiked || m.vkLike) score += 4;
    if (m.recommended) score += 1;
    if (track.source === 'soundcloud' || track.source === 'youtube') score += 1.5;
    if (st.plays) score += Math.min(1.2, Math.log2(1 + st.plays) * 0.35);
    if (st.completions) score += Math.min(2.5, Math.log2(1 + st.completions) * 0.9);
    if (st.skips) score -= Math.min(3, st.skips * 1.5);
    const plays = Number(st.plays) || 0;
    if (plays >= 2) {
      score += (clamp((Number(st.completions) || 0) / plays, 0, 1) - 0.5) * 2;
      score -= clamp((Number(st.skips) || 0) / plays, 0, 1) * 1.4;
    }
    const lastSkippedAt = Number(st.lastSkippedAt) || 0;
    if (lastSkippedAt) {
      const hours = (nowMs - lastSkippedAt) / 3600_000;
      if (hours >= 0 && hours < 12) continue;
      if (hours < 48) score *= 0.7;
    }
    const lastCompletedAt = Number(st.lastCompletedAt) || 0;
    if (lastCompletedAt) {
      const hours = (nowMs - lastCompletedAt) / 3600_000;
      if (hours >= 0 && hours < 24) score += 0.8;
    }
    if (affinity.artist.get(a)) score += Math.max(0, affinity.artist.get(a)) * 0.6;
    if (st.lastPlayedAt) {
      const hours = (nowMs - st.lastPlayedAt) / 3600_000;
      if (hours >= 0 && hours < 0.75) score *= 0.45;
    }
    if (score <= 0.05) continue;
    const prev = bestByArtist.get(a);
    if (!prev || score > prev.score || (score === prev.score && String(track.id) < String(prev.track.id))) {
      bestByArtist.set(a, { track, score });
    }
  }

  const list = [...bestByArtist.values()].sort(
    (a, b) => b.score - a.score || String(a.track.id).localeCompare(String(b.track.id))
  );
  const out = [];
  const limit = Math.max(0, Math.min(12, Number(count) || 0));
  while (out.length < limit && list.length) {
    let total = 0;
    const weights = new Array(list.length);
    for (let i = 0; i < list.length; i++) {
      const w = Math.max(0.05, list[i].score);
      weights[i] = w;
      total += w;
    }
    let roll = clamp(Number(random()), 0, 0.999999999) * total;
    let idx = 0;
    for (; idx < list.length - 1; idx++) {
      roll -= weights[idx];
      if (roll < 0) break;
    }
    const chosen = list.splice(idx, 1)[0];
    out.push(chosen.track);
  }
  return out;
}

const GENRE_LABELS_RU = {
  pop: 'поп', rap: 'хип-хоп', rock: 'рок', electronic: 'электроника', indie: 'инди', metal: 'метал',
  folk: 'фолк', phonk: 'фонк', jazz: 'джаз', funk: 'фанк', ambient: 'эмбиент', punk: 'панк',
};
const MOOD_LABELS_RU = {
  energetic: 'энергичное', calm: 'спокойное', happy: 'весёлое', sad: 'грустное',
  romantic: 'романтичное', focus: 'для работы', night: 'ночное',
};

/**
 * "Why this track": decomposes the score into named, signed contributions
 * (favourite, affinity, social layer, embedding match, seed intent, online
 * model, recent-skips/rotation damping) so the UI can explain a pick.
 */
export function explainTrack(track, data, { now = Date.now(), context = null, seed = null, ignoreRotation = false } = {}) {
  const empty = { id: '', score: 0, probability: 0.5, confidence: 0, reasons: [], summary: '' };
  if (!track || typeof track !== 'object') return empty;
  const t = { ...track, id: track.id };
  const nowMs = Number(now) || Date.now();
  // A track sitting in the current queue carries the lastWaveAt stamp that was
  // written when it was queued. For an in-queue explanation that stamp is not
  // a reason — it is an artifact of the row existing right now — so the UI can
  // ask to ignore it and see the score the selector actually used.
  let source = data || {};
  if (ignoreRotation && source.waveStats && source.waveStats[t.id]) {
    const stats = { ...source.waveStats };
    stats[t.id] = { ...(stats[t.id] || {}), lastWaveAt: 0 };
    source = { ...source, waveStats: stats };
  }
  const affinity = buildAffinity(source, nowMs);
  const seedCtx = buildSeedContext(seed, source);
  const m = t.metrics || {};
  const st = ((source && source.waveStats) || {})[t.id] || {};
  const favorites = new Set((source && source.favorites) || []);
  const disliked = collectDislikes(source);
  const reasons = [];
  const add = (key, label, delta, detail = '') => {
    const n = Math.round(delta * 100) / 100;
    if (!n || Math.abs(n) < 0.05) return;
    reasons.push({ key, label, delta: n, detail });
  };

  if (disliked.has(t.id)) add('dislike', 'Скрыт из волны', -6, 'отметка «Не нравится»');
  if (favorites.has(t.id)) add('favorite', 'В избранном', WAVE_SIGNAL_WEIGHTS.favorite);
  if (m.sourceLiked || m.vkLike) add('sourceLike', 'Лайк на источнике', WAVE_SIGNAL_WEIGHTS.sourceLike);
  if (m.recommended) add('recommended', m.recommended === 'vk-mix' ? 'VK Микс' : 'Рекомендация VK / Яндекс', 2.5);
  if (((source && source.wavePool) || {})[t.id]) add('pool', 'В рекомендательной ленте', 1);
  if (m.chartPosition) {
    const pos = Number(m.chartPosition) || 0;
    if (pos > 0) add('chart', `Позиция в чарте: ${pos}`, Math.max(0, 3 * (1 - Math.min(pos, 100) / 100)));
  }
  const tm = trackMetrics(t, nowMs);
  if (tm.popularity >= 0.05) {
    add('popularity', 'Популярность: лайки, прослушивания, репосты', tm.popularity * WAVE_SIGNAL_WEIGHTS.popularity, `индекс ${Math.round(tm.popularity * 100)}%`);
  }
  if (tm.heat >= 0.05) add('heat', 'Высокая вовлечённость слушателей', tm.heat * WAVE_SIGNAL_WEIGHTS.metricsHeat, `индекс ${Math.round(tm.heat * 100)}%`);
  if (tm.social >= 0.05) add('socialDirect', 'Соцсигналы VK: друзья, сообщества, ядро артиста', tm.social * WAVE_SIGNAL_WEIGHTS.socialDirect);
  if (tm.fresh > 0.25) add('freshness', 'Свежий релиз', (tm.fresh - 0.25) * WAVE_SIGNAL_WEIGHTS.freshness, `свежесть ${Math.round(tm.fresh * 100)}%`);
  if (tm.durationFit !== 0.5) add('durationFit', tm.durationFit > 0.5 ? 'Комфортная длительность трека' : 'Необычная длительность трека', (tm.durationFit - 0.5) * WAVE_SIGNAL_WEIGHTS.durationFit);

  const a = artistKey(t);
  const artistAff = affinity.artist.get(a) || 0;
  if (Math.abs(artistAff) >= 0.05) {
    add('artist', artistAff > 0 ? `Любимый исполнитель: ${t.artist || a}` : `Исполнитель под вопросом: ${t.artist || a}`, artistAff);
  }
  for (const g of genreKeysOf(t)) {
    const gAff = affinity.genre.get(g) || 0;
    if (Math.abs(gAff) >= 0.05) add(`genre:${g}`, `Жанр: ${GENRE_LABELS_RU[g] || g}`, gAff);
  }
  for (const mood of trackMoods(t)) {
    const mAff = (affinity.moods && affinity.moods.get(mood)) || 0;
    if (Math.abs(mAff) >= 0.05) add(`mood:${mood}`, `Настроение: ${MOOD_LABELS_RU[mood] || mood}`, mAff);
  }
  const cooc = affinity.cooccurrence.get(t.id) || 0;
  if (cooc) add('cooccurrence', 'В одном плейлисте с любимыми треками', cooc);

  if (affinity.social) {
    let socialDelta = 0;
    const sArtist = (affinity.social.artist.get(a) || 0) * WAVE_SIGNAL_WEIGHTS.socialArtist;
    const sTrack = (affinity.social.track.get(String(t.id)) || 0) * WAVE_SIGNAL_WEIGHTS.socialTrack;
    let sGenre = 0;
    for (const g of genreKeysOf(t)) sGenre += (affinity.social.genre.get(g) || 0) * WAVE_SIGNAL_WEIGHTS.socialGenre;
    socialDelta = sArtist + sTrack + sGenre;
    if (socialDelta >= 0.05) add('social', 'Соцсигналы VK: друзья, сообщества, ядро слушателей', socialDelta);
  }

  let embeddingSim = 0;
  if (affinity.embedding) {
    embeddingSim = cosineSimilarity(affinity.embedding, trackEmbedding(t));
    if (embeddingSim >= 0.05) {
      add('embedding', 'Похож на вашу вкусовую модель', embeddingSim * WAVE_SIGNAL_WEIGHTS.embedding, `косинус ${Math.round(embeddingSim * 100)}%`);
    }
  }

  if (seedCtx) {
    const seedScore = seedContextScore(t, seedCtx);
    if (seedScore > 0) {
      const isSeedTrack = seedCtx.kind === 'track' && String(t.id) === String(seedCtx.trackId);
      add('seed', isSeedTrack ? 'Трек-семя волны' : 'Совпадение с семенем волны', seedScore * WAVE_SIGNAL_WEIGHTS.seedTrackBoost);
    }
  }

  const learned = waveModelContribution(source && source.waveModel, t);
  if (learned) {
    const prob = waveModelPredict(source && source.waveModel, t).probability;
    add('learned', 'Ваша персональная модель предпочтений', learned * WAVE_SIGNAL_WEIGHTS.learned, `вероятность лайка ${Math.round(prob * 100)}%`);
  }

  const plays = Number(st.plays) || 0;
  const completions = Number(st.completions) || 0;
  const skipLoad = Math.max(Number(st.skips) || 0, Number(st.skipWeight) || 0);
  let statsDelta = 0;
  if (plays) statsDelta += Math.min(1.5, Math.log2(1 + plays) * 0.35);
  if (completions) statsDelta += Math.min(2, Math.log2(1 + completions) * 0.7);
  if (skipLoad) statsDelta -= Math.min(4.5, skipLoad * 1.2);
  if (Number(st.dislikes) || 0) statsDelta -= Math.min(4, Number(st.dislikes) * 2.5);
  if (Math.abs(statsDelta) >= 0.05) {
    add('history', statsDelta > 0 ? 'История прослушиваний: дослушиваете' : 'История прослушиваний: часто пропускаете', statsDelta);
  }

  const lastWaveAt = Number(st.lastWaveAt) || 0;
  if (lastWaveAt) {
    const hours = (nowMs - lastWaveAt) / 3600_000;
    if (hours >= 0 && hours < 24) add('rotation', 'Недавно уже была в волне', -(hours < 6 ? 3.5 : 1.8), `${Math.round(hours)} ч назад`);
  }
  const lastSkippedAt = Number(st.lastSkippedAt) || 0;
  if (lastSkippedAt) {
    const hours = (nowMs - lastSkippedAt) / 3600_000;
    if (hours >= 0 && hours < 24) add('skip', 'Недавний скип', -2.4, Number(st.lastSkipRatio) < 0.25 ? 'скип в начале трека' : 'скип');
  }
  const lastUnlikedAt = Number(st.lastUnlikedAt) || 0;
  if (lastUnlikedAt) {
    const hours = (nowMs - lastUnlikedAt) / 3600_000;
    if (hours >= 0 && hours < 168) add('unlike', 'Недавно убрали из избранного', -1.5);
  }
  const lastCompletedAt = Number(st.lastCompletedAt) || 0;
  if (lastCompletedAt) {
    const hours = (nowMs - lastCompletedAt) / 3600_000;
    if (hours >= 0 && hours < 48) add('completion', 'Недавно дослушан до конца', 1.2);
  }

  if (context && typeof context === 'object') {
    const ctx = normalizeWaveContext(context);
    const hourMood = moodForHour(ctx.hour);
    if (hourMood && trackMoods(t).includes(hourMood)) add('daypart', `Подходит к времени суток (${MOOD_LABELS_RU[hourMood] || hourMood})`, 0.6);
    if (ctx.skipStreak >= 2 && !plays && !favorites.has(t.id) && !m.sourceLiked && !m.vkLike) {
      add('skipStreak', 'После серии скипов — уклон в знакомое', -1.2);
    }
    if (ctx.lastTrackId && String(t.id) === ctx.lastTrackId) add('repeatGuard', 'Только что играл', -2);
  }

  reasons.sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta) || x.key.localeCompare(y.key));
  const score = trackWeight(t, source || {}, affinity, nowMs, context, seedCtx);
  const prediction = waveModelPredict(source && source.waveModel, t);
  return {
    id: String(t.id),
    score: Math.round(score * 100) / 100,
    probability: Math.round(prediction.probability * 1000) / 1000,
    confidence: Math.round(clamp(score / 25, 0, 1) * 100) / 100,
    reasons,
    summary: reasons.length
      ? reasons.slice(0, 2).map((r) => r.label.toLowerCase()).join(' · ')
      : 'Базовые сигналы каталога',
  };
}

/**
 * Compact snapshot of the listener's adaptive wave state (taste maps, session
 * counters). Exposed for diagnostics and tests; the UI and discovery can use it
 * to explain why the wave leaned the way it did.
 */
export function waveProfile(data, { now = Date.now(), context = null } = {}) {
  const nowMs = Number(now) || Date.now();
  const affinity = buildAffinity(data || {}, nowMs);
  const top = (map, limit = 3) =>
    [...map.entries()]
      .filter(([, value]) => value > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([key, weight]) => ({ key, weight: Math.round(weight * 100) / 100 }));
  const stats = (data && data.waveStats) || {};
  let plays = 0;
  let completions = 0;
  let skips = 0;
  let dislikes = 0;
  for (const st of Object.values(stats)) {
    plays += Number(st && st.plays) || 0;
    completions += Number(st && st.completions) || 0;
    skips += Number(st && st.skips) || 0;
    dislikes += Number(st && st.dislikes) || 0;
  }
  const ctx = context && typeof context === 'object' ? context : {};
  return {
    hourMood: moodForHour(ctx.hour),
    topArtists: top(affinity.artist),
    topGenres: top(affinity.genre),
    topMoods: top(affinity.moods || new Map()),
    completionRate: plays > 0 ? Math.round((completions / plays) * 1000) / 1000 : 0,
    skipRate: plays > 0 ? Math.round((skips / plays) * 1000) / 1000 : 0,
    skipStreak: Math.max(0, Number(ctx.skipStreak) || 0),
    recentCompletions: Math.max(0, Number(ctx.recentCompletions) || 0),
    trackCount: Object.keys((data && data.tracks) || {}).length,
    dislikedCount: collectDislikes(data).size,
  };
}

export { trackWeight, buildAffinity, logNorm, MAX_WEIGHT };
