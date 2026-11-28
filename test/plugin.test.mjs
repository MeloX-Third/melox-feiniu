import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';

const context = vm.createContext({});
vm.runInContext(readFileSync(new URL('../src/index.js', import.meta.url), 'utf8'), context);
const plugin = context.meloxPlugin;
const origin = 'http://192.168.1.10:5666/';
const makeHost = (request, extra = {}) => ({
  lan: {origin: async () => origin, signedIn: async () => true, ...extra},
  storage: {get: async () => 'alice'},
  http: {request: async req => ({status: 200, body: JSON.stringify({code: 0, data: request(req)})})},
});

test('search uses configured origin, paging, and host-managed credential', async () => {
  const host = makeHost(req => {
    assert.equal(req.url, origin + 'music/api/v1/search/track?q=demo&page=1&size=10');
    assert.equal(req.credential, 'active');
    return {total: 12, list: [{guid: 'track', title: 'Demo', duration: 1000, coverId: 'cover'}]};
  });
  const page = await plugin.search('demo', 1, 10, host);
  assert.equal(page.hasMore, true);
  assert.equal(page.items[0].durationMs, 1000);
  assert.match(page.items[0].artworkUrl, /coverId=cover/);
  assert.equal((await plugin.resolvePlayback({id: 'track'}, 'high', host)).credential, 'active');
});

test('login submits hashed password and saves the session through the host', async () => {
  let saved;
  const host = makeHost(req => {
    assert.match(req.url, /\/user\/password-login$/);
    assert.equal(JSON.parse(req.body).password, 'digest');
    return {userToken: 'issued-token'};
  }, {sha256: async () => 'digest', signIn: async value => { saved = value; }});
  await plugin.uiAction({control: 'password', value: 'demo'}, host);
  assert.equal(saved, 'issued-token');
});

test('playlist and preferred lyrics map to v1 results', async () => {
  const host = makeHost(req => {
    if (req.url.endsWith('/playlist/list')) return {list: [{guid: 'p', name: 'Playlist'}]};
    if (req.url.includes('/playlist-detail/list')) return {list: [{guid: 't', title: 'Track'}], total: 1};
    return {preferred: 'a', list: [{guid: 'a', content: '[00:03.50]Line'}]};
  });
  assert.equal((await plugin.playlistDetail('p', 1, 10, host)).tracks.items[0].id, 't');
  assert.equal((await plugin.lyrics({id: 't'}, host)).lines[0].timeMs, 3500);
});
