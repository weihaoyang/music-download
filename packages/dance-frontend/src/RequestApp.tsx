import { useEffect, useMemo, useState } from 'react';
import { Button, Input, Select, Toast } from '@douyinfe/semi-ui';
import { api, post, type LibrarySong, type StorageSyncInfo } from './api';
import { broadcastSync, getRoomId, getUrlShareState } from './sync';

interface Req {
  id: string;
  name: string;
  artists: string[];
  mid?: string | null;
  type?: string | null;
  note?: string | null;
  requester?: string | null;
  status: 'pending' | 'accepted' | 'rejected' | 'played';
}
interface Stats {
  active: number;
  totalLimit: number;
  perRequesterLimit: number;
}

const DANCE_OPTIONS = ['慢三', '慢四', '平四', '并四', '快三', '伦巴', '吉特巴', '集体舞'].map((t) => ({ label: t, value: t }));

/** 公开点歌页（手机扫码打开 /request） */
export default function RequestApp() {
  const room = useMemo(() => getRoomId(), []);
  const urlState = useMemo(() => getUrlShareState(), []);
  const [name, setName] = useState('');
  const [artists, setArtists] = useState('');
  const [selectedMid, setSelectedMid] = useState<string | null>(null);
  const [danceType, setDanceType] = useState<string>('');
  const [note, setNote] = useState('');
  const [requester, setRequester] = useState(() => {
    try {
      return localStorage.getItem('dance.requester') || '';
    } catch {
      return '';
    }
  });
  const [items, setItems] = useState<Req[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [syncInfo, setSyncInfo] = useState<StorageSyncInfo>({});
  const [catalog, setCatalog] = useState<LibrarySong[]>([]);
  const [filterKw, setFilterKw] = useState('');
  const [busy, setBusy] = useState(false);

  function load() {
    const path = urlState ? `/api/requests?state=${encodeURIComponent(urlState)}` : '/api/requests';
    api<{ data: Req[]; stats: Stats; storageMode?: 'postgres' | 'ephemeral-tmp'; ephemeral?: boolean; label?: string; shareState?: string }>(path)
      .then((r) => {
        setItems(r.data || []);
        setStats(r.stats);
        setSyncInfo({ storageMode: r.storageMode, ephemeral: r.ephemeral, label: r.label, shareState: r.shareState });
      })
      .catch(() => {});
  }

  useEffect(() => {
    load();
    api<{ songs: LibrarySong[] }>('/api/library')
      .then((r) => setCatalog(r.songs || []))
      .catch(() => {});
    const t = window.setInterval(load, 5000);
    return () => window.clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room]);

  const filteredCatalog = useMemo(() => {
    const kw = filterKw.trim().toLowerCase();
    const arr = !kw
      ? catalog
      : catalog.filter((s) => `${s.name} ${(s.artists || []).join(' ')} ${s.type}`.toLowerCase().includes(kw));
    return arr.slice(0, 8);
  }, [catalog, filterKw]);

  function pickCatalogSong(s: LibrarySong) {
    setSelectedMid(s.mid);
    setName(s.name);
    setArtists((s.artists || []).join(' / '));
    setDanceType(s.type || '');
  }

  function submit() {
    if (!name.trim()) return Toast.warning('请填写或选择歌名');
    setBusy(true);
    try {
      localStorage.setItem('dance.requester', requester);
    } catch {
      /* ignore */
    }
    post<{ warnings?: string[]; shareState?: string }>('/api/requests', {
      name: name.trim(),
      artists: artists.split(/[/、,，]/).map((s) => s.trim()).filter(Boolean),
      mid: selectedMid,
      type: danceType || null,
      note: note.trim(),
      requester: requester.trim(),
    })
      .then((r) => {
        const w = r.warnings || [];
        if (w.length) Toast.warning('已点歌 ✓ ' + w.join('；'));
        else Toast.success('已点歌 ✓');
        setName('');
        setArtists('');
        setNote('');
        setSelectedMid(null);
        setDanceType('');
        broadcastSync({ type: 'requests-updated', room });
        load();
      })
      .catch((e) => Toast.error(e.message))
      .finally(() => setBusy(false));
  }

  return (
    <div className="request-page">
      <div className="request-head">舞会点歌 · {room}</div>
      {syncInfo.label ? (
        <div className={'sync-banner' + (syncInfo.ephemeral ? ' ephemeral' : ' postgres')}>
          <span className="sync-dot" />
          <span>{syncInfo.label}</span>
        </div>
      ) : null}
      {stats ? (
        <div className="hint" style={{ marginBottom: 10 }}>
          本场已点 {stats.active}/{stats.totalLimit} · 每人 ≤{stats.perRequesterLimit} 首
        </div>
      ) : null}

      <div className="request-form">
        <span>从曲库快选（可选）</span>
        <Input value={filterKw} onChange={setFilterKw} placeholder="筛选歌名 / 舞种（如 慢四、平四、伦巴）" />
        {filteredCatalog.length ? (
          <div className="req-catalog-pills">
            {filteredCatalog.map((s) => (
              <button
                key={s.mid}
                type="button"
                className={'req-pill' + (selectedMid === s.mid ? ' active' : '')}
                onClick={() => pickCatalogSong(s)}
              >
                <em>{s.type}</em> {s.name}
              </button>
            ))}
          </div>
        ) : null}

        <span>歌名</span>
        <Input
          value={name}
          onChange={(v) => {
            setName(v);
            setSelectedMid(null);
          }}
          placeholder="想点的歌名"
        />
        <span>歌手（可选）</span>
        <Input value={artists} onChange={setArtists} placeholder="歌手" />
        <span>舞种（可选）</span>
        <Select allowCreate value={danceType} onChange={(v) => setDanceType(v as string)} optionList={DANCE_OPTIONS} placeholder="选择或输入舞种" style={{ width: '100%' }} />
        <span>备注（可选）</span>
        <Input value={note} onChange={setNote} placeholder="如：想跳平四 / 希望下一首放" />
        <span>你的称呼（可选，用于每人限额）</span>
        <Input value={requester} onChange={setRequester} placeholder="如：小王" />
        <Button theme="solid" type="primary" loading={busy} onClick={submit} style={{ width: '100%' }}>
          点这一首
        </Button>
      </div>

      <div className="request-list-title">当前点歌</div>
      <ol className="request-list">
        {items
          .filter((x) => x.status !== 'rejected')
          .map((x) => (
            <li key={x.id}>
              <span className="r-name">
                {x.type ? <em className="r-type">{x.type}</em> : null}
                {x.name}
              </span>
              <span className="r-sub">
                {(x.artists || []).join('/')}
                {x.requester ? ' · ' + x.requester : ''}
                {x.status === 'accepted' ? ' · 已采纳' : x.status === 'played' ? ' · 已播放' : ''}
              </span>
            </li>
          ))}
        {!items.filter((x) => x.status !== 'rejected').length ? <li className="n-empty">还没有人点歌</li> : null}
      </ol>
      <div className="request-links">
        <a className="request-back" href="/">
          ← 返回控制台
        </a>
        <a className="request-back" href={`/wall?room=${encodeURIComponent(room)}`}>
          查看大屏 →
        </a>
      </div>
    </div>
  );
}
