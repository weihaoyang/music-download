'use strict';

const DEFAULT_DANCE_ORDER = ['集体舞', '慢四', '吉特巴', '慢三', '平四', '并四', '伦巴', '快三'];
const FAST_TYPES = new Set(['平四', '吉特巴', '并四', '快三']);
const SLOW_TYPES = new Set(['慢三', '慢四', '中三', '中四', '伦巴']);

function effectiveMs(s) {
  return s && s.playMs && s.playMs > 0 ? Number(s.playMs) : Number(s?.durationMs || 0);
}

function toSetlistSong(s) {
  return {
    mid: s.mid,
    name: s.name,
    artists: Array.isArray(s.artists) ? s.artists : [],
    type: s.type,
    durationMs: s.durationMs || 0,
    coverUrl: s.coverUrl ?? null,
    bpm: s.bpm ?? null,
    meter: s.meter ?? null,
    mood: s.mood ?? null,
    stability: s.stability ?? null,
    source: s.source || 'hbdc-cloud',
    synth: s.synth ?? null,
    file: s.file ?? null,
    playMs: null,
  };
}

function shuffled(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Generate a ballroom setlist from a map/function of songs by dance type.
 * Supports target duration, per-style weights, weighted/sequential mode,
 * fill-to-duration, custom dance order, and autoTrim (<= 4 min).
 */
function generateSetlist(songsByType, params = {}) {
  const targetMs = Math.max(1, Number(params.durationMin) || 60) * 60000;
  const mode = params.mode === 'sequential' ? 'sequential' : 'weighted';
  const weights = params.weights || {};
  const listFn = typeof songsByType === 'function' ? songsByType : (t) => songsByType[t] || [];

  const types = Object.keys(weights).filter((t) => (weights[t] ?? 0) > 0 && listFn(t).length > 0);
  if (!types.length) return [];

  const totalW = types.reduce((s, t) => s + Number(weights[t] ?? 0), 0);
  const queues = new Map();
  const quotas = new Map();
  const picked = new Map();
  const usedMs = new Map();

  for (const t of types) {
    const all = listFn(t);
    queues.set(t, mode === 'weighted' ? shuffled(all) : all.slice());
    quotas.set(t, (targetMs * Number(weights[t] ?? 0)) / (totalW || 1));
    picked.set(t, []);
    usedMs.set(t, 0);
  }

  for (const t of types) {
    const q = queues.get(t);
    const arr = picked.get(t);
    const quota = quotas.get(t);
    while (q.length && usedMs.get(t) < quota) {
      const s = q.shift();
      arr.push(s);
      usedMs.set(t, usedMs.get(t) + (s.durationMs || 180000));
    }
  }

  if (params.fill !== false) {
    let total = [...usedMs.values()].reduce((a, b) => a + b, 0);
    const order = types.slice().sort((a, b) => (weights[b] ?? 0) - (weights[a] ?? 0));
    let progressed = true;
    while (total < targetMs && progressed) {
      progressed = false;
      for (const t of order) {
        const q = queues.get(t);
        if (!q.length) continue;
        const s = q.shift();
        picked.get(t).push(s);
        const dur = s.durationMs || 180000;
        usedMs.set(t, usedMs.get(t) + dur);
        total += dur;
        progressed = true;
        if (total >= targetMs) break;
      }
    }
  }

  const orderList = Array.isArray(params.order) && params.order.length ? params.order : DEFAULT_DANCE_ORDER;
  const seq = [...orderList.filter((t) => picked.has(t)), ...types.filter((t) => !orderList.includes(t))];
  const cursors = new Map(seq.map((t) => [t, 0]));
  const out = [];
  let any = true;
  while (any) {
    any = false;
    for (const t of seq) {
      const arr = picked.get(t);
      if (!arr) continue;
      const i = cursors.get(t);
      if (i < arr.length) {
        out.push(toSetlistSong(arr[i]));
        cursors.set(t, i + 1);
        any = true;
      }
    }
  }

  if (params.autoTrim) {
    for (const s of out) {
      if (effectiveMs(s) > 240000) s.playMs = 240000;
    }
  }
  return out;
}

function allocationOf(songs) {
  const alloc = new Map();
  for (const s of songs || []) {
    const k = s.type || '未分类';
    const a = alloc.get(k) || { type: k, count: 0, ms: 0 };
    a.count += 1;
    a.ms += effectiveMs(s);
    alloc.set(k, a);
  }
  return [...alloc.values()].sort((a, b) => b.ms - a.ms);
}

function checkSetlist(songs, targetMin) {
  const issues = [];
  const list = Array.isArray(songs) ? songs : [];
  const speed = (t) => (FAST_TYPES.has(t) ? 'fast' : SLOW_TYPES.has(t) ? 'slow' : null);
  const label = (i) => `第 ${i + 1} 首《${list[i]?.name ?? ''}》`;

  let run = 1;
  for (let i = 1; i < list.length; i++) {
    const a = speed(list[i - 1].type);
    const b = speed(list[i].type);
    if (a && b && a === b) run++;
    else run = 1;
    if (run >= 3) {
      issues.push({ level: 'warn', code: 'SPEED_RUN', message: `第 ${i - 1}~${i + 1} 首连续 ${run} 首同速（快慢未相间）`, index: i });
    }
  }

  const groups = list.map((s, i) => (s.type === '集体舞' ? i : -1)).filter((i) => i >= 0);
  if (!groups.length && list.length >= 6) {
    issues.push({ level: 'warn', code: 'NO_GROUP', message: '整场没有集体舞（建议每 3~4 首安排一首集体舞）' });
  } else {
    let prev = -1;
    for (const i of groups) {
      if (prev >= 0 && i - prev > 5) {
        issues.push({ level: 'warn', code: 'GROUP_GAP', message: `第 ${prev + 1} 首到第 ${i + 1} 首之间隔了 ${i - prev - 1} 首无集体舞`, index: i });
      }
      prev = i;
    }
  }

  list.forEach((s, i) => {
    const ms = effectiveMs(s);
    if (ms > 240000) {
      issues.push({ level: 'info', code: 'LONG', message: `${label(i)}时长 ${Math.round(ms / 1000)}s（建议 ≤4 分钟）`, index: i });
    }
  });

  const seen = new Map();
  list.forEach((s, i) => {
    const prev = seen.get(s.mid);
    if (prev != null) {
      issues.push({ level: 'warn', code: 'DUPLICATE', message: `${label(i)}与第 ${prev + 1} 首重复`, index: i });
    } else {
      seen.set(s.mid, i);
    }
  });

  for (let i = 1; i < list.length; i++) {
    if (list[i].type && list[i].type === list[i - 1].type && list[i].type !== '集体舞') {
      issues.push({ level: 'info', code: 'CONSEC_SAME', message: `${label(i)}与上一首同为「${list[i].type}」`, index: i });
    }
  }

  for (let i = 1; i < list.length; i++) {
    if (!list[i].type || list[i].type === '集体舞') continue;
    for (let j = Math.max(0, i - 3); j < i - 1; j++) {
      if (list[j].type === list[i].type) {
        issues.push({ level: 'info', code: 'TYPE_REPEAT', message: `${label(i)}与第 ${j + 1} 首同为「${list[i].type}」（间隔较近）`, index: i });
        break;
      }
    }
  }

  for (let i = 1; i < list.length; i++) {
    const mine = new Set(list[i].artists || []);
    if (!mine.size) continue;
    for (let j = Math.max(0, i - 3); j < i; j++) {
      const shared = (list[j].artists || []).find((a) => mine.has(a));
      if (shared) {
        issues.push({ level: 'info', code: 'ARTIST_REPEAT', message: `${label(i)}与第 ${j + 1} 首同为「${shared}」`, index: i });
        break;
      }
    }
  }

  if (list.length >= 4 && list[0].type && list[0].type !== '集体舞') {
    issues.push({ level: 'info', code: 'NO_OPEN', message: '未以集体舞开场（规则建议集体舞开场）', index: 0 });
  }

  if (targetMin && targetMin > 0) {
    const totalMin = list.reduce((a, s) => a + effectiveMs(s), 0) / 60000;
    const diff = Math.abs(totalMin - targetMin);
    if (diff > Math.max(2, targetMin * 0.1)) {
      issues.push({ level: 'info', code: 'DURATION', message: `总时长 ${totalMin.toFixed(0)} 分，与目标 ${targetMin} 分相差 ${diff.toFixed(0)} 分` });
    }
  }

  return issues;
}

module.exports = {
  DEFAULT_DANCE_ORDER,
  effectiveMs,
  generateSetlist,
  allocationOf,
  checkSetlist,
};
