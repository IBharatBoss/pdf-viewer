/* ==========================================================================
   Folio PDF — OfflineDB (IndexedDB) + PWAManager (launchQueue & Share Target)
   ========================================================================== */

const DB_NAME = 'FolioOfflineDB';
const DB_VERSION = 1;
const SHARE_CACHE = 'folio-shared-v1';

/**
 * Decoupled 3-Store IndexedDB:
 * - doc_meta: lightweight metadata (loads Home Library in <2ms without reading PDF blobs)
 * - doc_blobs: raw PDF ArrayBuffers (loaded on demand when opening a file)
 * - annotations: per-page vector strokes keyed by `${docId}:${pageNum}`
 */
export class OfflineDB {
  constructor() {
    this.db = null;
  }

  async init() {
    if (this.db) return this.db;
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);

      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('doc_meta')) {
          const metaStore = db.createObjectStore('doc_meta', { keyPath: 'id' });
          metaStore.createIndex('updatedAt', 'updatedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains('doc_blobs')) {
          db.createObjectStore('doc_blobs', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('annotations')) {
          const annStore = db.createObjectStore('annotations', { keyPath: 'key' });
          annStore.createIndex('docId', 'docId', { unique: false });
        }
      };

      req.onsuccess = () => {
        this.db = req.result;
        resolve(this.db);
      };
      req.onerror = () => reject(req.error);
    });
  }

  /** Deterministic ID so reopening the same PDF from Files app resumes progress */
  makeDocId(name, size) {
    const clean = (name || 'document.pdf').toLowerCase().replace(/[^a-z0-9._-]/g, '_');
    return `doc_${clean}_${size}`;
  }

  async saveDocument(file) {
    await this.init();
    const bytes = await file.arrayBuffer();
    const id = this.makeDocId(file.name, bytes.byteLength);
    const existing = await this.getMeta(id);
    const now = Date.now();

    const meta = existing
      ? { ...existing, name: file.name || existing.name, updatedAt: now }
      : {
          id,
          name: file.name || 'Untitled.pdf',
          size: bytes.byteLength,
          totalPages: 1,
          currentPage: 1,
          zoom: 1,
          fitMode: 'width',
          rotation: 0,
          viewMode: 'continuous',
          filter: 'white',
          bookmarks: [],
          createdAt: now,
          updatedAt: now
        };

    await this._tx(['doc_meta', 'doc_blobs'], 'readwrite', (tx) => {
      tx.objectStore('doc_meta').put(meta);
      tx.objectStore('doc_blobs').put({ id, bytes });
    });

    return { meta, bytes };
  }

  async listDocuments() {
    await this.init();
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction('doc_meta', 'readonly');
      const req = tx.objectStore('doc_meta').getAll();
      req.onsuccess = () => {
        const docs = (req.result || []).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        resolve(docs);
      };
      req.onerror = () => reject(req.error);
    });
  }

  async getMeta(id) {
    await this.init();
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction('doc_meta', 'readonly');
      const req = tx.objectStore('doc_meta').get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  async getDocument(id) {
    await this.init();
    const [meta, blobRec] = await Promise.all([
      this.getMeta(id),
      new Promise((resolve, reject) => {
        const tx = this.db.transaction('doc_blobs', 'readonly');
        const req = tx.objectStore('doc_blobs').get(id);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      })
    ]);

    if (!meta || !blobRec) return null;
    await this.updateMeta(id, { updatedAt: Date.now() });
    return { meta, bytes: blobRec.bytes };
  }

  async updateMeta(id, patch) {
    await this.init();
    const current = await this.getMeta(id);
    if (!current) return null;
    const updated = { ...current, ...patch, updatedAt: Date.now() };
    await this._tx(['doc_meta'], 'readwrite', (tx) => {
      tx.objectStore('doc_meta').put(updated);
    });
    return updated;
  }

  async deleteDocument(id) {
    await this.init();
    await this._tx(['doc_meta', 'doc_blobs', 'annotations'], 'readwrite', (tx) => {
      tx.objectStore('doc_meta').delete(id);
      tx.objectStore('doc_blobs').delete(id);
      const idx = tx.objectStore('annotations').index('docId');
      const range = IDBKeyRange.only(id);
      idx.openCursor(range).onsuccess = (e) => {
        const cursor = e.target.result;
        if (cursor) {
          cursor.delete();
          cursor.continue();
        }
      };
    });
  }

  async getPageStrokes(docId, pageNum) {
    await this.init();
    const key = `${docId}:${pageNum}`;
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction('annotations', 'readonly');
      const req = tx.objectStore('annotations').get(key);
      req.onsuccess = () => resolve(req.result ? req.result.strokes : []);
      req.onerror = () => reject(req.error);
    });
  }

  async savePageStrokes(docId, pageNum, strokes) {
    await this.init();
    const key = `${docId}:${pageNum}`;
    await this._tx(['annotations'], 'readwrite', (tx) => {
      if (!strokes || strokes.length === 0) {
        tx.objectStore('annotations').delete(key);
      } else {
        tx.objectStore('annotations').put({ key, docId, pageNum, strokes });
      }
    });
  }

  async getAllDocStrokes(docId) {
    await this.init();
    return new Promise((resolve, reject) => {
      const map = new Map();
      const tx = this.db.transaction('annotations', 'readonly');
      const idx = tx.objectStore('annotations').index('docId');
      idx.openCursor(IDBKeyRange.only(docId)).onsuccess = (e) => {
        const cursor = e.target.result;
        if (cursor) {
          map.set(cursor.value.pageNum, cursor.value.strokes);
          cursor.continue();
        } else {
          resolve(map);
        }
      };
      tx.onerror = () => reject(tx.error);
    });
  }

  _tx(stores, mode, fn) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(stores, mode);
      fn(tx);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
}

