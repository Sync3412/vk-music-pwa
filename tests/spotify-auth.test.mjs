// Spotify tokenless import: public links only (playlist, album, artist,
// track). No sign-in, no sp_dc cookie, no OAuth/Client ID, no Premium.
import assert from 'node:assert/strict';
import {
  SPOTIFY_LINK_KINDS,
  SPOTIFY_FREE_PLAYLIST_PAGE,
  SPOTIFY_MAX_PLAYLIST_TRACKS,
  SPOTIFY_MAX_LINKS,
  parseSpotifyLink,
  splitSpotifyLinks,
  trackFromSpotifyFree,
  importSpotifyLinks,
} from '../js/spotify.js';
import { Api } from '../js/api.js';
import * as Store from '../js/store.js';
import { __test__ as worker, handle as workerHandle } from '../worker/core.js';

const ID = (ch) => ch.repeat(22);
const A = ID('A');
const B = ID('B');
const C = ID('C');
const P1 = ID('P');
const P2 = ID('Q');
const P3 = ID('R');
const Z = ID('Z');

const rawTrack = (id, title, extra = {}) => ({
  id,
  title,
  artist: 'Artist A',
  album: 'Album',
  durationMs: 180000,
  cover: `https://img/${id}-640.jpg`,
  permalink: `https://open.spotify.com/track/${id}`,
  explicit: false,
  ...extra,
});

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: { 'content-type': 'text/html' },
  });
}

function embedHtml(entity) {
  return (
    '<html><body><script id="__NEXT_DATA__" type="application/json">' +
    JSON.stringify({ props: { pageProps: { state: { data: { entity } } } } }) +
    '</script></body></html>'
  );
}

/* ------------------------------------------------------------------ */
/*  Link parsing                                                       */
/* ------------------------------------------------------------------ */
{
  assert.deepEqual(SPOTIFY_LINK_KINDS, ['track', 'playlist', 'album', 'artist']);
  assert.deepEqual(parseSpotifyLink(`https://open.spotify.com/playlist/${P1}?si=abc`), {
    kind: 'playlist',
    id: P1,
  });
  assert.deepEqual(parseSpotifyLink(`https://open.spotify.com/intl-ru/album/${A}?si=x`), {
    kind: 'album',
    id: A,
  });
  assert.deepEqual(parseSpotifyLink(`https://open.spotify.com/embed/artist/${B}`), {
    kind: 'artist',
    id: B,
  });
  assert.deepEqual(parseSpotifyLink(`open.spotify.com/track/${C}`), { kind: 'track', id: C });
  assert.deepEqual(parseSpotifyLink(`spotify:playlist:${P1}?si=abc`), { kind: 'playlist', id: P1 });
  assert.deepEqual(parseSpotifyLink(`  https://play.spotify.com/album/${P2}  `), {
    kind: 'album',
    id: P2,
  });

  for (const bad of [
    '',
    'not a link',
    `https://open.spotify.com/user/${P1}`,
    'https://open.spotify.com/collection/tracks',
    'https://open.spotify.com/track/short',
    `https://example.com/track/${A}`,
    `spotify:user:${P1}`,
    `spotify:track:${A.slice(1)}`,
  ]) {
    assert.equal(parseSpotifyLink(bad), null, `should reject ${bad}`);
  }
}

/* ------------------------------------------------------------------ */
/*  Link list splitting                                                */
/* ------------------------------------------------------------------ */
{
  const text = [
    `"https://open.spotify.com/playlist/${P1}",`,
    `<https://open.spotify.com/album/${P2}>`,
    `https://open.spotify.com/track/${A}`,
    `https://open.spotify.com/playlist/${P1}`,
    `'spotify:artist:${P3}'`,
  ].join('\n  ');
  assert.deepEqual(splitSpotifyLinks(text), [
    `https://open.spotify.com/playlist/${P1}`,
    `https://open.spotify.com/album/${P2}`,
    `https://open.spotify.com/track/${A}`,
    `spotify:artist:${P3}`,
  ]);
  assert.deepEqual(splitSpotifyLinks('   \n\t '), []);

  const many = Array.from(
    { length: SPOTIFY_MAX_LINKS + 15 },
    (_, i) => `https://open.spotify.com/track/${String(i).padStart(22, 'a')}`
  ).join(' ');
  assert.equal(splitSpotifyLinks(many).length, SPOTIFY_MAX_LINKS);
}

/* ------------------------------------------------------------------ */
/*  Worker-parsed track -> catalog track mapping                       */
/* ------------------------------------------------------------------ */
{
  const mapped = trackFromSpotifyFree(rawTrack(A, 'Song', { explicit: true }));
  assert.equal(mapped.id, `spotify:${A}`);
  assert.equal(mapped.source, 'spotify');
  assert.equal(mapped.sourceKey, A);
  assert.equal(mapped.providerId, A);
  assert.equal(mapped.title, 'Song');
  assert.equal(mapped.artist, 'Artist A');
  assert.equal(mapped.album, 'Album');
  assert.equal(mapped.durationMs, 180000);
  assert.equal(mapped.cover, `https://img/${A}-640.jpg`);
  assert.equal(mapped.permalink, `https://open.spotify.com/track/${A}`);
  assert.equal(mapped.preview, false);
  assert.equal(mapped.metrics.explicit, true);

  const clean = trackFromSpotifyFree(rawTrack(B, 'Clean'));
  assert.equal(clean.metrics && clean.metrics.explicit, undefined);
  assert.equal(trackFromSpotifyFree(null), null);
  assert.equal(trackFromSpotifyFree({ id: 'bad' }), null);
  assert.equal(trackFromSpotifyFree({ id: A, title: '' }), null);
}

