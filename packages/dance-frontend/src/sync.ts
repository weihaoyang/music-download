const ROOM_KEY = 'dance.room';
const CHANNEL_NAME = 'hbdc-dance-sync';
const STORAGE_PING_KEY = 'dance.syncPing';
const IDB_NAME = 'hbdc-dance-audio';
const IDB_STORE = 'blobs';

export interface SyncMessage {
  type: 'wall-queue' | 'requests-updated' | 'library-updated' | 'room-changed';
  room: string;
  payload?: unknown;
  ts: number;
}

export function sanitizeRoom(raw?: string | null): string {
  const s = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '');
  return s ? s.slice(0, 40) : 'hbdc-main';
}

export function getRoomId(): string {
  try {
    const urlRoom = new URLSearchParams(window.location.search).get('room');
    if (urlRoom) {
      const clean = sanitizeRoom(urlRoom);
      localStorage.setItem(ROOM_KEY, clean);
      return clean;
    }
    return sanitizeRoom(localStorage.getItem(ROOM_KEY));
  } catch {
    return 'hbdc-main';
  }
}

export function setRoomId(room: string): string {
  const clean = sanitizeRoom(room);
  try {
    localStorage.setItem(ROOM_KEY, clean);
  } catch {
    /* ignore */
  }
  broadcastSync({ type: 'room-changed', room: clean });
  return clean;
}

export function getUrlShareState(): string {
  try {
    return new URLSearchParams(window.location.search).get('state') || '';
  } catch {
    return '';
  }
}

export function buildRequestQrUrl(room: string, shareState?: string | null): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const params = new URLSearchParams();
  params.set('room', sanitizeRoom(room));
  if (shareState && shareState.length < 1800) {
    params.set('state', shareState);
  }
  return `${origin}/request?${params.toString()}`;
}

export function broadcastSync(msg: Omit<SyncMessage, 'ts'>): void {
  const full: SyncMessage = { ...msg, ts: Date.now() };
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel(CHANNEL_NAME);
      ch.postMessage(full);
      ch.close();
    }
  } catch {
    /* ignore */
  }
  try {
    localStorage.setItem(STORAGE_PING_KEY, JSON.stringify(full));
  } catch {
    /* ignore */
  }
}

export function subscribeSync(room: string, onMessage: (msg: SyncMessage) => void): () => void {
  const clean = sanitizeRoom(room);
  let ch: BroadcastChannel | null = null;
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      ch = new BroadcastChannel(CHANNEL_NAME);
      ch.onmessage = (ev) => {
        const d = ev.data as SyncMessage | undefined;
        if (d && sanitizeRoom(d.room) === clean) onMessage(d);
      };
    }
  } catch {
    ch = null;
  }

  const onStorage = (ev: StorageEvent) => {
    if (ev.key !== STORAGE_PING_KEY || !ev.newValue) return;
    try {
      const d = JSON.parse(ev.newValue) as SyncMessage;
      if (d && sanitizeRoom(d.room) === clean) onMessage(d);
    } catch {
      /* ignore */
    }
  };
  window.addEventListener('storage', onStorage);

  return () => {
    try {
      ch?.close();
    } catch {
      /* ignore */
    }
    window.removeEventListener('storage', onStorage);
  };
}

function openIdb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('no indexedDB'));
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveLocalAudioBlob(mid: string, blob: Blob): Promise<void> {
  try {
    const db = await openIdb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(blob, mid);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    /* ignore */
  }
}

export async function loadLocalAudioBlob(mid: string): Promise<Blob | null> {
  try {
    const db = await openIdb();
    const blob = await new Promise<Blob | null>((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(mid);
      req.onsuccess = () => resolve((req.result as Blob) || null);
      req.onerror = () => resolve(null);
    });
    db.close();
    return blob;
  } catch {
    return null;
  }
}