/**
 * Handles Service Worker registration, Apple Touch PNG generation,
 * Android/Desktop Install Prompt, OS File Handler (launchQueue),
 * and Web Share Target PDF reception.
 */
export class PWAManager {
  constructor({ onExternalFile, onInstallAvailable, onStatusChange }) {
    this.onExternalFile = onExternalFile;
    this.onInstallAvailable = onInstallAvailable;
    this.onStatusChange = onStatusChange;
    this.deferredPrompt = null;
    this.isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
    this.isStandalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      window.navigator.standalone === true;
  }

  async init() {
    this.injectAppleTouchIcon();
    this.setupInstallListener();
    this.setupNetworkStatus();
    await this.registerServiceWorker();
    this.setupLaunchQueue();
    await this.checkSharedFile();
  }

  async registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    if (window.location.protocol === 'file:') {
      console.info('[Folio PWA] Run over HTTPS or localhost to activate offline Service Worker.');
      return;
    }
    try {
      const reg = await navigator.serviceWorker.register('./sw.js', { scope: './' });
      if (reg.active) {
        this.onStatusChange?.('Offline Ready');
      } else {
        navigator.serviceWorker.ready.then(() => this.onStatusChange?.('Offline Ready'));
      }
    } catch (err) {
      console.warn('[Folio PWA] Service Worker registration skipped:', err);
    }
  }

  /** Receives PDFs opened via Android/Desktop "Open With -> Folio PDF" */
  setupLaunchQueue() {
    if (!('launchQueue' in window) || !window.launchQueue?.setConsumer) return;

    window.launchQueue.setConsumer(async (launchParams) => {
      if (!launchParams || !Array.isArray(launchParams.files) || launchParams.files.length === 0) {
        return;
      }
      try {
        const handle = launchParams.files[0];
        const file = await handle.getFile();
        if (file && (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf'))) {
          this.onExternalFile?.(file, 'file_handler');
        }
      } catch (err) {
        console.error('[Folio PWA] launchQueue error:', err);
      }
    });
  }

  /** Receives PDFs shared via Mobile Share Sheet (WhatsApp / Files / Telegram) */
  async checkSharedFile() {
    if (!('caches' in window)) return;
    try {
      const cache = await caches.open(SHARE_CACHE);
      const res = await cache.match('./__shared_pdf__');
      if (!res) return;

      const rawName = res.headers.get('X-Shared-Filename');
      const fileName = rawName ? decodeURIComponent(rawName) : 'Shared Document.pdf';
      const blob = await res.blob();
      await cache.delete('./__shared_pdf__');

      /* Clean URL query param so refresh doesn't re-trigger */
      if (window.location.search.includes('source=share_target')) {
        window.history.replaceState({}, document.title, './index.html');
      }

      if (blob.size > 0) {
        const file = new File([blob], fileName, { type: 'application/pdf' });
        this.onExternalFile?.(file, 'share_target');
      }
    } catch (err) {
      console.error('[Folio PWA] Share Target read error:', err);
    }
  }

  setupInstallListener() {
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      this.deferredPrompt = e;
      this.onInstallAvailable?.('native');
    });

    window.addEventListener('appinstalled', () => {
      this.deferredPrompt = null;
      this.onInstallAvailable?.(null);
    });

    if (this.isIOS && !this.isStandalone) {
      this.onInstallAvailable?.('ios');
    }
  }

  async promptInstall() {
    if (this.deferredPrompt) {
      this.deferredPrompt.prompt();
      const { outcome } = await this.deferredPrompt.userChoice;
      this.deferredPrompt = null;
      if (outcome === 'accepted') this.onInstallAvailable?.(null);
      return outcome;
    }
    return this.isIOS ? 'ios' : 'unavailable';
  }

  setupNetworkStatus() {
    const update = () => {
      this.onStatusChange?.(navigator.onLine ? 'Offline Ready' : 'Offline Mode');
    };
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    if (!navigator.onLine) update();
  }

  /** Programmatically creates a crisp 180x180 PNG Apple Touch Icon for iOS Home Screen */
  injectAppleTouchIcon() {
    try {
      const size = 180;
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, size, size);

      /* Document sheet */
      ctx.fillStyle = '#FFFFFF';
      ctx.strokeStyle = '#E5E5EA';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.roundRect(40, 26, 100, 128, 12);
      ctx.fill();
      ctx.stroke();

      /* Subtle lines */
      ctx.fillStyle = '#E5E5EA';
      ctx.fillRect(54, 54, 46, 6);
      ctx.fillRect(54, 68, 68, 6);

      /* Red PDF Pill */
      ctx.fillStyle = '#DC2626';
      ctx.beginPath();
      ctx.roundRect(30, 96, 86, 38, 10);
      ctx.fill();

      ctx.fillStyle = '#FFFFFF';
      ctx.font = '800 25px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('PDF', 73, 116);

      const link = document.createElement('link');
      link.rel = 'apple-touch-icon';
      link.href = canvas.toDataURL('image/png');
      document.head.appendChild(link);
    } catch {
      /* Non-critical fallback */
    }
  }
}