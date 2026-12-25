import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from 'react';
import {
  Button,
  Input,
  InputNumber,
  List,
  Modal,
  Radio,
  RadioGroup,
  Select,
  Slider,
  Tabs,
  Toast,
  Typography,
} from '@douyinfe/semi-ui';
import html2canvas from 'html2canvas';
import QRCode from 'qrcode';
import {
  adminFetch,
  api,
  post,
  getTheme,
  setTheme,
  setQueue as storeQueue,
  type ThemeMode,
  type LibrarySong,
  type Song,
  type StorageSyncInfo,
} from './api';
import { analyzeAudioFile } from './synth';
import { broadcastSync, buildRequestQrUrl, getRoomId, saveLocalAudioBlob, setRoomId, subscribeSync } from './sync';

const { Text } = Typography;
const { TabPane } = Tabs;

type SetSong = LibrarySong & { playMs?: number | null };
type GenIssue = { level: 'warn' | 'info'; code: string; message: string; index?: number };
const DEFAULT_ORDER = ['集体舞', '慢四', '吉特巴', '慢三', '平四', '并四', '伦巴', '快三'];

function fmt(ms: number): string {
  return `${Math.round((ms || 0) / 60000)} 分`;
}
function mmss(ms: number): string {
  const s = Math.round((ms || 0) / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
function eff(ms: number, playMs?: number | null): number {
  return playMs && playMs > 0 ? playMs : ms || 0;
}
function totalOf(arr: SetSong[]): number {
  return arr.reduce((a, s) => a + eff(s.durationMs, s.playMs), 0);
}
function albumName(s: LibrarySong | Song): string {
  const a = (s as LibrarySong).album;
  if (!a) return '';
  return typeof a === 'string' ? a : (a as { name?: string }).name || '';
}

const IPlay = () => (
  <svg viewBox="0 0 24 24">
    <path d="M8 5v14l11-7z" />
  </svg>
);
const IEdit = () => (
  <svg viewBox="0 0 24 24">
    <path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z" />
  </svg>
);
const ITrash = () => (
  <svg viewBox="0 0 24 24">
    <path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z" />
  </svg>
);
const INote = () => (
  <svg viewBox="0 0 24 24">
    <path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z" />
  </svg>
);
const IPlus = () => (
  <svg viewBox="0 0 24 24">
    <path d="M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6z" />
  </svg>
);

const SOURCE_LABELS: Record<string, string> = {
  'hbdc-cloud': 'HBDC 云曲库',
  'browser-file': '本地音频',
  qqmusic: 'QQ音乐',
  netease: '网易云',
  local: '本地',
  http: '直链',
};

function IconBtn({ title, danger, onClick, children }: { title: string; danger?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button className={`iconbtn${danger ? ' danger' : ''}`} title={title} onClick={onClick}>
      {children}
    </button>
  );
}

function StatBars({ title, items }: { title: string; items: Array<{ label: string; value: number; sub?: string }> }) {
  const max = Math.max(1, ...items.map((i) => i.value));
  return (
    <div className="status-card">
      <div className="sc-title">{title}</div>
      <div className="stat-bars">
        {items.length ? (
          items.map((it) => (
            <div className="stat-row" key={it.label}>
              <span className="stat-label" title={it.label}>
                {it.label}
              </span>
              <span className="stat-track">
                <span className="stat-fill" style={{ width: Math.round((it.value / max) * 100) + '%' }} />
              </span>
              <span className="stat-val">
                {it.value}
                {it.sub ? ' · ' + it.sub : ''}
              </span>
            </div>
          ))
        ) : (
          <div className="hint">暂无数据</div>
        )}
      </div>
    </div>
  );
}

export default function App() {
  const [room, setRoomState] = useState<string>(() => getRoomId());
  const [roomInput, setRoomInput] = useState<string>(() => getRoomId());
  const [syncInfo, setSyncInfo] = useState<StorageSyncInfo>({});
  const [activeTab, setActiveTab] = useState('lib');
  const [types, setTypes] = useState<Array<{ type: string; count: number; cached: number }>>([]);
  const [activeType, setActiveType] = useState('');
  const [songs, setSongs] = useState<LibrarySong[]>([]);
  const [loadingLib, setLoadingLib] = useState(false);

  const [kw, setKw] = useState('');
  const [results, setResults] = useState<Song[]>([]);
  const [loadingSearch, setLoadingSearch] = useState(false);

  const [sourceFilter, setSourceFilter] = useState('all');
  const [libPage, setLibPage] = useState(0);
  const [libSort, setLibSort] = useState('default');
  const [selectedMids, setSelectedMids] = useState<Set<string>>(new Set());
  const [batchType, setBatchType] = useState('');

  const [durationMin, setDurationMin] = useState(60);
  const [weights, setWeights] = useState<Record<string, number>>({});
  const [orderText, setOrderText] = useState(DEFAULT_ORDER.join(' '));
  const [mode, setMode] = useState<'weighted' | 'sequential'>('weighted');
  const [autoTrim, setAutoTrim] = useState(true);
  const [alloc, setAlloc] = useState<Array<{ type: string; count: number; ms: number }>>([]);
  const [setlistName, setSetlistName] = useState('HBDC 周末舞会排曲');
  const [gen, setGen] = useState<SetSong[]>([]);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [savedLists, setSavedLists] = useState<Array<{ id: string; name: string; count: number; totalMs: number }>>([]);
  const [generating, setGenerating] = useState(false);
  const [genIssues, setGenIssues] = useState<GenIssue[]>([]);
  const [libStats, setLibStats] = useState<any>(null);
  const [status, setStatus] = useState<any>(null);
  const [history, setHistory] = useState<Array<{ mid: string; name: string; artists: string[]; type: string; coverUrl?: string | null; at: number }>>([]);
  const [dups, setDups] = useState<Array<Array<{ mid: string; name: string; artists: string[]; type: string; source: string; file: boolean; durationMs: number }>> | null>(null);
  const [dupOpen, setDupOpen] = useState(false);

  const [reqs, setReqs] = useState<Array<{ id: string; name: string; artists: string[]; mid?: string | null; type?: string | null; requester?: string | null; note?: string | null; status: string }>>([]);
  const [reqStats, setReqStats] = useState<{ active: number; totalLimit: number; perRequesterLimit: number } | null>(null);
  const [reqPopular, setReqPopular] = useState<Array<{ name: string; artists: string[]; count: number; type?: string | null }>>([]);
  const [reqQr, setReqQr] = useState('');
  const [shareState, setShareState] = useState('');

  const [theme, setThemeState] = useState<ThemeMode>(getTheme());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [restoreMode, setRestoreMode] = useState<'merge' | 'replace'>('merge');
  const restoreInputRef = useRef<HTMLInputElement | null>(null);
  const localAudioInputRef = useRef<HTMLInputElement | null>(null);
  const [importingAudio, setImportingAudio] = useState(false);

  const [editOpen, setEditOpen] = useState(false);
  const [editForm, setEditForm] = useState<{ mid: string; name: string; artists: string; type: string; bpm: number | null; meter: string | null; energy: number | null; mood: string | null; suitable: boolean | null; rights: 'external' | 'club'; edited: boolean }>({
    mid: '',
    name: '',
    artists: '',
    type: '',
    bpm: null,
    meter: null,
    energy: null,
    mood: null,
    suitable: null,
    rights: 'club',
    edited: false,
  });

  const [event, setEvent] = useState<{ name: string; time: string; location: string; host: string; note: string }>({
    name: 'HBDC 交谊舞会',
    time: '',
    location: '',
    host: 'HBDC 舞曲排曲台',
    note: '快慢相间 · 文明礼让舞池',
  });
  const posterRef = useRef<HTMLDivElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  function loadTypes() {
    return api<{ data: Array<{ type: string; count: number; cached: number }>; storageMode?: 'postgres' | 'ephemeral-tmp'; ephemeral?: boolean; label?: string }>('/api/library/types')
      .then((r) => {
        setTypes(r.data || []);
        if (r.storageMode) setSyncInfo({ storageMode: r.storageMode, ephemeral: r.ephemeral, label: r.label });
        return r.data || [];
      })
      .catch((e) => {
        Toast.error('读取曲库失败：' + e.message);
        return [];
      });
  }

  function loadSongs(type: string) {
    setLoadingLib(true);
    const url = type === '__liked__' ? '/api/library/list?liked=1' : '/api/library/list?type=' + encodeURIComponent(type);
    return api<{ songs: LibrarySong[] }>(url)
      .then((r) => setSongs(r.songs || []))
      .catch((e) => Toast.error(e.message))
      .finally(() => setLoadingLib(false));
  }

  function loadSetlists() {
    api<{ data: typeof savedLists }>('/api/setlists').then((r) => setSavedLists(r.data || [])).catch(() => {});
  }

  function loadStatus() {
    api('/api/status')
      .then((r) => {
        setStatus(r as unknown);
        if (r.storageMode) setSyncInfo({ storageMode: r.storageMode, ephemeral: r.ephemeral, label: r.label });
      })
      .catch(() => {});
  }

  function loadStats() {
    api<{ data: any }>('/api/library/stats').then((r) => setLibStats(r.data)).catch(() => {});
  }

  function loadHistory() {
    api<{ data: typeof history }>('/api/history?limit=200').then((r) => setHistory(r.data || [])).catch(() => {});
  }

  function clearHistory() {
    adminFetch('/api/history', 'DELETE')
      .then(() => {
        setHistory([]);
        Toast.success('已清空播放历史');
      })
      .catch((e) => Toast.error('清空失败：' + e.message));
  }

  function loadRequests() {
    api<{ data: typeof reqs; stats: typeof reqStats; popular: typeof reqPopular; shareState?: string }>('/api/requests')
      .then((r) => {
        setReqs(r.data || []);
        setReqStats(r.stats);
        setReqPopular(r.popular || []);
        const st = r.shareState || shareState;
        if (r.shareState) setShareState(r.shareState);
        const qrTarget = buildRequestQrUrl(room, st);
        QRCode.toDataURL(qrTarget, { width: 200, margin: 1 }).then(setReqQr).catch(() => {});
      })
      .catch(() => {});
  }

  function setReqStatus(id: string, nextStatus: string) {
    adminFetch('/api/requests/' + encodeURIComponent(id), 'POST', { status: nextStatus })
      .then(() => {
        broadcastSync({ type: 'requests-updated', room });
        loadRequests();
      })
      .catch((e) => Toast.error('操作失败：' + e.message));
  }

  function delReq(id: string) {
    adminFetch('/api/requests/' + encodeURIComponent(id), 'DELETE')
      .then(() => {
        broadcastSync({ type: 'requests-updated', room });
        loadRequests();
      })
      .catch((e) => Toast.error('操作失败：' + e.message));
  }

  async function requestToSetlist(r: { mid?: string | null; name: string; artists?: string[]; type?: string | null }, silent = false): Promise<boolean> {
    if (r.mid) {
      try {
        const res = await api<{ data: LibrarySong }>('/api/library/song?mid=' + encodeURIComponent(r.mid));
        setGen((g) => [...g, { ...res.data, playMs: null }]);
        if (!silent) Toast.success(`已把《${res.data.name}》加入排曲`);
        return true;
      } catch {
        /* fallback to custom song entry */
      }
    }
    const custom: SetSong = {
      mid: r.mid || 'req-' + Date.now(),
      name: r.name,
      artists: r.artists || ['点歌'],
      album: '现场点歌',
      durationMs: 210000,
      coverUrl: null,
      type: r.type || '平四',
      bpm: 132,
      mood: '中',
      playMs: null,
    };
    setGen((g) => [...g, custom]);
    if (!silent) Toast.success(`已把点歌《${r.name}》加入排曲`);
    return true;
  }

  async function addAcceptedToSetlist() {
    const acc = reqs.filter((r) => r.status === 'accepted');
    if (!acc.length) return Toast.warning('没有「已采纳」的点歌');
    let n = 0;
    for (const r of acc) if (await requestToSetlist(r, true)) n++;
    Toast.success(`已把 ${n} 首已采纳点歌加入排曲`);
    setActiveTab('setlist');
  }

  function resetReqs() {
    Modal.confirm({
      title: '清空点歌',
      content: '确定清空本场点歌队列吗？（用于开始新一场舞会）',
      okText: '清空',
      cancelText: '取消',
      onOk: () =>
        adminFetch<{ cleared: number }>('/api/requests/reset', 'POST')
          .then((r) => {
            Toast.success(`已清空 ${r.cleared} 条`);
            broadcastSync({ type: 'requests-updated', room });
            loadRequests();
          })
          .catch((e) => Toast.error('失败：' + e.message)),
    });
  }

  function findDuplicates() {
    api<{ count: number; groups: Array<Array<{ mid: string; name: string; artists: string[]; type: string; source: string; file: boolean; durationMs: number }>> }>('/api/library/duplicates')
      .then((r) => {
        setDups(r.groups || []);
        setDupOpen(true);
        Toast.info(r.count ? `发现 ${r.count} 组重复曲目` : '没有发现重复');
      })
      .catch((e) => Toast.error('查重失败：' + e.message));
  }

  function keepOne(group: Array<{ mid: string }>, keepMid: string) {
    const del = group.filter((x) => x.mid !== keepMid);
    Promise.all(del.map((x) => adminFetch('/api/library/song?mid=' + encodeURIComponent(x.mid), 'DELETE')))
      .then(() => {
        Toast.success(`已保留 1 条，移除 ${del.length} 条重复`);
        findDuplicates();
        loadTypes();
        if (activeType) loadSongs(activeType);
      })
      .catch((e) => Toast.error('操作失败：' + e.message));
  }

  function exportLibrary() {
    fetch(`/api/backup/library?room=${encodeURIComponent(room)}`)
      .then((r) => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.blob();
      })
      .then((blob) => {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'dance-library-' + new Date().toISOString().slice(0, 10) + '.json';
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(a.href);
        Toast.success('已导出曲库备份');
      })
      .catch((e) => Toast.error('导出失败：' + e.message));
  }

  function onRestoreFile(e: ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => {
      let collections: unknown;
      try {
        const json = JSON.parse(String(reader.result)) as { collections?: unknown };
        collections = json.collections ?? json;
      } catch {
        Toast.error('不是有效的备份 JSON 文件');
        return;
      }
      adminFetch<{ mode: string; replaced?: number; added?: number; skipped?: number }>('/api/restore/library', 'POST', { collections, mode: restoreMode })
        .then((r) => {
          Toast.success(restoreMode === 'replace' ? `已恢复：${r.replaced} 首` : `已合并：新增 ${r.added}，跳过 ${r.skipped}`);
          loadTypes();
          if (activeType) loadSongs(activeType);
        })
        .catch((err) => Toast.error('恢复失败：' + err.message));
    };
    reader.readAsText(f);
  }

  async function onLocalAudioImport(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (!files.length) return;
    setImportingAudio(true);
    let added = 0;
    let lastType = activeType;
    try {
      for (const file of files) {
        const info = await analyzeAudioFile(file);
        const mid = `browser-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        await saveLocalAudioBlob(mid, file);
        await post('/api/library/song', {
          mid,
          name: info.name,
          artists: info.artists,
          type: info.type,
          durationMs: info.durationMs,
          bpm: info.bpm,
          meter: info.meter,
          energy: info.energy,
          mood: info.mood,
          stability: info.stability,
          source: 'browser-file',
        });
        added++;
        lastType = info.type;
      }
      Toast.success(`已导入 ${added} 首本地音频（浏览器端 BPM 与舞种识别完成）`);
      await loadTypes();
      if (lastType) setActiveType(lastType);
      loadSongs(lastType || activeType);
    } catch (err) {
      Toast.error('音频导入失败：' + (err as Error).message);
    } finally {
      setImportingAudio(false);
    }
  }

  function applyRoomChange() {
    const clean = setRoomId(roomInput);
    setRoomState(clean);
    setRoomInput(clean);
    Toast.success(`已切换房间：${clean}`);
    loadTypes().then((t) => {
      if (activeType) loadSongs(activeType);
      else if (t[0]) setActiveType(t[0].type);
    });
    loadSetlists();
    loadRequests();
  }

  useEffect(() => {
    loadTypes().then((t) => {
      const first = t.find((x) => x.type !== '__liked__' && x.count > 0) || t[0];
      if (first) setActiveType(first.type);
      setWeights((w) => {
        const n = { ...w };
        for (const x of t) {
          if (x.type !== '__liked__' && n[x.type] === undefined) n[x.type] = 1;
        }
        return n;
      });
    });
    loadSetlists();
    loadRequests();
    // 默认先载入一份推荐排曲预览
    post<{ songs: SetSong[]; allocation?: Array<{ type: string; count: number; ms: number }>; issues?: GenIssue[] }>('/api/setlist/generate', {
      durationMin: 45,
      weights: { 集体舞: 1, 慢四: 1, 平四: 1, 慢三: 1, 伦巴: 1, 并四: 1, 吉特巴: 1, 快三: 1 },
      mode: 'weighted',
      fill: true,
      order: DEFAULT_ORDER,
      autoTrim: true,
    })
      .then((r) => {
        if (r.songs?.length) {
          setGen(r.songs);
          setAlloc(r.allocation || []);
          setGenIssues(r.issues || []);
        }
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    return subscribeSync(room, (msg) => {
      if (msg.type === 'requests-updated') loadRequests();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room]);

  useEffect(() => {
    if (activeType) loadSongs(activeType);
  }, [activeType]);
  useEffect(() => {
    setLibPage(0);
  }, [activeType, sourceFilter, libSort]);
  useEffect(() => {
    setSelectedMids(new Set());
  }, [activeType]);
  useEffect(() => {
    if (activeTab === 'status') {
      loadStatus();
      loadHistory();
    }
    if (activeTab === 'stats') loadStats();
    if (activeTab === 'requests') loadRequests();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab]);

  type Playable = {
    mid: string;
    name: string;
    artists: string[];
    coverUrl?: string | null;
    playMs?: number | null;
    type?: string;
    durationMs?: number;
    loudness?: number | null;
    bpm?: number | null;
    meter?: string | null;
    mood?: string | null;
    stability?: number | null;
    source?: string | null;
    synth?: LibrarySong['synth'];
  };
  function toQueueItems(songs2: Playable[]) {
    return songs2.map((s) => ({
      mid: s.mid,
      name: s.name,
      artists: s.artists,
      coverUrl: s.coverUrl,
      playMs: s.playMs ?? null,
      type: s.type,
      durationMs: s.durationMs,
      loudness: s.loudness ?? null,
      bpm: s.bpm ?? null,
      meter: s.meter ?? null,
      mood: s.mood ?? null,
      stability: s.stability ?? null,
      source: s.source ?? null,
      synth: s.synth ?? null,
    }));
  }
  function openPlayer(songs2: Playable[], index = 0, route = '/play') {
    storeQueue(toQueueItems(songs2), index);
    window.open(`${route}?room=${encodeURIComponent(room)}`, '_blank');
  }
  function pushWallQueue(items: ReturnType<typeof toQueueItems>, index = 0) {
    return adminFetch<{ count: number; shareState?: string }>('/api/wall/queue', 'POST', { items, index }).then((r) => {
      if (r.shareState) setShareState(r.shareState);
      broadcastSync({ type: 'wall-queue', room });
      return r;
    });
  }
  function openWall(songs2: Playable[]) {
    const items = toQueueItems(songs2);
    storeQueue(items, 0);
    pushWallQueue(items, 0)
      .then((r) => {
        const st = r.shareState ? `&state=${encodeURIComponent(r.shareState)}` : '';
        window.open(`/wall?room=${encodeURIComponent(room)}${st}`, '_blank');
      })
      .catch(() => {
        window.open(`/wall?room=${encodeURIComponent(room)}`, '_blank');
      });
  }
  function pushToWall() {
    if (!gen.length) return Toast.warning('排曲为空');
    pushWallQueue(toQueueItems(gen), 0)
      .then((r) => Toast.success(`已推送到大屏（${r.count} 首 · 房间 ${room}）`))
      .catch((e) => Toast.error('推送失败：' + e.message));
  }
  function play(s: LibrarySong | Song, list: Array<LibrarySong | Song>) {
    const lib = list.map((x) => ({ ...x, artists: x.artists || [] })) as Playable[];
    const idx = lib.findIndex((x) => x.mid === s.mid);
    openPlayer(lib, idx < 0 ? 0 : idx);
  }

  function openEdit(s: LibrarySong) {
    setEditForm({
      mid: s.mid,
      name: s.name,
      artists: (s.artists || []).join(' / '),
      type: s.type,
      bpm: s.bpm ?? null,
      meter: s.meter ?? null,
      energy: s.energy ?? null,
      mood: s.mood ?? null,
      suitable: s.suitable ?? null,
      rights: s.provenance?.rights ?? 'club',
      edited: s.provenance?.edited ?? false,
    });
    setEditOpen(true);
  }
  function saveEdit() {
    adminFetch('/api/library/song', 'PUT', {
      mid: editForm.mid,
      name: editForm.name,
      artists: editForm.artists.split(/[/、,，]/).map((x) => x.trim()).filter(Boolean),
      type: editForm.type,
      bpm: editForm.bpm,
      suitable: editForm.suitable,
      rights: editForm.rights,
      edited: editForm.edited,
      ...(editForm.suitable === true ? { warning: null } : {}),
    })
      .then(() => {
        Toast.success('已保存');
        setEditOpen(false);
        loadTypes();
        if (activeType) loadSongs(activeType);
      })
      .catch((e) => Toast.error('保存失败：' + e.message));
  }
  function removeSong(s: LibrarySong) {
    Modal.confirm({
      title: '从曲库移除',
      content: `确定把《${s.name}》从当前房间曲库移除吗？`,
      okText: '移除',
      cancelText: '取消',
      onOk: () => {
        adminFetch('/api/library/song?mid=' + encodeURIComponent(s.mid), 'DELETE')
          .then(() => {
            Toast.success('已移除');
            loadTypes();
            if (activeType) loadSongs(activeType);
          })
          .catch((e) => Toast.error('移除失败：' + e.message));
      },
    });
  }
  function toggleSelect(mid: string) {
    setSelectedMids((cur) => {
      const next = new Set(cur);
      if (next.has(mid)) next.delete(mid);
      else next.add(mid);
      return next;
    });
  }
  function batchChangeType() {
    const mids = [...selectedMids];
    if (!mids.length) return;
    if (!batchType) return Toast.warning('先选目标舞种');
    Promise.all(mids.map((mid) => adminFetch('/api/library/song', 'PUT', { mid, type: batchType })))
      .then(() => {
        Toast.success(`已把 ${mids.length} 首改为「${batchType}」`);
        setSelectedMids(new Set());
        setBatchType('');
        loadTypes();
        if (activeType) loadSongs(activeType);
      })
      .catch((e) => Toast.error('批量改舞种失败：' + e.message));
  }
  function batchRemove() {
    const mids = [...selectedMids];
    if (!mids.length) return;
    Modal.confirm({
      title: `移除选中的 ${mids.length} 首？`,
      content: '仅从当前房间曲库列表移除。',
      okText: '移除',
      cancelText: '取消',
      onOk: () =>
        Promise.all(mids.map((mid) => adminFetch('/api/library/song?mid=' + encodeURIComponent(mid), 'DELETE')))
          .then(() => {
            Toast.success(`已移除 ${mids.length} 首`);
            setSelectedMids(new Set());
            loadTypes();
            if (activeType) loadSongs(activeType);
          })
          .catch((e) => Toast.error('批量移除失败：' + e.message)),
    });
  }

  function toggleTheme() {
    const t: ThemeMode = theme === 'dark' ? 'light' : 'dark';
    setTheme(t);
    setThemeState(t);
  }

  function doSearch() {
    setLoadingSearch(true);
    api<{ items: Array<Record<string, unknown>> }>('/api/search?keywords=' + encodeURIComponent(kw) + '&limit=40')
      .then((r) => {
        setResults((r.items || []) as unknown as Song[]);
      })
      .catch((e) => Toast.error(e.message))
      .finally(() => setLoadingSearch(false));
  }

  function addSearchToSetlist(s: Song) {
    api<{ data: LibrarySong }>('/api/library/song?mid=' + encodeURIComponent(s.mid))
      .then((res) => {
        setGen((g) => [...g, { ...res.data, playMs: null }]);
        Toast.success(`已将《${res.data.name}》加入当前排曲`);
      })
      .catch(() => Toast.error('未找到歌曲详情'));
  }

  function doGenerate() {
    if (!Object.keys(weights).length) {
      Toast.warning('请先设置各舞种权重');
      return;
    }
    setGenerating(true);
    post<{ songs: SetSong[]; totalMs: number; allocation?: Array<{ type: string; count: number; ms: number }>; issues?: GenIssue[] }>('/api/setlist/generate', {
      durationMin,
      weights,
      mode,
      fill: true,
      order: orderArr,
      autoTrim,
    })
      .then((r) => {
        const list = (r.songs || []).map((s) => ({ ...s, playMs: s.playMs ?? null }));
        setGen(list);
        setGenIssues(r.issues || []);
        setAlloc(r.allocation || []);
        Toast.success(`生成 ${list.length} 首，共 ${fmt(totalOf(list))}`);
      })
      .catch((e) => Toast.error('生成失败：' + e.message))
      .finally(() => setGenerating(false));
  }

  function checkRules() {
    if (!gen.length) return Toast.warning('还没有排曲内容');
    post<{ issues: GenIssue[] }>('/api/setlist/check', { songs: gen, targetMin: durationMin })
      .then((r) => {
        setGenIssues(r.issues || []);
        Toast.info(r.issues && r.issues.length ? `规则检查：${r.issues.length} 条提示` : '规则检查通过 ✓');
      })
      .catch((e) => Toast.error('检查失败：' + e.message));
  }

  function moveGen(from: number, to: number) {
    setGen((g) => {
      const a = g.slice();
      const [x] = a.splice(from, 1);
      a.splice(to, 0, x);
      return a;
    });
  }
  function shuffleGen() {
    setGen((g) => {
      const a = g.slice();
      for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
      }
      return a;
    });
  }
  function groupGen() {
    setGen((g) => g.slice().sort((a, b) => orderArr.indexOf(a.type) - orderArr.indexOf(b.type) || a.name.localeCompare(b.name)));
  }
  function trimGen(mid: string, ms: number) {
    setGen((g) => g.map((s) => (s.mid === mid ? { ...s, playMs: ms } : s)));
  }
  function removeGen(mid: string) {
    setGen((g) => g.filter((s) => s.mid !== mid));
  }
  function saveGen() {
    if (!gen.length) return Toast.warning('还没有排曲内容');
    post('/api/setlist', {
      name: setlistName || '未命名排曲',
      targetMin: durationMin,
      event,
      songs: gen.map((s) => ({ mid: s.mid, name: s.name, artists: s.artists, type: s.type, durationMs: s.durationMs, playMs: s.playMs ?? null })),
    })
      .then(() => {
        Toast.success('排曲已保存');
        loadSetlists();
      })
      .catch((e) => Toast.error('保存失败：' + e.message));
  }

  function exportImage() {
    const el = posterRef.current;
    if (!el || !gen.length) return Toast.warning('没有可导出的内容');
    Toast.info('正在生成长图…');
    html2canvas(el, { scale: 2, backgroundColor: '#FDFCF8', useCORS: true })
      .then((canvas) => {
        const a = document.createElement('a');
        a.href = canvas.toDataURL('image/png');
        a.download = (event.name || setlistName || '舞会歌单') + '.png';
        a.click();
        Toast.success('长图已导出');
      })
      .catch((e) => Toast.error('导出失败：' + e.message));
  }

  function exportFile() {
    const file = {
      format: 'hdbc-setlist',
      version: 1,
      name: setlistName || '未命名排曲',
      event,
      targetMin: durationMin,
      totalMs: totalOf(gen),
      exportedAt: new Date().toISOString(),
      songs: gen.map((s) => ({ mid: s.mid, name: s.name, artists: s.artists, type: s.type, durationMs: s.durationMs, playMs: s.playMs ?? null })),
    };
    const blob = new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = (event.name || setlistName || 'setlist') + '.hdbc-setlist.json';
    a.click();
    URL.revokeObjectURL(a.href);
    Toast.success('排曲文件已导出');
  }

  function importFile(f: File) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const j = JSON.parse(String(reader.result)) as { name?: string; event?: Record<string, string>; songs?: Array<Record<string, unknown>> };
        const list: SetSong[] = (j.songs || []).map((s) => ({
          mid: String(s.mid ?? ''),
          name: String(s.name ?? ''),
          artists: Array.isArray(s.artists) ? (s.artists as unknown[]).map(String) : [],
          type: String(s.type ?? ''),
          album: null,
          coverUrl: null,
          durationMs: Number(s.durationMs) || 180000,
          file: null,
          playMs: Number(s.playMs) > 0 ? Number(s.playMs) : null,
        }));
        setGen(list);
        setSetlistName(String(j.name || '导入排曲'));
        const ev = j.event || {};
        setEvent({
          name: String(ev.name ?? ''),
          time: String(ev.time ?? ''),
          location: String(ev.location ?? ''),
          host: String(ev.host ?? ''),
          note: String(ev.note ?? ''),
        });
        Toast.success(`已导入 ${list.length} 首`);
      } catch (e) {
        Toast.error('文件格式不正确：' + (e as Error).message);
      }
    };
    reader.readAsText(f);
  }

  function loadSavedIntoEditor(id: string) {
    api<{ data: { songs: SetSong[]; name: string; event?: Record<string, string> } }>('/api/setlist/' + id).then((r) => {
      setGen(r.data.songs.map((x) => ({ ...x, playMs: x.playMs ?? null })));
      setSetlistName(r.data.name || '');
      const ev = r.data.event || {};
      setEvent({
        name: String(ev.name ?? ''),
        time: String(ev.time ?? ''),
        location: String(ev.location ?? ''),
        host: String(ev.host ?? ''),
        note: String(ev.note ?? ''),
      });
    });
  }

  const typeOptions = useMemo(() => types.filter((t) => t.type !== '__liked__').map((t) => ({ label: `${t.type}（${t.count}）`, value: t.type })), [types]);
  const libFilterOptions = useMemo(() => {
    const liked = types.find((t) => t.type === '__liked__');
    const head = liked ? [{ label: `我喜欢（${liked.count}）`, value: '__liked__' }] : [];
    return [...head, ...typeOptions];
  }, [types, typeOptions]);
  const libSongs = useMemo(() => {
    const base = sourceFilter === 'all' ? songs : songs.filter((s) => (s.source || 'hbdc-cloud') === sourceFilter);
    if (libSort === 'default') return base;
    const arr = [...base];
    if (libSort === 'bpm-asc') arr.sort((a, b) => (a.bpm ?? 9999) - (b.bpm ?? 9999));
    else if (libSort === 'bpm-desc') arr.sort((a, b) => (b.bpm ?? -1) - (a.bpm ?? -1));
    else if (libSort === 'plays') arr.sort((a, b) => (b.playCount ?? 0) - (a.playCount ?? 0));
    else if (libSort === 'name') arr.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
    return arr;
  }, [songs, sourceFilter, libSort]);

  const LIB_PAGE = 50;
  const libPageCount = Math.max(1, Math.ceil(libSongs.length / LIB_PAGE));
  const libPageSongs = useMemo(() => libSongs.slice(libPage * LIB_PAGE, libPage * LIB_PAGE + LIB_PAGE), [libSongs, libPage]);
  const orderArr = useMemo(() => orderText.split(/[\s,，、→>/-]+/).filter(Boolean), [orderText]);

  function SongRow({ s, list, onAdd, selected, onToggleSelect }: { s: LibrarySong | Song; list: Array<LibrarySong | Song>; onAdd?: () => void; selected?: boolean; onToggleSelect?: () => void }) {
    const isLib = 'type' in s && !('alsoIn' in s);
    const lib = s as LibrarySong;
    return (
      <div className={'song' + (onToggleSelect ? ' selectable' : '')}>
        {onToggleSelect ? <input type="checkbox" className="song-pick" checked={!!selected} onChange={onToggleSelect} aria-label="选择" /> : null}
        {s.coverUrl ? (
          <img className="song-cover" src={s.coverUrl} alt="" onError={(e) => ((e.target as HTMLImageElement).style.visibility = 'hidden')} />
        ) : (
          <div className="song-cover" />
        )}
        <div className="song-main">
          <div className="song-name">{s.name}</div>
          <div className="song-sub">
            {(s.artists || []).join(' / ')}
            {albumName(s) ? ' · ' + albumName(s) : ''}
          </div>
        </div>
        <div className="song-meta">
          {s.type ? <span className="chip chip-gold">{s.type}</span> : null}
          {lib.source ? (
            <span className="chip chip-src" title={'来源：' + (SOURCE_LABELS[lib.source] || lib.source)}>
              {SOURCE_LABELS[lib.source] || lib.source}
            </span>
          ) : null}
          {lib.mood ? <span className={'chip ' + (lib.mood === '欢快' ? 'chip-lively' : lib.mood === '舒缓' ? 'chip-mellow' : 'chip-mid')}>{lib.mood}</span> : null}
          {lib.stability != null ? <span className="chip chip-green">稳度 {Math.round(lib.stability * 100)}%</span> : null}
          {lib.suitable === false ? <span className="chip chip-warn">不适合舞曲</span> : null}
          {lib.playCount ? <span className="chip chip-mid">已播 {lib.playCount}</span> : null}
          {lib.bpm ? <span className="bpm">{lib.bpm} BPM</span> : null}
          {s.durationMs ? <span className="bpm">{mmss(s.durationMs)}</span> : null}
        </div>
        <div className="song-actions">
          <IconBtn title="播放预览" onClick={() => play(s, list)}>
            <IPlay />
          </IconBtn>
          {onAdd ? (
            <IconBtn title="加入当前排曲" onClick={onAdd}>
              <IPlus />
            </IconBtn>
          ) : null}
          {isLib ? (
            <>
              <IconBtn title="编辑" onClick={() => openEdit(lib)}>
                <IEdit />
              </IconBtn>
              <IconBtn title="移除" danger onClick={() => removeSong(lib)}>
                <ITrash />
              </IconBtn>
            </>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="shell">
      <div className="topbar">
        <div className="brand">
          <span className="brand-mark">♪</span>HBDC 舞曲排曲台
        </div>
        {syncInfo.label ? (
          <span className={'sync-pill' + (syncInfo.ephemeral ? ' ephemeral' : ' postgres')} title="当前数据持久化与房间同步方式">
            {syncInfo.label}
          </span>
        ) : null}
        <div className="top-actions">
          <div className="room-box">
            <span className="hint">房间</span>
            <Input size="small" value={roomInput} onChange={setRoomInput} onEnterPress={applyRoomChange} style={{ width: 112 }} />
            <Button size="small" onClick={applyRoomChange}>
              切换
            </Button>
          </div>
          <Button size="small" onClick={() => openPlayer(gen.length ? gen : songs.slice(0, 8), 0, '/play')}>
            ▶ 播放页
          </Button>
          <Button size="small" onClick={() => openWall(gen.length ? gen : songs.slice(0, 8))}>
            📺 大屏
          </Button>
          <Button size="small" onClick={() => window.open(buildRequestQrUrl(room, shareState), '_blank')}>
            📱 点歌页
          </Button>
          <Button theme="borderless" size="small" onClick={toggleTheme} title="切换明/暗主题">
            {theme === 'dark' ? '☀ 浅色' : '☾ 深色'}
          </Button>
          <Button theme="borderless" size="small" onClick={() => setSettingsOpen(true)}>
            备份/恢复
          </Button>
        </div>
      </div>

      <div className="content">
        <Tabs type="button" activeKey={activeTab} onChange={(k) => setActiveTab(k as string)}>
          <TabPane tab="曲库" itemKey="lib">
            <div className="panel">
              <div className="panel-head">
                <span className="panel-title">云端标准舞曲库</span>
                <div className="panel-actions">
                  <span className="hint">共 {libSongs.length} 首（免下载 · Web Audio 即时伴奏预览）</span>
                  <Select value={activeType} onChange={(v) => setActiveType(v as string)} style={{ width: 160 }} optionList={libFilterOptions} />
                  <Select
                    value={sourceFilter}
                    onChange={(v) => setSourceFilter(v as string)}
                    style={{ width: 140 }}
                    optionList={[
                      { value: 'all', label: '全部来源' },
                      { value: 'hbdc-cloud', label: 'HBDC 云曲库' },
                      { value: 'browser-file', label: '本地导入音频' },
                    ]}
                  />
                  <Select
                    value={libSort}
                    onChange={(v) => setLibSort(v as string)}
                    style={{ width: 130 }}
                    optionList={[
                      { value: 'default', label: '默认排序' },
                      { value: 'bpm-asc', label: 'BPM ↑' },
                      { value: 'bpm-desc', label: 'BPM ↓' },
                      { value: 'plays', label: '播放次数' },
                      { value: 'name', label: '歌名' },
                    ]}
                  />
                  <Button theme="solid" type="primary" loading={importingAudio} onClick={() => localAudioInputRef.current?.click()}>
                    导入本地音频（测BPM）
                  </Button>
                  <input ref={localAudioInputRef} type="file" accept="audio/*" multiple style={{ display: 'none' }} onChange={onLocalAudioImport} />
                  <Button onClick={findDuplicates}>查重</Button>
                </div>
              </div>
              {selectedMids.size ? (
                <div className="batch-bar">
                  <span className="hint">已选 {selectedMids.size} 首</span>
                  <Select value={batchType} onChange={(v) => setBatchType(v as string)} style={{ width: 150 }} optionList={typeOptions} placeholder="改为舞种" />
                  <Button theme="solid" size="small" onClick={batchChangeType}>
                    应用舞种
                  </Button>
                  <Button theme="borderless" type="danger" size="small" onClick={batchRemove}>
                    移除选中
                  </Button>
                  <Button theme="borderless" size="small" onClick={() => setSelectedMids(new Set())}>
                    取消选择
                  </Button>
                </div>
              ) : null}
              {loadingLib ? (
                <div className="empty">正在加载曲库…</div>
              ) : libSongs.length ? (
                <>
                  <div className="songlist">
                    {libPageSongs.map((s) => (
                      <SongRow key={s.mid} s={s} list={libSongs} selected={selectedMids.has(s.mid)} onToggleSelect={() => toggleSelect(s.mid)} />
                    ))}
                  </div>
                  {libPageCount > 1 ? (
                    <div className="pager">
                      <Button size="small" disabled={libPage <= 0} onClick={() => setLibPage((p) => Math.max(0, p - 1))}>
                        上一页
                      </Button>
                      <span className="hint">
                        第 {libPage + 1} / {libPageCount} 页（每页 {LIB_PAGE}）
                      </span>
                      <Button size="small" disabled={libPage >= libPageCount - 1} onClick={() => setLibPage((p) => Math.min(libPageCount - 1, p + 1))}>
                        下一页
                      </Button>
                    </div>
                  ) : null}
                </>
              ) : (
                <div className="empty">
                  <div className="empty-ico">
                    <INote />
                  </div>
                  当前筛选下暂无曲目，可切换舞种或导入本地音频
                </div>
              )}
            </div>
          </TabPane>

          <TabPane tab="排曲" itemKey="setlist">
            <div className="panel">
              <div className="panel-head">
                <span className="panel-title">排曲设置</span>
              </div>
              <div className="toolbar">
                <Text>目标时长</Text>
                <InputNumber value={durationMin} min={10} max={600} step={10} onChange={(v) => setDurationMin(Number(v) || 60)} style={{ width: 92 }} />
                <Text type="tertiary">分钟</Text>
                <div className="spacer" />
                <RadioGroup value={mode} onChange={(e) => setMode(e.target.value as 'weighted' | 'sequential')}>
                  <Radio value="weighted">随机打乱</Radio>
                  <Radio value="sequential">严格顺序</Radio>
                </RadioGroup>
                <RadioGroup value={autoTrim ? 1 : 0} onChange={(e) => setAutoTrim(Number(e.target.value) === 1)}>
                  <Radio value={1}>自动裁剪 ≤4 分钟</Radio>
                  <Radio value={0}>保留原长</Radio>
                </RadioGroup>
              </div>
              <div className="weights">
                {types
                  .filter((t) => t.type !== '__liked__')
                  .map((t) => (
                    <div className="weight-row" key={t.type}>
                      <span className="weight-label">{t.type}</span>
                      <Slider value={weights[t.type] ?? 1} min={0} max={1} step={0.1} style={{ width: 150 }} onChange={(v) => setWeights((w) => ({ ...w, [t.type]: Number(v) }))} />
                      <span className="hint">{(weights[t.type] ?? 1).toFixed(1)}</span>
                    </div>
                  ))}
              </div>
              <div className="toolbar" style={{ marginBottom: 0 }}>
                <Text>类型顺序</Text>
                <Input value={orderText} onChange={setOrderText} style={{ width: 380 }} />
                <span className="hint">集体舞开场，按此顺序循环出歌（快慢相间）</span>
              </div>
            </div>

            <div className="panel">
              <div className="panel-head">
                <span className="panel-title">当前排曲</span>
                <div className="panel-actions">
                  <Button theme="solid" type="primary" onClick={doGenerate} loading={generating}>
                    生成排曲
                  </Button>
                  <Button onClick={shuffleGen} disabled={!gen.length}>
                    一键乱序
                  </Button>
                  <Button onClick={groupGen} disabled={!gen.length}>
                    按舞种归组
                  </Button>
                  <Button onClick={() => openPlayer(gen, 0)} disabled={!gen.length}>
                    播放全部
                  </Button>
                  <Button theme="solid" type="tertiary" onClick={() => openWall(gen)} disabled={!gen.length}>
                    大屏播放
                  </Button>
                  <Button onClick={pushToWall} disabled={!gen.length}>
                    推送到大屏
                  </Button>
                  <Button onClick={checkRules} disabled={!gen.length}>
                    规则检查
                  </Button>
                </div>
              </div>

              {gen.length ? (
                <>
                  <div className="hint" style={{ marginBottom: 10 }}>
                    共 {gen.length} 首 · 总时长 {fmt(totalOf(gen))}（拖拽 ⠿ 调顺序，「秒」列裁剪单曲时长）
                  </div>
                  {alloc.length ? (
                    <div className="hint" style={{ marginBottom: 10 }}>
                      时长分配：{alloc.map((a) => `${a.type} ${fmt(a.ms)}（${a.count} 首）`).join('　·　')}
                    </div>
                  ) : null}
                  {genIssues.length ? (
                    <div className="issues">
                      {genIssues.map((it, i) => (
                        <div key={i} className={'issue ' + (it.level === 'warn' ? 'warn' : 'info')}>
                          {it.level === 'warn' ? '⚠ ' : 'ℹ '}
                          {it.message}
                        </div>
                      ))}
                    </div>
                  ) : null}
                  <div className="setlist-editor">
                    {gen.map((s, i) => (
                      <div
                        className={`set-row${dragIndex === i ? ' dragging' : ''}`}
                        key={s.mid + '-' + i}
                        draggable
                        onDragStart={() => setDragIndex(i)}
                        onDragEnd={() => setDragIndex(null)}
                        onDragOver={(e) => e.preventDefault()}
                        onDrop={() => {
                          if (dragIndex !== null && dragIndex !== i) moveGen(dragIndex, i);
                          setDragIndex(null);
                        }}
                      >
                        <span className="drag">⠿</span>
                        <span className="idx">{i + 1}</span>
                        <div className="set-main">
                          <div className="song-name">{s.name}</div>
                          <div className="song-sub">
                            {s.type ? (
                              <span className="chip chip-gold" style={{ marginRight: 6 }}>
                                {s.type}
                              </span>
                            ) : null}
                            {(s.artists || []).join(' / ')} · 原 {mmss(s.durationMs)}
                            {s.bpm ? ` · ${s.bpm} BPM` : ''}
                          </div>
                        </div>
                        <InputNumber size="small" value={Math.round(eff(s.durationMs, s.playMs) / 1000)} min={5} max={Math.round((s.durationMs || 360000) / 1000)} step={5} style={{ width: 92 }} onChange={(v) => trimGen(s.mid, Number(v) * 1000)} />
                        <span className="hint">秒</span>
                        <IconBtn title="试听" onClick={() => openPlayer([s], 0)}>
                          <IPlay />
                        </IconBtn>
                        <IconBtn title="移除" danger onClick={() => removeGen(s.mid)}>
                          <ITrash />
                        </IconBtn>
                      </div>
                    ))}
                  </div>
                </>
              ) : (
                <div className="empty">
                  <div className="empty-ico">
                    <INote />
                  </div>
                  点「生成排曲」按舞种权重生成
                </div>
              )}
            </div>

            <div className="panel">
              <div className="panel-head">
                <span className="panel-title">舞会信息 & 导出</span>
                <div className="panel-actions">
                  <Input value={setlistName} onChange={setSetlistName} placeholder="排曲名称" style={{ width: 160 }} />
                  <Button onClick={saveGen} disabled={!gen.length}>
                    保存排曲
                  </Button>
                  <Button onClick={exportImage} disabled={!gen.length}>
                    导出长图
                  </Button>
                  <Button onClick={() => window.print()} disabled={!gen.length}>
                    打印 / PDF
                  </Button>
                  <Button onClick={exportFile} disabled={!gen.length}>
                    导出 JSON
                  </Button>
                  <Button onClick={() => fileRef.current?.click()}>导入 JSON</Button>
                  <input
                    ref={fileRef}
                    type="file"
                    accept=".json,application/json"
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      const f = e.target.files && e.target.files[0];
                      if (f) importFile(f);
                      e.target.value = '';
                    }}
                  />
                </div>
              </div>
              <div className="toolbar" style={{ marginBottom: 0 }}>
                <Input value={event.name} onChange={(v) => setEvent((e) => ({ ...e, name: v }))} placeholder="舞会名称" style={{ width: 200 }} />
                <Input value={event.time} onChange={(v) => setEvent((e) => ({ ...e, time: v }))} placeholder="时间" style={{ width: 190 }} />
                <Input value={event.location} onChange={(v) => setEvent((e) => ({ ...e, location: v }))} placeholder="地点" style={{ width: 220 }} />
                <Input value={event.host} onChange={(v) => setEvent((e) => ({ ...e, host: v }))} placeholder="主办/联系" style={{ width: 150 }} />
                <Input value={event.note} onChange={(v) => setEvent((e) => ({ ...e, note: v }))} placeholder="备注" style={{ width: 150 }} />
              </div>
            </div>

            <div className="panel">
              <div className="panel-head">
                <span className="panel-title">已保存的排曲</span>
              </div>
              {savedLists.length ? (
                <List
                  dataSource={savedLists}
                  renderItem={(s) => (
                    <List.Item
                      key={s.id}
                      main={
                        <div>
                          <div className="song-name">{s.name}</div>
                          <div className="song-sub">
                            {s.count} 首 · {fmt(s.totalMs)}
                          </div>
                        </div>
                      }
                      extra={
                        <div className="song-actions">
                          <IconBtn title="播放" onClick={() => api<{ data: { songs: SetSong[] } }>('/api/setlist/' + s.id).then((r) => openPlayer(r.data.songs || [], 0))}>
                            <IPlay />
                          </IconBtn>
                          <IconBtn title="编辑" onClick={() => loadSavedIntoEditor(s.id)}>
                            <IEdit />
                          </IconBtn>
                          <IconBtn
                            title="删除"
                            danger
                            onClick={() =>
                              api('/api/setlist/' + s.id, { method: 'DELETE' }).then(() => {
                                Toast.info('已删除');
                                loadSetlists();
                              })
                            }
                          >
                            <ITrash />
                          </IconBtn>
                        </div>
                      }
                    />
                  )}
                />
              ) : (
                <div className="empty">
                  <div className="empty-ico">
                    <INote />
                  </div>
                  还没有保存的排曲
                </div>
              )}
            </div>
          </TabPane>

          <TabPane tab="点歌" itemKey="requests">
            <div className="panel">
              <div className="panel-head">
                <span className="panel-title">观众扫码点歌队列</span>
                <div className="panel-actions">
                  {reqStats ? (
                    <span className="hint">
                      已点 {reqStats.active}/{reqStats.totalLimit} · 每人 ≤{reqStats.perRequesterLimit}
                    </span>
                  ) : null}
                  <Button onClick={loadRequests}>刷新</Button>
                  <Button onClick={addAcceptedToSetlist}>已采纳加入排曲</Button>
                  <Button theme="borderless" type="danger" onClick={resetReqs}>
                    清空（新一场）
                  </Button>
                </div>
              </div>
              <div className="req-wrap">
                <div className="req-list">
                  {reqs.length ? (
                    reqs.map((r) => (
                      <div key={r.id} className="req-item">
                        <span className="req-name">{r.name}</span>
                        <span className="req-sub">
                          {r.type ? r.type + ' · ' : ''}
                          {(r.artists || []).join('/')}
                          {r.requester ? ' · ' + r.requester : ''}
                          {r.note ? ' · ' + r.note : ''}
                        </span>
                        <span className={'chip ' + (r.status === 'accepted' ? 'chip-green' : r.status === 'rejected' ? 'chip-warn' : r.status === 'played' ? 'chip-gold' : 'chip-mid')}>
                          {r.status === 'accepted' ? '已采纳' : r.status === 'rejected' ? '已拒绝' : r.status === 'played' ? '已播放' : '待处理'}
                        </span>
                        <span className="req-actions">
                          <Button size="small" theme="borderless" onClick={() => requestToSetlist(r).then((ok) => (ok ? setActiveTab('setlist') : undefined))}>
                            →排曲
                          </Button>
                          {r.status !== 'accepted' ? (
                            <Button size="small" onClick={() => setReqStatus(r.id, 'accepted')}>
                              采纳
                            </Button>
                          ) : null}
                          {r.status === 'accepted' ? (
                            <Button size="small" theme="borderless" onClick={() => setReqStatus(r.id, 'played')}>
                              已播
                            </Button>
                          ) : null}
                          {r.status !== 'rejected' ? (
                            <Button size="small" theme="borderless" onClick={() => setReqStatus(r.id, 'rejected')}>
                              拒绝
                            </Button>
                          ) : null}
                          <Button size="small" theme="borderless" type="danger" onClick={() => delReq(r.id)}>
                            删除
                          </Button>
                        </span>
                      </div>
                    ))
                  ) : (
                    <div className="empty">还没有人点歌 · 扫描右侧二维码或在浏览器打开点歌页即可点歌</div>
                  )}
                </div>
                <div className="req-qr">
                  <div className="hint">扫码点歌（含房间状态载荷）</div>
                  {reqQr ? <img src={reqQr} alt="点歌二维码" /> : null}
                  <a className="hint" href={buildRequestQrUrl(room, shareState)} target="_blank" rel="noreferrer">
                    打开 /request?room={room}
                  </a>
                </div>
              </div>
              {reqPopular.length ? (
                <div className="req-popular">
                  <div className="req-pop-title">热门点歌 Top</div>
                  {reqPopular.map((p, i) => (
                    <div className="req-pop-row" key={p.name + '-' + i}>
                      <span className="req-pop-rank">{i + 1}</span>
                      <span className="req-name">{p.name}</span>
                      <span className="req-sub">{(p.artists || []).join('/')}</span>
                      <span className="chip chip-gold">{p.count} 次</span>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          </TabPane>

          <TabPane tab="搜索" itemKey="search">
            <div className="panel">
              <div className="panel-head">
                <span className="panel-title">曲库检索（歌名 / 舞种 / BPM / 曲风）</span>
                <div className="panel-actions">
                  <Input value={kw} onChange={setKw} onEnterPress={doSearch} placeholder="输入关键词，如：慢四、伦巴、136、月光" style={{ width: 260 }} />
                  <Button theme="solid" type="primary" onClick={doSearch} loading={loadingSearch}>
                    检索
                  </Button>
                </div>
              </div>
              {results.length ? (
                <div className="songlist">
                  {results.map((s) => (
                    <SongRow key={s.mid} s={s} list={results} onAdd={() => addSearchToSetlist(s)} />
                  ))}
                </div>
              ) : (
                <div className="empty">
                  <div className="empty-ico">
                    <INote />
                  </div>
                  输入关键词搜索内置 HBDC 云端曲库及本地导入曲目，点右侧「+」加入排曲
                </div>
              )}
            </div>
          </TabPane>

          <TabPane tab="统计" itemKey="stats">
            <div className="panel">
              <div className="panel-head">
                <span className="panel-title">曲库统计</span>
                <div className="panel-actions">
                  <Button onClick={loadStats}>刷新</Button>
                </div>
              </div>
              {libStats ? (
                <>
                  <div className="status-grid">
                    <div className="status-card">
                      <div className="sc-title">规模</div>
                      <div className="sc-body">
                        共 {libStats.total} 首 · 云端伴奏就绪 {libStats.cached}（100%）
                        <br />
                        我喜欢 {libStats.liked} · 已识别 BPM {libStats.analyzed}
                      </div>
                    </div>
                    <div className="status-card">
                      <div className="sc-title">同步模式</div>
                      <div className="sc-body">
                        {syncInfo.label || '无密钥临时同步'}
                        <br />
                        房间 ID：{room}
                      </div>
                    </div>
                  </div>
                  <div className="stat-grid">
                    <StatBars
                      title="舞种分布"
                      items={(libStats.byType as Array<{ type: string; count: number }>)
                        .filter((t) => t.type !== '__liked__' && t.count > 0)
                        .sort((a, b) => b.count - a.count)
                        .map((t) => ({ label: t.type, value: t.count }))}
                    />
                    <StatBars title="BPM 分布" items={(libStats.bpm as Array<{ range: string; count: number }>).filter((b) => b.count > 0).map((b) => ({ label: b.range, value: b.count }))} />
                    <StatBars title="曲风分布" items={(libStats.mood as Array<{ mood: string; count: number }>).filter((m) => m.count > 0).map((m) => ({ label: m.mood, value: m.count }))} />
                    <StatBars
                      title="来源分布"
                      items={(libStats.bySource as Array<{ source: string; count: number }>).map((s) => ({ label: SOURCE_LABELS[s.source] || s.source, value: s.count }))}
                    />
                  </div>
                  <div className="status-card" style={{ marginTop: 12 }}>
                    <div className="sc-title">最常播放 Top</div>
                    <div className="sc-body">
                      {(libStats.topPlayed as Array<{ mid: string; name: string; artists: string[]; type: string; playCount: number }>).length ? (
                        (libStats.topPlayed as Array<{ mid: string; name: string; artists: string[]; type: string; playCount: number }>).map((s, i) => (
                          <div key={s.mid}>
                            {i + 1}. {s.name} — {(s.artists || []).join('/')} · {s.type} · 已播 {s.playCount}
                          </div>
                        ))
                      ) : (
                        <span className="hint">还没有播放记录</span>
                      )}
                    </div>
                  </div>
                </>
              ) : (
                <div className="empty">加载中…</div>
              )}
            </div>
          </TabPane>

          <TabPane tab="状态" itemKey="status">
            <div className="panel">
              <div className="panel-head">
                <span className="panel-title">系统状态</span>
                <div className="panel-actions">
                  <Button onClick={loadStatus}>刷新</Button>
                </div>
              </div>
              {status ? (
                <div className="status-grid">
                  <div className="status-card">
                    <div className="sc-title">同步与存储</div>
                    <div className="sc-body">
                      模式：{status.label}
                      <br />
                      房间：{status.room} · 临时模式：{status.ephemeral ? '是' : '否'}
                    </div>
                  </div>
                  <div className="status-card">
                    <div className="sc-title">曲库</div>
                    <div className="sc-body">
                      共 {status.library.total} 首 · 我喜欢 {status.library.liked}
                      <br />
                      {Object.entries(status.library.byType as Record<string, number>)
                        .filter(([, c]) => c > 0)
                        .map(([t, c]) => `${t} ${c}`)
                        .join(' · ')}
                    </div>
                  </div>
                  <div className="status-card">
                    <div className="sc-title">音频引擎</div>
                    <div className="sc-body">
                      Web Audio 合成引擎：{status.deps?.webAudio ? '✓ 就绪' : '✗'}
                      <br />
                      支持本地文件浏览器端解码与 BPM 识别
                    </div>
                  </div>
                  <div className="status-card">
                    <div className="sc-title">排曲与点歌</div>
                    <div className="sc-body">
                      已存排曲：{status.setlists} · 活跃点歌：{reqStats?.active ?? 0}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="empty">加载中…</div>
              )}
              <div className="panel-head" style={{ marginTop: 18 }}>
                <span className="panel-title">最近播放（{history.length}）</span>
                <div className="panel-actions">
                  <Button size="small" onClick={loadHistory}>
                    刷新
                  </Button>
                  <Button size="small" type="danger" onClick={clearHistory}>
                    清空
                  </Button>
                </div>
              </div>
              {history.length ? (
                <div className="history-list">
                  {history.map((h, i) => (
                    <div className="history-row" key={h.mid + '-' + h.at + '-' + i}>
                      <span className="chip chip-gold">{h.type}</span>
                      <span className="history-name">{h.name}</span>
                      <span className="history-artist">{(h.artists || []).join(' / ')}</span>
                      <span className="history-time">{new Date(h.at).toLocaleTimeString()}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="empty">暂无播放记录</div>
              )}
            </div>
          </TabPane>
        </Tabs>
      </div>

      <Modal title="编辑歌曲" visible={editOpen} onOk={saveEdit} onCancel={() => setEditOpen(false)} okText="保存" width={440}>
        <div className="settings-form">
          <div className="field">
            <span>歌名</span>
            <Input value={editForm.name} onChange={(v) => setEditForm((f) => ({ ...f, name: v }))} />
          </div>
          <div className="field">
            <span>歌手（/ 或 、分隔）</span>
            <Input value={editForm.artists} onChange={(v) => setEditForm((f) => ({ ...f, artists: v }))} />
          </div>
          <div className="field">
            <span>舞种</span>
            <Select allowCreate value={editForm.type} onChange={(v) => setEditForm((f) => ({ ...f, type: v as string }))} style={{ width: 200 }} optionList={typeOptions} />
          </div>
          <div className="field">
            <span>BPM</span>
            <InputNumber value={editForm.bpm ?? 120} min={40} max={240} onChange={(v) => setEditForm((f) => ({ ...f, bpm: Number(v) || 120 }))} style={{ width: 140 }} />
          </div>
          <div className="field">
            <span>适合当舞曲</span>
            <RadioGroup value={editForm.suitable === false ? 0 : 1} onChange={(e) => setEditForm((f) => ({ ...f, suitable: Number(e.target.value) === 1 }))}>
              <Radio value={1}>适合</Radio>
              <Radio value={0}>不适合（节奏不稳/散拍）</Radio>
            </RadioGroup>
          </div>
        </div>
      </Modal>

      <Modal title="重复曲目" visible={dupOpen} footer={null} width={600} onCancel={() => setDupOpen(false)}>
        {dups && dups.length ? (
          dups.map((g, gi) => (
            <div key={gi} className="dup-group">
              {g.map((s) => (
                <div key={s.mid} className="dup-row">
                  <span className="chip chip-gold">{SOURCE_LABELS[s.source] || s.source}</span>
                  <span className="dup-name">
                    {s.name} · {(s.artists || []).join('/')} · {s.type}
                  </span>
                  <Button size="small" onClick={() => keepOne(g, s.mid)}>
                    保留此条
                  </Button>
                </div>
              ))}
            </div>
          ))
        ) : (
          <div className="empty">没有发现重复曲目</div>
        )}
      </Modal>

      <Modal title="曲库备份与恢复" visible={settingsOpen} footer={null} width={460} onCancel={() => setSettingsOpen(false)}>
        <div className="settings-form">
          <div className="hint">导出或恢复当前房间（{room}）的曲库元数据 JSON。当前同步模式：{syncInfo.label || '无密钥临时同步'}。</div>
          <div className="panel-actions" style={{ marginTop: 8 }}>
            <Button theme="solid" type="primary" onClick={exportLibrary}>
              导出曲库备份（JSON）
            </Button>
            <RadioGroup type="button" value={restoreMode} onChange={(e) => setRestoreMode(e.target.value as 'merge' | 'replace')}>
              <Radio value="merge">合并</Radio>
              <Radio value="replace">替换</Radio>
            </RadioGroup>
            <Button onClick={() => restoreInputRef.current?.click()}>恢复备份…</Button>
            <input ref={restoreInputRef} type="file" accept="application/json,.json" style={{ display: 'none' }} onChange={onRestoreFile} />
          </div>
        </div>
      </Modal>

      {/* 导出长图与打印用的海报 */}
      <div className="poster-wrap" ref={posterRef}>
        <div className="poster-event">{event.name || '舞会歌单'}</div>
        <div className="poster-meta">{[event.time, event.location].filter(Boolean).join('   ·   ')}</div>
        <div className="poster-sub">
          {setlistName ? `排曲：${setlistName}` : ''}
          {event.host ? `${setlistName ? '   ·   ' : ''}主办：${event.host}` : ''}
        </div>
        <div className="poster-divider" />
        <ol className="poster-list">
          {gen.map((s, i) => (
            <li key={s.mid + i}>
              <span className="p-idx">{String(i + 1).padStart(2, '0')}</span>
              <span className="p-name">{s.name}</span>
              <span className="p-art">{(s.artists || []).join(' / ')}</span>
              <span className="p-type">{s.type}</span>
              <span className="p-dur">{mmss(eff(s.durationMs, s.playMs))}</span>
            </li>
          ))}
        </ol>
        <div className="poster-foot">
          共 {gen.length} 首 · 总时长 {fmt(totalOf(gen))}
          {event.note ? `   ·   ${event.note}` : ''}
        </div>
      </div>
    </div>
  );
}