/* ------------------------------------------------------------------ */
/*  Api methods: no auth headers, page size clamps                     */
/* ------------------------------------------------------------------ */
{
  const api = new Api(() => 'https://proxy.test');
  const calls = [];
  api.request = async (path, opts) => {
    calls.push({ path, opts });
    return { ok: true };
  };
  await api.spotifyLink(`https://open.spotify.com/playlist/${P1}`);
  await api.spotifyPlaylistPage(`spotify:playlist:${P2}`, 10, 500);
  await api.spotifyPlaylistPage(P1, -5, 0);
  assert.equal(
    calls[0].path,
    `/sp/link?url=${encodeURIComponent(`https://open.spotify.com/playlist/${P1}`)}`
  );
  assert.equal(calls[0].opts.hedge, false);
  assert.equal(calls[0].opts.headers, undefined);
  assert.equal(calls[1].path, `/sp/playlist?id=${P2}&offset=10&limit=343`);
  assert.equal(calls[2].path, `/sp/playlist?id=${P1}&offset=0&limit=1`);
  for (const call of calls) {
    assert.equal(call.opts.headers, undefined, 'no token/cookie headers on Spotify requests');
    assert.equal(call.opts.hedge, false);
  }
}

/* ------------------------------------------------------------------ */
/*  importSpotifyLinks: playlist paging + album/artist/track links     */
/* ------------------------------------------------------------------ */
{
  const pageCalls = [];
  const linkCalls = [];
  const logs = [];
  const api = {
    async spotifyLink(token) {
      linkCalls.push(token);
      if (token.includes(P1)) {
        return {
          ok: true,
          kind: 'playlist',
          id: P1,
          name: 'Road Trip',
          owner: 'Killy',
          cover: 'https://img/pl.jpg',
          total: 3,
          offset: 0,
          limit: 100,
          nextOffset: 2,
          items: [rawTrack(A, 'One'), rawTrack(B, 'Two')],
        };
      }
      if (token.includes(P2)) {
        return {
          ok: true,
          kind: 'album',
          id: P2,
          name: 'Album X',
          cover: 'https://img/al.jpg',
          total: 2,
          offset: 0,
          nextOffset: 2,
          items: [rawTrack(B, 'Two'), rawTrack(C, 'Three', { explicit: true })],
        };
      }
      if (token.endsWith(P3)) {
        return {
          ok: true,
          kind: 'artist',
          id: P3,
          name: 'Artist Y',
          cover: 'https://img/ar.jpg',
          total: 1,
          offset: 0,
          nextOffset: 1,
          items: [rawTrack(C, 'Three')],
        };
      }
      if (token.endsWith(A)) {
        return {
          ok: true,
          kind: 'track',
          id: A,
          name: 'One',
          owner: 'Artist A',
          cover: `https://img/${A}-640.jpg`,
          total: 1,
          offset: 0,
          nextOffset: 1,
          items: [rawTrack(A, 'One')],
        };
      }
      throw new Error(`unexpected link ${token}`);
    },
    async spotifyPlaylistPage(id, offset, limit) {
      pageCalls.push({ id, offset, limit });
      assert.equal(id, P1);
      assert.equal(limit, SPOTIFY_FREE_PLAYLIST_PAGE);
      if (offset === 2) {
        return {
          ok: true,
          id: P1,
          name: 'Road Trip',
          cover: '',
          total: 3,
          offset: 2,
          limit,
          nextOffset: 3,
          items: [rawTrack(C, 'Three'), rawTrack(A, 'One duplicate')],
        };
      }
      return { ok: true, total: 3, offset, nextOffset: offset, items: [] };
    },
  };

  const input = [
    `spotify:playlist:${P1}`,
    `https://open.spotify.com/album/${P2}?si=1`,
    `https://open.spotify.com/artist/${P3}`,
    `https://open.spotify.com/track/${A}`,
  ].join('\n');
  const result = await importSpotifyLinks(input, { api, log: (m) => logs.push(m) });

  assert.equal(linkCalls.length, 4);
  assert.equal(result.tracks.length, 3);
  assert.deepEqual(
    result.tracks.map((t) => t.id).sort(),
    [`spotify:${A}`, `spotify:${B}`, `spotify:${C}`].sort()
  );
  const trackC = result.tracks.find((t) => t.id === `spotify:${C}`);
  assert.equal(trackC.title, 'Three');
  assert.equal(trackC.metrics.explicit, true);
  const trackA = result.tracks.find((t) => t.id === `spotify:${A}`);
  assert.equal(trackA.title, 'One');
  assert.equal(trackA.preview, false);

  assert.equal(result.playlists.length, 4);
  const byId = Object.fromEntries(result.playlists.map((p) => [p.id, p]));
  const pl = byId[`sp:playlist:${P1}`];
  assert.ok(pl, 'playlist imported');
  assert.equal(pl.source, 'spotify');
  assert.equal(pl.sourceId, `playlist:${P1}`);
  assert.equal(pl.title, 'Spotify — Road Trip');
  assert.equal(pl.cover, 'https://img/pl.jpg');
  assert.deepEqual(pl.trackIds, [`spotify:${A}`, `spotify:${B}`, `spotify:${C}`]);

  const al = byId[`sp:album:${P2}`];
  assert.ok(al, 'album imported');
  assert.equal(al.sourceId, `album:${P2}`);
  assert.equal(al.title, 'Spotify — Album X');
  assert.equal(al.cover, 'https://img/al.jpg');
  assert.deepEqual(al.trackIds, [`spotify:${B}`, `spotify:${C}`]);

  const ar = byId[`sp:artist:${P3}`];
  assert.ok(ar, 'artist imported');
  assert.equal(ar.sourceId, `artist:${P3}`);
  assert.equal(ar.title, 'Spotify — Artist Y');
  assert.deepEqual(ar.trackIds, [`spotify:${C}`]);

  const tr = byId[`sp:track:${A}`];
  assert.ok(tr, 'track imported');
  assert.equal(tr.sourceId, `track:${A}`);
  assert.equal(tr.title, 'Spotify — One');
  assert.deepEqual(tr.trackIds, [`spotify:${A}`]);

  assert.deepEqual(
    result.entries.map((e) => `${e.kind}:${e.id}:${e.count}`),
    [`playlist:${P1}:3`, `album:${P2}:2`, `artist:${P3}:1`, `track:${A}:1`]
  );
  assert.equal(result.entries[0].playlistId, `sp:playlist:${P1}`);
  assert.deepEqual(pageCalls, [{ id: P1, offset: 2, limit: SPOTIFY_FREE_PLAYLIST_PAGE }]);
  assert.ok(logs.some((m) => /плейлист «Road Trip»: 3 треков/.test(m)));
  assert.ok(logs.some((m) => /альбом «Album X»: 2 треков/.test(m)));
  assert.ok(logs.some((m) => /артист «Artist Y»: 1 треков/.test(m)));
  assert.ok(logs.some((m) => /трек «One»: 1 треков/.test(m)));
  assert.ok(logs.some((m) => /итого 3 уникальных треков, 4 плейлистов/.test(m)));

  // Result merges into the local store and the playlists stay playable.
  const st = Store.defaultState();
  Store.mergeImport(st, result);
  assert.equal(st.playlists.length, 4);
  assert.ok(st.catalog[`spotify:${A}`]);
  assert.ok(st.catalog[`spotify:${C}`]);
}

