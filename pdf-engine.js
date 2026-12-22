/* ==========================================================================
   Folio PDF — Phase 2 + Phase 3: Zero-Hang Virtualized PDF Engine & Vector Exporter
   - IntersectionObserver lazy rendering + strict LRU memory cap (7 mobile / 11 desktop)
   - Active renderTask cancellation on fast scroll (zero lag on 1,000+ page PDFs)
   - Smooth 2-Finger Pan + Pinch-to-Zoom (works seamlessly even while Pencil/Eraser is ON)
   - Multi-Page Vector Annotated PDF Export via pdf-lib (Download + Mobile Share Sheet)
   ========================================================================== */

const PDFJS_WORKER_URL =
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

export class PDFRenderEngine {
  constructor(app) {
    this.app = app;
    this.viewport = document.getElementById('pdf-viewport');
    this.container = document.getElementById('pages-container');

    this.pdfDoc = null;
    this.totalPages = 0;
    this.docToken = 0;
    this.isExporting = false;

    /* Layout & View State */
    this.rotation = 0;
    this.zoom = 1;
    this.fitMode = 'width';
    this.viewMode = 'continuous';
    this.defaultBase = { width: 595, height: 842, rotate: 0 };

    /* Virtualization & Strict LRU State */
    this.isMobile = window.matchMedia('(max-width: 768px), (pointer: coarse)').matches;
    this.maxActivePages = this.isMobile ? 7 : 11;
    this.maxCanvasPixels = this.isMobile ? 8_000_000 : 14_000_000;

    this.slots = new Map();
    this.pageMetrics = new Map();
    this.pageProxies = new Map();
    this.renderTasks = new Map();
    this.renderedPages = new Set();
    this.visiblePages = new Set();
    this.lruMap = new Map();

    /* Gesture & Observer State */
    this.observer = null;
    this.resizeObserver = null;
    this.resizeTimer = null;
    this.scrollRaf = null;
    this.programmaticScrollUntil = 0;
    this.isPinching = false;
    this.pinchState = null;
    this.swipeState = null;
    this.wheelZoomTimer = null;

    this.bindViewportEvents();
  }

  /* ---------------------- PUBLIC LIFECYCLE ---------------------- */

  async loadDocument(bytes, meta) {
    this.destroy();
    const token = ++this.docToken;

    this.rotation = meta.rotation || 0;
    this.zoom = meta.zoom || 1;
    this.fitMode = meta.fitMode || 'width';
    this.viewMode = meta.viewMode || 'continuous';

    this.showLoadingSkeleton();

    try {
      const pdfjsLib = await this.ensurePdfJs();
      if (token !== this.docToken) return;

      pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;

      /* Clone bytes so Worker transfer never detaches app.state.docBytes (needed for Export) */
      const safeData = new Uint8Array(bytes.slice(0));
      const loadingTask = pdfjsLib.getDocument({
        data: safeData,
        cMapPacked: true,
        isEvalSupported: false
      });

      const pdfDoc = await loadingTask.promise;
      if (token !== this.docToken) {
        pdfDoc.destroy?.();
        return;
      }

      this.pdfDoc = pdfDoc;
      this.totalPages = pdfDoc.numPages;

      const firstPage = await pdfDoc.getPage(1);
      if (token !== this.docToken) return;

      const baseVp = firstPage.getViewport({ scale: 1, rotation: 0 });
      this.defaultBase = {
        width: baseVp.width,
        height: baseVp.height,
        rotate: firstPage.rotate || 0
      };
      this.pageMetrics.set(1, { ...this.defaultBase });
      this.pageProxies.set(1, firstPage);

      const startPage = Math.max(1, Math.min(this.totalPages, meta.currentPage || 1));
      this.app.state.totalPages = this.totalPages;
      this.app.state.currentPage = startPage;
      this.app.syncPageUI();
      this.app.syncZoomUI();
      this.app.renderBookmarksUI();
      this.app.persistMeta({ totalPages: this.totalPages, currentPage: startPage });

      this.buildPageSlots();
      this.applyViewModeVisibility();
      this.syncBookmarkIndicators();
      this.setupIntersectionObserver();

      this.goToPage(startPage, { instant: true });
    } catch (err) {
      if (token !== this.docToken) return;
      console.error('[Folio PDF] Load error:', err);
      this.container.innerHTML = '';
      if (err?.name === 'PasswordException') {
        this.app.toast('Password-protected PDFs are not supported yet');
      } else {
        this.app.toast('Failed to open PDF — file may be corrupted');
      }
    }
  }

