import { useEffect, useMemo, useRef, useState } from 'react';
import { api, getQueue, post, setQueue, type QueueItem } from './api';
import { BallroomAudioEngine } from './synth';
import { getRoomId, subscribeSync } from './sync';

function parseLrc(text: string): Array<{ t: number; text: string }> {
  const out: Array<{ t: number; text: string }> = [];
  for (const line of (text || '').split('\n')) {
    const matches = [...line.matchAll(/\[(\d+):(\d+)(?:[.:](\d+))?\]/g)];
    const t = line.replace(/\[[^\]]*\]/g, '').trim();
    for (const m of matches) {
      const sec = Number(m[1]) * 60 + Number(m[2]) + (m[3] ? Number(`0.${m[3]}`) : 0);
      if (t) out.push({ t: sec, text: t });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

function mmss(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const s = Math.floor(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export default function PlayerApp() {
  const room = useMemo(() => getRoomId(), []);
  const initial = getQueue();
  const [items, setItems] = useState<QueueItem[]>(initial?.items || []);
  const [idx, setIdx] = useState<number>(initial?.index || 0);
  const [playing, setPlaying] = useState(false);
  const [pos, setPos] = useState(0);
  const [dur, setDur] = useState(0);
  const [vol, setVol] = useState(0.8);
  const [beat, setBeat] = useState<{ cur: number; total: number }>({ cur: 0, total: 4 });
  const [lrc, setLrc] = useState<Array<{ t: number; text: string }>>([]);
  const [loading, setLoading] = useState(!initial?.items?.length);
  const engineRef = useRef<BallroomAudioEngine | null>(null);
  const idxRef = useRef(idx);
  const itemsRef = useRef(items);
  idxRef.current = idx;
  itemsRef.current = items;

  // 如果打开 /play 时本地没有队列，从云端大屏队列或曲库自动加载默认排曲
  useEffect(() => {
    if (items.length) return;
    setLoading(true);
    api<{ data?: { items?: QueueItem[]; index?: number } }>('/api/wall/queue')
      .then((r) => {
        if (r?.data?.items?.length) {
          setItems(r.data.items);
          setIdx(Math.max(0, Math.min(r.data.items.length - 1, r.data.index || 0)));
          return;
        }
        return api<{ songs?: QueueItem[] }>('/api/library').then((lib) => {
          const picked = (lib.songs || []).slice(0, 12);
          if (picked.length) {
            setItems(picked);
            setIdx(0);
            setQueue(picked, 0);
          }
        });
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [items.length]);

  // 监听同浏览器 BroadcastChannel / localStorage 队列更新
  useEffect(() => {
    return subscribeSync(room, (msg) => {
      if (msg.type === 'wall-queue') {
        const q = getQueue();
        if (q?.items?.length) {
          setItems(q.items);
          setIdx(Math.max(0, Math.min(q.items.length - 1, q.index || 0)));
        }
      }
    });
  }, [room]);

  // 初始化 Web Audio 合成引擎
  useEffect(() => {
    const eng = new BallroomAudioEngine();
    eng.setVolume(vol);
    eng.onPlayChange = setPlaying;
    eng.onBeat = (cur, total) => setBeat({ cur, total });
    eng.onEnded = () => {
      const next = idxRef.current + 1;
      if (next < itemsRef.current.length) setIdx(next);
    };
    engineRef.current = eng;
    return () => {
      eng.destroy();
      engineRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const cur = items[idx];
  const limitSec = cur && cur.playMs && cur.playMs > 0 ? cur.playMs / 1000 : 0;

  useEffect(() => {
    const eng = engineRef.current;
    if (!cur || !eng) return;
    setPos(0);
    setDur(cur.durationMs ? cur.durationMs / 1000 : 180);
    setLrc([]);
    void eng.loadAndPlay(cur, playing);
    post('/api/history', { mid: cur.mid, name: cur.name, artists: cur.artists, type: cur.type, coverUrl: cur.coverUrl }).catch(() => {});
    api<{ data?: { lyric?: string } }>('/api/song/lyric?mid=' + encodeURIComponent(cur.mid) + '&json=1')
      .then((j) => setLrc(parseLrc(j?.data?.lyric || '')))
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idx, cur?.mid]);

  useEffect(() => {
    const t = window.setInterval(() => {
      const eng = engineRef.current;
      if (!eng) return;
      const p = eng.getPosition();
      const d = eng.getDuration();
      setPos(p);
      if (d > 0) setDur(d);
      if (limitSec && p >= limitSec) {
        if (idx + 1 < items.length) setIdx(idx + 1);
        else eng.pause();
      }
    }, 250);
    return () => window.clearInterval(t);
  }, [idx, items.length, limitSec]);

  const effectiveDur = limitSec > 0 ? Math.min(dur || limitSec, limitSec) : dur;
  const pct = effectiveDur > 0 ? Math.min(100, (pos / effectiveDur) * 100) : 0;

  let curLrcIdx = -1;
  for (let i = 0; i < lrc.length; i++) if (lrc[i].t <= pos + 0.2) curLrcIdx = i;
  const lrcWinStart = Math.max(0, curLrcIdx - 2);
  const lrcWin = lrc.slice(lrcWinStart, lrcWinStart + 6);

  function togglePlay() {
    engineRef.current?.toggle();
  }
  function selectTrack(i: number) {
    setIdx(i);
    if (!playing) {
      window.setTimeout(() => engineRef.current?.play(), 40);
    }
  }
  function onVolume(v: number) {
    setVol(v);
    engineRef.current?.setVolume(v);
  }
  function onSeek(ratio: number) {
    if (!effectiveDur) return;
    const sec = Math.max(0, Math.min(effectiveDur, ratio * effectiveDur));
    engineRef.current?.seek(sec);
    setPos(sec);
  }

  return (
    <div className="player-page">
      <div className="player-top">
        <a href="/">← 返回控制台</a>
        <span className="muted">
          HBDC 舞曲排曲台 · 播放机 · 房间 {room}
          {items.length ? ` · ${items.length} 首` : ''}
        </span>
        <div className="player-top-links">
          <a href={`/wall?room=${encodeURIComponent(room)}`}>大屏模式</a>
          <a href={`/request?room=${encodeURIComponent(room)}`}>扫码点歌</a>
        </div>
      </div>

      {loading ? (
        <div className="muted" style={{ padding: 48, textAlign: 'center' }}>
          正在加载舞曲队列…
        </div>
      ) : !items.length ? (
        <div className="muted" style={{ padding: 48, textAlign: 'center' }}>
          没有播放队列，回控制台点「播放」或「生成排曲」
        </div>
      ) : (
        <div className="deck-grid">
          <div className="deck-main panel">
            <div className="deck-hero">
              {cur?.coverUrl ? (
                <img className={'deck-cover' + (playing ? ' spinning' : '')} src={cur.coverUrl} alt={cur.name} />
              ) : (
                <div className="deck-cover" />
              )}
              <div className="deck-meta">
                <div className="deck-badges">
                  {cur?.type ? <span className="chip chip-gold">{cur.type}</span> : null}
                  {cur?.bpm ? <span className="chip chip-mid">{cur.bpm} BPM</span> : null}
                  {cur?.meter ? <span className="chip chip-mid">{cur.meter}</span> : null}
                  {cur?.mood ? <span className="chip chip-lively">{cur.mood}</span> : null}
                  {limitSec ? <span className="chip chip-warn">自动裁剪 {mmss(limitSec)}</span> : null}
                </div>
                <h1 className="deck-title">{cur?.name}</h1>
                <div className="deck-artist">{(cur?.artists || []).join(' / ')}</div>
                <div className="deck-beats" aria-label="节拍指示">
                  {Array.from({ length: beat.total || 4 }, (_, b) => (
                    <span key={b} className={'beat-dot' + (playing && beat.cur === b ? ' active' : '')}>
                      {b + 1}
                    </span>
                  ))}
                  <span className="hint" style={{ marginLeft: 8 }}>
                    {cur?.source === 'browser-file' ? '本地导入音频' : 'Web Audio 云端伴奏合成'}
                  </span>
                </div>
              </div>
            </div>

            <div
              className="deck-progress"
              role="slider"
              aria-label="播放进度"
              aria-valuemin={0}
              aria-valuemax={Math.round(effectiveDur)}
              aria-valuenow={Math.round(pos)}
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                onSeek((e.clientX - rect.left) / Math.max(1, rect.width));
              }}
            >
              <div className="deck-progress-fill" style={{ width: `${pct}%` }} />
            </div>
            <div className="deck-times">
              <span>{mmss(pos)}</span>
              <span>{mmss(effectiveDur)}</span>
            </div>

            <div className="deck-controls">
              <button className="deck-btn" onClick={() => selectTrack((idx - 1 + items.length) % items.length)} title="上一首">
                ⏮ 上一首
              </button>
              <button className="deck-btn primary" onClick={togglePlay} title="播放/暂停">
                {playing ? '⏸ 暂停' : '▶ 播放预览'}
              </button>
              <button className="deck-btn" onClick={() => selectTrack((idx + 1) % items.length)} title="下一首">
                ⏭ 下一首
              </button>
              <label className="deck-vol">
                <span>音量</span>
                <input type="range" min={0} max={1} step={0.05} value={vol} onChange={(e) => onVolume(Number(e.target.value))} />
              </label>
            </div>

            <div className="deck-lrc">
              {lrcWin.length ? (
                lrcWin.map((l, i) => {
                  const gi = lrcWinStart + i;
                  return (
                    <div key={gi} className={'deck-lrc-line' + (gi === curLrcIdx ? ' cur' : '')}>
                      {l.text}
                    </div>
                  );
                })
              ) : (
                <div className="hint">♪ 纯音乐伴奏 / 暂无歌词</div>
              )}
            </div>
          </div>

          <div className="deck-list panel">
            <div className="panel-head" style={{ marginBottom: 10 }}>
              <span className="panel-title">播放队列（{items.length}）</span>
            </div>
            <div className="deck-items">
              {items.map((s, i) => (
                <button key={s.mid + '-' + i} className={'deck-item' + (i === idx ? ' active' : '')} onClick={() => selectTrack(i)}>
                  <span className="deck-idx">{i + 1}</span>
                  <span className="deck-item-main">
                    <span className="deck-item-name">{s.name}</span>
                    <span className="deck-item-sub">
                      {s.type ? s.type + ' · ' : ''}
                      {(s.artists || []).join(' / ')}
                      {s.bpm ? ` · ${s.bpm} BPM` : ''}
                    </span>
                  </span>
                  <span className="deck-item-dur">{mmss((s.playMs || s.durationMs || 180000) / 1000)}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
