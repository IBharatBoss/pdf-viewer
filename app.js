/* ==========================================================================
   Folio PDF — Main Controller (Final: Phase 1 + Phase 2 + Phase 3)
   Cleanly bridges OfflineDB, PWAManager, PDFRenderEngine & AnnotationEngine
   ========================================================================== */

import { OfflineDB, PWAManager } from './pwa-storage.js';
import { PDFRenderEngine } from './pdf-engine.js';
import { AnnotationEngine } from './ink-engine.js';

const IDLE_COLLAPSE_MS = 3000; // Exact 3.0 seconds after last touch

/* ==========================================================================
   STRICT 3-STATE DOCK CONTROLLER
   - State 1 (Reading: tool === 'none'): Auto-collapses 3s after last touch.
   - State 2 (Active Tool Lock: pencil/eraser ON): NEVER auto-collapses.
   - State 3 (Touching / Popover Open): Timer paused & reset on release.
   ========================================================================== */
class DockController {
  constructor(app) {
    this.app = app;
    this.shell = document.getElementById('dock-shell');
    this.fab = document.getElementById('dock-fab');
    this.fabDot = document.getElementById('fab-dot');
    this.popovers = {
      pencil: document.getElementById('popover-pencil'),
      eraser: document.getElementById('popover-eraser'),
      more: document.getElementById('popover-more'),
      jump: document.getElementById('popover-jump')
    };

    this.activeTool = 'none';
    this.openPopover = 'none';
    this.isCollapsed = false;
    this.isPointerDown = false;
    this.idleTimer = null;
    this.wheelDebounce = null;

    this.bindInteractionEvents();
  }

  canAutoCollapse() {
    if (!this.app.inReader) return false;
    if (this.isCollapsed) return false;
    if (this.activeTool !== 'none') return false;
    if (this.openPopover !== 'none') return false;
    if (this.isPointerDown) return false;
    return true;
  }

  clearTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  scheduleAutoCollapse() {
    this.clearTimer();
    if (!this.canAutoCollapse()) return;
    this.idleTimer = setTimeout(() => {
      if (this.canAutoCollapse()) this.collapse();
    }, IDLE_COLLAPSE_MS);
  }

  expand() {
    this.isCollapsed = false;
    this.shell.classList.remove('collapsed');
    this.fab.hidden = true;
    this.scheduleAutoCollapse();
  }

  collapse() {
    this.clearTimer();
    this.closeAllPopovers();
    this.isCollapsed = true;
    this.shell.classList.add('collapsed');
    this.fab.hidden = false;
    this.syncFabDot();
  }

  setTool(tool) {
    this.activeTool = tool;
    this.syncToolButtons();
    this.syncFabDot();

    if (tool !== 'none') {
      this.clearTimer();
      if (this.isCollapsed) this.expand();
    } else {
      this.closeAllPopovers();
      this.scheduleAutoCollapse();
    }

    this.app.onToolChanged(tool);
  }

  toggleTool(tool) {
    if (this.activeTool === tool) {
      this.setTool('none');
    } else {
      this.setTool(tool);
      this.togglePopover(tool, true);
    }
  }

  togglePopover(name, forceOpen = false) {
    const next = !forceOpen && this.openPopover === name ? 'none' : name;
    this.openPopover = next;

    Object.entries(this.popovers).forEach(([key, el]) => {
      el.hidden = key !== next;
    });

    if (next !== 'none') {
      this.clearTimer();
      if (next === 'jump') {
        const input = document.getElementById('page-jump-input');
        input.value = String(this.app.state.currentPage);
        input.max = String(this.app.state.totalPages);
        setTimeout(() => input.select(), 20);
      }
    } else {
      this.scheduleAutoCollapse();
    }
  }

  closeAllPopovers() {
    if (this.openPopover === 'none') return;
    this.openPopover = 'none';
    Object.values(this.popovers).forEach((el) => (el.hidden = true));
    this.scheduleAutoCollapse();
  }