/* ------------------------------------------------------------------ */
/*  importSpotifyLinks: guards, failures, bounds                       */
/* ------------------------------------------------------------------ */
{
  await assert.rejects(() => importSpotifyLinks('   '), /Вставь хотя бы одну ссылку Spotify/);
  await assert.rejects(
    () => importSpotifyLinks(`https://open.spotify.com/track/${A}`, { api: {} }),
    /Прокси не поддерживает импорт Spotify/
  );
  await assert.rejects(
    () => importSpotifyLinks(`https://open.spotify.com/track/${A}`, { api: null }),
    /Прокси не поддерживает импорт Spotify/
  );

  // Every link fails -> the first error is rethrown.
  const alwaysFail = {
    async spotifyLink() {
      throw new Error('плейлист Spotify не найден или приватный');
    },
    async spotifyPlaylistPage() {
      throw new Error('should not be called');
    },
  };
  await assert.rejects(
    () => importSpotifyLinks(`https://open.spotify.com/playlist/${P1}`, { api: alwaysFail }),
    /не найден или приватный/
  );

  // Partial failure: successful links still import, the failure is logged.
  const partialLogs = [];
  let partialLink = 0;
  const partialApi = {
    async spotifyLink() {
      partialLink++;
      if (partialLink === 1) throw new Error('альбом не найден');
      return {
        ok: true,
        kind: 'track',
        id: B,
        name: 'Two',
        total: 1,
        offset: 0,
        nextOffset: 1,
        items: [rawTrack(B, 'Two')],
      };
    },
    async spotifyPlaylistPage() {
      throw new Error('should not be called');
    },
  };
  const partial = await importSpotifyLinks(
    `https://open.spotify.com/album/${P2}\nhttps://open.spotify.com/track/${B}`,
    { api: partialApi, log: (m) => partialLogs.push(m) }
  );
  assert.equal(partial.playlists.length, 1);
  assert.deepEqual(partial.playlists[0].trackIds, [`spotify:${B}`]);
  assert.ok(partialLogs.some((m) => /ссылка пропущена — альбом не найден/.test(m)));
  assert.ok(partialLogs.some((m) => /пропущено ссылок: 1/.test(m)));

  // Empty pages / bogus ids are skipped; only-empty result fails cleanly.
  const emptyLogs = [];
  const emptyApi = {
    async spotifyLink(token) {
      if (token.endsWith(P1)) {
        return { ok: true, kind: 'playlist', id: P1, name: 'Empty', total: 0, items: [] };
      }
      if (token.endsWith(P2)) {
        return { ok: true, kind: 'playlist', id: 'bad', name: 'Bogus', items: [rawTrack(A, 'One')] };
      }
      return null;
    },
    async spotifyPlaylistPage() {
      throw new Error('should not be called');
    },
  };
  await assert.rejects(
    () =>
      importSpotifyLinks(
        `https://open.spotify.com/playlist/${P1}\nhttps://open.spotify.com/playlist/${P2}\nhttps://open.spotify.com/playlist/${P3}`,
        { api: emptyApi, log: (m) => emptyLogs.push(m) }
      ),
    /ни одного трека/
  );
  assert.ok(emptyLogs.some((m) => /«Empty»: треков нет — пропущен/.test(m)));
  assert.ok(emptyLogs.some((m) => /не удалось определить id/.test(m)));
  assert.ok(emptyLogs.some((m) => /пустой ответ/.test(m)));

  // A stuck nextOffset never loops forever.
  let stuckPages = 0;
  const stuckApi = {
    async spotifyLink() {
      return {
        ok: true,
        kind: 'playlist',
        id: P1,
        name: 'Stuck',
        total: 100,
        offset: 0,
        nextOffset: 1,
        items: [rawTrack(A, 'One')],
      };
    },
    async spotifyPlaylistPage(id, offset, limit) {
      stuckPages++;
      return {
        ok: true,
        id,
        total: 100,
        offset,
        limit,
        nextOffset: offset,
        items: [rawTrack(B, 'Two')],
      };
    },
  };
  const stuck = await importSpotifyLinks(`https://open.spotify.com/playlist/${P1}`, {
    api: stuckApi,
  });
  assert.equal(stuckPages, 1);
  assert.deepEqual(stuck.playlists[0].trackIds, [`spotify:${A}`, `spotify:${B}`]);

  // Playlist import stops at the hard track cap.
  const hugeItems = Array.from({ length: SPOTIFY_MAX_PLAYLIST_TRACKS + 20 }, (_, i) =>
    rawTrack(String(i).padStart(22, '0'), `Song ${i}`)
  );
  const hugeApi = {
    async spotifyLink() {
      return {
        ok: true,
        kind: 'playlist',
        id: P1,
        name: 'Huge',
        total: hugeItems.length,
        offset: 0,
        nextOffset: hugeItems.length,
        items: hugeItems,
      };
    },
    async spotifyPlaylistPage() {
      throw new Error('should not be called after the cap');
    },
  };
  const huge = await importSpotifyLinks(`https://open.spotify.com/playlist/${P1}`, {
    api: hugeApi,
  });
  assert.equal(huge.playlists[0].trackIds.length, SPOTIFY_MAX_PLAYLIST_TRACKS);
  assert.equal(huge.tracks.length, SPOTIFY_MAX_PLAYLIST_TRACKS);

  assert.ok(SPOTIFY_FREE_PLAYLIST_PAGE > 0 && SPOTIFY_FREE_PLAYLIST_PAGE <= 100);
  assert.ok(SPOTIFY_MAX_PLAYLIST_TRACKS >= 1000);
}

