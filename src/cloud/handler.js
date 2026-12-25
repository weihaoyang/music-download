'use strict';

const crypto = require('crypto');
const { BUILTIN_BY_MID, makeCoverDataUrl } = require('./catalog');
const { generateSetlist, checkSetlist, effectiveMs, allocationOf, DEFAULT_DANCE_ORDER } = require('./setlist');
const { RoomStorage, encodeRoomState } = require('./storage');

const REQUEST_LIMITS = { total: 12, perRequester: 2 };

function sendJson(res, code, obj) {
  const buf = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(buf.length),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,x-admin-token,x-room-id',
  });
  res.end(buf);
}

function readBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return Promise.resolve(req.body);
  }
  if (typeof req.body === 'string') {
    try {
      return Promise.resolve(JSON.parse(req.body || '{}'));
    } catch {
      return Promise.resolve({});
    }
  }
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 2_000_000) req.destroy();
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function coreName(s) {
  return String(s || '')
    .replace(/\([^)]*\)|（[^）]*）/g, '')
    .replace(/[\s\-_·.,!！?？'"]+/g, '')
    .toLowerCase();
}

function groupSongsByType(songs) {
  const map = new Map();
  for (const t of DEFAULT_DANCE_ORDER) map.set(t, []);
  for (const s of songs) {
    const t = s.type || '未分类';
    if (!map.has(t)) map.set(t, []);
    map.get(t).push(s);
  }
  return map;
}

function computeTypes(songs) {
  const byType = groupSongsByType(songs);
  const list = [];
  for (const [type, arr] of byType.entries()) {
    if (arr.length > 0 || DEFAULT_DANCE_ORDER.includes(type)) {
      list.push({
        type,
        count: arr.length,
        cached: arr.length,
      });
    }
  }
  const liked = songs.filter((s) => s.liked);
  list.push({ type: '__liked__', count: liked.length, cached: liked.length });
  return list;
}

function computeStats(songs) {
  const bpmRanges = ['<80', '80–100', '100–120', '120–140', '140–160', '160–180', '180–200', '≥200'];
  const bpmMap = Object.fromEntries(bpmRanges.map((r) => [r, 0]));
  const bucketOf = (b) =>
    b < 80 ? '<80' : b < 100 ? '80–100' : b < 120 ? '100–120' : b < 140 ? '120–140' : b < 160 ? '140–160' : b < 180 ? '160–180' : b < 200 ? '180–200' : '≥200';
  const sourceMap = {};
  const moodMap = {};
  let liked = 0;
  let needsReview = 0;
  let unsuitable = 0;
  let analyzed = 0;

  for (const s of songs) {
    const src = s.source || 'hbdc-cloud';
    sourceMap[src] = (sourceMap[src] || 0) + 1;
    if (s.liked) liked++;
    if (s.needsReview) needsReview++;
    if (s.suitable === false) unsuitable++;
    if (typeof s.bpm === 'number' && s.bpm > 0) {
      analyzed++;
      bpmMap[bucketOf(s.bpm)]++;
    }
    if (s.mood) moodMap[s.mood] = (moodMap[s.mood] || 0) + 1;
  }

  const moodOrder = ['舒缓', '中', '欢快'];
  const mood = [
    ...moodOrder.map((m) => ({ mood: m, count: moodMap[m] || 0 })),
    ...Object.entries(moodMap)
      .filter(([m]) => !moodOrder.includes(m))
      .map(([m, count]) => ({ mood: m, count })),
  ];

  return {
    total: songs.length,
    cached: songs.length,
    liked,
    needsReview,
    unsuitable,
    analyzed,
    loudness: songs.length,
    byType: computeTypes(songs),
    bySource: Object.entries(sourceMap)
      .map(([source, count]) => ({ source, count }))
      .sort((a, b) => b.count - a.count),
    bpm: bpmRanges.map((range) => ({ range, count: bpmMap[range] })),
    mood,
    topPlayed: songs
      .filter((s) => s.playCount)
      .sort((a, b) => (b.playCount || 0) - (a.playCount || 0))
      .slice(0, 10)
      .map((s) => ({ mid: s.mid, name: s.name, artists: s.artists, type: s.type, playCount: s.playCount || 0 })),
  };
}

function requestTallyKey(mid, name, artists) {
  return mid ? 'm:' + mid : 'n:' + String(name || '') + '|' + (artists || []).join(',');
}

function requestStats(requests) {
  const by = (s) => requests.filter((r) => r.status === s).length;
  const pending = by('pending');
  const accepted = by('accepted');
  return {
    total: requests.length,
    pending,
    accepted,
    played: by('played'),
    rejected: by('rejected'),
    active: pending + accepted,
    totalLimit: REQUEST_LIMITS.total,
    perRequesterLimit: REQUEST_LIMITS.perRequester,
  };
}

function popularRequests(tally, limit = 10) {
  return Object.values(tally || {})
    .sort((a, b) => b.count - a.count || b.lastAt - a.lastAt)
    .slice(0, Math.max(0, limit));
}

function buildFallbackLrc(song) {
  const bpm = song?.bpm || 120;
  const meter = song?.meter || (song?.type === '慢三' || song?.type === '快三' ? '3/4' : '4/4');
  const type = song?.type || '舞曲';
  return [
    `[00:00.00]♪ ${song?.name || '舞曲预览'} — ${(song?.artists || ['HBDC']).join(' / ')}`,
    `[00:03.00]${type} · ${bpm} BPM (${meter}) · 浏览器实时节奏伴奏`,
    `[00:08.00]1 - 2 - ${meter === '3/4' ? '3' : '3 - 4'} · 稳定踩点起舞`,
    `[00:18.00]注意舞程线与舞伴架型配合`,
    `[00:32.00]情绪平稳推进 · 保持步伐均匀`,
  ].join('\n');
}

function createCloudHandler(storageOpts) {
  const storage = new RoomStorage(storageOpts);

  return async function handleApi(req, res) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type,x-admin-token,x-room-id',
      });
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const p = url.pathname;
    const method = req.method || 'GET';
    const roomId = url.searchParams.get('room') || req.headers['x-room-id'] || 'hbdc-main';
    const encodedSeed = url.searchParams.get('state') || '';
    const roomState = await storage.loadRoom(roomId, encodedSeed);
    const info = storage.storageInfo();

    try {
      /* --------------------------- Health & Status --------------------------- */
      if (p === '/api/health' && method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          service: 'hbdc-dance-cloud',
          room: roomState.room,
          ...info,
          catalogCount: roomState.songs.length,
          libraryTypes: computeTypes(roomState.songs).length,
          setlists: Object.keys(roomState.setlists).length,
          requests: roomState.requests.length,
        });
      }

      if (p === '/api/status' && method === 'GET') {
        const byType = {};
        for (const t of computeTypes(roomState.songs)) {
          if (t.type !== '__liked__') byType[t.type] = t.count;
        }
        const bySource = {};
        for (const s of roomState.songs) {
          const k = s.source || 'hbdc-cloud';
          bySource[k] = (bySource[k] || 0) + 1;
        }
        return sendJson(res, 200, {
          ok: true,
          room: roomState.room,
          ...info,
          uptimeMs: Math.round(process.uptime() * 1000),
          now: Date.now(),
          mediaDir: 'Web Audio 云端实时合成 + 浏览器本地音频',
          mediaQuality: 'WebAudio 48kHz',
          cache: { bytes: 0, files: roomState.songs.length, limit: 0 },
          library: { total: roomState.songs.length, liked: roomState.songs.filter((s) => s.liked).length, byType, bySource },
          sources: [
            { id: 'hbdc-cloud', label: 'HBDC 云端舞曲库', kind: 'cloud', auth: true, search: true },
            { id: 'browser-file', label: '浏览器本地音频导入', kind: 'local', auth: true, search: false },
          ],
          sessions: 0,
          setlists: Object.keys(roomState.setlists).length,
          tasks: [],
          deps: { ffmpeg: false, webAudio: true },
        });
      }

      if (p === '/api/room/share' && method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          room: roomState.room,
          state: encodeRoomState(roomState),
          ...info,
        });
      }

      if (p === '/api/auth/me' && method === 'GET') {
        return sendJson(res, 200, { ok: true, user: null, keyless: true, ...info });
      }

      /* ------------------------------ Library ------------------------------ */
      if (p === '/api/library' && method === 'GET') {
        const type = url.searchParams.get('type') || '';
        const songs = type
          ? type === '__liked__'
            ? roomState.songs.filter((s) => s.liked)
            : roomState.songs.filter((s) => s.type === type)
          : roomState.songs;
        return sendJson(res, 200, {
          ok: true,
          room: roomState.room,
          ...info,
          total: roomState.songs.length,
          types: computeTypes(roomState.songs),
          songs,
        });
      }

      if (p === '/api/library/types' && method === 'GET') {
        return sendJson(res, 200, { ok: true, data: computeTypes(roomState.songs), ...info });
      }

      if (p === '/api/library/stats' && method === 'GET') {
        return sendJson(res, 200, { ok: true, data: computeStats(roomState.songs), ...info });
      }

      if (p === '/api/library/list' && method === 'GET') {
        if (url.searchParams.get('liked')) {
          return sendJson(res, 200, { ok: true, type: '__liked__', songs: roomState.songs.filter((s) => s.liked) });
        }
        const type = url.searchParams.get('type') || '';
        const songs = type ? roomState.songs.filter((s) => s.type === type) : roomState.songs;
        return sendJson(res, 200, { ok: true, type, songs });
      }

      if (p === '/api/library/song' && method === 'GET') {
        const mid = url.searchParams.get('mid') || '';
        const song = roomState.songs.find((s) => s.mid === mid) || BUILTIN_BY_MID.get(mid);
        if (!song) return sendJson(res, 404, { ok: false, error: 'song not found' });
        return sendJson(res, 200, { ok: true, data: song });
      }

      if (p === '/api/library/song' && method === 'POST') {
        const body = await readBody(req);
        const name = String(body.name || '').trim();
        if (!name) return sendJson(res, 400, { ok: false, error: 'name required' });
        const type = String(body.type || '未分类').trim() || '未分类';
        const bpm = body.bpm != null ? Number(body.bpm) : 120;
        const mid = String(body.mid || `browser-${crypto.createHash('sha1').update(`${name}|${Date.now()}`).digest('hex').slice(0, 10)}`);
        const existing = roomState.songs.find((s) => s.mid === mid);
        if (existing) {
          return sendJson(res, 200, { ok: true, data: existing, existed: true });
        }
        const meter = String(body.meter || (type === '慢三' || type === '快三' ? '3/4' : '4/4'));
        const mood = String(body.mood || (bpm < 95 ? '舒缓' : bpm > 135 ? '欢快' : '中'));
        const song = {
          mid,
          name,
          artists: Array.isArray(body.artists) ? body.artists.map(String) : ['本地导入'],
          album: body.album ? String(body.album) : '浏览器本地音频',
          durationMs: Math.max(15000, Number(body.durationMs) || 180000),
          coverUrl: body.coverUrl ? String(body.coverUrl) : makeCoverDataUrl(name, type, Math.round(bpm)),
          type,
          addedAt: Date.now(),
          file: body.file ? String(body.file) : null,
          bpm: Number.isFinite(bpm) ? Math.round(bpm) : 120,
          meter,
          confidence: body.confidence != null ? Number(body.confidence) : 0.85,
          energy: body.energy != null ? Number(body.energy) : 0.65,
          mood,
          stability: body.stability != null ? Number(body.stability) : 0.88,
          suitable: body.suitable !== false,
          warning: null,
          needsReview: false,
          playCount: 0,
          liked: false,
          source: String(body.source || 'browser-file'),
          lrc: body.lrc ? String(body.lrc) : undefined,
          provenance: {
            rights: 'club',
            edited: false,
            origin: { source: String(body.source || 'browser-file'), mid },
          },
        };
        roomState.songs.unshift(song);
        await storage.saveRoom(roomState);
        return sendJson(res, 200, { ok: true, data: song });
      }

      if (p === '/api/library/song' && method === 'PUT') {
        const body = await readBody(req);
        const mid = String(body.mid || '');
        const song = roomState.songs.find((s) => s.mid === mid);
        if (!song) return sendJson(res, 404, { ok: false, error: 'song not found' });
        if (typeof body.name === 'string' && body.name.trim()) song.name = body.name.trim();
        if (Array.isArray(body.artists)) song.artists = body.artists.map(String);
        if (typeof body.type === 'string' && body.type.trim()) song.type = body.type.trim();
        if (typeof body.suitable === 'boolean') song.suitable = body.suitable;
        if (typeof body.warning === 'string' || body.warning === null) song.warning = body.warning;
        if (typeof body.liked === 'boolean') song.liked = body.liked;
        if (body.bpm != null && Number.isFinite(Number(body.bpm))) song.bpm = Number(body.bpm);
        if (body.rights === 'external' || body.rights === 'club') {
          song.provenance = song.provenance || { rights: 'club', edited: false, origin: { source: song.source || 'hbdc-cloud', mid: song.mid } };
          song.provenance.rights = body.rights;
        }
        if (typeof body.edited === 'boolean') {
          song.provenance = song.provenance || { rights: 'club', edited: false, origin: { source: song.source || 'hbdc-cloud', mid: song.mid } };
          song.provenance.edited = body.edited;
        }
        await storage.saveRoom(roomState);
        return sendJson(res, 200, { ok: true, data: song });
      }

      if (p === '/api/library/song' && method === 'DELETE') {
        const body = await readBody(req);
        const mid = url.searchParams.get('mid') || String(body.mid || '');
        const before = roomState.songs.length;
        roomState.songs = roomState.songs.filter((s) => s.mid !== mid);
        if (roomState.songs.length === before) return sendJson(res, 404, { ok: false, error: 'song not found' });
        await storage.saveRoom(roomState);
        return sendJson(res, 200, { ok: true });
      }

      if (p === '/api/library/duplicates' && method === 'GET') {
        const groups = new Map();
        for (const s of roomState.songs) {
          const key = `${coreName(s.name)}|${(s.artists[0] || '').toLowerCase()}|${Math.round((s.durationMs || 0) / 2000)}`;
          const arr = groups.get(key) || [];
          arr.push({ mid: s.mid, name: s.name, artists: s.artists, type: s.type, source: s.source || 'hbdc-cloud', file: true, durationMs: s.durationMs });
          groups.set(key, arr);
        }
        const dups = [...groups.values()].filter((g) => g.length > 1);
        return sendJson(res, 200, { ok: true, count: dups.length, groups: dups });
      }

      if (p === '/api/backup/library' && method === 'GET') {
        const collections = {};
        for (const s of roomState.songs) {
          (collections[s.type] = collections[s.type] || []).push(s);
        }
        const payload = {
          schemaVersion: 2,
          app: 'hbdc-dance',
          kind: 'library',
          exportedAt: Date.now(),
          total: roomState.songs.length,
          collections,
        };
        const buf = Buffer.from(JSON.stringify(payload, null, 2), 'utf8');
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="dance-library-${new Date().toISOString().slice(0, 10)}.json"`,
          'Content-Length': String(buf.length),
        });
        res.end(buf);
        return;
      }

      if (p === '/api/restore/library' && method === 'POST') {
        const body = await readBody(req);
        const collections = body.collections || body;
        if (!collections || typeof collections !== 'object' || Array.isArray(collections)) {
          return sendJson(res, 400, { ok: false, error: 'bad backup', message: '缺少 collections 字段' });
        }
        const incoming = [];
        for (const [type, list] of Object.entries(collections)) {
          if (!Array.isArray(list)) continue;
          for (const s of list) {
            if (s && s.mid && s.name) incoming.push({ ...s, type: s.type || type });
          }
        }
        if (body.mode === 'replace') {
          roomState.songs = incoming;
          await storage.saveRoom(roomState);
          return sendJson(res, 200, { ok: true, mode: 'replace', replaced: incoming.length });
        }
        const seen = new Set(roomState.songs.map((s) => s.mid));
        let added = 0;
        let skipped = 0;
        for (const s of incoming) {
          if (seen.has(s.mid)) skipped++;
          else {
            seen.add(s.mid);
            roomState.songs.push(s);
            added++;
          }
        }
        await storage.saveRoom(roomState);
        return sendJson(res, 200, { ok: true, mode: 'merge', added, skipped });
      }

      /* ------------------------------ Search ------------------------------ */
      if (p === '/api/sources' && method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          data: [
            { id: 'hbdc-cloud', label: 'HBDC 云端曲库', kind: 'cloud', auth: true, search: true },
          ],
        });
      }

      if ((p === '/api/search' || p === '/api/search/aggregate') && method === 'GET') {
        const kw = (url.searchParams.get('keywords') || url.searchParams.get('q') || '').trim().toLowerCase();
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 30)));
        const existingMids = new Set(roomState.songs.map((s) => s.mid));
        const matched = roomState.songs.filter((s) => {
          if (!kw) return true;
          const hay = `${s.name} ${(s.artists || []).join(' ')} ${s.type} ${s.mood || ''} ${s.bpm || ''} ${s.album || ''}`.toLowerCase();
          return hay.includes(kw);
        });
        const items = matched.slice(0, limit).map((s) => ({
          source: s.source || 'hbdc-cloud',
          sourceLabel: s.source === 'browser-file' ? '本地导入' : 'HBDC 云端曲库',
          mid: s.mid,
          name: s.name,
          artists: s.artists || [],
          album: s.album || null,
          durationMs: s.durationMs || 0,
          coverUrl: s.coverUrl || null,
          type: s.type,
          bpm: s.bpm || null,
          mood: s.mood || null,
          inLibrary: existingMids.has(s.mid),
          alsoIn: [s.source || 'hbdc-cloud'],
        }));
        return sendJson(res, 200, { ok: true, items, sources: ['hbdc-cloud'] });
      }

      /* ------------------------------ Song Media / Lyric ------------------------------ */
      if (p === '/api/song/lyric' && method === 'GET') {
        const mid = url.searchParams.get('mid') || '';
        const song = roomState.songs.find((s) => s.mid === mid) || BUILTIN_BY_MID.get(mid);
        const lyric = (song && song.lrc) || buildFallbackLrc(song);
        if (url.searchParams.get('json')) {
          return sendJson(res, 200, { ok: true, data: { lyric, trans: null } });
        }
        const buf = Buffer.from(lyric, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Length': String(buf.length),
          'Cache-Control': 'public, max-age=3600',
        });
        res.end(buf);
        return;
      }

      if (p === '/api/song/url' && method === 'GET') {
        const mid = url.searchParams.get('mid') || '';
        const song = roomState.songs.find((s) => s.mid === mid) || BUILTIN_BY_MID.get(mid);
        if (!song) return sendJson(res, 404, { ok: false, error: 'song not found' });
        return sendJson(res, 200, {
          ok: true,
          data: {
            songmid: mid,
            synth: true,
            url: null,
            song,
          },
        });
      }

      /* ------------------------------ Setlist ------------------------------ */
      if (p === '/api/setlist/generate' && method === 'POST') {
        const body = await readBody(req);
        const durationMin = Number(body.durationMin ?? 120);
        const byType = groupSongsByType(roomState.songs);
        const songs = generateSetlist((t) => byType.get(t) || [], {
          durationMin,
          weights: body.weights || {},
          mode: body.mode === 'sequential' ? 'sequential' : 'weighted',
          fill: body.fill !== false,
          order: Array.isArray(body.order) ? body.order.map(String) : undefined,
          autoTrim: body.autoTrim === true,
        });
        const totalMs = songs.reduce((a, s) => a + effectiveMs(s), 0);
        const allocation = allocationOf(songs);
        const issues = checkSetlist(songs, durationMin);
        let saved = null;
        if (body.name) {
          const id = crypto.randomUUID();
          saved = {
            id,
            name: String(body.name),
            createdAt: Date.now(),
            targetMin: durationMin,
            totalMs,
            songs,
          };
          roomState.setlists[id] = saved;
          await storage.saveRoom(roomState);
        }
        return sendJson(res, 200, { ok: true, totalMs, songs, allocation, issues, saved, ...info });
      }

      if (p === '/api/setlist/check' && method === 'POST') {
        const body = await readBody(req);
        const songs = Array.isArray(body.songs) ? body.songs : [];
        return sendJson(res, 200, { ok: true, issues: checkSetlist(songs, Number(body.targetMin) || undefined) });
      }

      if (p === '/api/setlists' && method === 'GET') {
        const list = Object.values(roomState.setlists)
          .sort((a, b) => b.createdAt - a.createdAt)
          .map((s) => ({
            id: s.id,
            name: s.name,
            createdAt: s.createdAt,
            targetMin: s.targetMin,
            totalMs: s.totalMs,
            count: (s.songs || []).length,
          }));
        return sendJson(res, 200, { ok: true, data: list, ...info });
      }

      if (p === '/api/setlist' && method === 'POST') {
        const body = await readBody(req);
        const raw = Array.isArray(body.songs) ? body.songs : [];
        const byMid = new Map(roomState.songs.map((s) => [s.mid, s]));
        const songs = raw
          .map((it) => {
            const hit = byMid.get(String(it.mid || '')) || BUILTIN_BY_MID.get(String(it.mid || ''));
            if (!hit && !it.name) return null;
            const playMs = Number(it.playMs);
            return {
              mid: hit ? hit.mid : String(it.mid || crypto.randomUUID()),
              name: hit ? hit.name : String(it.name),
              artists: hit ? hit.artists : Array.isArray(it.artists) ? it.artists.map(String) : [],
              type: hit ? hit.type : String(it.type || '未分类'),
              durationMs: hit ? hit.durationMs : Number(it.durationMs || 180000),
              coverUrl: hit ? hit.coverUrl : it.coverUrl || null,
              bpm: hit ? hit.bpm : it.bpm || null,
              mood: hit ? hit.mood : it.mood || null,
              synth: hit ? hit.synth : it.synth || null,
              playMs: Number.isFinite(playMs) && playMs > 0 ? playMs : null,
            };
          })
          .filter(Boolean);
        const id = crypto.randomUUID();
        const sl = {
          id,
          name: String(body.name || '未命名排曲'),
          createdAt: Date.now(),
          targetMin: Number(body.targetMin) || undefined,
          totalMs: songs.reduce((a, x) => a + effectiveMs(x), 0),
          event: body.event || {},
          songs,
        };
        roomState.setlists[id] = sl;
        await storage.saveRoom(roomState);
        return sendJson(res, 200, { ok: true, data: sl, ...info });
      }

      if (p === '/api/setlist/import' && method === 'POST') {
        const body = await readBody(req);
        const rawSongs = Array.isArray(body.songs) ? body.songs : [];
        const songs = rawSongs
          .map((s) => ({
            mid: String(s.mid || crypto.randomUUID()),
            name: String(s.name || ''),
            artists: Array.isArray(s.artists) ? s.artists.map(String) : [],
            type: String(s.type || '未分类'),
            durationMs: Number(s.durationMs) || 180000,
            playMs: Number(s.playMs) > 0 ? Number(s.playMs) : null,
          }))
          .filter((s) => s.name);
        const id = crypto.randomUUID();
        const sl = {
          id,
          name: String(body.name || '导入排曲'),
          createdAt: Date.now(),
          targetMin: Number(body.targetMin) || undefined,
          totalMs: songs.reduce((a, x) => a + effectiveMs(x), 0),
          event: body.event || {},
          songs,
        };
        roomState.setlists[id] = sl;
        await storage.saveRoom(roomState);
        return sendJson(res, 200, { ok: true, data: sl });
      }

      {
        const exMatch = p.match(/^\/api\/setlist\/([^/]+)\/export$/);
        if (exMatch && method === 'GET') {
          const sl = roomState.setlists[exMatch[1]];
          if (!sl) return sendJson(res, 404, { ok: false, error: 'setlist not found' });
          const file = {
            format: 'hdbc-setlist',
            version: 1,
            name: sl.name,
            event: sl.event || {},
            targetMin: sl.targetMin ?? null,
            totalMs: sl.totalMs,
            exportedAt: new Date().toISOString(),
            songs: sl.songs,
          };
          const buf = Buffer.from(JSON.stringify(file, null, 2), 'utf8');
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Disposition': `attachment; filename="hdbc-setlist-${exMatch[1]}.json"`,
            'Content-Length': String(buf.length),
          });
          res.end(buf);
          return;
        }
      }

      {
        const slMatch = p.match(/^\/api\/setlist\/([^/]+)$/);
        if (slMatch && method === 'GET') {
          const sl = roomState.setlists[slMatch[1]];
          if (!sl) return sendJson(res, 404, { ok: false, error: 'setlist not found' });
          return sendJson(res, 200, { ok: true, data: sl });
        }
        if (slMatch && method === 'DELETE') {
          delete roomState.setlists[slMatch[1]];
          await storage.saveRoom(roomState);
          return sendJson(res, 200, { ok: true });
        }
      }

      /* ------------------------------ Wall Queue Sync ------------------------------ */
      if (p === '/api/wall/queue' && method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          room: roomState.room,
          data: roomState.wallQueue,
          shareState: encodeRoomState(roomState),
          ...info,
        });
      }

      if (p === '/api/wall/queue' && method === 'POST') {
        const body = await readBody(req);
        const items = Array.isArray(body.items) ? body.items : [];
        const prevRev = roomState.wallQueue?.rev || 0;
        roomState.wallQueue = {
          items,
          index: Math.max(0, Number(body.index || 0)),
          rev: prevRev + 1,
          updatedAt: Date.now(),
        };
        await storage.saveRoom(roomState);
        return sendJson(res, 200, {
          ok: true,
          room: roomState.room,
          rev: roomState.wallQueue.rev,
          count: items.length,
          shareState: encodeRoomState(roomState),
          ...info,
        });
      }

      /* ------------------------------ Song Requests ------------------------------ */
      if (p === '/api/requests' && method === 'GET') {
        const list = roomState.requests.slice().sort((a, b) => a.createdAt - b.createdAt);
        return sendJson(res, 200, {
          ok: true,
          room: roomState.room,
          data: list,
          stats: requestStats(list),
          popular: popularRequests(roomState.tally, 10),
          shareState: encodeRoomState(roomState),
          ...info,
        });
      }

      if (p === '/api/requests' && method === 'POST') {
        const body = await readBody(req);
        const name = String(body.name || '').trim();
        if (!name) return sendJson(res, 400, { ok: false, error: 'name required' });
        const artists = Array.isArray(body.artists) ? body.artists.map(String) : [];
        const mid = body.mid ? String(body.mid) : null;

        const dup = roomState.requests.some((r) => {
          if (r.status !== 'pending' && r.status !== 'accepted') return false;
          if (mid && r.mid) return r.mid === mid;
          return r.name.trim() === name && (r.artists || []).join(',') === artists.join(',');
        });
        if (dup) {
          return sendJson(res, 409, { ok: false, error: 'DUPLICATE', message: '这首歌已在点歌队列中' });
        }

        const active = roomState.requests.filter((r) => r.status === 'pending' || r.status === 'accepted');
        if (active.length >= REQUEST_LIMITS.total) {
          return sendJson(res, 409, { ok: false, error: 'LIMIT', message: `本次舞会点歌已满（上限 ${REQUEST_LIMITS.total} 首）` });
        }
        const who = body.requester ? String(body.requester).trim() : '';
        if (who) {
          const mine = active.filter((r) => (r.requester || '').trim() === who);
          if (mine.length >= REQUEST_LIMITS.perRequester) {
            return sendJson(res, 409, { ok: false, error: 'LIMIT', message: `你本次已点过 ${REQUEST_LIMITS.perRequester} 首` });
          }
        }

        const row = {
          id: crypto.randomUUID(),
          name,
          artists,
          mid,
          source: body.source ? String(body.source) : null,
          type: body.type ? String(body.type) : null,
          note: body.note ? String(body.note) : null,
          requester: who || null,
          status: 'pending',
          createdAt: Date.now(),
        };
        roomState.requests.push(row);

        const tKey = requestTallyKey(mid, name, artists);
        const curT = roomState.tally[tKey] || {
          key: tKey,
          name,
          artists,
          type: row.type,
          mid,
          count: 0,
          lastAt: 0,
        };
        curT.count += 1;
        curT.lastAt = row.createdAt;
        roomState.tally[tKey] = curT;

        await storage.saveRoom(roomState);
        const since = Date.now() - 6 * 3600 * 1000;
        const playedRecently = roomState.history.some((e) => e.at >= since && ((mid && e.mid === mid) || e.name === name));
        const warnings = playedRecently ? ['这首歌本场可能已播放过'] : [];

        return sendJson(res, 200, {
          ok: true,
          room: roomState.room,
          data: row,
          stats: requestStats(roomState.requests),
          warnings,
          count: curT.count,
          popular: popularRequests(roomState.tally, 10),
          shareState: encodeRoomState(roomState),
          ...info,
        });
      }

      if (p === '/api/requests/reset' && method === 'POST') {
        const cleared = roomState.requests.length;
        roomState.requests = [];
        await storage.saveRoom(roomState);
        return sendJson(res, 200, {
          ok: true,
          cleared,
          stats: requestStats(roomState.requests),
          shareState: encodeRoomState(roomState),
        });
      }

      {
        const m = p.match(/^\/api\/requests\/([^/]+)$/);
        if (m && method === 'POST') {
          const body = await readBody(req);
          const status = String(body.status || '');
          if (!['pending', 'accepted', 'rejected', 'played'].includes(status)) {
            return sendJson(res, 400, { ok: false, error: 'bad status' });
          }
          const row = roomState.requests.find((r) => r.id === m[1]);
          if (!row) return sendJson(res, 404, { ok: false, error: 'not found' });
          row.status = status;
          await storage.saveRoom(roomState);
          return sendJson(res, 200, {
            ok: true,
            data: row,
            stats: requestStats(roomState.requests),
            shareState: encodeRoomState(roomState),
          });
        }
        if (m && method === 'DELETE') {
          const before = roomState.requests.length;
          roomState.requests = roomState.requests.filter((r) => r.id !== m[1]);
          if (roomState.requests.length === before) return sendJson(res, 404, { ok: false, error: 'not found' });
          await storage.saveRoom(roomState);
          return sendJson(res, 200, {
            ok: true,
            stats: requestStats(roomState.requests),
            shareState: encodeRoomState(roomState),
          });
        }
      }

      /* ------------------------------ History ------------------------------ */
      if (p === '/api/history' && method === 'GET') {
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
        return sendJson(res, 200, { ok: true, data: roomState.history.slice(0, limit) });
      }

      if (p === '/api/history' && method === 'POST') {
        const body = await readBody(req);
        const mid = String(body.mid || '');
        const song = roomState.songs.find((s) => s.mid === mid);
        if (song) song.playCount = (song.playCount || 0) + 1;
        roomState.history.unshift({
          mid,
          name: String(body.name || song?.name || ''),
          artists: Array.isArray(body.artists) ? body.artists.map(String) : song?.artists || [],
          type: String(body.type || song?.type || '舞曲'),
          coverUrl: body.coverUrl || song?.coverUrl || null,
          at: Date.now(),
        });
        if (roomState.history.length > 200) roomState.history.length = 200;
        await storage.saveRoom(roomState);
        return sendJson(res, 200, { ok: true });
      }

      if (p === '/api/history' && method === 'DELETE') {
        roomState.history = [];
        await storage.saveRoom(roomState);
        return sendJson(res, 200, { ok: true });
      }

      /* -------------------- Cloud-Mode Graceful Legacy Stubs -------------------- */
      if (p.startsWith('/api/')) {
        return sendJson(res, 404, { ok: false, error: 'not found', path: p, cloudMode: true });
      }

      return sendJson(res, 404, { ok: false, error: 'not found' });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: 'CLOUD_ERROR', message: err && err.message ? err.message : String(err) });
    }
  };
}

module.exports = {
  createCloudHandler,
  computeTypes,
  computeStats,
};
