'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { BUILTIN_CATALOG, searchCatalog } = require('../src/cloud/catalog');
const { generateSetlist, checkSetlist, effectiveMs, DEFAULT_DANCE_ORDER } = require('../src/cloud/setlist');
const { RoomStorage, encodeRoomState, decodeRoomState, sanitizeRoomId } = require('../src/cloud/storage');
const { createCloudHandler } = require('../src/cloud/handler');

const REQUIRED_STYLES = ['慢三', '慢四', '平四', '并四', '快三', '伦巴', '吉特巴', '集体舞'];

test('curated HBDC catalog covers all 8 dance styles with BPM, mood, stability, and LRC', () => {
  const byType = new Map();
  for (const s of BUILTIN_CATALOG) {
    assert.ok(s.mid && s.name && s.type);
    assert.ok(typeof s.bpm === 'number' && s.bpm > 50 && s.bpm < 220, `invalid bpm on ${s.mid}`);
    assert.ok(['舒缓', '中', '欢快'].includes(s.mood), `invalid mood on ${s.mid}`);
    assert.ok(typeof s.stability === 'number' && s.stability > 0.8 && s.stability <= 1);
    assert.ok(typeof s.lrc === 'string' && s.lrc.includes('[00:'), `missing LRC on ${s.mid}`);
    assert.ok(s.synth && s.synth.groove, `missing synth preset on ${s.mid}`);
    byType.set(s.type, (byType.get(s.type) || 0) + 1);
  }
  for (const t of REQUIRED_STYLES) {
    assert.ok((byType.get(t) || 0) >= 4, `expected >=4 tracks for ${t}`);
  }
  assert.ok(searchCatalog('伦巴', 10).length >= 4);
});

test('setlist generator respects weights, order, duration, and autoTrim <= 4 min', () => {
  const byType = new Map();
  for (const s of BUILTIN_CATALOG) {
    if (!byType.has(s.type)) byType.set(s.type, []);
    byType.get(s.type).push(s);
  }
  const weights = Object.fromEntries(REQUIRED_STYLES.map((t) => [t, 1]));
  const songs = generateSetlist((t) => byType.get(t) || [], {
    durationMin: 45,
    weights,
    mode: 'sequential',
    fill: true,
    order: DEFAULT_DANCE_ORDER,
    autoTrim: true,
  });
  assert.ok(songs.length >= 8);
  assert.equal(songs[0].type, '集体舞');
  for (const s of songs) {
    assert.ok(effectiveMs(s) <= 240000, `autoTrim failed for ${s.name}: ${effectiveMs(s)}`);
  }
  const issues = checkSetlist(songs, 45);
  assert.ok(Array.isArray(issues));
});

test('QR URL state codec round-trips and safely rejects malformed payloads', () => {
  const token = encodeRoomState({
    room: 'friday-ball',
    wallQueue: {
      items: [{ mid: 'hbdc-group-01', name: '兔子舞', artists: ['HBDC'], type: '集体舞', durationMs: 214000 }],
      index: 0,
      rev: 3,
    },
    requests: [{ id: 'req-1', name: '夜来香', artists: ['邓丽君'], status: 'pending', createdAt: 1000 }],
  });
  assert.ok(typeof token === 'string' && token.length > 10);
  const decoded = decodeRoomState(token);
  assert.equal(decoded.room, 'friday-ball');
  assert.equal(decoded.wallQueue.items[0].mid, 'hbdc-group-01');
  assert.equal(decoded.requests[0].name, '夜来香');
  assert.equal(decodeRoomState('not-valid-base64-!!!'), null);
  assert.equal(sanitizeRoomId('  bad/room?name* '), 'badroomname');
});

