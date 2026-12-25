import { useEffect, useMemo, useRef, useState } from 'react';
import anime from 'animejs';
import QRCode from 'qrcode';
import { api, getQueue, post, type QueueItem, type StorageSyncInfo } from './api';
import { BallroomAudioEngine } from './synth';
import { buildRequestQrUrl, getRoomId, getUrlShareState, subscribeSync } from './sync';

const FADE_OUT = 450;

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

const TYPE_COLORS: Record<string, string> = {
  慢三: '#7f9dc0',
  中三: '#8aa6c4',
  快三: '#5f86b0',
  慢四: '#6b8cae',
  中四: '#8aa6c4',
  平四: '#c5a059',
  并四: '#b07d3a',
  伦巴: '#c56b8a',
  吉特巴: '#d1603d',
  集体舞: '#5e8c6a',
  华尔兹: '#7f9dc0',
  探戈: '#a8503f',
  恰恰: '#c56b8a',
  桑巴: '#d98c4a',
  牛仔: '#d1603d',
};
function typeColor(t?: string | null): string {
  return (t && TYPE_COLORS[t]) || '#c5a059';
}

const RING_R = 45;
const RING_C = 2 * Math.PI * RING_R;

export default function WallApp() {
  const room = useMemo(() => getRoomId(), []);
  const urlState = useMemo(() => getUrlShareState(), []);
  const q = getQueue();
  const [items, setItems] = useState<QueueItem[]>(q?.items || []);
  const [idx, setIdx] = useState(q?.index || 0);
  const [playing, setPlaying] = useState(false);
  const [pos, setPos] = useState(0);
  const [dur, setDur] = useState(0);
  const [clock, setClock] = useState('');
  const [lrc, setLrc] = useState<Array<{ t: number; text: string }>>([]);
  const [syncInfo, setSyncInfo] = useState<StorageSyncInfo>({});
  const [shareState, setShareState] = useState<string>(urlState);

  const initialCover = items[q?.index || 0]?.coverUrl || null;
  const [layers, setLayers] = useState<{ bg: [string | null, string | null]; cover: [string | null, string | null]; front: 0 | 1 }>({
    bg: [initialCover, initialCover],
    cover: [initialCover, initialCover],
    front: 0,
  });

  const engineRef = useRef<BallroomAudioEngine | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const busyRef = useRef(false);
  const revRef = useRef(-1);
  const curMidRef = useRef('');
  const idxRef = useRef(idx);
  const itemsRef = useRef(items);
  idxRef.current = idx;
  itemsRef.current = items;

  const [finished, setFinished] = useState(false);
  const [qr, setQr] = useState('');
  const [reqs, setReqs] = useState<Array<{ id: string; name: string; status: string }>>([]);

  const cur = items[idx];
  const limitSec = cur && cur.playMs && cur.playMs > 0 ? cur.playMs / 1000 : 0;

  // 时钟
  useEffect(() => {
    const tick = () => setClock(new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
    tick();
    const t = window.setInterval(tick, 1000);
    return () => window.clearInterval(t);
  }, []);

  // 点歌二维码（带 ?room=&state= 载荷，无密钥冷启动也可传递当前场次）
  useEffect(() => {
    const qrUrl = buildRequestQrUrl(room, shareState);
    QRCode.toDataURL(qrUrl, { width: 240, margin: 1 }).then(setQr).catch(() => {});
  }, [room, shareState]);

  // 初始化 Web Audio 合成引擎
  useEffect(() => {
    const eng = new BallroomAudioEngine();
    eng.onPlayChange = setPlaying;
    eng.onEnded = () => {
      if (idxRef.current + 1 < itemsRef.current.length) setIdx(idxRef.current + 1);
      else setFinished(true);
    };
    engineRef.current = eng;
    return () => {
      eng.destroy();
      engineRef.current = null;
    };
  }, []);

  function fetchRequests() {
    const qUrl = urlState ? `/api/requests?state=${encodeURIComponent(urlState)}` : '/api/requests';
    api<{ data?: Array<{ id: string; name: string; status: string }>; shareState?: string; storageMode?: 'postgres' | 'ephemeral-tmp'; ephemeral?: boolean; label?: string }>(qUrl)
      .then((j) => {
        setReqs((j?.data || []).filter((x) => x.status === 'pending' || x.status === 'accepted'));
        if (j.shareState) setShareState(j.shareState);
        if (j.storageMode) setSyncInfo({ storageMode: j.storageMode, ephemeral: j.ephemeral, label: j.label });
      })
      .catch(() => {});
  }

  function fetchWallQueue() {
    const qUrl = urlState ? `/api/wall/queue?state=${encodeURIComponent(urlState)}` : '/api/wall/queue';
    api<{ data?: { items?: QueueItem[]; index?: number; rev?: number } | null; shareState?: string; storageMode?: 'postgres' | 'ephemeral-tmp'; ephemeral?: boolean; label?: string }>(qUrl)
      .then((j) => {
        if (j.shareState) setShareState(j.shareState);
        if (j.storageMode) setSyncInfo({ storageMode: j.storageMode, ephemeral: j.ephemeral, label: j.label });
        const d = j?.data;
        if (d && Array.isArray(d.items) && d.items.length) {
          if (d.rev === revRef.current) return;
          revRef.current = d.rev ?? -1;
          const next = d.items;
          const playingMid = curMidRef.current;
          setItems(next);
          const found = playingMid ? next.findIndex((x) => x.mid === playingMid) : -1;
          setIdx(found >= 0 ? found : Math.max(0, Math.min(next.length - 1, d.index ?? 0)));
          return;
        }
        // 若云端与本地均暂无队列，从内置云曲库加载默认舞会队列
        if (!itemsRef.current.length) {
          api<{ songs?: QueueItem[] }>('/api/library')
            .then((lib) => {
              const seeded = (lib.songs || []).slice(0, 10);
              if (seeded.length) {
                setItems(seeded);
                setIdx(0);
              }
            })
            .catch(() => {});
        }
      })
      .catch(() => {});
  }

  // 轮询点歌队列与大屏队列
  useEffect(() => {
    fetchRequests();
    fetchWallQueue();
    const tReq = window.setInterval(fetchRequests, 6000);
    const tQueue = window.setInterval(fetchWallQueue, 4000);
    return () => {
      window.clearInterval(tReq);
      window.clearInterval(tQueue);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room]);

  // 同浏览器 BroadcastChannel / localStorage 实时同步
  useEffect(() => {
    return subscribeSync(room, (msg) => {
      if (msg.type === 'requests-updated') fetchRequests();
      if (msg.type === 'wall-queue') {
        const localQ = getQueue();
        if (localQ?.items?.length) {
          setItems(localQ.items);
          const found = curMidRef.current ? localQ.items.findIndex((x) => x.mid === curMidRef.current) : -1;
          setIdx(found >= 0 ? found : Math.max(0, Math.min(localQ.items.length - 1, localQ.index || 0)));
        }
        fetchWallQueue();
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room]);

  useEffect(() => {
    curMidRef.current = items[idx]?.mid || '';
  }, [items, idx]);

  // 切换曲目并加载歌词 + 封面交叉溶解 + Web Audio 合成
  useEffect(() => {
    const eng = engineRef.current;
    if (!cur || !eng) return;
    setFinished(false);
    setPos(0);
    setLrc([]);
    setDur(cur.durationMs ? cur.durationMs / 1000 : 180);
    void eng.loadAndPlay(cur, playing);
    post('/api/history', { mid: cur.mid, name: cur.name, artists: cur.artists, type: cur.type, coverUrl: cur.coverUrl }).catch(() => {});

    api<{ data?: { lyric?: string } }>('/api/song/lyric?mid=' + encodeURIComponent(cur.mid) + '&json=1')
      .then((j) => setLrc(parseLrc(j?.data?.lyric || '')))
      .catch(() => {});

    const url = cur.coverUrl || null;
    setLayers((p) => {
      const back = (p.front === 0 ? 1 : 0) as 0 | 1;
      const bg: [string | null, string | null] = [p.bg[0], p.bg[1]];
      const cover: [string | null, string | null] = [p.cover[0], p.cover[1]];
      bg[back] = url;
      cover[back] = url;
      return { bg, cover, front: back };
    });
    if (stageRef.current) {
      anime({ targets: stageRef.current.querySelectorAll('.wall-info'), opacity: [0, 1], translateY: [26, 0], duration: 750, easing: 'easeOutExpo' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idx, cur?.mid]);

  // 进度 + 裁剪到点自动切歌
  useEffect(() => {
    const t = window.setInterval(() => {
      const eng = engineRef.current;
      if (!eng) return;
      const p = eng.getPosition();
      const d = eng.getDuration();
      setPos(p);
      if (d > 0) setDur(d);
      if (limitSec && p >= limitSec) goTo(idx + 1);
    }, 350);
    return () => window.clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idx, limitSec]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        e.preventDefault();
        toggle();
      } else if (e.code === 'ArrowRight') goTo(idx + 1);
      else if (e.code === 'ArrowLeft') goTo(idx - 1);
      else if (e.key === 'f' || e.key === 'F') fullscreen();
      else if (e.key === 'Escape') {
        if (!document.fullscreenElement) exitWall();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idx, items.length]);

  function goTo(target: number) {
    const t = Math.max(0, Math.min(items.length - 1, target));
    if (t === idx || busyRef.current) return;
    busyRef.current = true;
    const eng = engineRef.current;
    const commit = () => {
      setIdx(t);
      window.setTimeout(() => {
        busyRef.current = false;
      }, 300);
    };
    if (eng && eng.isPlaying()) {
      void eng.fadeOutAndStop(FADE_OUT).then(() => {
        commit();
        window.setTimeout(() => engineRef.current?.play(), 30);
      });
    } else {
      eng?.stop();
      commit();
    }
  }

  function toggle() {
    engineRef.current?.toggle();
  }

  function fullscreen() {
    if (!document.fullscreenElement) void document.documentElement.requestFullscreen?.();
    else void document.exitFullscreen?.();
  }

  function exitWall() {
    engineRef.current?.stop();
    if (document.fullscreenElement) void document.exitFullscreen?.();
    window.location.href = '/';
  }

  const effectiveDur = limitSec > 0 ? Math.min(dur || limitSec, limitSec) : dur;
  const pct = effectiveDur > 0 ? Math.min(100, (pos / effectiveDur) * 100) : 0;
  let curIdx = -1;
  for (let i = 0; i < lrc.length; i++) if (lrc[i].t <= pos + 0.15) curIdx = i;
  const winStart = Math.max(0, curIdx - 2);
  const win = lrc.slice(winStart, winStart + 6);
  const upcoming = items.slice(idx + 1, idx + 7);
  const accent = typeColor(cur?.type);
  const reqText = reqs.length ? reqs.map((r) => r.name + (r.status === 'accepted' ? '✓' : '')).join('　·　') : '';

  if (!items.length) {
    return (
      <div className="wall wall-empty">
        <div className="wall-empty-inner">
          <div className="wall-empty-title">舞曲排曲台 · 大屏</div>
          <div className="wall-empty-sub">正在加载云端舞曲队列…</div>
        </div>
      </div>
    );
  }

  if (finished) {
    return (
      <div className="wall wall-end">
        <div className="wall-end-inner">
          <div className="wall-end-brand">舞曲排曲台</div>
          <div className="wall-end-title">本场到此</div>
          <div className="wall-end-sub">谢谢大家 · 欢迎下次再来</div>
          <button className="wall-exit" onClick={exitWall}>
            ← 返回控制台
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="wall">
      {[0, 1].map((i) => (
        <div
          key={'bg' + i}
          className={'wall-bg' + (layers.front === i ? ' front' : '')}
          style={layers.bg[i] ? { backgroundImage: `url(${layers.bg[i]})` } : undefined}
        />
      ))}
      <div className="wall-veil" />
      <div className="wall-tint" style={{ background: `radial-gradient(130% 130% at 85% 0%, ${accent}40, transparent 58%)` }} />

      <header className="wall-top">
        <span className="wall-brand">舞曲排曲台 · {room}</span>
        <div className="wall-top-right">
          {syncInfo.label ? (
            <span className={'sync-pill' + (syncInfo.ephemeral ? ' ephemeral' : ' postgres')} title="当前同步后端状态">
              {syncInfo.ephemeral ? '临时同步 · /tmp+本地通道' : 'Postgres 持久化'}
            </span>
          ) : null}
          <button className="wall-exit" onClick={toggle} title="播放或暂停 Web Audio 伴奏">
            {playing ? '⏸ 暂停' : '▶ 播放伴奏'}
          </button>
          <button className="wall-exit" onClick={exitWall} title="返回控制台">
            ← 返回控制台
          </button>
          <span className="wall-clock">{clock}</span>
        </div>
      </header>

      <div className="wall-ticker">
        <span className="ticker-label">点歌{reqs.length ? ' ' + reqs.length : ''}</span>
        <div className="ticker-track">
          <span className={'ticker-inner' + (reqs.length ? ' scroll' : '')}>{reqs.length ? reqText + '　　·　　' + reqText : '暂无点歌 · 扫码或打开 /request 点歌 →'}</span>
        </div>
      </div>

      <main className="wall-main" ref={stageRef}>
        <div className="wall-cover">
          {[0, 1].map((i) => (layers.cover[i] ? <img key={'c' + i} className={layers.front === i ? 'front' : ''} src={layers.cover[i] as string} alt="" /> : null))}
          {!layers.cover[layers.front] ? <div className="wall-cover-ph front" /> : null}
          <svg className="wall-ring" viewBox="0 0 100 100" aria-hidden>
            <circle className="ring-track" cx="50" cy="50" r={RING_R} />
            <circle
              className="ring-fill"
              cx="50"
              cy="50"
              r={RING_R}
              style={{ stroke: accent, strokeDasharray: RING_C, strokeDashoffset: RING_C * (1 - pct / 100) }}
            />
          </svg>
        </div>

        <section className="wall-info">
          {cur?.type ? (
            <span className="wall-type" style={{ background: accent }}>
              {cur.type}
            </span>
          ) : null}
          <h1 className="wall-title">{cur?.name}</h1>
          <div className="wall-artist">{(cur?.artists || []).join(' / ')}</div>
          {cur?.bpm || cur?.mood ? (
            <div className="wall-meta">
              {cur?.bpm ? <span>{cur.bpm} BPM</span> : null}
              {cur?.mood ? <span>{cur.mood}</span> : null}
              <span>{cur?.source === 'browser-file' ? '本地导入音频' : 'Web Audio 云端合成'}</span>
            </div>
          ) : null}

          <div className="wall-progress">
            <div className="wall-bar" style={{ width: `${pct}%` }} />
          </div>
          <div className="wall-times">
            <span>{mmss(pos)}</span>
            <span className={'wall-remain' + (effectiveDur > 0 && effectiveDur - pos <= 15 ? ' soon' : '')}>
              {effectiveDur > 0 ? '还剩 ' + mmss(Math.max(0, effectiveDur - pos)) : '--:--'}
            </span>
            <span>{effectiveDur > 0 ? mmss(effectiveDur) : '--:--'}</span>
          </div>

          <div className="wall-lyric">
            {win.length ? (
              win.map((l, i) => {
                const gi = winStart + i;
                const cls = gi === curIdx ? 'cur' : gi === curIdx + 1 ? 'near' : 'far';
                return (
                  <div key={gi} className={'ly ' + cls}>
                    {l.text || ' '}
                  </div>
                );
              })
            ) : (
              <div className="ly far">♪ 纯音乐 / 暂无歌词</div>
            )}
          </div>
        </section>

        <aside className="wall-next">
          <div className="wall-next-title">接下来</div>
          <ol>
            {upcoming.map((s, i) => (
              <li key={s.mid + i}>
                <span className="n-idx">{idx + i + 2}</span>
                <span className="n-main">
                  <span className="n-name">{s.name}</span>
                  <span className="n-sub">
                    {s.type ? <em style={{ color: typeColor(s.type) }}>{s.type}</em> : null}
                    {(s.artists || []).join(' / ')}
                  </span>
                </span>
              </li>
            ))}
            {!upcoming.length ? <li className="n-empty">已是最后一首</li> : null}
          </ol>
          <div className="wall-qr">
            {qr ? <img src={qr} alt="点歌" /> : null}
            <span>扫码点歌</span>
          </div>
        </aside>
      </main>

      <div className="wall-controls">
        <button onClick={() => goTo(idx - 1)} title="上一首">
          ⏮
        </button>
        <button className="big" onClick={toggle} title="播放/暂停">
          {playing ? '⏸' : '▶'}
        </button>
        <button onClick={() => goTo(idx + 1)} title="下一首">
          ⏭
        </button>
        <button onClick={fullscreen} title="全屏">
          ⛶
        </button>
      </div>

      <div className="wall-hint">空格 播放/暂停 · ← → 切歌（自动淡出切换）· F 全屏 · Esc/返回 退出</div>
      <div className="wall-band" style={{ background: accent }} />
    </div>
  );
}
