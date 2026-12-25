// Source badges mirror reconstructed-mobile/lib/ui/widgets.dart + track_tile.dart:
// online tracks show their provider, catalog tracks show the resolved stream
// source (sourceMap / live stream) and the saved source preference.

export function providerLabel(provider) {
  switch (provider) {
    case 'soundcloud':
      return 'SoundCloud';
    case 'youtube':
      return 'YouTube';
    case 'vk':
      return 'VK';
    case 'yandex':
      return 'Яндекс';
    case 'spotify':
      return 'Spotify';
    case 'offline':
      return 'Скачано';
    default:
      return '';
  }
}

export function providerKind(provider) {
  switch (provider) {
    case 'soundcloud':
      return 'sc';
    case 'youtube':
      return 'yt';
    case 'vk':
      return 'vk';
    case 'yandex':
      return 'ym';
    case 'spotify':
      return 'sp';
    case 'offline':
      return 'off';
    default:
      return '';
  }
}

function streamProvider(value) {
  return value === 'soundcloud' || value === 'youtube' ? value : '';
}

function badge(provider, prefix = '') {
  return {
    provider,
    kind: providerKind(provider),
    prefix,
    label: providerLabel(provider),
  };
}

export function trackBadges(
  track,
  { sourceMap = {}, sourcePrefs = {}, liveProvider = '', score = 0, matchTitle = '', nowPlaying = false, offline = false } = {}
) {
  if (!track) return [];
  if (offline) return [badge('offline')];
  const online =
    (track.source === 'soundcloud' || track.source === 'youtube') &&
    !!String(track.sourceKey || track.providerId || '');
  if (online) {
    const out = [badge(track.source)];
    if (track.preview === true) out.push({ provider: '', kind: 'preview', prefix: '', label: 'превью' });
    return out;
  }
  const live = streamProvider(liveProvider);
  const mappedEntry = sourceMap && track.id ? sourceMap[track.id] : null;
  const mapped = streamProvider(mappedEntry && mappedEntry.provider);
  const resolved = live || mapped;
  const pref = streamProvider(sourcePrefs && track.id ? sourcePrefs[track.id] : '');
  const out = [];
  if (resolved) {
    out.push(badge(resolved, nowPlaying ? 'звук:' : '→'));
    if (nowPlaying && matchTitle && Number(score) > 0) {
      out.push(badge(resolved, `совпадение ${Math.round(Math.min(1, Number(score)) * 100)}% ·`));
    }
  }
  if (pref) out.push(badge(pref, 'выбор:'));
  if (!out.length) {
    const origin = track.source === 'vk' ? 'vk' : track.source === 'yandex' ? 'yandex' : track.source === 'spotify' ? 'spotify' : '';
    if (origin) out.push(badge(origin));
  }
  if (track.preview === true) out.push({ provider: '', kind: 'preview', prefix: '', label: 'превью' });
  return out;
}

export function badgeText(item) {
  if (!item || !item.label) return '';
  return item.prefix ? `${item.prefix} ${item.label}` : item.label;
}