test('RoomStorage handles cold /tmp miss gracefully and reports Postgres vs ephemeral mode', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hbdc-test-'));
  try {
    const keyless = new RoomStorage({ roomDir: tmpDir, postgresUrl: null });
    assert.equal(keyless.storageInfo().storageMode, 'ephemeral-tmp');
    assert.equal(keyless.storageInfo().ephemeral, true);

    const seed = encodeRoomState({
      room: 'cold-room',
      wallQueue: { items: [{ mid: 'hbdc-slow4-01', name: '夜色温柔', artists: ['陈墨'], type: '慢四', durationMs: 235000 }], index: 0, rev: 2 },
      requests: [{ id: 'r1', name: '火花飞舞', artists: ['霓虹'], status: 'accepted', createdAt: 1234 }],
    });
    const state = await keyless.loadRoom('cold-room', seed);
    assert.equal(state.room, 'cold-room');
    assert.equal(state.wallQueue.items[0].mid, 'hbdc-slow4-01');
    assert.equal(state.requests[0].name, '火花飞舞');

    const withPg = new RoomStorage({ roomDir: tmpDir, postgresUrl: 'postgres://user:pass@localhost:5432/db' });
    assert.equal(withPg.storageInfo().storageMode, 'postgres');
    assert.equal(withPg.storageInfo().ephemeral, false);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

async function withTestServer(fn) {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hbdc-http-'));
  const handler = createCloudHandler({ roomDir: tmpDir, postgresUrl: null });
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(base, tmpDir);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
}

test('HTTP cloud API supports library, setlist, requests, wall queue, and cold QR hydration without 500', async () => {
  await withTestServer(async (base, tmpDir) => {
    // 1. Health & Library
    const health = await fetch(`${base}/api/health?room=party1`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.storageMode, 'ephemeral-tmp');
    assert.equal(health.ephemeral, true);

    const lib = await fetch(`${base}/api/library?room=party1`).then((r) => r.json());
    assert.equal(lib.ok, true);
    assert.ok(lib.songs.length >= 32);

    // 2. Lyric endpoint
    const lrcRes = await fetch(`${base}/api/song/lyric?mid=hbdc-slow4-01`);
    assert.equal(lrcRes.status, 200);
    const lrcText = await lrcRes.text();
    assert.ok(lrcText.includes('[00:'));

    // 3. Add custom browser-imported track
    const addRes = await fetch(`${base}/api/library/song?room=party1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '测试自导入舞曲', artists: ['舞者'], type: '平四', bpm: 136, durationMs: 195000 }),
    }).then((r) => r.json());
    assert.equal(addRes.ok, true);
    assert.equal(addRes.data.type, '平四');

    // 4. Generate setlist & save & export
    const genRes = await fetch(`${base}/api/setlist/generate?room=party1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        durationMin: 30,
        weights: { 集体舞: 1, 慢四: 1, 平四: 1, 伦巴: 1 },
        autoTrim: true,
        name: '周六晚场',
      }),
    }).then((r) => r.json());
    assert.equal(genRes.ok, true);
    assert.ok(genRes.songs.length > 0);
    assert.ok(genRes.saved.id);

    const exportRes = await fetch(`${base}/api/setlist/${genRes.saved.id}/export?room=party1`);
    assert.equal(exportRes.status, 200);
    const exportJson = await exportRes.json();
    assert.equal(exportJson.format, 'hdbc-setlist');

    // 5. Push wall queue
    const pushRes = await fetch(`${base}/api/wall/queue?room=party1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: genRes.songs, index: 0 }),
    }).then((r) => r.json());
    assert.equal(pushRes.ok, true);
    assert.equal(pushRes.rev, 1);

    // 6. Audience song request + duplicate check + limit check + status update
    const req1 = await fetch(`${base}/api/requests?room=party1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '夜色温柔 · 慢四', mid: 'hbdc-slow4-01', artists: ['陈墨'], requester: 'Alice' }),
    }).then((r) => r.json());
    assert.equal(req1.ok, true);

    const dupRes = await fetch(`${base}/api/requests?room=party1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '夜色温柔 · 慢四', mid: 'hbdc-slow4-01', artists: ['陈墨'], requester: 'Bob' }),
    });
    assert.equal(dupRes.status, 409);

    const accRes = await fetch(`${base}/api/requests/${req1.data.id}?room=party1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'accepted' }),
    }).then((r) => r.json());
    assert.equal(accRes.data.status, 'accepted');

    // 7. Cold container simulation (new /tmp dir, seeded only via QR shareState)
    const coldDir = path.join(tmpDir, 'cold');
    const coldHandler = createCloudHandler({ roomDir: coldDir, postgresUrl: null });
    const coldServer = http.createServer((req, res) => {
      void coldHandler(req, res);
    });
    await new Promise((resolve) => coldServer.listen(0, '127.0.0.1', resolve));
    const coldBase = `http://127.0.0.1:${coldServer.address().port}`;
    try {
      const shareState = accRes.shareState;
      const coldReq = await fetch(`${coldBase}/api/requests?room=party1&state=${encodeURIComponent(shareState)}`).then((r) => r.json());
      assert.equal(coldReq.ok, true);
      assert.equal(coldReq.data.length, 1);
      assert.equal(coldReq.data[0].name, '夜色温柔 · 慢四');

      const coldWall = await fetch(`${coldBase}/api/wall/queue?room=party1`).then((r) => r.json());
      assert.equal(coldWall.ok, true);
      assert.ok(coldWall.data.items.length > 0);
    } finally {
      await new Promise((resolve) => coldServer.close(resolve));
    }
  });
});
