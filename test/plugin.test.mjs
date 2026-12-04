import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';

const context = vm.createContext({});
vm.runInContext(readFileSync(new URL('../src/index.js', import.meta.url), 'utf8'), context);
const plugin = context.meloxPlugin;
const origin = 'http://192.168.1.10:5666/';
const makeHost = (request, extra = {}) => ({
  lan: { origin: async () => origin, signedIn: async () => true, ...extra },
  storage: { get: async () => 'alice' },
  http: { request: async req => ({ status: 200, body: JSON.stringify({ code: 0, data: request(req) }) }) },
});

test('every manifest capability has required methods', () => {
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  const required = {
    ui: ['uiPage', 'uiAction'], search: ['search'], playback: ['resolvePlayback'],
    lyrics: ['lyrics'], download: ['resolveDownload'],
    playlists: ['playlists', 'searchPlaylists', 'playlistDetail'],
    playlistWrite: ['writablePlaylists', 'addTrackToPlaylist'],
    playlistCreate: ['createPlaylist'], playlistRename: ['renamePlaylist'],
    playlistDelete: ['deletePlaylist'], playlistRemoveMember: ['removePlaylistMember'],
    albums: ['searchAlbums', 'albumDetail'], artists: ['searchArtists', 'artistDetail'],
    homeFeed: ['homeFeed'], userLibrary: ['accountSummary', 'userPlaylists', 'savedAlbums', 'followedArtists'],
    favorites: ['isFavorite', 'setFavorite'],
  };
  for (const cap of manifest.capabilities) {
    for (const method of required[cap]) assert.equal(typeof plugin[method], 'function', method);
  }
});

test('search uses configured origin, paging, and host-managed credential', async () => {
  const host = makeHost(req => {
    assert.equal(req.url, origin + 'music/api/v1/search/track?q=demo&page=1&size=10');
    assert.equal(req.credential, 'active');
    return { total: 12, list: [{ guid: 'track', title: 'Demo', duration: 1000, coverId: 'cover', audioSpec: { bitrate: 320, format: 'mp3' } }] };
  });
  const page = await plugin.search('demo', 1, 10, host);
  assert.equal(page.hasMore, true);
  assert.equal(page.items[0].durationMs, 1000);
  assert.equal(page.items[0].bestQuality, 'high');
  assert.match(page.items[0].artworkUrl, /coverId=cover/);
  assert.equal((await plugin.resolvePlayback(page.items[0], 'high', host)).credential, 'active');
  assert.equal((await plugin.resolveDownload(page.items[0], 'high', host)).credential, 'active');
});

test('login submits hashed password and saves the session through the host', async () => {
  let saved;
  const host = makeHost(req => {
    assert.match(req.url, /\/user\/password-login$/);
    assert.equal(req.credential, undefined);
    assert.equal(JSON.parse(req.body).password, 'digest');
    return { userToken: 'issued-token' };
  }, { sha256: async () => 'digest', signIn: async value => { saved = value; } });
  await plugin.uiAction({ control: 'password', value: 'demo' }, host);
  assert.equal(saved, 'issued-token');
});

test('playlist, album, artist, favorites and homeFeed map to v1 results', async () => {
  const ops = [];
  const host = makeHost(req => {
    const u = new URL(req.url);
    if (req.method === 'POST') {
      assert.equal(req.credential, 'active');
      ops.push([u.pathname, JSON.parse(req.body)]);
      if (u.pathname.endsWith('/playlist/create')) return { guid: 'pl_new' };
      return {};
    }
    if (u.pathname.endsWith('/playlist/list')) return { list: [{ guid: 'p', name: 'Playlist', trackCount: 1 }] };
    if (u.pathname.endsWith('/playlist-detail/list')) return { list: [{ guid: 't', title: 'Track' }], total: 1 };
    if (u.pathname.endsWith('/album-detail/list')) return { list: [{ guid: 't', title: 'Track', album: { guid: 'al1', name: 'Album' } }], total: 1 };
    if (u.pathname.endsWith('/artist-detail/list')) return { list: [{ guid: 't', title: 'Track', artists: [{ guid: 'ar1', name: 'Singer' }] }], total: 1 };
    if (u.pathname.endsWith('/favorite-track/list')) return { list: [{ guid: 't', title: 'Track' }], total: 1 };
    if (u.pathname.endsWith('/track/list')) return { list: [{ guid: 't', title: 'Track' }], total: 1 };
    return { preferred: 'a', list: [{ guid: 'a', content: '[00:03.50]Line' }] };
  });
  assert.equal((await plugin.playlistDetail('p', 1, 10, host)).tracks.items[0].id, 't');
  assert.equal((await plugin.albumDetail('al1', 1, 10, host)).summary.title, 'Album');
  assert.equal((await plugin.artistDetail('ar1', 1, 10, host)).summary.name, 'Singer');
  assert.equal(await plugin.isFavorite({ id: 't' }, host), true);
  await plugin.setFavorite({ id: 't' }, false, host);
  const created = await plugin.createPlaylist('My', host);
  assert.equal(created.id, 'pl_new');
  await plugin.addTrackToPlaylist({ id: 't' }, 'pl_new', host);
  await plugin.removePlaylistMember('pl_new', 't', host);
  await plugin.renamePlaylist('pl_new', 'Renamed', host);
  await plugin.deletePlaylist('pl_new', host);
  const home = await plugin.homeFeed(5, 5, 0, host);
  assert.equal(home.recommendedPlaylists[0].id, 'p');
  assert.equal(home.newSongs[0].id, 't');
  assert.equal((await plugin.lyrics({ id: 't' }, host)).lines[0].timeMs, 3500);
  assert.ok(ops.some(([path, b]) => path.endsWith('/playlist/add-track') && b.trackGUIDs[0] === 't'));
});
