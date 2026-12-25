import assert from 'node:assert/strict';
import {
  batchSummary,
  buildFilename,
  extensionForMime,
  formatBytes,
  hlsOutputFormat,
  parseHlsMediaPlaylist,
  partitionDownloads,
  progressLabel,
  sanitizeFilenamePart,
} from '../js/download.js';
import { handle } from '../worker/core.js';

// --- pure helpers ---------------------------------------------------------

assert.equal(sanitizeFilenamePart('AC/DC: Back? *In* Black <live>'), 'AC DC Back In Black live');
assert.equal(sanitizeFilenamePart('  ...  '), '');
assert.equal(sanitizeFilenamePart('a'.repeat(200), 80).length, 80);

assert.equal(extensionForMime('audio/mpeg'), 'mp3');
assert.equal(extensionForMime('audio/mpeg; charset=binary'), 'mp3');
assert.equal(extensionForMime('audio/mp4'), 'm4a');
assert.equal(extensionForMime('audio/webm; codecs="opus"'), 'webm');
assert.equal(extensionForMime('audio/flac'), 'flac');
assert.equal(extensionForMime('', 'youtube'), 'm4a');
assert.equal(extensionForMime('', 'soundcloud'), 'mp3');

assert.equal(buildFilename({ artist: 'Кино', title: 'Группа крови' }, 'mp3'), 'Кино - Группа крови.mp3');
assert.equal(buildFilename({ artist: '', title: 'Без артиста' }, 'm4a'), 'Без артиста.m4a');
assert.equal(buildFilename({ artist: 'A/B', title: 'C:D?' }, 'FLAC'), 'A B - C D.flac');
assert.equal(buildFilename({ artist: '', title: '' }, 'mp3'), 'track.mp3');

assert.equal(formatBytes(0), '0 Б');
assert.equal(formatBytes(1536), '2 КБ');
assert.equal(formatBytes(5 * 1024 * 1024), '5,0 МБ');
assert.equal(progressLabel(512, 1024), '50% · 512 Б');
assert.equal(progressLabel(0, 0), '0 Б');

// Playlist queue partitioning: skip already downloaded, collapse duplicate ids.
{
  const tracks = [
    { id: 'a', title: 'A' },
    { id: 'b', title: 'B' },
    { id: 'a', title: 'A dup' },
    { id: 'c', title: 'C' },
    null,
    { title: 'no id' },
  ];
  const withMap = partitionDownloads(tracks, new Map([['b', {}]]));
  assert.deepEqual(
    withMap.queue.map((t) => t.id),
    ['a', 'c']
  );
  assert.equal(withMap.skipped, 1);
  const withSet = partitionDownloads(tracks, new Set(['a', 'c']));
  assert.deepEqual(
    withSet.queue.map((t) => t.id),
    ['b']
  );
  assert.equal(withSet.skipped, 2);
  const none = partitionDownloads(tracks, null);
  assert.deepEqual(
    none.queue.map((t) => t.id),
    ['a', 'b', 'c']
  );
  assert.equal(none.skipped, 0);
  assert.deepEqual(partitionDownloads([], new Map()), { queue: [], skipped: 0 });
}

assert.equal(batchSummary({ ok: 10, failed: 0, skipped: 0, total: 10 }), 'скачано 10');
assert.equal(batchSummary({ ok: 8, failed: 1, skipped: 2, total: 9 }), 'скачано 8, уже были 2, ошибок 1');
assert.equal(batchSummary({ ok: 3, failed: 0, skipped: 1, cancelled: true, total: 10 }), 'Отменено: скачано 3 из 10');

// --- HLS playlist parsing + container detection for SoundCloud downloads ---

