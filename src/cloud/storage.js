'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { createBuiltinCatalog } = require('./catalog');

const DEFAULT_ROOM = 'hbdc-main';
const MAX_MEM_ROOMS = 32;
const ROOM_DIR = process.env.HBDC_TMP_DIR || path.join(os.tmpdir(), 'hbdc-dance-rooms');

function sanitizeRoomId(raw) {
  const s = String(raw || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  return s ? s.slice(0, 40) : DEFAULT_ROOM;
}

function getPostgresUrl() {
  const u = (process.env.POSTGRES_URL || process.env.DATABASE_URL || '').trim();
  return u || null;
}

function createInitialRoomState(roomId) {
  return {
    room: roomId,
    songs: createBuiltinCatalog(),
    setlists: {},
    requests: [],
    tally: {},
    wallQueue: null,
    history: [],
    updatedAt: Date.now(),
  };
}

/** Encode compact room snapshot for QR URL payload (?room=...&state=...) */
function encodeRoomState(roomState) {
  const items = Array.isArray(roomState?.wallQueue?.items)
    ? roomState.wallQueue.items.slice(0, 16).map((x) => ({
        mid: x.mid,
        name: x.name,
        artists: Array.isArray(x.artists) ? x.artists.slice(0, 2) : [],
        type: x.type || '',
        durationMs: x.durationMs || 0,
        playMs: x.playMs || null,
        bpm: x.bpm || null,
        mood: x.mood || null,
      }))
    : [];
  const requests = Array.isArray(roomState?.requests)
    ? roomState.requests.slice(-12).map((r) => ({
        id: r.id,
        name: r.name,
        artists: Array.isArray(r.artists) ? r.artists.slice(0, 2) : [],
        mid: r.mid || null,
        type: r.type || null,
        note: r.note || null,
        requester: r.requester || null,
        status: r.status || 'pending',
        createdAt: r.createdAt || Date.now(),
      }))
    : [];
  const payload = {
    v: 1,
    room: roomState?.room || DEFAULT_ROOM,
    wallQueue: items.length
      ? { items, index: Number(roomState.wallQueue?.index || 0), rev: Number(roomState.wallQueue?.rev || 1) }
      : null,
    requests,
    ts: Date.now(),
  };
  const deflated = zlib.deflateRawSync(Buffer.from(JSON.stringify(payload), 'utf8'));
  return deflated.toString('base64url');
}

/** Decode compact QR URL state payload; returns null on malformed input */
function decodeRoomState(token) {
  if (!token || typeof token !== 'string' || token.length > 32768) return null;
  try {
    const raw = zlib.inflateRawSync(Buffer.from(token, 'base64url'));
    const parsed = JSON.parse(raw.toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

class RoomStorage {
  constructor(opts = {}) {
    this.roomDir = opts.roomDir || ROOM_DIR;
    this.postgresUrl = opts.postgresUrl !== undefined ? opts.postgresUrl : getPostgresUrl();
    this.mem = new Map();
    this.pgPool = null;
    this.pgReady = false;
    this.pgInitPromise = null;
  }

  storageInfo() {
    const pgConfigured = !!this.postgresUrl;
    return {
      storageMode: pgConfigured ? 'postgres' : 'ephemeral-tmp',
      ephemeral: !pgConfigured,
      label: pgConfigured
        ? '云端持久化 (Postgres)'
        : '无密钥临时同步 (/tmp + 浏览器通道 + QR状态)',
    };
  }

  async ensurePg() {
    if (!this.postgresUrl) return null;
    if (this.pgReady && this.pgPool) return this.pgPool;
    if (!this.pgInitPromise) {
      this.pgInitPromise = (async () => {
        try {
          const { Pool } = require('pg');
          const isLocal = /localhost|127\.0\.0\.1/.test(this.postgresUrl);
          this.pgPool = new Pool({
            connectionString: this.postgresUrl,
            max: 3,
            idleTimeoutMillis: 10000,
            ssl: isLocal ? undefined : { rejectUnauthorized: false },
          });
          await this.pgPool.query(
            'CREATE TABLE IF NOT EXISTS hbdc_rooms (room_id TEXT PRIMARY KEY, state JSONB NOT NULL, updated_at BIGINT NOT NULL)',
          );
          this.pgReady = true;
          return this.pgPool;
        } catch {
          this.pgPool = null;
          this.pgReady = false;
          return null;
        }
      })();
    }
    return this.pgInitPromise;
  }

  touchMem(roomId, state) {
    if (this.mem.has(roomId)) this.mem.delete(roomId);
    this.mem.set(roomId, state);
    while (this.mem.size > MAX_MEM_ROOMS) {
      const oldest = this.mem.keys().next().value;
      this.mem.delete(oldest);
    }
  }

  roomFilePath(roomId) {
    return path.join(this.roomDir, `${sanitizeRoomId(roomId)}.json`);
  }

  async loadRoom(rawRoomId, encodedSeed) {
    const roomId = sanitizeRoomId(rawRoomId);
    let state = this.mem.get(roomId) || null;
    let fromPersistent = false;

    if (!state) {
      const pool = await this.ensurePg();
      if (pool) {
        try {
          const res = await pool.query('SELECT state FROM hbdc_rooms WHERE room_id = $1', [roomId]);
          if (res.rows && res.rows[0] && res.rows[0].state) {
            state = res.rows[0].state;
            fromPersistent = true;
          }
        } catch {
          /* fall back to /tmp */
        }
      }
    }

    if (!state) {
      try {
        const raw = await fsp.readFile(this.roomFilePath(roomId), 'utf8');
        state = JSON.parse(raw);
        fromPersistent = true;
      } catch {
        /* cold /tmp miss -> never 500, initialize cleanly */
      }
    }

    if (!state || typeof state !== 'object') {
      state = createInitialRoomState(roomId);
    }
    if (!Array.isArray(state.songs) || state.songs.length === 0) {
      state.songs = createBuiltinCatalog();
    }
    if (!state.setlists || typeof state.setlists !== 'object') state.setlists = {};
    if (!Array.isArray(state.requests)) state.requests = [];
    if (!state.tally || typeof state.tally !== 'object') state.tally = {};
    if (!Array.isArray(state.history)) state.history = [];
    state.room = roomId;

    // Hydrate from QR URL state payload on cold miss or when caller provides newer seed
    if (encodedSeed) {
      const seed = decodeRoomState(encodedSeed);
      if (seed) {
        if ((!state.wallQueue || !state.wallQueue.items?.length) && seed.wallQueue && Array.isArray(seed.wallQueue.items)) {
          state.wallQueue = {
            items: seed.wallQueue.items,
            index: Number(seed.wallQueue.index || 0),
            rev: Number(seed.wallQueue.rev || 1),
          };
        }
        if (Array.isArray(seed.requests) && seed.requests.length) {
          const seenIds = new Set(state.requests.map((r) => r.id));
          for (const r of seed.requests) {
            if (r && r.name && (!r.id || !seenIds.has(r.id))) {
              const id = r.id || crypto.randomUUID();
              seenIds.add(id);
              state.requests.push({
                id,
                name: String(r.name),
                artists: Array.isArray(r.artists) ? r.artists.map(String) : [],
                mid: r.mid || null,
                source: r.source || null,
                type: r.type || null,
                note: r.note || null,
                requester: r.requester || null,
                status: ['pending', 'accepted', 'rejected', 'played'].includes(r.status) ? r.status : 'pending',
                createdAt: Number(r.createdAt || Date.now()),
              });
            }
          }
        }
      }
    }

    this.touchMem(roomId, state);
    if (!fromPersistent) {
      await this.saveRoom(state).catch(() => {});
    }
    return state;
  }

  async saveRoom(state) {
    const roomId = sanitizeRoomId(state.room);
    state.room = roomId;
    state.updatedAt = Date.now();
    this.touchMem(roomId, state);

    const pool = await this.ensurePg();
    if (pool) {
      try {
        await pool.query(
          'INSERT INTO hbdc_rooms (room_id, state, updated_at) VALUES ($1, $2::jsonb, $3) ON CONFLICT (room_id) DO UPDATE SET state = EXCLUDED.state, updated_at = EXCLUDED.updated_at',
          [roomId, JSON.stringify(state), state.updatedAt],
        );
      } catch {
        /* ignore and write /tmp fallback */
      }
    }

    try {
      await fsp.mkdir(this.roomDir, { recursive: true });
      const file = this.roomFilePath(roomId);
      const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(state), 'utf8');
      await fsp.rename(tmp, file);
    } catch {
      /* best-effort /tmp write */
    }
    return state;
  }
}

module.exports = {
  DEFAULT_ROOM,
  RoomStorage,
  sanitizeRoomId,
  createInitialRoomState,
  encodeRoomState,
  decodeRoomState,
};