  syncToolButtons() {
    const btnPencil = document.getElementById('btn-pencil');
    const btnEraser = document.getElementById('btn-eraser');
    const pencilOpts = document.getElementById('btn-pencil-opts');
    const eraserOpts = document.getElementById('btn-eraser-opts');

    const isPencil = this.activeTool === 'pencil';
    const isEraser = this.activeTool === 'eraser';

    btnPencil.classList.toggle('active', isPencil);
    btnPencil.setAttribute('aria-pressed', String(isPencil));
    pencilOpts.hidden = !isPencil;
    pencilOpts.style.background = this.app.state.pencil.color;

    btnEraser.classList.toggle('active', isEraser);
    btnEraser.setAttribute('aria-pressed', String(isEraser));
    eraserOpts.hidden = !isEraser;
    eraserOpts.textContent = this.app.state.eraser.mode === 'stroke' ? 'S' : 'P';
  }

  syncFabDot() {
    if (this.activeTool === 'pencil') {
      this.fabDot.hidden = false;
      this.fabDot.style.background = this.app.state.pencil.color;
    } else if (this.activeTool === 'eraser') {
      this.fabDot.hidden = false;
      this.fabDot.style.background = '#DC2626';
    } else {
      this.fabDot.hidden = true;
    }
  }

  bindInteractionEvents() {
    this.fab.addEventListener('click', (e) => {
      e.stopPropagation();
      this.expand();
    });

    const onPointerDown = (e) => {
      if (!this.app.inReader) return;
      this.isPointerDown = true;
      this.clearTimer();

      if (this.openPopover !== 'none' && !this.shell.contains(e.target)) {
        this.closeAllPopovers();
      }
    };

    const onPointerRelease = () => {
      if (!this.app.inReader) return;
      this.isPointerDown = false;
      this.scheduleAutoCollapse();
    };

    window.addEventListener('pointerdown', onPointerDown, { passive: true });
    window.addEventListener('pointerup', onPointerRelease, { passive: true });
    window.addEventListener('pointercancel', onPointerRelease, { passive: true });

    window.addEventListener('wheel', () => {
      if (!this.app.inReader || this.isCollapsed) return;
      this.clearTimer();
      clearTimeout(this.wheelDebounce);
      this.wheelDebounce = setTimeout(() => this.scheduleAutoCollapse(), 180);
    }, { passive: true });
  }
}

/* ==========================================================================
   MAIN APPLICATION CONTROLLER
   ========================================================================== */
class FolioApp {
  constructor() {
    this.db = new OfflineDB();
    this.inReader = false;
    this.wakeLock = null;
    this.toastTimer = null;
    this.pagePersistTimer = null;

    this.state = {
      docId: null,
      docName: '',
      docBytes: null,
      currentPage: 1,
      totalPages: 1,
      zoom: 1,
      fitMode: 'width',
      rotation: 0,
      viewMode: 'continuous',
      filter: 'white',
      bookmarks: [],
      pencil: {
        size: 10,
        opacity: 1,
        color: '#111111'
      },
      eraser: {
        mode: 'stroke',
        size: 18
      }
    };

    this.dock = new DockController(this);
    this.pdfEngine = new PDFRenderEngine(this);
    this.inkEngine = new AnnotationEngine(this);
    this.pwa = new PWAManager({
      onExternalFile: (file, source) => this.handleIncomingFile(file, source),
      onInstallAvailable: (mode) => this.updateInstallButton(mode),
      onStatusChange: (label) => this.updateStatusPill(label)
    });
  }

  async init() {
    this.bindHomeEvents();
    this.bindDockEvents();
    this.bindKeyboardShortcuts();
    this.bindVisibilityWakeLock();

    await this.db.init();
    await this.refreshLibrary();
    await this.pwa.init();
  }

