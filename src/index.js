/* SPDX-License-Identifier: Apache-2.0 */
(() => {
  function fail(code) { throw { code }; }

  async function base(host) {
    const origin = await host.lan?.origin();
    if (!origin) fail('PERMISSION_DENIED');
    return origin.replace(/\/$/, '') + '/music/api/v1';
  }

  function url(root, path, query = {}) {
    const suffix = Object.entries(query)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
      .join('&');
    return root + path + (suffix ? '?' + suffix : '');
  }

  async function fetchData(host, address, body, useCredential = true) {
    const response = await host.http.request(body === undefined
      ? { url: address, ...(useCredential ? { credential: 'active' } : {}) }
      : { url: address, method: 'POST', ...(useCredential ? { credential: 'active' } : {}), body: JSON.stringify(body) });
    if (response.status === 401 || response.status === 403) fail('AUTH_EXPIRED');
    if (response.status === 429) fail('RATE_LIMITED');
    if (response.status === 404) fail('NOT_FOUND');
    if (response.status < 200 || response.status >= 300) fail('NETWORK_REQUEST_FAILED');
    const payload = JSON.parse(response.body);
    if (payload.code === 120001) fail('AUTH_EXPIRED');
    if (payload.code === 100005 || payload.code === 100002) fail('NOT_FOUND');
    if (payload.code !== 0) fail('PLUGIN_ERROR');
    return payload.data;
  }

  const rows = data => Array.isArray(data) ? data : Array.isArray(data?.list) ? data.list : [];
  const named = value => typeof value === 'string' && value.trim() ? value.trim() : null;
  const count = value => Number.isSafeInteger(value) && value >= 0;

  function artwork(root, coverId) {
    return named(coverId) ? { artworkUrl: url(root, '/static/cover', { coverId, size: 300 }) } : {};
  }

  function qualityHint(spec) {
    if (!spec || typeof spec !== 'object') return {};
    const bitrate = count(spec.bitrate) && spec.bitrate > 0 && spec.bitrate <= 2147483647
      ? (spec.bitrate < 10000 ? spec.bitrate * 1000 : spec.bitrate) : undefined;
    const format = String(spec.format ?? spec.codec ?? '').toLowerCase();
    let bestQuality;
    if (/flac|alac|ape|wav|aiff|dsd|lossless/.test(format)) bestQuality = (spec.bitDepth >= 24 || spec.sampleRate >= 88200) ? 'hiResolution' : 'lossless';
    else if (bitrate >= 256000) bestQuality = 'high';
    else if (bitrate > 0) bestQuality = 'standard';
    return { ...(bestQuality ? { bestQuality } : {}), ...(bitrate ? { bestBitrate: bitrate } : {}) };
  }

  function track(root, row) {
    if (!named(row?.guid) || !named(row?.title)) return null;
    const artists = rows(row.artists).flatMap(artist => named(artist?.name)
      ? [{ ...(named(artist.guid) ? { id: artist.guid } : {}), name: artist.name.slice(0, 512) }]
      : []).slice(0, 32);
    return {
      id: row.guid, title: row.title.slice(0, 1024),
      artists: artists.length ? artists : [{ name: '未知歌手' }],
      ...artwork(root, row.coverId),
      ...qualityHint(row.audioSpec),
      ...(named(row.album?.name) ? { album: { ...(named(row.album.guid) ? { id: row.album.guid } : {}), name: row.album.name.slice(0, 1024) } } : {}),
      ...(count(row.duration) && row.duration <= 86400000 ? { durationMs: row.duration } : {}),
    };
  }

  function playlistSummary(root, row, editable = true) {
    if (!named(row?.guid) || !named(row?.name)) return null;
    return {
      id: row.guid, title: row.name.slice(0, 1024), ...artwork(root, row.coverId),
      ...(count(row.trackCount) && row.trackCount <= 2147483647 ? { trackCount: row.trackCount } : {}),
      isEditable: editable,
    };
  }

  function albumSummary(root, row) {
    if (!named(row?.guid) || !named(row?.name)) return null;
    const artists = rows(row.artists).flatMap(a => named(a?.name) ? [{ ...(named(a.guid) ? { id: a.guid } : {}), name: a.name.slice(0, 512) }] : []).slice(0, 32);
    return {
      id: row.guid, title: row.name.slice(0, 1024), ...artwork(root, row.coverId),
      ...(artists.length ? { artists } : {}),
      ...(count(row.trackCount) && row.trackCount <= 2147483647 ? { trackCount: row.trackCount } : {}),
      ...(count(row.year) && row.year > 0 ? { releaseDate: String(row.year) } : {}),
    };
  }

  function artistSummary(root, row) {
    if (!named(row?.guid) || !named(row?.name)) return null;
    return {
      id: row.guid, name: row.name.slice(0, 512), ...artwork(root, row.coverId),
    };
  }

  function paged(data, page, pageSize, map) {
    const source = rows(data);
    const total = count(data?.total) ? data.total : undefined;
    return {
      page, pageSize, items: source.slice(0, pageSize).map(map).filter(Boolean),
      ...(total !== undefined ? { total } : {}),
      hasMore: total === undefined ? source.length >= pageSize : page * pageSize < total,
    };
  }

  async function playlistPage(query, page, pageSize, host) {
    const root = await base(host);
    const all = rows(await fetchData(host, root + '/playlist/list')).map(row => playlistSummary(root, row, true)).filter(Boolean);
    const matches = query ? all.filter(p => p.title.toLowerCase().includes(query.toLowerCase())) : all;
    return {
      page, pageSize, items: matches.slice((page - 1) * pageSize, page * pageSize),
      total: matches.length, hasMore: page * pageSize < matches.length,
    };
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

  async function findAlbumSummary(root, host, id) {
    for (let page = 1; page <= 5; page++) {
      const data = await fetchData(host, url(root, '/album/list', { page, size: 100 }));
      const found = rows(data).find(row => row?.guid === id);
      if (found) return albumSummary(root, found);
      if (rows(data).length < 100) break;
    }
    return null;
  }

  async function findArtistSummary(root, host, id) {
    for (let page = 1; page <= 5; page++) {
      const data = await fetchData(host, url(root, '/artist/list', { page, size: 100 }));
      const found = rows(data).find(row => row?.guid === id);
      if (found) return artistSummary(root, found);
      if (rows(data).length < 100) break;
    }
    return null;
  }

  globalThis.meloxPlugin = {
    async search(query, page, pageSize, host) {
      const root = await base(host);
      const data = await fetchData(host, url(root, '/search/track', { q: query, page, size: pageSize }));
      return paged(data, page, pageSize, row => track(root, row));
    },
    async searchAlbums(query, page, pageSize, host) {
      const root = await base(host);
      const path = query.trim() ? '/search/album' : '/album/list';
      const data = await fetchData(host, url(root, path, { ...(query.trim() ? { q: query.trim() } : {}), page, size: pageSize }));
      return paged(data, page, pageSize, row => albumSummary(root, row));
    },
    async albumDetail(id, page, pageSize, host) {
      const root = await base(host);
      const data = await fetchData(host, url(root, '/track/album-detail/list', { albumGUID: id, page, size: pageSize }));
      const tracks = paged(data, page, pageSize, row => track(root, row));
      const fromTrack = rows(data).map(row => row?.album).find(a => a?.guid === id);
      const summary = (fromTrack ? albumSummary(root, fromTrack) : null) ?? await findAlbumSummary(root, host, id);
      if (!summary) fail('NOT_FOUND');
      return { summary, tracks };
    },
    async searchArtists(query, page, pageSize, host) {
      const root = await base(host);
      const path = query.trim() ? '/search/artist' : '/artist/list';
      const data = await fetchData(host, url(root, path, { ...(query.trim() ? { q: query.trim() } : {}), page, size: pageSize }));
      return paged(data, page, pageSize, row => artistSummary(root, row));
    },
    async artistDetail(id, page, pageSize, host) {
      const root = await base(host);
      const data = await fetchData(host, url(root, '/track/artist-detail/list', { artistGUID: id, page, size: pageSize }));
      const tracks = paged(data, page, pageSize, row => track(root, row));
      const fromTrack = rows(data).flatMap(row => rows(row?.artists)).find(a => a?.guid === id);
      const summary = (fromTrack ? artistSummary(root, fromTrack) : null) ?? await findArtistSummary(root, host, id);
      if (!summary) fail('NOT_FOUND');
      return { summary, tracks };
    },
    playlists(page, pageSize, host) { return playlistPage('', page, pageSize, host); },
    searchPlaylists(query, page, pageSize, host) { return playlistPage(query, page, pageSize, host); },
    writablePlaylists(page, pageSize, host) { return playlistPage('', page, pageSize, host); },
    async playlistDetail(id, page, pageSize, host) {
      const root = await base(host);
      const summary = rows(await fetchData(host, root + '/playlist/list'))
        .map(row => playlistSummary(root, row, true)).filter(Boolean).find(item => item.id === id);
      if (!summary) fail('NOT_FOUND');
      const data = await fetchData(host, url(root, '/track/playlist-detail/list', { playlistGUID: id, page, size: pageSize }));
      const tracks = paged(data, page, pageSize, row => track(root, row));
      return { summary, tracks, memberIds: tracks.items.map(t => t.id) };
    },
    async createPlaylist(name, host) {
      const root = await base(host);
      const data = await fetchData(host, root + '/playlist/create', { name });
      const guid = named(data?.guid);
      if (!guid) fail('PLUGIN_ERROR');
      return { id: guid, title: name.slice(0, 1024), trackCount: 0, isEditable: true };
    },
    async renamePlaylist(playlistId, name, host) {
      const root = await base(host);
      await fetchData(host, root + '/playlist/edit', { guid: playlistId, name });
    },
    async deletePlaylist(playlistId, host) {
      const root = await base(host);
      await fetchData(host, root + '/playlist/delete', { guid: playlistId });
    },
    async addTrackToPlaylist(item, playlistId, host) {
      const root = await base(host);
      await fetchData(host, root + '/playlist/add-track', { guid: playlistId, trackGUIDs: [item.id] });
    },
    async removePlaylistMember(playlistId, memberId, host) {
      const root = await base(host);
      await fetchData(host, root + '/playlist/remove-track', { guid: playlistId, trackGUIDs: [memberId] });
    },
    async homeFeed(playlistLimit, newSongLimit, _rankingLimit, host) {
      const root = await base(host);
      const [plData, trData] = await Promise.all([
        playlistLimit > 0 ? fetchData(host, root + '/playlist/list') : Promise.resolve([]),
        newSongLimit > 0 ? fetchData(host, url(root, '/track/list', { page: 1, pageSize: Math.max(1, Math.min(newSongLimit, 50)) })) : Promise.resolve([]),
      ]);
      return {
        recommendedPlaylists: rows(plData).map(r => playlistSummary(root, r, true)).filter(Boolean).slice(0, playlistLimit),
        newSongs: rows(trData).map(r => track(root, r)).filter(Boolean).slice(0, newSongLimit),
        rankings: [],
      };
    },
    async accountSummary(host) {
      if (!await host.lan?.signedIn()) return null;
      const origin = await host.lan.origin();
      const username = (await host.storage.get('username')) || '飞牛用户';
      return { id: username, displayName: username, subtitle: origin ?? undefined };
    },
    userPlaylists(page, pageSize, host) { return playlistPage('', page, pageSize, host); },
    savedAlbums(page, pageSize, host) { return this.searchAlbums('', page, pageSize, host); },
    followedArtists(page, pageSize, host) { return this.searchArtists('', page, pageSize, host); },
    async isFavorite(item, host) {
      const root = await base(host);
      const data = await fetchData(host, root + '/favorite-track/list');
      return rows(data).some(row => row?.guid === item.id);
    },
    async setFavorite(item, favorite, host) {
      const root = await base(host);
      await fetchData(host, root + (favorite ? '/favorite-track/create' : '/favorite-track/delete'), { trackGuid: item.id });
    },
    async resolvePlayback(item, _quality, host) {
      if (!await host.lan?.signedIn()) return { type: 'loginRequired' };
      return {
        type: 'playable',
        url: url(await base(host), '/track/stream', { guid: item.id }),
        credential: 'active',
        ...(item.bestQuality ? { actualQuality: item.bestQuality } : {}),
        ...(item.bestBitrate ? { bitrate: item.bestBitrate } : {}),
      };
    },
    resolveDownload(item, quality, host) {
      return this.resolvePlayback(item, quality, host);
    },
    async lyrics(item, host) {
      const data = await fetchData(host, url(await base(host), '/lyric/list', { trackGUID: item.id }));
      const options = rows(data);
      return { lines: lrc((options.find(option => option.guid === data.preferred) ?? options[0])?.content) };
    },
    async uiPage(request, host) {
      const origin = await host.lan?.origin();
      const signedIn = origin && await host.lan.signedIn();
      if (request.entry === 'catalog' && signedIn) {
        const root = await base(host);
        if (request.page === 'favorites') {
          const data = await fetchData(host, root + '/favorite-track/list');
          const list = rows(data).map(row => track(root, row)).filter(Boolean);
          const offset = (request.index - 1) * 30;
          return {
            title: '飞牛 · 我喜欢的音乐', template: 'collection',
            controls: [{ id: 'back_all', type: 'link', label: '查看全部曲库', target: 'catalog' }],
            tracks: list.slice(offset, offset + 30), hasMore: offset + 30 < list.length,
          };
        }
        const data = await fetchData(host, url(root, '/track/list', { page: request.index, pageSize: 30 }));
        const result = paged(data, request.index, 30, row => track(root, row));
        return {
          title: '飞牛曲库', template: 'collection',
          controls: [{ id: 'fav_link', type: 'link', label: '查看我喜欢的音乐', target: 'favorites' }],
          tracks: result.items, hasMore: result.hasMore,
        };
      }
      if (request.entry === 'browse' && signedIn) {
        const root = await base(host);
        const roamData = await fetchData(host, root + '/track/roam-start');
        const list = [roamData?.current?.track, roamData?.next?.track].map(row => track(root, row)).filter(Boolean);
        return {
          title: '飞牛漫游', template: 'collection',
          controls: [
            { id: 'roam_refresh', type: 'button', label: '换一批漫游推荐' },
            { id: 'all_link', type: 'link', label: '浏览全部曲库', target: 'catalog' },
          ],
          tracks: list,
        };
      }
      const controls = [{ id: 'server', type: 'status', label: '服务器', value: origin || '请在插件详情授权 NAS 地址' }];
      if (origin) {
        controls.push(
          { id: 'session', type: 'status', label: '会话', value: signedIn ? '已有会话' : '请登录' },
          { id: 'username', type: 'text', label: '用户名', value: await host.storage.get('username') ?? '' },
          { id: 'password', type: 'secret', label: '输入密码并登录' },
        );
        if (signedIn) {
          controls.push(
            { id: 'scan_nas', type: 'button', label: '扫描 NAS 媒体库' },
            { id: 'logout', type: 'button', label: '退出登录' },
          );
        }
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
      if (request.control === 'scan_nas') {
        const root = await base(host);
        await fetchData(host, root + '/shared-library/scan-all', {});
        return { message: '已向 NAS 发送扫描媒体库指令', refresh: false };
      }
      if (request.control === 'roam_refresh') {
        return { message: '已刷新漫游曲目', refresh: true };
      }
      if (request.control !== 'password' || typeof request.value !== 'string' || !request.value) fail('INVALID_ARGUMENT');
      const username = await host.storage.get('username');
      if (!username) return { message: '请先保存用户名', refresh: false };
      const password = await host.lan.sha256(request.value);
      const data = await fetchData(host, (await base(host)) + '/user/password-login', {
        username, password, deviceId: '00000000000000000000000000000000',
      }, false);
      const token = data?.userToken ?? data?.token;
      if (!named(token)) fail('AUTH_EXPIRED');
      await host.lan.signIn(token);
      return { message: '登录成功' };
    },
  };
})();
