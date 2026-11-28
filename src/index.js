/* SPDX-License-Identifier: Apache-2.0 */
(() => {
  function fail(code) { throw { code }; }

  async function base(host) {
    const origin = await host.lan?.origin();
    if (!origin) fail('PERMISSION_DENIED');
    return origin.replace(/\/$/, '') + '/music/api/v1';
  }

  function url(root, path, query = {}) {
    const suffix = Object.entries(query).map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&');
    return root + path + (suffix ? '?' + suffix : '');
  }

  async function fetchData(host, address, body) {
    const response = await host.http.request(body === undefined
      ? { url: address, credential: 'active' }
      : { url: address, method: 'POST', body: JSON.stringify(body) });
    if (response.status === 401 || response.status === 403) fail('AUTH_EXPIRED');
    if (response.status === 429) fail('RATE_LIMITED');
    if (response.status === 404) fail('NOT_FOUND');
    if (response.status < 200 || response.status >= 300) fail('NETWORK_REQUEST_FAILED');
    const payload = JSON.parse(response.body);
    if (payload.code === 120001) fail('AUTH_EXPIRED');
    if (payload.code === 100005) fail('NOT_FOUND');
    if (payload.code !== 0) fail('PLUGIN_ERROR');
    return payload.data;
  }

  const rows = data => Array.isArray(data) ? data : Array.isArray(data?.list) ? data.list : [];
  const named = value => typeof value === 'string' && value.trim() ? value.trim() : null;
  const count = value => Number.isSafeInteger(value) && value >= 0;

  function artwork(root, coverId) {
    return named(coverId) ? { artworkUrl: url(root, '/static/cover', { coverId, size: 300 }) } : {};
  }

  function track(root, row) {
    if (!named(row?.guid) || !named(row?.title)) return null;
    const artists = rows(row.artists).flatMap(artist => named(artist?.name) ? [{ name: artist.name.slice(0, 512) }] : []).slice(0, 32);
    return { id: row.guid, title: row.title.slice(0, 1024), artists: artists.length ? artists : [{ name: '未知歌手' }],
      ...artwork(root, row.coverId),
      ...(named(row.album?.name) ? { album: { name: row.album.name.slice(0, 1024) } } : {}),
      ...(count(row.duration) && row.duration <= 86400000 ? { durationMs: row.duration } : {}) };
  }

  function playlists(root, data) {
    return rows(data).flatMap(row => named(row?.guid) && named(row?.name) ? [{
      id: row.guid, title: row.name.slice(0, 1024), ...artwork(root, row.coverId),
      ...(count(row.trackCount) && row.trackCount <= 2147483647 ? { trackCount: row.trackCount } : {}),
    }] : []);
  }

  function paged(data, page, pageSize, map) {
    const source = rows(data);
    const total = count(data?.total) ? data.total : undefined;
    return { page, pageSize, items: source.slice(0, pageSize).map(map).filter(Boolean),
      ...(total !== undefined ? { total } : {}), hasMore: total === undefined ? source.length >= pageSize : page * pageSize < total };
  }

  async function playlistPage(query, page, pageSize, host) {
    const root = await base(host);
    const all = playlists(root, await fetchData(host, root + '/playlist/list'));
    const matches = all.filter(playlist => playlist.title.toLowerCase().includes(query.toLowerCase()));
    return { page, pageSize, items: matches.slice((page - 1) * pageSize, page * pageSize), total: matches.length, hasMore: page * pageSize < matches.length };
  }

  function lrc(content) {
    if (typeof content !== 'string') return [];
    const lines = [];
    for (const row of content.split(/\r?\n/)) {
      const matches = Array.from(row.matchAll(/\[(\d{1,4}):(\d{2})(?:[.:](\d{1,3}))?\]/g));
      const text = row.replace(/^(?:\[\d{1,4}:\d{2}(?:[.:]\d{1,3})?\])+/, '').trim();
      for (const match of matches) {
        const timeMs = (+match[1] * 60 + +match[2]) * 1000 + Number((match[3] ?? '').padEnd(3, '0'));
        if (text && timeMs <= 86400000) lines.push({ timeMs, text: text.slice(0, 4096) });
      }
    }
    return lines.sort((a, b) => a.timeMs - b.timeMs).slice(0, 2000);
  }

  globalThis.meloxPlugin = {
    async search(query, page, pageSize, host) {
      const root = await base(host);
      const data = await fetchData(host, url(root, '/search/track', { q: query, page, size: pageSize }));
      return paged(data, page, pageSize, row => track(root, row));
    },
    async playlists(page, pageSize, host) { return playlistPage('', page, pageSize, host); },
    async searchPlaylists(query, page, pageSize, host) { return playlistPage(query, page, pageSize, host); },
    async playlistDetail(id, page, pageSize, host) {
      const root = await base(host);
      const summary = playlists(root, await fetchData(host, root + '/playlist/list')).find(item => item.id === id);
      if (!summary) fail('NOT_FOUND');
      const data = await fetchData(host, url(root, '/track/playlist-detail/list', { playlistGUID: id, page, size: pageSize }));
      return { summary, tracks: paged(data, page, pageSize, row => track(root, row)) };
    },
    async resolvePlayback(track, _quality, host) {
      if (!await host.lan?.signedIn()) return { type: 'loginRequired' };
      return { type: 'playable', url: url(await base(host), '/track/stream', { guid: track.id }), credential: 'active' };
    },
    async lyrics(track, host) {
      const data = await fetchData(host, url(await base(host), '/lyric/list', { trackGUID: track.id }));
      const options = rows(data);
      return { lines: lrc((options.find(option => option.guid === data.preferred) ?? options[0])?.content) };
    },
    async uiPage(request, host) {
      const origin = await host.lan?.origin();
      const signedIn = origin && await host.lan.signedIn();
      if (request.entry !== 'connection' && signedIn) {
        const root = await base(host);
        const data = await fetchData(host, url(root, '/track/list', { page: request.index, pageSize: 30 }));
        const result = paged(data, request.index, 30, row => track(root, row));
        return { title: '飞牛曲库', template: 'collection', controls: [], tracks: result.items, hasMore: result.hasMore };
      }
      const controls = [{ id: 'server', type: 'status', label: '服务器', value: origin || '请在插件详情授权 NAS 地址' }];
      if (origin) {
        controls.push({ id: 'session', type: 'status', label: '会话', value: signedIn ? '已有会话' : '请登录' },
          { id: 'username', type: 'text', label: '用户名', value: await host.storage.get('username') ?? '' },
          { id: 'password', type: 'secret', label: '输入密码并登录' });
        if (signedIn) controls.push({ id: 'logout', type: 'button', label: '退出登录' });
      }
      return { title: '飞牛直连', template: 'connection', controls };
    },
    async uiAction(request, host) {
      if (request.control === 'username' && typeof request.value === 'string') {
        await host.storage.set('username', request.value.trim());
        return { message: '用户名已保存' };
      }
      if (request.control === 'logout') {
        await host.lan.signOut();
        return { message: '已退出登录' };
      }
      if (request.control !== 'password' || typeof request.value !== 'string' || !request.value) fail('INVALID_ARGUMENT');
      const username = await host.storage.get('username');
      if (!username) return { message: '请先保存用户名', refresh: false };
      const password = await host.lan.sha256(request.value);
      const data = await fetchData(host, (await base(host)) + '/user/password-login', {
        username, password, deviceId: '00000000000000000000000000000000',
      });
      const token = data?.userToken ?? data?.token;
      if (!named(token)) fail('AUTH_EXPIRED');
      await host.lan.signIn(token);
      return { message: '登录成功' };
    },
  };
})();