  destroy() {
    this.docToken++;
    clearTimeout(this.resizeTimer);
    clearTimeout(this.wheelZoomTimer);
    if (this.scrollRaf) {
      cancelAnimationFrame(this.scrollRaf);
      this.scrollRaf = null;
    }

    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }

    for (const task of this.renderTasks.values()) {
      try { task.cancel(); } catch {}
    }
    this.renderTasks.clear();

    for (const pageNum of this.renderedPages) {
      this.clearSlotCanvas(pageNum);
    }
    this.renderedPages.clear();
    this.visiblePages.clear();
    this.lruMap.clear();

    for (const proxy of this.pageProxies.values()) {
      try { proxy.cleanup(); } catch {}
    }
    this.pageProxies.clear();
    this.pageMetrics.clear();
    this.slots.clear();

    if (this.pdfDoc) {
      try { this.pdfDoc.destroy(); } catch {}
      this.pdfDoc = null;
    }

    this.totalPages = 0;
    this.container.style.transform = '';
    this.container.innerHTML = '';
  }

  /* ---------------------- NAVIGATION, ROTATION, ZOOM, VIEW MODE ---------------------- */

  goToPage(pageNum, { instant = false } = {}) {
    if (!this.pdfDoc) return;
    const target = Math.max(1, Math.min(this.totalPages, pageNum));
    this.app.state.currentPage = target;

    if (this.viewMode === 'single') {
      this.applyViewModeVisibility();
      this.viewport.scrollTo({ top: 0, left: 0, behavior: 'auto' });
      this.queueRender(target, true);
      if (target + 1 <= this.totalPages) this.queueRender(target + 1, false);
      if (target - 1 >= 1) this.queueRender(target - 1, false);
      return;
    }

    const slot = this.slots.get(target);
    if (!slot) return;

    this.programmaticScrollUntil = Date.now() + (instant ? 120 : 520);
    slot.scrollIntoView({
      behavior: instant ? 'auto' : 'smooth',
      block: 'start',
      inline: 'nearest'
    });
    this.queueRender(target, true);
  }

  setRotation(deg) {
    this.rotation = ((deg % 360) + 360) % 360;
    if (!this.pdfDoc) return;
    this.relayoutAllPages(true);
  }

  setZoom(zoom, fitMode) {
    this.zoom = Math.max(0.4, Math.min(3.0, zoom));
    this.fitMode = fitMode || this.fitMode;
    if (!this.pdfDoc) return;
    this.relayoutAllPages(true);
  }

  setViewMode(mode) {
    this.viewMode = mode === 'single' ? 'single' : 'continuous';
    if (!this.pdfDoc) return;
    this.applyViewModeVisibility();
    this.relayoutAllPages(false);
    this.goToPage(this.app.state.currentPage, { instant: true });
  }

  syncBookmarkIndicators() {
    const bookmarked = new Set(this.app.state.bookmarks || []);
    for (const [pageNum, slot] of this.slots.entries()) {
      slot.classList.toggle('is-bookmarked', bookmarked.has(pageNum));
    }
  }

  getPageGeometry(pageNum) {
    const slot = this.slots.get(pageNum);
    if (!slot) return null;
    const m = this.pageMetrics.get(pageNum) || this.defaultBase;
    const totalRot = (m.rotate + this.rotation) % 360;
    return {
      slot,
      width: parseFloat(slot.style.width) || slot.clientWidth,
      height: parseFloat(slot.style.height) || slot.clientHeight,
      baseWidth: m.width,
      baseHeight: m.height,
      rotation: totalRot
    };
  }

  /* ---------------------- MULTI-PAGE ANNOTATED VECTOR PDF EXPORT ---------------------- */

  async exportAnnotatedPDF() {
    if (this.isExporting) return;
    if (!this.app.state.docBytes || !this.app.state.docId) {
      this.app.toast('Open a PDF first');
      return;
    }

    this.isExporting = true;
    this.app.toast('Exporting annotated PDF…');

    try {
      const PDFLib = await this.ensurePdfLib();
      const { PDFDocument, rgb, degrees, LineCapStyle } = PDFLib;

      /* Load original PDF safely from non-detached ArrayBuffer */
      const pdfDoc = await PDFDocument.load(this.app.state.docBytes.slice(0), {
        ignoreEncryption: true
      });

      /* Gather all strokes across every page from IndexedDB + live memory */
      const allStrokes = await this.app.db.getAllDocStrokes(this.app.state.docId);
      if (this.app.inkEngine?.pageStrokes) {
        for (const [pageNum, strokes] of this.app.inkEngine.pageStrokes.entries()) {
          if (strokes && strokes.length > 0) {
            allStrokes.set(pageNum, strokes);
          } else {
            allStrokes.delete(pageNum);
          }
        }
      }

      const pages = pdfDoc.getPages();

      /* Embed smooth vector paths onto every annotated page */
      for (let i = 0; i < pages.length; i++) {
        const pageNum = i + 1;
        const page = pages[i];

        /* Preserve user's chosen rotation cleanly if document was rotated */
        if (this.rotation !== 0) {
          const nativeRot = page.getRotation().angle || 0;
          page.setRotation(degrees((nativeRot + this.rotation) % 360));
        }

        const strokes = allStrokes.get(pageNum);
        if (!strokes || strokes.length === 0) continue;

        /* Use CropBox (falling back to MediaBox) so coordinates match PDF.js viewport 1:1 */
        const box = page.getCropBox?.() || page.getMediaBox();
        const boxX = box.x || 0;
        const boxY = box.y || 0;
        const boxW = box.width;
        const boxH = box.height;

        for (const stroke of strokes) {
          const pts = stroke.points;
          if (!pts || pts.length === 0) continue;

          const color = this.hexToPdfRgb(stroke.color, rgb);
          const opacity = stroke.opacity ?? 1;
          const borderWidth = Math.max(0.5, (stroke.sizeNorm || 0.0125) * boxW);

          if (pts.length === 1) {
            const cx = boxX + pts[0][0] * boxW;
            const cy = boxY + (1 - pts[0][1]) * boxH;
            page.drawCircle({
              x: cx,
              y: cy,
              size: borderWidth * 0.5,
              color,
              opacity
            });
            continue;
          }

          /* Build smooth SVG Quadratic Bézier path anchored at CropBox top-left (boxX, boxY + boxH) */
          const svgPath = this.buildSmoothSvgPath(pts, boxW, boxH);
          if (!svgPath) continue;

          page.drawSvgPath(svgPath, {
            x: boxX,
            y: boxY + boxH,
            borderColor: color,
            borderWidth,
            borderOpacity: opacity,
            borderLineCap: LineCapStyle?.Round ?? 1
          });
        }
      }

      const savedBytes = await pdfDoc.save({ useObjectStreams: true });
      const baseName = (this.app.state.docName || 'Document').replace(/\.pdf$/i, '');
      const outName = `${baseName}_annotated.pdf`;
      const pdfBlob = new Blob([savedBytes], { type: 'application/pdf' });
      const pdfFile = new File([pdfBlob], outName, { type: 'application/pdf' });

      /* Prefer Native Share Sheet on Mobile; seamless download fallback everywhere else */
      let shared = false;
      if (this.isMobile && navigator.canShare && navigator.canShare({ files: [pdfFile] })) {
        try {
          await navigator.share({
            files: [pdfFile],
            title: outName
          });
          shared = true;
          this.app.toast('PDF shared');
        } catch (shareErr) {
          if (shareErr?.name === 'AbortError') {
            shared = true; // User dismissed share sheet intentionally
          }
        }
      }

      if (!shared) {
        const url = URL.createObjectURL(pdfBlob);
        const a = document.createElement('a');
        a.href = url;
        a.download = outName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
        this.app.toast(`Downloaded ${outName}`);
      }
    } catch (err) {
      console.error('[Folio Export] Error:', err);
      this.app.toast('Export failed — check offline cache or PDF permissions');
    } finally {
      this.isExporting = false;
    }
  }

  buildSmoothSvgPath(pts, boxW, boxH) {
    if (pts.length < 2) return '';
    const f = (n) => Number(n.toFixed(2));
    const x0 = pts[0][0] * boxW;
    const y0 = pts[0][1] * boxH;
    let d = `M ${f(x0)} ${f(y0)}`;

    if (pts.length === 2) {
      d += ` L ${f(pts[1][0] * boxW)} ${f(pts[1][1] * boxH)}`;
      return d;
    }

    let prevX = x0;
    let prevY = y0;
    for (let i = 1; i < pts.length - 1; i++) {
      const currX = pts[i][0] * boxW;
      const currY = pts[i][1] * boxH;
      const midX = (prevX + currX) * 0.5;
      const midY = (prevY + currY) * 0.5;
      d += ` Q ${f(prevX)} ${f(prevY)} ${f(midX)} ${f(midY)}`;
      prevX = currX;
      prevY = currY;
    }

    const lastX = pts[pts.length - 1][0] * boxW;
    const lastY = pts[pts.length - 1][1] * boxH;
    d += ` Q ${f(prevX)} ${f(prevY)} ${f(lastX)} ${f(lastY)}`;
    return d;
  }

  hexToPdfRgb(hex, rgbFn) {
    const clean = (hex || '#111111').replace('#', '');
    const full = clean.length === 3
      ? clean.split('').map((c) => c + c).join('')
      : clean.padEnd(6, '0');
    const r = parseInt(full.slice(0, 2), 16) / 255;
    const g = parseInt(full.slice(2, 4), 16) / 255;
    const b = parseInt(full.slice(4, 6), 16) / 255;
    return rgbFn(
      Number.isFinite(r) ? r : 0.07,
      Number.isFinite(g) ? g : 0.07,
      Number.isFinite(b) ? b : 0.07
    );
  }

  /* ---------------------- SLOT BUILDING & LAYOUT MATH ---------------------- */

  buildPageSlots() {
    this.container.innerHTML = '';
    this.slots.clear();

    const frag = document.createDocumentFragment();
    for (let p = 1; p <= this.totalPages; p++) {
      const slot = document.createElement('div');
      slot.className = 'pdf-page-slot';
      slot.dataset.page = String(p);

      const inner = document.createElement('div');
      inner.className = 'pdf-page-inner';

      const flag = document.createElement('span');
      flag.className = 'page-bookmark-flag';
      flag.setAttribute('aria-hidden', 'true');

      const numBadge = document.createElement('span');
      numBadge.className = 'page-slot-num';
      numBadge.textContent = String(p);

      inner.appendChild(flag);
      inner.appendChild(numBadge);
      slot.appendChild(inner);

      this.sizeSlot(slot, p);
      this.slots.set(p, slot);
      frag.appendChild(slot);
    }

    this.container.appendChild(frag);
  }

  computePageLayout(pageNum) {
    const m = this.pageMetrics.get(pageNum) || this.defaultBase;
    const totalRot = (m.rotate + this.rotation) % 360;
    const swapped = totalRot === 90 || totalRot === 270;
    const rotW = swapped ? m.height : m.width;
    const rotH = swapped ? m.width : m.height;

    const padX = this.isMobile ? 16 : 44;
    const padY = this.isMobile ? 96 : 116;
    const availW = Math.max(240, this.viewport.clientWidth - padX);
    const availH = Math.max(260, this.viewport.clientHeight - padY);

    const fitWidthScale = availW / rotW;
    const fitPageScale = Math.min(availW / rotW, availH / rotH);

    let cssScale;
    if (this.fitMode === 'page') {
      cssScale = fitPageScale;
      if (pageNum === this.app.state.currentPage) {
        this.zoom = +(fitPageScale / fitWidthScale).toFixed(2);
      }
    } else if (this.fitMode === 'width') {
      cssScale = fitWidthScale;
      if (pageNum === this.app.state.currentPage) {
        this.zoom = 1;
      }
    } else {
      cssScale = fitWidthScale * this.zoom;
    }

    return {
      totalRot,
      cssScale,
      cssWidth: Math.round(rotW * cssScale),
      cssHeight: Math.round(rotH * cssScale)
    };
  }

  sizeSlot(slot, pageNum) {
    const { cssWidth, cssHeight, totalRot } = this.computePageLayout(pageNum);
    slot.style.width = `${cssWidth}px`;
    slot.style.height = `${cssHeight}px`;
    slot.dataset.rotation = String(totalRot);
    return { cssWidth, cssHeight, totalRot };
  }

  applyViewModeVisibility() {
    const current = this.app.state.currentPage;
    for (const [pageNum, slot] of this.slots.entries()) {
      slot.hidden = this.viewMode === 'single' && pageNum !== current;
    }
  }

  relayoutAllPages(preserveAnchor = true) {
    if (!this.pdfDoc) return;
    const anchorPage = this.app.state.currentPage;

    for (const task of this.renderTasks.values()) {
      try { task.cancel(); } catch {}
    }
    this.renderTasks.clear();

    for (const pageNum of [...this.renderedPages]) {
      this.clearSlotCanvas(pageNum);
    }
    this.renderedPages.clear();
    this.lruMap.clear();

    for (const [pageNum, slot] of this.slots.entries()) {
      const { cssWidth, cssHeight, totalRot } = this.sizeSlot(slot, pageNum);
      this.app.inkEngine?.onPageResized?.(pageNum, slot, cssWidth, cssHeight, totalRot);
    }

    this.app.inkEngine?.onLayoutChanged?.();

    if (preserveAnchor) {
      this.goToPage(anchorPage, { instant: true });
    }

    if (this.viewMode === 'single') {
      this.queueRender(anchorPage, true);
    } else {
      for (const p of this.visiblePages) {
        this.queueRender(p, p === anchorPage);
      }
    }
  }

  /* ---------------------- VIRTUALIZED INTERSECTION + LRU ENGINE ---------------------- */

  setupIntersectionObserver() {
    if (this.observer) this.observer.disconnect();

    this.observer = new IntersectionObserver(
      (entries) => {
        if (!this.pdfDoc || this.viewMode === 'single') return;

        for (const entry of entries) {
          const pageNum = Number(entry.target.dataset.page);
          if (!pageNum) continue;

          if (entry.isIntersecting) {
            this.visiblePages.add(pageNum);
            this.queueRender(pageNum, pageNum === this.app.state.currentPage);
          } else {
            this.visiblePages.delete(pageNum);
            const task = this.renderTasks.get(pageNum);
            if (task) {
              try { task.cancel(); } catch {}
              this.renderTasks.delete(pageNum);
            }
          }
        }
      },
      {
        root: this.viewport,
        rootMargin: this.isMobile ? '650px 0px 650px 0px' : '950px 0px 950px 0px',
        threshold: 0.01
      }
    );

    for (const slot of this.slots.values()) {
      this.observer.observe(slot);
    }
  }

  touchLRU(pageNum) {
    this.lruMap.delete(pageNum);
    this.lruMap.set(pageNum, Date.now());
  }

  evictIfNeeded(protectPageNum) {
    if (this.renderedPages.size <= this.maxActivePages) return;

    for (const candidate of this.lruMap.keys()) {
      if (this.renderedPages.size <= this.maxActivePages) break;
      if (candidate === protectPageNum) continue;
      if (candidate === this.app.state.currentPage) continue;
      if (this.viewMode === 'continuous' && this.visiblePages.has(candidate)) continue;

      this.evictPage(candidate);
    }
  }

  evictPage(pageNum) {
    const task = this.renderTasks.get(pageNum);
    if (task) {
      try { task.cancel(); } catch {}
      this.renderTasks.delete(pageNum);
    }

    this.clearSlotCanvas(pageNum);
    this.renderedPages.delete(pageNum);
    this.lruMap.delete(pageNum);

    const proxy = this.pageProxies.get(pageNum);
    if (proxy && pageNum !== 1) {
      try { proxy.cleanup(); } catch {}
      this.pageProxies.delete(pageNum);
    }

    this.app.inkEngine?.onPageEvicted?.(pageNum);
  }

  clearSlotCanvas(pageNum) {
    const slot = this.slots.get(pageNum);
    if (!slot) return;
    const canvas = slot.querySelector('.pdf-page-canvas');
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
      canvas.remove();
    }
    slot.classList.remove('rendered');
  }

  async queueRender(pageNum, priority = false) {
    if (!this.pdfDoc || pageNum < 1 || pageNum > this.totalPages) return;

    if (this.renderedPages.has(pageNum)) {
      this.touchLRU(pageNum);
      return;
    }

    if (this.renderTasks.has(pageNum)) return;

    const token = this.docToken;
    const slot = this.slots.get(pageNum);
    if (!slot) return;

    try {
      let page = this.pageProxies.get(pageNum);
      if (!page) {
        page = await this.pdfDoc.getPage(pageNum);
        if (token !== this.docToken) return;
        this.pageProxies.set(pageNum, page);
      }

      if (!this.pageMetrics.has(pageNum)) {
        const vp1 = page.getViewport({ scale: 1, rotation: 0 });
        const actual = { width: vp1.width, height: vp1.height, rotate: page.rotate || 0 };
        this.pageMetrics.set(pageNum, actual);
        if (
          Math.abs(actual.width - this.defaultBase.width) > 2 ||
          Math.abs(actual.height - this.defaultBase.height) > 2 ||
          actual.rotate !== this.defaultBase.rotate
        ) {
          this.sizeSlot(slot, pageNum);
        }
      }

      if (
        !priority &&
        this.viewMode === 'continuous' &&
        !this.visiblePages.has(pageNum) &&
        pageNum !== this.app.state.currentPage
      ) {
        return;
      }

      const { cssWidth, cssHeight, cssScale, totalRot } = this.computePageLayout(pageNum);
      slot.style.width = `${cssWidth}px`;
      slot.style.height = `${cssHeight}px`;

      const rawDpr = window.devicePixelRatio || 1;
      let dpr = Math.min(rawDpr, this.isMobile ? 2 : 2.25);
      const estPixels = cssWidth * cssHeight * dpr * dpr;
      if (estPixels > this.maxCanvasPixels) {
        dpr = Math.max(1, Math.sqrt(this.maxCanvasPixels / (cssWidth * cssHeight)));
      }

      const renderViewport = page.getViewport({
        scale: cssScale * dpr,
        rotation: totalRot
      });

      const canvas = document.createElement('canvas');
      canvas.className = 'pdf-page-canvas';
      canvas.width = Math.max(1, Math.floor(renderViewport.width));
      canvas.height = Math.max(1, Math.floor(renderViewport.height));
      canvas.style.width = `${cssWidth}px`;
      canvas.style.height = `${cssHeight}px`;

      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      const renderTask = page.render({
        canvasContext: ctx,
        viewport: renderViewport,
        intent: 'display'
      });

      this.renderTasks.set(pageNum, renderTask);
      await renderTask.promise;

      if (token !== this.docToken) {
        canvas.width = 0;
        canvas.height = 0;
        return;
      }

      this.renderTasks.delete(pageNum);

      const inner = slot.querySelector('.pdf-page-inner');
      const oldCanvas = inner.querySelector('.pdf-page-canvas');
      if (oldCanvas) {
        oldCanvas.width = 0;
        oldCanvas.height = 0;
        oldCanvas.remove();
      }
      inner.prepend(canvas);
      slot.classList.add('rendered');

      this.renderedPages.add(pageNum);
      this.touchLRU(pageNum);
      this.evictIfNeeded(pageNum);

      this.app.inkEngine?.attachPageLayer?.(pageNum, slot, cssWidth, cssHeight, totalRot);
    } catch (err) {
      this.renderTasks.delete(pageNum);
      if (err?.name === 'RenderingCancelledException') return;
      console.warn(`[Folio PDF] Page ${pageNum} render warning:`, err);
    }
  }

  /* ---------------------- SCROLL SYNC, 2-FINGER PAN + PINCH & RESIZE ---------------------- */

  bindViewportEvents() {
    this.viewport.addEventListener('scroll', () => {
      if (!this.pdfDoc || this.viewMode === 'single') return;
      if (Date.now() < this.programmaticScrollUntil) return;
      if (this.scrollRaf) return;

      this.scrollRaf = requestAnimationFrame(() => {
        this.scrollRaf = null;
        this.detectCurrentPageFromScroll();
      });
    }, { passive: true });

    this.resizeObserver = new ResizeObserver(() => {
      if (!this.pdfDoc) return;
      this.isMobile = window.matchMedia('(max-width: 768px), (pointer: coarse)').matches;
      this.maxActivePages = this.isMobile ? 7 : 11;

      clearTimeout(this.resizeTimer);
      this.resizeTimer = setTimeout(() => {
        if (this.pdfDoc) this.relayoutAllPages(true);
      }, 150);
    });
    this.resizeObserver.observe(this.viewport);

    /* Unified Two-Finger Pan (Scroll) + Pinch-to-Zoom (works seamlessly even with Pencil/Eraser active) */
    this.viewport.addEventListener('touchstart', (e) => {
      if (!this.pdfDoc) return;

      if (e.touches.length === 2) {
        this.isPinching = true;
        this.swipeState = null;
        const dist = this.touchDistance(e.touches[0], e.touches[1]);
        const mid = this.touchMidpoint(e.touches[0], e.touches[1]);
        this.pinchState = {
          startDist: Math.max(10, dist),
          startZoom: this.zoom,
          ratio: 1,
          lastMidX: mid.x,
          lastMidY: mid.y,
          didZoom: false
        };
        this.container.style.transformOrigin = 'center top';
      } else if (
        e.touches.length === 1 &&
        this.viewMode === 'single' &&
        this.app.dock.activeTool === 'none'
      ) {
        const t = e.touches[0];
        this.swipeState = { x: t.clientX, y: t.clientY, time: Date.now() };
      }
    }, { passive: true });

    this.viewport.addEventListener('touchmove', (e) => {
      if (!this.isPinching || e.touches.length !== 2 || !this.pinchState) return;
      e.preventDefault();

      /* 1. Smooth 2-Finger Pan/Scroll */
      const mid = this.touchMidpoint(e.touches[0], e.touches[1]);
      const dx = mid.x - this.pinchState.lastMidX;
      const dy = mid.y - this.pinchState.lastMidY;
      this.viewport.scrollLeft -= dx;
      this.viewport.scrollTop -= dy;
      this.pinchState.lastMidX = mid.x;
      this.pinchState.lastMidY = mid.y;

      /* 2. Smooth Pinch-to-Zoom (deadzone prevents accidental zoom during 2-finger scroll) */
      const dist = this.touchDistance(e.touches[0], e.touches[1]);
      const rawRatio = dist / this.pinchState.startDist;
      if (this.pinchState.didZoom || Math.abs(rawRatio - 1) > 0.08) {
        this.pinchState.didZoom = true;
        const clampedZoom = Math.max(0.4, Math.min(3.0, this.pinchState.startZoom * rawRatio));
        const visualRatio = clampedZoom / this.pinchState.startZoom;
        this.pinchState.ratio = visualRatio;
        this.container.style.transform = `scale(${visualRatio.toFixed(3)})`;
      }
    }, { passive: false });

    const endTouch = (e) => {
      if (this.isPinching && e.touches.length < 2) {
        const ps = this.pinchState;
        this.isPinching = false;
        this.pinchState = null;
        this.container.style.transform = '';

        if (ps?.didZoom) {
          const nextZoom = Math.max(0.4, Math.min(3.0, +(ps.startZoom * ps.ratio).toFixed(2)));
          if (Math.abs(nextZoom - this.zoom) >= 0.04) {
            this.zoom = nextZoom;
            this.fitMode = 'manual';
            this.app.onZoomChangedFromEngine?.(this.zoom, 'manual');
            this.relayoutAllPages(true);
          }
        }
        return;
      }

      if (this.swipeState && e.changedTouches.length === 1 && this.viewMode === 'single') {
        const t = e.changedTouches[0];
        const dx = t.clientX - this.swipeState.x;
        const dy = t.clientY - this.swipeState.y;
        const dt = Date.now() - this.swipeState.time;
        this.swipeState = null;

        const canHorizontalSwipe = this.viewport.scrollWidth <= this.viewport.clientWidth + 6;
        if (canHorizontalSwipe && dt < 420 && Math.abs(dx) > 54 && Math.abs(dx) > Math.abs(dy) * 1.4) {
          if (dx < 0) this.app.goToPage(this.app.state.currentPage + 1);
          else this.app.goToPage(this.app.state.currentPage - 1);
        }
      }
    };

    this.viewport.addEventListener('touchend', endTouch, { passive: true });
    this.viewport.addEventListener('touchcancel', endTouch, { passive: true });

    this.viewport.addEventListener('click', (e) => {
      if (!this.pdfDoc || this.viewMode !== 'single') return;
      if (this.app.dock.activeTool !== 'none') return;
      if (this.app.dock.openPopover !== 'none') return;

      const rect = this.viewport.getBoundingClientRect();
      const relX = (e.clientX - rect.left) / rect.width;
      if (relX <= 0.12) {
        this.app.goToPage(this.app.state.currentPage - 1);
      } else if (relX >= 0.88) {
        this.app.goToPage(this.app.state.currentPage + 1);
      }
    });

    this.viewport.addEventListener('wheel', (e) => {
      if (!this.pdfDoc || (!e.ctrlKey && !e.metaKey)) return;
      e.preventDefault();
      const step = e.deltaY < 0 ? 0.12 : -0.12;
      const nextZoom = Math.max(0.4, Math.min(3.0, +(this.zoom + step).toFixed(2)));
      if (nextZoom === this.zoom) return;

      this.zoom = nextZoom;
      this.fitMode = 'manual';
      this.app.onZoomChangedFromEngine?.(this.zoom, 'manual');

      clearTimeout(this.wheelZoomTimer);
      this.wheelZoomTimer = setTimeout(() => this.relayoutAllPages(true), 90);
    }, { passive: false });
  }

  detectCurrentPageFromScroll() {
    const vpRect = this.viewport.getBoundingClientRect();
    const midY = vpRect.top + vpRect.height * 0.42;

    let bestPage = this.app.state.currentPage;
    let bestDist = Infinity;

    const candidates = this.visiblePages.size > 0 ? this.visiblePages : this.slots.keys();
    for (const pageNum of candidates) {
      const slot = this.slots.get(pageNum);
      if (!slot || slot.hidden) continue;
      const r = slot.getBoundingClientRect();
      if (r.top <= midY && r.bottom >= midY) {
        bestPage = pageNum;
        break;
      }
      const center = (r.top + r.bottom) * 0.5;
      const dist = Math.abs(center - midY);
      if (dist < bestDist) {
        bestDist = dist;
        bestPage = pageNum;
      }
    }

    if (bestPage !== this.app.state.currentPage) {
      this.app.onPageChangedFromScroll?.(bestPage);
    }
  }

  /* ---------------------- UTILITIES ---------------------- */

  touchDistance(t1, t2) {
    return Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
  }

  touchMidpoint(t1, t2) {
    return {
      x: (t1.clientX + t2.clientX) * 0.5,
      y: (t1.clientY + t2.clientY) * 0.5
    };
  }

  showLoadingSkeleton() {
    this.container.innerHTML = `
      <div class="pdf-loading-pill" aria-live="polite">
        <span class="pdf-spinner"></span>
        <span>Opening PDF…</span>
      </div>
    `;
  }

  ensurePdfJs() {
    if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
    return new Promise((resolve, reject) => {
      const start = Date.now();
      const tick = () => {
        if (window.pdfjsLib) return resolve(window.pdfjsLib);
        if (Date.now() - start > 8000) return reject(new Error('PDF.js failed to load'));
        setTimeout(tick, 40);
      };
      tick();
    });
  }

  ensurePdfLib() {
    if (window.PDFLib) return Promise.resolve(window.PDFLib);
    return new Promise((resolve, reject) => {
      const start = Date.now();
      const tick = () => {
        if (window.PDFLib) return resolve(window.PDFLib);
        if (Date.now() - start > 8000) return reject(new Error('pdf-lib failed to load'));
        setTimeout(tick, 40);
      };
      tick();
    });
  }
}