{
  const playlist = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:10',
    '#EXT-X-MAP:URI="https://proxy.test/sc/seg?u=init"',
    '#EXT-X-KEY:METHOD=NONE',
    '#EXTINF:10.0,',
    'https://proxy.test/sc/seg?u=seg0',
    '#EXTINF:9.5,',
    'https://proxy.test/sc/seg?u=seg1',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const plan = parseHlsMediaPlaylist(playlist);
  assert.equal(plan.master, false);
  assert.equal(plan.encrypted, false);
  assert.equal(plan.durationSec, 19.5);
  assert.deepEqual(plan.init, [{ url: 'https://proxy.test/sc/seg?u=init' }]);
  assert.deepEqual(plan.segments, [
    { url: 'https://proxy.test/sc/seg?u=seg0' },
    { url: 'https://proxy.test/sc/seg?u=seg1' },
  ]);

  // Relative URIs resolve against the playlist URL, byte ranges carry over.
  const rel = parseHlsMediaPlaylist(
    [
      '#EXTM3U',
      '#EXT-X-MAP:URI="init.mp4"',
      '#EXT-X-BYTERANGE:100@0',
      'media.mp4',
      '#EXT-X-BYTERANGE:200',
      'media.mp4',
      'tail.mp3',
    ].join('\n'),
    'https://proxy.test/sc/hls.m3u8?id=1'
  );
  assert.equal(rel.init[0].url, 'https://proxy.test/sc/init.mp4');
  assert.deepEqual(rel.segments[0], { url: 'https://proxy.test/sc/media.mp4', range: { start: 0, end: 99 } });
  assert.deepEqual(rel.segments[1], { url: 'https://proxy.test/sc/media.mp4', range: { start: 100, end: 299 } });
  assert.deepEqual(rel.segments[2], { url: 'https://proxy.test/sc/tail.mp3' });

  const encrypted = parseHlsMediaPlaylist(
    ['#EXTM3U', '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"', '#EXTINF:5,', 'a.ts'].join('\n')
  );
  assert.equal(encrypted.encrypted, true);

  const master = parseHlsMediaPlaylist(['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=128000', 'low.m3u8'].join('\n'));
  assert.equal(master.master, true);
  assert.equal(master.segments.length, 0);
}

{
  const bytes = (...arr) => new Uint8Array(arr);
  assert.deepEqual(hlsOutputFormat({ hasMap: true }), { mime: 'audio/mp4', ext: 'm4a' });
  const fmp4Init = bytes(0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70); // '....ftyp'
  assert.deepEqual(hlsOutputFormat({ init: fmp4Init }), { mime: 'audio/mp4', ext: 'm4a' });
  assert.deepEqual(hlsOutputFormat({ firstSegment: bytes(0x49, 0x44, 0x33, 4) }), {
    mime: 'audio/mpeg',
    ext: 'mp3',
  });
  assert.deepEqual(hlsOutputFormat({ firstSegment: bytes(0xff, 0xfb, 0x90, 0) }), {
    mime: 'audio/mpeg',
    ext: 'mp3',
  });
  assert.deepEqual(hlsOutputFormat({ firstSegment: bytes(0xff, 0xf1, 0x50, 0) }), {
    mime: 'audio/aac',
    ext: 'aac',
  });
  const ts = new Uint8Array(189);
  ts[0] = 0x47;
  ts[188] = 0x47;
  assert.deepEqual(hlsOutputFormat({ firstSegment: ts }), { mime: 'video/mp2t', ext: 'ts' });
  assert.deepEqual(hlsOutputFormat({ contentType: 'audio/mp4; codecs="mp4a.40.2"' }), {
    mime: 'audio/mp4',
    ext: 'm4a',
  });
  assert.deepEqual(hlsOutputFormat({}), { mime: 'audio/mpeg', ext: 'mp3' });
}

// --- Worker progressive SoundCloud route ----------------------------------

const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

const originalFetch = globalThis.fetch;
const calls = [];
const TRACK_ID = '777000111';
const HLS_ID = '777000222';
const PROG_HQ = 'https://cf-hls-media.sndcdn.com/a/prog-hq';
const PROG_SQ = 'https://cf-hls-media.sndcdn.com/a/prog-sq';
const HLS_URL = 'https://playback.media-streaming.soundcloud.cloud/a/hls/playlist.m3u8';
const AUDIO_BYTES = new Uint8Array([73, 68, 51, 4, 5, 6, 7, 8]);

globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  calls.push(u);
  if (u === 'https://soundcloud.com/') {
    return new Response('<script src="https://a-v2.sndcdn.com/assets/app-1.js"></script>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  }
  if (u === 'https://a-v2.sndcdn.com/assets/app-1.js') {
    return new Response('client_id:"abcdefghijklmnopqrstuvwxyz012345"', { status: 200 });
  }
  if (u.startsWith(`https://api-v2.soundcloud.com/tracks/${TRACK_ID}?`)) {
    return jsonResponse({
      id: Number(TRACK_ID),
      policy: 'ALLOW',
      media: {
        transcodings: [
          {
            quality: 'sq',
            format: { protocol: 'hls', mime_type: 'audio/mp4; codecs="mp4a.40.2"' },
            url: `https://api-v2.soundcloud.com/media/soundcloud:tracks:${TRACK_ID}/stream/hls`,
          },
          {
            quality: 'sq',
            format: { protocol: 'progressive', mime_type: 'audio/mpeg' },
            url: `https://api-v2.soundcloud.com/media/soundcloud:tracks:${TRACK_ID}/stream/prog-sq`,
          },
          {
            quality: 'hq',
            format: { protocol: 'progressive', mime_type: 'audio/mpeg' },
            url: `https://api-v2.soundcloud.com/media/soundcloud:tracks:${TRACK_ID}/stream/prog-hq`,
          },
        ],
      },
    });
  }
  if (u.startsWith(`https://api-v2.soundcloud.com/tracks/${HLS_ID}?`)) {
    return jsonResponse({
      id: Number(HLS_ID),
      policy: 'ALLOW',
      media: {
        transcodings: [
          {
            quality: 'sq',
            format: { protocol: 'hls', mime_type: 'audio/mp4' },
            url: `https://api-v2.soundcloud.com/media/soundcloud:tracks:${HLS_ID}/stream/hls`,
          },
        ],
      },
    });
  }
  if (u.startsWith('https://api-v2.soundcloud.com/media/soundcloud:tracks:')) {
    const path = new URL(u).pathname;
    if (path.endsWith('/stream/hls')) return jsonResponse({ url: HLS_URL });
    if (path.endsWith('/stream/prog-hq')) return jsonResponse({ url: `${PROG_HQ}?expires=4102444800` });
    if (path.endsWith('/stream/prog-sq')) return jsonResponse({ url: `${PROG_SQ}?expires=4102444800` });
    throw new Error('unexpected media path ' + u);
  }
  if (u.startsWith(PROG_HQ)) {
    return new Response(AUDIO_BYTES, {
      status: 200,
      headers: { 'content-type': 'audio/mpeg', 'content-length': String(AUDIO_BYTES.length) },
    });
  }
  throw new Error('unexpected fetch ' + u);
};

try {
  // A download asks for the progressive transcoding, and quality ranking picks hq over sq.
  const sres = await handle(new Request(`https://proxy.test/sc/stream?id=${TRACK_ID}&progressive=1`));
  assert.equal(sres.status, 200);
  const info = await sres.json();
  assert.equal(info.protocol, 'progressive');
  assert.equal(info.quality, 'hq');
  assert.equal(info.url, `https://proxy.test/sc/audio?id=${TRACK_ID}&p=1`);
  assert.ok(calls.some((u) => u.includes('/stream/prog-hq?')), 'hq progressive transcoding was not requested');
  assert.ok(!calls.some((u) => u.includes('/stream/hls?')), 'hls transcoding must not be picked for a download');

  const audio = await handle(new Request(info.url));
  assert.equal(audio.status, 200);
  assert.equal(audio.headers.get('content-type'), 'audio/mpeg');
  assert.equal(audio.headers.get('content-length'), String(AUDIO_BYTES.length));
  assert.equal(audio.headers.get('access-control-allow-origin'), '*');
  assert.deepEqual(new Uint8Array(await audio.arrayBuffer()), AUDIO_BYTES);
  assert.ok(calls.some((u) => u.startsWith(PROG_HQ)), 'progressive upstream URL was not fetched');

  // HLS-only track: normal playback still gets HLS, a progressive download is refused.
  const hlsStream = await handle(new Request(`https://proxy.test/sc/stream?id=${HLS_ID}`));
  assert.equal(hlsStream.status, 200);
  const hlsInfo = await hlsStream.json();
  assert.equal(hlsInfo.protocol, 'hls');
  assert.equal(hlsInfo.url, `https://proxy.test/sc/hls.m3u8?id=${HLS_ID}`);

  const refused = await handle(new Request(`https://proxy.test/sc/stream?id=${HLS_ID}&progressive=1`));
  assert.equal(refused.status, 404);
  const err = await refused.json();
  assert.match(String(err.error || err.message || JSON.stringify(err)), /прогрессивного/);

  // The downloader falls back to the normal stream request for HLS-only tracks
  // and gets the playlist URL it assembles on the client.
  const hlsDownloadInfo = await handle(new Request(`https://proxy.test/sc/stream?id=${HLS_ID}`));
  assert.equal(hlsDownloadInfo.status, 200);
  const hlsDownload = await hlsDownloadInfo.json();
  assert.equal(hlsDownload.protocol, 'hls');
  assert.equal(hlsDownload.url, `https://proxy.test/sc/hls.m3u8?id=${HLS_ID}`);
} finally {
  globalThis.fetch = originalFetch;
}

console.log('download.test.mjs: PASS');