/* ------------------------------------------------------------------ */
/*  Worker TOTP (anonymous web-player session, no user account)        */
/* ------------------------------------------------------------------ */
{
  const rawSecret = ',7/*F("rLJ2oxaKL^f+E1xvP@N';
  const key = worker.spTotpKeyBytes(new TextEncoder().encode(rawSecret));
  assert.equal(
    new TextDecoder().decode(key),
    '376136387538459893883312310911992847112448894410210511297108'
  );
  assert.equal(await worker.spGenerateTotp(key, 1699999980), '371599');
  assert.equal(await worker.spGenerateTotp(key, 1699999981), '371599');
  const next = await worker.spGenerateTotp(key, 1700000010);
  assert.match(next, /^\d{6}$/);
  assert.notEqual(next, '371599');
}

/* ------------------------------------------------------------------ */
/*  Worker parsers: Spotify links, embed entities, pathfinder pages    */
/* ------------------------------------------------------------------ */
{
  assert.deepEqual(worker.spParseSpotifyLink(`https://open.spotify.com/intl-ru/playlist/${P1}?si=1`), {
    kind: 'playlist',
    id: P1,
  });
  assert.equal(worker.spParseSpotifyLink('https://open.spotify.com/user/abc'), null);

  // Embed page: playlist with duplicates, local tracks and cover art.
  const playlistEntity = {
    type: 'playlist',
    name: 'Public Mix',
    uri: `spotify:playlist:${P1}`,
    subtitle: 'Killy',
    coverArt: {
      sources: [
        { url: 'https://img/s.jpg', width: 64, height: 64 },
        { url: 'https://img/l.jpg', width: 640, height: 640 },
      ],
    },
    trackList: [
      {
        uri: `spotify:track:${A}`,
        title: 'One',
        subtitle: 'Artist A',
        duration: 180000,
        isExplicit: true,
      },
      { uri: 'spotify:local:xyz', title: 'Local', subtitle: 'Local Artist', duration: 1000 },
      { uri: `spotify:track:${B}`, title: 'Two', subtitle: 'Artist B', duration: 200000 },
      { uri: `spotify:track:${A}`, title: 'One duplicate', subtitle: 'Artist A', duration: 1 },
      { uri: `spotify:episode:${C}`, title: 'Episode', subtitle: 'Podcast', duration: 1 },
    ],
  };
  const playlist = worker.spParseEmbedEntity(embedHtml(playlistEntity), 'playlist', P1);
  assert.equal(playlist.kind, 'playlist');
  assert.equal(playlist.id, P1);
  assert.equal(playlist.name, 'Public Mix');
  assert.equal(playlist.owner, 'Killy');
  assert.equal(playlist.cover, 'https://img/l.jpg');
  assert.equal(playlist.total, 2);
  assert.equal(playlist.nextOffset, 2);
  assert.deepEqual(playlist.items, [
    {
      id: A,
      title: 'One',
      artist: 'Artist A',
      album: '',
      durationMs: 180000,
      cover: 'https://img/l.jpg',
      permalink: `https://open.spotify.com/track/${A}`,
      explicit: true,
    },
    {
      id: B,
      title: 'Two',
      artist: 'Artist B',
      album: '',
      durationMs: 200000,
      cover: 'https://img/l.jpg',
      permalink: `https://open.spotify.com/track/${B}`,
      explicit: false,
    },
  ]);

  // Embed page: album uses visualIdentity for cover and puts the album name on tracks.
  const album = worker.spParseEmbedEntity(
    embedHtml({
      type: 'album',
      name: 'Album X',
      uri: `spotify:album:${P2}`,
      subtitle: 'Artist X · 2020',
      visualIdentity: {
        image: [
          { url: 'https://img/al-64.jpg', maxWidth: 64, maxHeight: 64 },
          { url: 'https://img/al-640.jpg', maxWidth: 640, maxHeight: 640 },
        ],
      },
      trackList: [
        { uri: `spotify:track:${C}`, title: 'Three', subtitle: 'Artist X', duration: 210000 },
      ],
    }),
    'album',
    P2
  );
  assert.equal(album.kind, 'album');
  assert.equal(album.name, 'Album X');
  assert.equal(album.cover, 'https://img/al-640.jpg');
  assert.equal(album.total, 1);
  assert.equal(album.items[0].album, 'Album X');
  assert.equal(album.items[0].id, C);

  // Embed page: artist has no owner subtitle and keeps top tracks.
  const artist = worker.spParseEmbedEntity(
    embedHtml({
      type: 'artist',
      name: 'Artist Y',
      uri: `spotify:artist:${P3}`,
      coverArt: { sources: [{ url: 'https://img/ar.jpg', width: 300, height: 300 }] },
      trackList: [
        { uri: `spotify:track:${A}`, title: 'One', subtitle: 'Artist Y', duration: 180000 },
      ],
    }),
    'artist',
    P3
  );
  assert.equal(artist.kind, 'artist');
  assert.equal(artist.owner, '');
  assert.equal(artist.cover, 'https://img/ar.jpg');
  assert.deepEqual(artist.items.map((t) => t.id), [A]);

  // Kind/id mismatches and malformed pages are rejected.
  assert.equal(worker.spParseEmbedEntity(embedHtml(playlistEntity), 'album', P1), null);
  assert.equal(worker.spParseEmbedEntity(embedHtml(playlistEntity), 'playlist', P2), null);
  assert.equal(worker.spParseEmbedEntity('<html>no data</html>', 'playlist', P1), null);
  assert.equal(
    worker.spParseEmbedEntity(
      '<script id="__NEXT_DATA__" type="application/json">{bad json</script>',
      'playlist',
      P1
    ),
    null
  );

  // Pathfinder playlist page parsing.
  const page = worker.spParsePlaylistPage(
    {
      playlistV2: {
        __typename: 'Playlist',
        name: 'Today’s Top Hits',
        uri: `spotify:playlist:${P1}`,
        ownerV2: { data: { name: 'Spotify' } },
        images: { items: [{ sources: [{ url: 'https://img/p.jpg', width: 300, height: 300 }] }] },
        content: {
          totalCount: 3,
          items: [
            {
              itemV2: {
                data: {
                  __typename: 'Track',
                  uri: `spotify:track:${A}`,
                  name: 'One',
                  artists: { items: [{ profile: { name: 'Artist A' } }] },
                  albumOfTrack: {
                    name: 'Album',
                    coverArt: {
                      sources: [
                        { url: 'https://img/s.jpg', width: 64, height: 64 },
                        { url: 'https://img/b.jpg', width: 640, height: 640 },
                      ],
                    },
                  },
                  trackDuration: { totalMilliseconds: 180000 },
                  contentRating: { label: 'EXPLICIT' },
                },
              },
            },
            { itemV2: { data: { __typename: 'LocalTrack', uri: 'spotify:local:x', name: 'Local' } } },
            {
              itemV2: {
                data: {
                  __typename: 'Track',
                  uri: `spotify:track:${B}`,
                  name: 'Two',
                  artists: { items: [{ profile: { name: 'Artist B' } }] },
                  trackDuration: { totalMilliseconds: 190000 },
                },
              },
            },
          ],
        },
      },
    },
    100,
    100
  );
  assert.equal(page.id, P1);
  assert.equal(page.name, 'Today’s Top Hits');
  assert.equal(page.owner, 'Spotify');
  assert.equal(page.cover, 'https://img/p.jpg');
  assert.equal(page.total, 3);
  assert.equal(page.offset, 100);
  assert.equal(page.limit, 100);
  assert.equal(page.nextOffset, 103);
  assert.deepEqual(page.items, [
    {
      id: A,
      title: 'One',
      artist: 'Artist A',
      album: 'Album',
      durationMs: 180000,
      cover: 'https://img/b.jpg',
      permalink: `https://open.spotify.com/track/${A}`,
      explicit: true,
    },
    {
      id: B,
      title: 'Two',
      artist: 'Artist B',
      album: '',
      durationMs: 190000,
      cover: '',
      permalink: `https://open.spotify.com/track/${B}`,
      explicit: false,
    },
  ]);
  assert.throws(
    () => worker.spParsePlaylistPage({ playlistV2: { __typename: 'NotFound' } }, 0, 100),
    (e) => e.status === 404
  );

  assert.equal(
    worker.spNormalizeHashMap(
      { operations: { fetchPlaylist: { hash: 'f'.repeat(64) }, unknown: { hash: 'a'.repeat(64) } } },
      { fetchPlaylist: 'old' }
    ).fetchPlaylist,
    'f'.repeat(64)
  );
  assert.equal(
    worker.spPickArt([
      { url: 'https://img/s.jpg', width: 64, height: 64 },
      { url: 'https://img/l.jpg', maxWidth: 640, maxHeight: 640 },
    ]),
    'https://img/l.jpg'
  );
}