  /* ---------------------- HOME & LIBRARY ---------------------- */
  bindHomeEvents() {
    const dropzone = document.getElementById('dropzone');
    const fileInput = document.getElementById('file-input');
    const btnInstall = document.getElementById('btn-install');
    const btnIosClose = document.getElementById('btn-ios-close');

    dropzone.addEventListener('click', () => fileInput.click());
    dropzone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        fileInput.click();
      }
    });

    fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0];
      if (file) this.handleIncomingFile(file, 'picker');
      fileInput.value = '';
    });

    ['dragenter', 'dragover'].forEach((evt) => {
      window.addEventListener(evt, (e) => {
        e.preventDefault();
        if (!this.inReader) dropzone.classList.add('drag-over');
      });
    });

    ['dragleave', 'drop'].forEach((evt) => {
      window.addEventListener(evt, (e) => {
        e.preventDefault();
        dropzone.classList.remove('drag-over');
      });
    });

    window.addEventListener('drop', (e) => {
      const file = e.dataTransfer?.files?.[0];
      if (file) this.handleIncomingFile(file, 'drop');
    });

    btnInstall.addEventListener('click', async () => {
      const result = await this.pwa.promptInstall();
      if (result === 'ios') {
        document.getElementById('ios-sheet').hidden = false;
      }
    });

    btnIosClose.addEventListener('click', () => {
      document.getElementById('ios-sheet').hidden = true;
    });
  }

  updateInstallButton(mode) {
    document.getElementById('btn-install').hidden = !mode;
  }

  updateStatusPill(label) {
    const pill = document.getElementById('offline-pill');
    pill.textContent = label;
    pill.hidden = !label;
  }

  async handleIncomingFile(file, source = 'picker') {
    const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
    if (!isPdf) {
      this.toast('Please select a valid PDF file');
      return;
    }

    try {
      const { meta, bytes } = await this.db.saveDocument(file);
      await this.refreshLibrary();
      await this.openDocument(meta, bytes);
      if (source === 'file_handler' || source === 'share_target') {
        this.toast(`Opened: ${meta.name}`);
      }
    } catch (err) {
      console.error('[Folio] Failed to open PDF:', err);
      this.toast('Could not open this PDF');
    }
  }

  async refreshLibrary() {
    const docs = await this.db.listDocuments();
    const section = document.getElementById('library-section');
    const list = document.getElementById('library-list');
    const count = document.getElementById('library-count');

    section.hidden = docs.length === 0;
    count.textContent = String(docs.length);
    list.innerHTML = '';

    docs.forEach((doc) => {
      const li = document.createElement('li');
      li.className = 'library-item';
      li.innerHTML = `
        <span class="lib-icon" aria-hidden="true">PDF</span>
        <div class="lib-info">
          <div class="lib-name"></div>
          <div class="lib-meta"></div>
        </div>
        <button class="lib-del" type="button" aria-label="Remove from library" title="Remove">
          <svg viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg>
        </button>
      `;

      li.querySelector('.lib-name').textContent = doc.name;
      li.querySelector('.lib-meta').textContent =
        `${this.formatBytes(doc.size)} · Page ${doc.currentPage || 1}/${doc.totalPages || 1}`;

      li.addEventListener('click', async (e) => {
        if (e.target.closest('.lib-del')) return;
        const record = await this.db.getDocument(doc.id);
        if (record) await this.openDocument(record.meta, record.bytes);
      });

      li.querySelector('.lib-del').addEventListener('click', async (e) => {
        e.stopPropagation();
        await this.db.deleteDocument(doc.id);
        await this.refreshLibrary();
        this.toast('Removed from offline library');
      });

      list.appendChild(li);
    });
  }

  async openDocument(meta, bytes) {
    this.state.docId = meta.id;
    this.state.docName = meta.name;
    this.state.docBytes = bytes;
    this.state.currentPage = meta.currentPage || 1;
    this.state.totalPages = meta.totalPages || 1;
    this.state.zoom = meta.zoom || 1;
    this.state.fitMode = meta.fitMode || 'width';
    this.state.rotation = meta.rotation || 0;
    this.state.viewMode = meta.viewMode || 'continuous';
    this.state.filter = meta.filter || 'white';
    this.state.bookmarks = Array.isArray(meta.bookmarks) ? [...meta.bookmarks] : [];

    this.inReader = true;
    document.getElementById('home-view').hidden = true;
    document.getElementById('reader-view').hidden = false;
    document.getElementById('doc-title-label').textContent = meta.name;

    this.applyFilter(this.state.filter, false);
    this.applyViewMode(this.state.viewMode, false);
    this.syncPageUI();
    this.syncZoomUI();
    this.renderBookmarksUI();
    this.dock.setTool('none');
    this.dock.expand();

    /* Initialize Ink Engine for this document BEFORE rendering PDF pages */
    this.inkEngine.loadDocument(meta.id);
    await this.pdfEngine.loadDocument(bytes, meta);
  }

  closeDocument() {
    clearTimeout(this.pagePersistTimer);
    this.dock.clearTimer();
    this.dock.setTool('none');
    this.dock.closeAllPopovers();
    this.pdfEngine.destroy();
    this.inkEngine.reset();

    this.inReader = false;
    this.state.docId = null;
    this.state.docBytes = null;

    document.getElementById('reader-view').hidden = true;
    document.getElementById('home-view').hidden = false;
    this.releaseWakeLock();
    this.refreshLibrary();
  }

  /* ---------------------- DOCK CONTROLS ---------------------- */
  bindDockEvents() {
    const on = (id, fn) => document.getElementById(id).addEventListener('click', fn);

    on('btn-home', () => this.closeDocument());
    on('btn-prev', () => this.goToPage(this.state.currentPage - 1));
    on('btn-next', () => this.goToPage(this.state.currentPage + 1));
    on('btn-page-jump', () => this.dock.togglePopover('jump'));

    on('btn-pencil', () => this.dock.toggleTool('pencil'));
    on('btn-pencil-opts', () => this.dock.togglePopover('pencil'));
    on('btn-eraser', () => this.dock.toggleTool('eraser'));
    on('btn-eraser-opts', () => this.dock.togglePopover('eraser'));

    on('btn-undo', () => this.inkEngine.undo());
    on('btn-redo', () => this.inkEngine.redo());
    on('btn-rotate', () => this.rotate90());
    on('btn-fullscreen', () => this.toggleFullscreen());
    on('btn-more', () => this.dock.togglePopover('more'));
    on('btn-collapse', () => this.dock.collapse());

    document.getElementById('page-jump-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const val = parseInt(document.getElementById('page-jump-input').value, 10);
      if (!Number.isNaN(val)) this.goToPage(val);
      this.dock.closeAllPopovers();
    });

    const pencilSize = document.getElementById('pencil-size');
    const pencilOpacity = document.getElementById('pencil-opacity');
    const customColor = document.getElementById('pencil-color-custom');

    pencilSize.addEventListener('input', () => {
      this.state.pencil.size = Number(pencilSize.value);
      document.getElementById('pencil-size-val').textContent = `${this.state.pencil.size}px`;
      this.inkEngine.updateStyle();
    });

    pencilOpacity.addEventListener('input', () => {
      const pct = Number(pencilOpacity.value);
      this.state.pencil.opacity = pct / 100;
      document.getElementById('pencil-opacity-val').textContent = `${pct}%`;
      this.inkEngine.updateStyle();
    });

    document.getElementById('pencil-swatches').addEventListener('click', (e) => {
      const btn = e.target.closest('.swatch[data-color]');
      if (!btn) return;
      this.setPencilColor(btn.dataset.color, btn);
    });

    customColor.addEventListener('input', () => {
      this.setPencilColor(customColor.value, customColor.closest('.swatch'));
    });

    document.getElementById('eraser-mode-group').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-eraser-mode]');
      if (!btn) return;
      this.state.eraser.mode = btn.dataset.eraserMode;
      document.querySelectorAll('#eraser-mode-group .seg-btn').forEach((b) =>
        b.classList.toggle('active', b === btn)
      );
      document.getElementById('eraser-size-row').hidden = this.state.eraser.mode === 'stroke';
      this.dock.syncToolButtons();
      this.inkEngine.updateStyle();
    });
    document.getElementById('eraser-size-row').hidden = true;

    const eraserSize = document.getElementById('eraser-size');
    eraserSize.addEventListener('input', () => {
      this.state.eraser.size = Number(eraserSize.value);
      document.getElementById('eraser-size-val').textContent = `${this.state.eraser.size}px`;
    });

    on('btn-clear-page', () => {
      this.inkEngine.clearCurrentPage();
      this.dock.closeAllPopovers();
    });

    on('btn-zoom-in', () => this.adjustZoom(0.2));
    on('btn-zoom-out', () => this.adjustZoom(-0.2));
    on('btn-fit-width', () => this.setFitMode('width'));
    on('btn-fit-page', () => this.setFitMode('page'));

    document.getElementById('view-mode-group').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-view-mode]');
      if (btn) this.applyViewMode(btn.dataset.viewMode, true);
    });

    document.getElementById('filter-group').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-filter-mode]');
      if (btn) this.applyFilter(btn.dataset.filterMode, true);
    });

    on('btn-toggle-bookmark', () => this.toggleCurrentBookmark());
    on('btn-wake-lock', () => this.toggleWakeLock());
    on('btn-export-pdf', () => {
      this.dock.closeAllPopovers();
      this.pdfEngine.exportAnnotatedPDF();
    });
  }

  setPencilColor(hex, activeEl) {
    this.state.pencil.color = hex;
    document.querySelectorAll('#pencil-swatches .swatch').forEach((el) =>
      el.classList.toggle('active', el === activeEl)
    );
    this.dock.syncToolButtons();
    this.dock.syncFabDot();
    this.inkEngine.updateStyle();
  }

  onToolChanged(tool) {
    this.inkEngine.setActiveTool(tool);
  }

  /* ---------------------- ENGINE SYNC CALLBACKS ---------------------- */

  goToPage(pageNum) {
    const target = Math.max(1, Math.min(this.state.totalPages, pageNum));
    this.state.currentPage = target;
    this.syncPageUI();
    this.renderBookmarksUI();
    this.persistMeta({ currentPage: target });
    this.pdfEngine.goToPage(target);
  }

  onPageChangedFromScroll(pageNum) {
    this.state.currentPage = pageNum;
    this.syncPageUI();
    this.renderBookmarksUI();
    clearTimeout(this.pagePersistTimer);
    this.pagePersistTimer = setTimeout(() => {
      this.persistMeta({ currentPage: pageNum });
    }, 350);
  }

  onZoomChangedFromEngine(zoom, fitMode) {
    this.state.zoom = zoom;
    this.state.fitMode = fitMode;
    this.syncZoomUI();
    this.persistMeta({ zoom, fitMode });
  }

  syncPageUI() {
    document.getElementById('page-current').textContent = String(this.state.currentPage);
    document.getElementById('page-total').textContent = String(this.state.totalPages);
    document.getElementById('btn-prev').disabled = this.state.currentPage <= 1;
    document.getElementById('btn-next').disabled = this.state.currentPage >= this.state.totalPages;
  }

  rotate90() {
    this.state.rotation = (this.state.rotation + 90) % 360;
    this.persistMeta({ rotation: this.state.rotation });
    this.pdfEngine.setRotation(this.state.rotation);
    this.toast(`Rotated ${this.state.rotation}°`);
  }

  adjustZoom(delta) {
    const baseZoom = this.pdfEngine.zoom;
    this.state.fitMode = 'manual';
    this.state.zoom = Math.max(0.4, Math.min(3.0, +(baseZoom + delta).toFixed(2)));
    this.syncZoomUI();
    this.persistMeta({ zoom: this.state.zoom, fitMode: 'manual' });
    this.pdfEngine.setZoom(this.state.zoom, 'manual');
  }

  setFitMode(mode) {
    this.state.fitMode = mode;
    if (mode === 'width') this.state.zoom = 1;
    this.syncZoomUI();
    this.persistMeta({ fitMode: mode, zoom: this.state.zoom });
    this.pdfEngine.setZoom(this.state.zoom, mode);
  }

  syncZoomUI() {
    document.getElementById('btn-fit-width').classList.toggle('active', this.state.fitMode === 'width');
    document.getElementById('btn-fit-page').classList.toggle('active', this.state.fitMode === 'page');
    document.getElementById('zoom-label').textContent =
      this.state.fitMode === 'manual'
        ? `${Math.round(this.state.zoom * 100)}%`
        : this.state.fitMode === 'width' ? 'Fit Width' : 'Fit Page';
  }

  applyViewMode(mode, persist = true) {
    this.state.viewMode = mode;
    document.getElementById('pdf-viewport').dataset.view = mode;
    document.querySelectorAll('#view-mode-group .seg-btn').forEach((b) =>
      b.classList.toggle('active', b.dataset.viewMode === mode)
    );
    if (persist) this.persistMeta({ viewMode: mode });
    this.pdfEngine.setViewMode(mode);
  }

  applyFilter(mode, persist = true) {
    this.state.filter = mode;
    document.getElementById('pdf-viewport').dataset.filter = mode;
    document.querySelectorAll('#filter-group .seg-btn').forEach((b) =>
      b.classList.toggle('active', b.dataset.filterMode === mode)
    );
    if (persist) this.persistMeta({ filter: mode });
  }

  /* ---------------------- BOOKMARKS ---------------------- */
  toggleCurrentBookmark() {
    const p = this.state.currentPage;
    const idx = this.state.bookmarks.indexOf(p);
    if (idx >= 0) {
      this.state.bookmarks.splice(idx, 1);
      this.toast(`Removed bookmark p.${p}`);
    } else {
      this.state.bookmarks.push(p);
      this.state.bookmarks.sort((a, b) => a - b);
      this.toast(`Bookmarked page ${p}`);
    }
    this.persistMeta({ bookmarks: this.state.bookmarks });
    this.renderBookmarksUI();
    this.pdfEngine.syncBookmarkIndicators();
  }

  renderBookmarksUI() {
    const list = document.getElementById('bookmarks-list');
    const btn = document.getElementById('btn-toggle-bookmark');
    const isBookmarked = this.state.bookmarks.includes(this.state.currentPage);
    btn.textContent = isBookmarked ? '✓ Bookmarked' : '+ Bookmark Page';

    list.innerHTML = '';
    if (this.state.bookmarks.length === 0) {
      list.innerHTML = '<span class="empty-hint">No bookmarks yet</span>';
      return;
    }

    this.state.bookmarks.forEach((p) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `bm-chip${p === this.state.currentPage ? ' current' : ''}`;
      chip.textContent = `p.${p}`;
      chip.addEventListener('click', () => {
        this.goToPage(p);
        this.dock.closeAllPopovers();
      });
      list.appendChild(chip);
    });
  }

  /* ---------------------- FULLSCREEN & WAKE LOCK ---------------------- */
  async toggleFullscreen() {
    const el = document.documentElement;
    if (!document.fullscreenEnabled && !el.requestFullscreen) {
      this.toast('Install to Home Screen for fullscreen on iPhone');
      return;
    }
    try {
      if (!document.fullscreenElement) await el.requestFullscreen();
      else await document.exitFullscreen();
    } catch {
      this.toast('Fullscreen unavailable in this browser');
    }
  }

  async toggleWakeLock() {
    const btn = document.getElementById('btn-wake-lock');
    if (this.wakeLock) {
      await this.releaseWakeLock();
      this.toast('Screen Sleep: Normal');
      return;
    }
    if (!('wakeLock' in navigator)) {
      this.toast('Keep Awake not supported here');
      return;
    }
    try {
      this.wakeLock = await navigator.wakeLock.request('screen');
      btn.classList.add('active');
      this.toast('Screen will stay awake');
    } catch {
      this.toast('Could not activate Keep Awake');
    }
  }

  async releaseWakeLock() {
    if (this.wakeLock) {
      try { await this.wakeLock.release(); } catch {}
      this.wakeLock = null;
    }
    document.getElementById('btn-wake-lock').classList.remove('active');
  }

  bindVisibilityWakeLock() {
    document.addEventListener('visibilitychange', async () => {
      if (document.visibilityState === 'visible' && this.inReader &&
          document.getElementById('btn-wake-lock').classList.contains('active')) {
        try { this.wakeLock = await navigator.wakeLock.request('screen'); } catch {}
      }
    });
  }

  /* ---------------------- KEYBOARD SHORTCUTS ---------------------- */
  bindKeyboardShortcuts() {
    window.addEventListener('keydown', (e) => {
      if (!this.inReader) return;
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;

      const key = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && key === 'z') {
        e.preventDefault();
        if (e.shiftKey) this.inkEngine.redo();
        else this.inkEngine.undo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && key === 'y') {
        e.preventDefault();
        this.inkEngine.redo();
        return;
      }

      if (key === 'arrowleft') this.goToPage(this.state.currentPage - 1);
      else if (key === 'arrowright') this.goToPage(this.state.currentPage + 1);
      else if (key === 'p') this.dock.toggleTool('pencil');
      else if (key === 'e') this.dock.toggleTool('eraser');
      else if (key === 'r') this.rotate90();
      else if (key === 'f') this.toggleFullscreen();
      else if (key === 'h') this.dock.isCollapsed ? this.dock.expand() : this.dock.collapse();
      else if (key === 'b') this.toggleCurrentBookmark();
      else if (key === 'escape') {
        if (this.dock.openPopover !== 'none') this.dock.closeAllPopovers();
        else if (this.dock.activeTool !== 'none') this.dock.setTool('none');
      }
    });
  }

  /* ---------------------- HELPERS ---------------------- */
  persistMeta(patch) {
    if (this.state.docId) {
      this.db.updateMeta(this.state.docId, patch).catch(() => {});
    }
  }

  toast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => el.classList.remove('show'), 2100);
  }

  formatBytes(bytes = 0) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1048576) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${(bytes / 1048576).toFixed(1)} MB`;
  }
}

const app = new FolioApp();
window.FolioApp = app;
app.init();