/* ------------------------------------------------------------------ */
/*  Worker routes with a mocked Spotify upstream (no user credentials) */
/* ------------------------------------------------------------------ */
{
  const realFetch = globalThis.fetch;
  const calls = [];
  let pathfinderCalls = 0;
  let tokenCalls = 0;

  const trackItem = (id, name, artist) => ({
    itemV2: {
      data: {
        __typename: 'Track',
        uri: `spotify:track:${id}`,
        name,
        artists: { items: [{ profile: { name: artist } }] },
        trackDuration: { totalMilliseconds: 180000 },
      },
    },
  });

  const mock = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, method: init.method || 'GET', body: init.body || '', headers: init.headers || {} });
    if (url.startsWith('https://open.spotify.com/api/server-time')) {
      return jsonResponse({ serverTime: 1700000000 });
    }
    if (url.startsWith('https://open.spotify.com/api/token')) {
      tokenCalls++;
      const u = new URL(url);
      assert.equal(u.searchParams.get('productType'), 'web-player');
      assert.match(u.searchParams.get('totp') || '', /^\d{6}$/);
      assert.ok(u.searchParams.get('totpVer'));
      const cookie = String((init.headers && init.headers.cookie) || '');
      assert.equal(cookie.includes('sp_dc='), false, 'anonymous token must not send a user cookie');
      return jsonResponse({
        accessToken: 'anon-access',
        clientId: 'cid',
        isAnonymous: true,
        accessTokenExpirationTimestampMs: Date.now() + 3600000,
      });
    }
    if (url.startsWith('https://clienttoken.spotify.com/v1/clienttoken')) {
      return jsonResponse({
        response_type: 'RESPONSE_GRANTED_TOKEN_RESPONSE',
        granted_token: { token: 'anon-client-token' },
      });
    }
    if (url === 'https://api-partner.spotify.com/pathfinder/v2/query') {
      pathfinderCalls++;
      const body = JSON.parse(init.body || '{}');
      assert.equal(body.operationName, 'fetchPlaylist');
      assert.equal(init.headers['client-token'], 'anon-client-token');
      assert.equal(init.headers.authorization, 'Bearer anon-access');
      assert.match(body.extensions.persistedQuery.sha256Hash, /^[a-f0-9]{64}$/);
      const uri = String(body.variables && body.variables.uri);
      if (uri.endsWith(`:${Z}`)) {
        return jsonResponse({ data: { playlistV2: { __typename: 'NotFound' } } });
      }
      const offset = Number(body.variables && body.variables.offset) || 0;
      const items =
        offset === 0
          ? [
              trackItem(A, 'One', 'Artist A'),
              { itemV2: { data: { __typename: 'LocalTrack', uri: 'spotify:local:x', name: 'Local' } } },
            ]
          : [trackItem(B, 'Two', 'Artist B')];
      return jsonResponse({
        data: {
          playlistV2: {
            __typename: 'Playlist',
            name: 'Public Mix',
            uri,
            ownerV2: { data: { name: 'Killy' } },
            images: {
              items: [{ sources: [{ url: 'https://img/pl-640.jpg', width: 640, height: 640 }] }],
            },
            content: { totalCount: 3, items },
          },
        },
      });
    }
    if (url === `https://open.spotify.com/embed/playlist/${P1}`) {
      return htmlResponse(
        embedHtml({
          type: 'playlist',
          name: 'Public Mix',
          uri: `spotify:playlist:${P1}`,
          subtitle: 'Killy',
          coverArt: { sources: [{ url: 'https://img/pl-640.jpg', width: 640, height: 640 }] },
          trackList: [
            { uri: `spotify:track:${A}`, title: 'One', subtitle: 'Artist A', duration: 180000 },
          ],
        })
      );
    }
    if (url === `https://open.spotify.com/embed/playlist/${P3}`) {
      return htmlResponse(
        embedHtml({
          type: 'playlist',
          name: 'Embed Fallback',
          uri: `spotify:playlist:${P3}`,
          subtitle: 'Killy',
          trackList: [
            { uri: `spotify:track:${B}`, title: 'Two', subtitle: 'Artist B', duration: 190000 },
          ],
        })
      );
    }
    if (url === `https://open.spotify.com/embed/album/${P2}`) {
      return htmlResponse(
        embedHtml({
          type: 'album',
          name: 'Album X',
          uri: `spotify:album:${P2}`,
          subtitle: 'Artist X',
          coverArt: { sources: [{ url: 'https://img/al-640.jpg', width: 640, height: 640 }] },
          trackList: [
            { uri: `spotify:track:${C}`, title: 'Three', subtitle: 'Artist X', duration: 210000 },
          ],
        })
      );
    }
    if (url === `https://open.spotify.com/embed/artist/${P3}`) {
      return htmlResponse(
        embedHtml({
          type: 'artist',
          name: 'Artist Y',
          uri: `spotify:artist:${P3}`,
          coverArt: { sources: [{ url: 'https://img/ar-640.jpg', width: 640, height: 640 }] },
          trackList: [
            { uri: `spotify:track:${A}`, title: 'One', subtitle: 'Artist Y', duration: 180000 },
          ],
        })
      );
    }
    if (url === `https://open.spotify.com/embed/track/${A}`) {
      return htmlResponse(
        embedHtml({
          type: 'track',
          name: 'One',
          uri: `spotify:track:${A}`,
          artists: [{ name: 'Artist A' }],
          album: { name: 'Album' },
          duration: 180000,
          visualIdentity: {
            image: [{ url: 'https://img/t-640.jpg', maxWidth: 640, maxHeight: 640 }],
          },
        })
      );
    }
    return new Response('not found', { status: 404 });
  };

  try {
    globalThis.fetch = mock;

    // OPTIONS advertises no sp_dc header.
    const opt = await workerHandle(new Request('https://proxy.test/sp/link', { method: 'OPTIONS' }), {}, null);
    assert.equal(opt.status, 204);
    assert.equal(opt.headers.get('access-control-allow-headers').includes('x-sp-dc'), false);

    // Removed cookie routes are gone.
    for (const path of ['/sp/account', '/sp/liked']) {
      const res = await workerHandle(new Request(`https://proxy.test${path}`), {}, null);
      assert.equal(res.status, 404, `${path} should be removed`);
    }

    // Playlist link: anonymous token + pathfinder, full page metadata.
    calls.length = 0;
    const plUrl = `https://open.spotify.com/playlist/${P1}?si=test`;
    const plRes = await workerHandle(
      new Request(`https://proxy.test/sp/link?url=${encodeURIComponent(plUrl)}`),
      {},
      null
    );
    assert.equal(plRes.status, 200);
    const pl = await plRes.json();
    assert.equal(pl.ok, true);
    assert.equal(pl.kind, 'playlist');
    assert.equal(pl.id, P1);
    assert.equal(pl.name, 'Public Mix');
    assert.equal(pl.cover, 'https://img/pl-640.jpg');
    assert.equal(pl.total, 3);
    assert.equal(pl.nextOffset, 2);
    assert.deepEqual(pl.items.map((t) => t.id), [A]);
    assert.equal(tokenCalls, 1);
    assert.equal(pathfinderCalls, 1);
    const pfCall = calls.find((c) => c.url.includes('api-partner.spotify.com'));
    const pfBody = JSON.parse(pfCall.body);
    assert.deepEqual(pfBody.variables, {
      uri: `spotify:playlist:${P1}`,
      offset: 0,
      limit: 100,
      enableWatchFeedEntrypoint: false,
    });
    assert.ok(
      calls.every((c) => !String(c.headers.cookie || '').includes('sp_dc=')),
      'no route sends sp_dc upstream'
    );

    // Playlist paging route: offset/limit clamped, cached anonymous session.
    const pageRes = await workerHandle(
      new Request(`https://proxy.test/sp/playlist?id=spotify:playlist:${P1}&offset=100&limit=999`),
      {},
      null
    );
    assert.equal(pageRes.status, 200);
    const page = await pageRes.json();
    assert.equal(page.ok, true);
    assert.equal(page.offset, 100);
    assert.equal(page.limit, 343);
    assert.equal(page.nextOffset, 101);
    assert.deepEqual(page.items.map((t) => t.id), [B]);
    assert.equal(pathfinderCalls, 2);
    assert.equal(tokenCalls, 1, 'anonymous session is reused across requests');
    const pagePf = JSON.parse(
      calls.filter((c) => c.url.includes('api-partner.spotify.com')).pop().body
    );
    assert.equal(pagePf.variables.offset, 100);
    assert.equal(pagePf.variables.limit, 343);

    // Album link: embed page, no pathfinder hit.
    const pathBeforeAlbum = pathfinderCalls;
    const albumRes = await workerHandle(
      new Request(
        `https://proxy.test/sp/link?url=${encodeURIComponent(`https://open.spotify.com/album/${P2}`)}`
      ),
      {},
      null
    );
    assert.equal(albumRes.status, 200);
    const album = await albumRes.json();
    assert.equal(album.kind, 'album');
    assert.equal(album.name, 'Album X');
    assert.equal(album.cover, 'https://img/al-640.jpg');
    assert.deepEqual(album.items.map((t) => t.id), [C]);
    assert.equal(album.items[0].album, 'Album X');
    assert.equal(pathfinderCalls, pathBeforeAlbum, 'album import needs no token');

    // Artist link: embed page top tracks.
    const artistRes = await workerHandle(
      new Request(
        `https://proxy.test/sp/link?url=${encodeURIComponent(`https://open.spotify.com/artist/${P3}`)}`
      ),
      {},
      null
    );
    assert.equal(artistRes.status, 200);
    const artist = await artistRes.json();
    assert.equal(artist.kind, 'artist');
    assert.equal(artist.name, 'Artist Y');
    assert.equal(artist.owner, '');
    assert.deepEqual(artist.items.map((t) => t.id), [A]);

    // Track link: embed metadata -> single-item response.
    const trackRes = await workerHandle(
      new Request(
        `https://proxy.test/sp/link?url=${encodeURIComponent(`https://open.spotify.com/track/${A}`)}`
      ),
      {},
      null
    );
    assert.equal(trackRes.status, 200);
    const track = await trackRes.json();
    assert.equal(track.kind, 'track');
    assert.equal(track.id, A);
    assert.equal(track.name, 'One');
    assert.equal(track.owner, 'Artist A');
    assert.equal(track.total, 1);
    assert.deepEqual(track.items, [
      {
        id: A,
        title: 'One',
        artist: 'Artist A',
        album: 'Album',
        durationMs: 180000,
        cover: 'https://img/t-640.jpg',
        permalink: `https://open.spotify.com/track/${A}`,
        explicit: false,
      },
    ]);

    // Invalid link / id are 400.
    const badLink = await workerHandle(
      new Request('https://proxy.test/sp/link?url=not-a-link'),
      {},
      null
    );
    assert.equal(badLink.status, 400);
    const badId = await workerHandle(new Request('https://proxy.test/sp/playlist?id=bad'), {}, null);
    assert.equal(badId.status, 400);

    // Pathfinder 500 falls back to the public embed playlist (first 100).
    const fallbackMock = async (input, init = {}) => {
      const url = String(input);
      calls.push({ url, method: init.method || 'GET', body: init.body || '', headers: init.headers || {} });
      if (url === 'https://api-partner.spotify.com/pathfinder/v2/query') {
        return jsonResponse({ errors: [{ message: 'upstream down' }] }, 500);
      }
      if (url === `https://open.spotify.com/embed/playlist/${P3}`) {
        return htmlResponse(
          embedHtml({
            type: 'playlist',
            name: 'Embed Fallback',
            uri: `spotify:playlist:${P3}`,
            subtitle: 'Killy',
            trackList: [
              { uri: `spotify:track:${B}`, title: 'Two', subtitle: 'Artist B', duration: 190000 },
            ],
          })
        );
      }
      if (url.startsWith('https://open.spotify.com/api/token')) {
        return jsonResponse({ accessToken: 'anon-access', clientId: 'cid', isAnonymous: true });
      }
      return new Response('not found', { status: 404 });
    };
    globalThis.fetch = fallbackMock;
    const fbRes = await workerHandle(
      new Request(
        `https://proxy.test/sp/link?url=${encodeURIComponent(`https://open.spotify.com/playlist/${P3}`)}`
      ),
      {},
      null
    );
    assert.equal(fbRes.status, 200);
    const fb = await fbRes.json();
    assert.equal(fb.kind, 'playlist');
    assert.equal(fb.name, 'Embed Fallback');
    assert.deepEqual(fb.items.map((t) => t.id), [B]);

    // Private / missing playlist: pathfinder NotFound + embed 404 -> 404.
    globalThis.fetch = mock;
    const missingRes = await workerHandle(
      new Request(
        `https://proxy.test/sp/link?url=${encodeURIComponent(`https://open.spotify.com/playlist/${Z}`)}`
      ),
      {},
      null
    );
    assert.equal(missingRes.status, 404);
    assert.match((await missingRes.json()).error, /не найден|приватный/);
  } finally {
    globalThis.fetch = realFetch;
  }
}

/* ------------------------------------------------------------------ */
/*  No Spotify secrets/legacy fields in local state or sync snapshot   */
/* ------------------------------------------------------------------ */
{
  const st = Store.defaultState();
  for (const key of ['spotifyCookie', 'spotifyUid', 'spotifyName', 'spotifyToken']) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(st.config, key),
      false,
      `default config must not define ${key}`
    );
  }
  st.config.spotifyCookie = 'sp_dc=sp-cookie-secret-0123456789';
  st.config.spotifyUid = 'sp-uid';
  st.config.spotifyName = 'sp-name';
  const snap = Store.buildSyncData(st);
  const raw = JSON.stringify(snap);
  for (const needle of ['sp-cookie-secret', 'spotifyCookie', 'spotifyUid', 'spotifyName']) {
    assert.ok(!raw.includes(needle), `sync snapshot leaked ${needle}`);
  }
}

console.log('spotify-auth.test.mjs: PASS');
