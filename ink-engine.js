/* ==========================================================================
   Folio PDF — Phase 3: Smart Ink Engine
   - Smart Palm Rejection (stylus priority + wide touch-contact palm filter)
   - Two-Finger Gesture Lock (instant abort on 2nd touch -> zero ghost dots)
   - Default 10px Zoom-Adaptive & Rotation-Invariant Vector Pencil
   - Instant Full-Line Stroke Wipe & Precision Eraser + 60-Step Undo/Redo
   - Live Zoom-Synced Desktop Cursor & Auto-Persistence to IndexedDB
   ========================================================================== */

const REF_CANONICAL_WIDTH = 800; // 10px default = 1.25% of canonical page width
const MAX_UNDO_STEPS = 60;
const PALM_CONTACT_PX = 42;      // Touch ellipse width/height threshold for palm rejection
const STYLUS_LOCK_MS = 12000;    // After stylus input, ignore finger drawing for 12s
const GESTURE_COOLDOWN_MS = 110; // Prevents stray dots when lifting 2 fingers asynchronously

export class AnnotationEngine {
  constructor(app) {
    this.app = app;
    this.cursorEl = document.getElementById('ink-cursor');
    this.btnUndo = document.getElementById('btn-undo');
    this.btnRedo = document.getElementById('btn-redo');

    this.docId = null;
    this.activeTool = 'none'; // 'none' | 'pencil' | 'eraser'

    /* Per-page vector storage & live canvas registry */
    this.pageStrokes = new Map(); // pageNum -> Stroke[]
    this.loadedPages = new Set(); // pageNums hydrated from IndexedDB
    this.canvases = new Map();    // pageNum -> { canvas, ctx, width, height, rotation, dpr }

    /* Undo / Redo Stacks */
    this.undoStack = [];
    this.redoStack = [];

    /* Smart Palm Rejection & Multi-Touch Gesture Lock State */
    this.activePointers = new Map(); // pointerId -> { type, time }
    this.gestureLock = false;
    this.gestureCooldownUntil = 0;
    this.lastStylusTime = 0;

    /* Active Drawing / Erasing Session */
    this.session = null; // { mode, pageNum, pointerId, stroke, beforeSnapshot, dirty, lastScreenPt, lastCanvas }

    this.bindGlobalPointerGuards();
    this.syncUndoRedoUI();
  }

  /* ---------------------- LIFECYCLE ---------------------- */

  loadDocument(docId) {
    this.reset();
    this.docId = docId;
  }

  reset() {
    this.cancelSession(false);
    for (const entry of this.canvases.values()) {
      entry.canvas.width = 0;
      entry.canvas.height = 0;
      entry.canvas.remove();
    }
    this.canvases.clear();
    this.pageStrokes.clear();
    this.loadedPages.clear();
    this.undoStack = [];
    this.redoStack = [];
    this.activePointers.clear();
    this.gestureLock = false;
    this.docId = null;
    this.hideCursor();
    this.syncUndoRedoUI();
  }

  setActiveTool(tool) {
    this.activeTool = tool;
    const isDrawingTool = tool === 'pencil' || tool === 'eraser';

    for (const { canvas } of this.canvases.values()) {
      canvas.classList.toggle('ink-active', isDrawingTool);
    }

    if (!isDrawingTool) {
      this.cancelSession(false);
      this.hideCursor();
    }
  }

  updateStyle() {
    /* Cursor updates dynamically on next mouse move */
  }

  /* ---------------------- PDF ENGINE LAYER HOOKS ---------------------- */

  async attachPageLayer(pageNum, slot, cssWidth, cssHeight, totalRot) {
    if (!slot || !this.docId) return;
    const inner = slot.querySelector('.pdf-page-inner');
    if (!inner) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    let entry = this.canvases.get(pageNum);

    if (!entry || !inner.contains(entry.canvas)) {
      const existing = inner.querySelector('.ink-layer-canvas');
      if (existing) {
        existing.width = 0;
        existing.height = 0;
        existing.remove();
      }

      const canvas = document.createElement('canvas');
      canvas.className = 'ink-layer-canvas';
      canvas.dataset.page = String(pageNum);
      if (this.activeTool === 'pencil' || this.activeTool === 'eraser') {
        canvas.classList.add('ink-active');
      }

      const ctx = canvas.getContext('2d');
      inner.appendChild(canvas);

      entry = { canvas, ctx, width: cssWidth, height: cssHeight, rotation: totalRot, dpr };
      this.canvases.set(pageNum, entry);
      this.bindCanvasEvents(canvas, pageNum);
    }

    this.resizeCanvasEntry(entry, cssWidth, cssHeight, totalRot, dpr);

    /* Hydrate saved strokes from IndexedDB once per page */
    if (!this.loadedPages.has(pageNum)) {
      this.loadedPages.add(pageNum);
      const docSnapshot = this.docId;
      try {
        const saved = await this.app.db.getPageStrokes(docSnapshot, pageNum);
        if (this.docId !== docSnapshot) return;
        if (saved && saved.length > 0 && !this.pageStrokes.has(pageNum)) {
          this.pageStrokes.set(pageNum, saved);
        }
      } catch {
        /* Safe fallback */
      }
    }

    this.renderPage(pageNum);
  }

  onPageResized(pageNum, slot, cssWidth, cssHeight, totalRot) {
    const entry = this.canvases.get(pageNum);
    if (!entry) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.resizeCanvasEntry(entry, cssWidth, cssHeight, totalRot, dpr);
    this.renderPage(pageNum);
  }

  onLayoutChanged() {
    this.hideCursor();
  }

  onPageEvicted(pageNum) {
    const entry = this.canvases.get(pageNum);
    if (!entry) return;
    if (this.session && this.session.pageNum === pageNum) {
      this.cancelSession(false);
    }
    entry.canvas.width = 0;
    entry.canvas.height = 0;
    entry.canvas.remove();
    this.canvases.delete(pageNum);
  }

  resizeCanvasEntry(entry, cssWidth, cssHeight, totalRot, dpr) {
    entry.width = Math.max(1, cssWidth);
    entry.height = Math.max(1, cssHeight);
    entry.rotation = ((totalRot % 360) + 360) % 360;
    entry.dpr = dpr;

    const targetW = Math.max(1, Math.round(entry.width * dpr));
    const targetH = Math.max(1, Math.round(entry.height * dpr));

    if (entry.canvas.width !== targetW || entry.canvas.height !== targetH) {
      entry.canvas.width = targetW;
      entry.canvas.height = targetH;
    }
    entry.canvas.style.width = `${entry.width}px`;
    entry.canvas.style.height = `${entry.height}px`;
  }

  /* ---------------------- SMART PALM REJECTION & TWO-FINGER LOCK ---------------------- */

  bindGlobalPointerGuards() {
    /* Capture-phase pointer tracking catches 2nd finger ANYWHERE on screen immediately */
    window.addEventListener('pointerdown', (e) => {
      if (!this.app.inReader) return;
      this.activePointers.set(e.pointerId, { type: e.pointerType, time: Date.now() });

      if (e.pointerType === 'pen') {
        this.lastStylusTime = Date.now();
      }

      /* 2+ touches detected -> INSTANT Gesture Lock & abort any just-started dot */
      if (this.activePointers.size >= 2) {
        this.gestureLock = true;
        if (this.session) {
          this.cancelSession(true);
        }
      }
    }, { capture: true, passive: true });

    const onGlobalRelease = (e) => {
      this.activePointers.delete(e.pointerId);
      if (this.activePointers.size === 0 && this.gestureLock) {
        this.gestureLock = false;
        this.gestureCooldownUntil = Date.now() + GESTURE_COOLDOWN_MS;
      }
    };

    window.addEventListener('pointerup', onGlobalRelease, { capture: true, passive: true });
    window.addEventListener('pointercancel', onGlobalRelease, { capture: true, passive: true });
  }

  isPalmOrRejected(e) {
    /* Ignore right-click / non-primary mouse buttons */
    if (e.pointerType === 'mouse' && e.button !== 0) return true;

    /* Two-finger gesture lock or post-pinch cooldown */
    if (this.gestureLock || this.activePointers.size >= 2) return true;
    if (Date.now() < this.gestureCooldownUntil) return true;

    if (e.pointerType === 'touch') {
      /* 1. Stylus Priority: if user is writing with a pen, reject resting hand/fingers */
      if (Date.now() - this.lastStylusTime < STYLUS_LOCK_MS) return true;

      /* 2. Contact Geometry Palm Filter: wide touch ellipse = palm heel */
      if ((e.width && e.width > PALM_CONTACT_PX) || (e.height && e.height > PALM_CONTACT_PX)) {
        return true;
      }

      /* 3. Secondary simultaneous touch check */
      if (e.isPrimary === false) return true;
    }

    return false;
  }

  /* ---------------------- CANVAS POINTER EVENTS ---------------------- */

  bindCanvasEvents(canvas, pageNum) {
    canvas.addEventListener('pointerdown', (e) => {
      if (this.activeTool !== 'pencil' && this.activeTool !== 'eraser') return;
      if (this.isPalmOrRejected(e)) return;

      /* Close open tool popovers smoothly when user begins writing */
      if (this.app.dock.openPopover !== 'none') {
        this.app.dock.closeAllPopovers();
      }

      const entry = this.canvases.get(pageNum);
      if (!entry) return;

      e.preventDefault();
      try { canvas.setPointerCapture(e.pointerId); } catch {}

      /* Keep current page synced when annotating in continuous scroll mode */
      if (this.app.state.currentPage !== pageNum) {
        this.app.onPageChangedFromScroll?.(pageNum);
      }

      const pt = this.clientToCanonical(e, entry);
      const strokes = this.getStrokesArray(pageNum);

      if (this.activeTool === 'pencil') {
        const { size, color, opacity } = this.app.state.pencil;
        const sizeNorm = size / REF_CANONICAL_WIDTH;
        const beforeSnapshot = this.cloneStrokes(strokes);

        const stroke = {
          id: `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          color,
          opacity,
          sizeNorm,
          points: [[pt.u, pt.v]],
          bbox: [pt.u, pt.v, pt.u, pt.v]
        };

        this.session = {
          mode: 'pencil',
          pageNum,
          pointerId: e.pointerId,
          stroke,
          beforeSnapshot,
          dirty: true,
          lastScreenPt: { x: pt.sx, y: pt.sy },
          lastCanvas: canvas
        };

        this.renderPage(pageNum, stroke);
      } else if (this.activeTool === 'eraser') {
        const beforeSnapshot = this.cloneStrokes(strokes);
        this.session = {
          mode: 'eraser',
          pageNum,
          pointerId: e.pointerId,
          beforeSnapshot,
          dirty: false,
          lastPt: { u: pt.u, v: pt.v, sx: pt.sx, sy: pt.sy },
          lastCanvas: canvas
        };
        this.applyEraserSegment(pageNum, entry, pt, pt);
      }
    });

    canvas.addEventListener('pointermove', (e) => {
      const entry = this.canvases.get(pageNum);
      if (!entry) return;

      /* Live zoom-adaptive desktop cursor */
      if (e.pointerType === 'mouse' && (this.activeTool === 'pencil' || this.activeTool === 'eraser')) {
        this.updateCursor(e, entry);
      }

      if (!this.session || this.session.pointerId !== e.pointerId || this.session.pageNum !== pageNum) {
        return;
      }

      /* Abort immediately if palm widened mid-stroke or 2nd finger touched */
      if (this.gestureLock || this.activePointers.size >= 2) {
        this.cancelSession(true);
        return;
      }
      if (e.pointerType === 'touch' && ((e.width && e.width > PALM_CONTACT_PX) || (e.height && e.height > PALM_CONTACT_PX))) {
        this.cancelSession(true);
        return;
      }

      e.preventDefault();

      /* Use coalesced high-frequency events when supported (silky 120Hz ink) */
      const samples = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];
      const events = samples.length > 0 ? samples : [e];

      if (this.session.mode === 'pencil') {
        const stroke = this.session.stroke;
        let added = false;

        for (const ev of events) {
          const pt = this.clientToCanonical(ev, entry);
          const distPx = Math.hypot(
            pt.sx - this.session.lastScreenPt.x,
            pt.sy - this.session.lastScreenPt.y
          );
          if (distPx < 1.35) continue;

          stroke.points.push([pt.u, pt.v]);
          if (pt.u < stroke.bbox[0]) stroke.bbox[0] = pt.u;
          if (pt.v < stroke.bbox[1]) stroke.bbox[1] = pt.v;
          if (pt.u > stroke.bbox[2]) stroke.bbox[2] = pt.u;
          if (pt.v > stroke.bbox[3]) stroke.bbox[3] = pt.v;

          this.session.lastScreenPt = { x: pt.sx, y: pt.sy };
          added = true;
        }

        if (added) {
          this.renderPage(pageNum, stroke);
        }
      } else if (this.session.mode === 'eraser') {
        for (const ev of events) {
          const pt = this.clientToCanonical(ev, entry);
          this.applyEraserSegment(pageNum, entry, this.session.lastPt, pt);
          this.session.lastPt = { u: pt.u, v: pt.v, sx: pt.sx, sy: pt.sy };
        }
      }
    });

    const finishPointer = (e) => {
      if (!this.session || this.session.pointerId !== e.pointerId) return;
      try { canvas.releasePointerCapture(e.pointerId); } catch {}
      this.commitSession();
    };

    canvas.addEventListener('pointerup', finishPointer);
    canvas.addEventListener('pointercancel', (e) => {
      if (this.session && this.session.pointerId === e.pointerId) {
        this.cancelSession(true);
      }
    });
    canvas.addEventListener('pointerleave', () => this.hideCursor());
  }

  /* ---------------------- COMMIT, CANCEL, UNDO & REDO ---------------------- */

  commitSession() {
    const s = this.session;
    this.session = null;
    if (!s) return;

    if (s.mode === 'pencil' && s.stroke) {
      const strokes = this.getStrokesArray(s.pageNum);
      strokes.push(s.stroke);
      this.pageStrokes.set(s.pageNum, strokes);
      this.pushUndo(s.pageNum, s.beforeSnapshot, this.cloneStrokes(strokes));
      this.renderPage(s.pageNum);
      this.persistPage(s.pageNum);
    } else if (s.mode === 'eraser' && s.dirty) {
      const strokes = this.getStrokesArray(s.pageNum);
      this.pushUndo(s.pageNum, s.beforeSnapshot, this.cloneStrokes(strokes));
      this.renderPage(s.pageNum);
      this.persistPage(s.pageNum);
    }
  }

  cancelSession(restoreVisual = true) {
    const s = this.session;
    this.session = null;
    if (!s) return;

    try { s.lastCanvas?.releasePointerCapture?.(s.pointerId); } catch {}

    /* Restore pre-gesture strokes cleanly so zero ghost dot or accidental erase remains */
    if (restoreVisual && s.beforeSnapshot) {
      this.pageStrokes.set(s.pageNum, s.beforeSnapshot);
      this.renderPage(s.pageNum);
    }
  }

  pushUndo(pageNum, before, after) {
    this.undoStack.push({ pageNum, before, after });
    if (this.undoStack.length > MAX_UNDO_STEPS) {
      this.undoStack.shift();
    }
    this.redoStack = [];
    this.syncUndoRedoUI();
  }

  undo() {
    if (this.undoStack.length === 0) return;
    const step = this.undoStack.pop();
    this.redoStack.push(step);
    this.pageStrokes.set(step.pageNum, this.cloneStrokes(step.before));
    this.renderPage(step.pageNum);
    this.persistPage(step.pageNum);
    this.syncUndoRedoUI();
  }

  redo() {
    if (this.redoStack.length === 0) return;
    const step = this.redoStack.pop();
    this.undoStack.push(step);
    this.pageStrokes.set(step.pageNum, this.cloneStrokes(step.after));
    this.renderPage(step.pageNum);
    this.persistPage(step.pageNum);
    this.syncUndoRedoUI();
  }

  clearCurrentPage() {
    const pageNum = this.app.state.currentPage;
    const strokes = this.getStrokesArray(pageNum);
    if (strokes.length === 0) {
      this.app.toast('Page is already clean');
      return;
    }
    const before = this.cloneStrokes(strokes);
    this.pageStrokes.set(pageNum, []);
    this.pushUndo(pageNum, before, []);
    this.renderPage(pageNum);
    this.persistPage(pageNum);
    this.app.toast(`Cleared ink on page ${pageNum}`);
  }

  syncUndoRedoUI() {
    if (this.btnUndo) this.btnUndo.disabled = this.undoStack.length === 0;
    if (this.btnRedo) this.btnRedo.disabled = this.redoStack.length === 0;
  }

  /* ---------------------- INSTANT STROKE & PRECISION ERASER ---------------------- */

  applyEraserSegment(pageNum, entry, p1, p2) {
    const strokes = this.getStrokesArray(pageNum);
    if (strokes.length === 0) return;

    const mode = this.app.state.eraser.mode;
    const canonicalW = this.getCanonicalDisplayWidth(entry);
    const canonicalH = this.getCanonicalDisplayHeight(entry);
    const radiusPx = mode === 'stroke' ? 11 : Math.max(8, this.app.state.eraser.size * 0.65);

    /* Convert eraser segment endpoints to screen pixels for accurate circular hit testing */
    const ax = p1.sx;
    const ay = p1.sy;
    const bx = p2.sx;
    const by = p2.sy;

    /* Normalized bounding box for fast O(1) AABB stroke rejection */
    const padU = (radiusPx + 24) / Math.max(1, canonicalW);
    const padV = (radiusPx + 24) / Math.max(1, canonicalH);
    const eMinU = Math.min(p1.u, p2.u) - padU;
    const eMaxU = Math.max(p1.u, p2.u) + padU;
    const eMinV = Math.min(p1.v, p2.v) - padV;
    const eMaxV = Math.max(p1.v, p2.v) + padV;

    let changed = false;

    if (mode === 'stroke') {
      /* INSTANT FULL-LINE WIPE: touching any point/segment removes entire continuous stroke */
      const kept = [];
      for (const stroke of strokes) {
        const [minU, minV, maxU, maxV] = stroke.bbox || this.computeBBox(stroke.points);
        if (maxU < eMinU || minU > eMaxU || maxV < eMinV || minV > eMaxV) {
          kept.push(stroke);
          continue;
        }

        const halfW = (stroke.sizeNorm * canonicalW) * 0.5;
        const threshold = radiusPx + halfW;

        if (this.strokeHitsSegment(stroke, entry, ax, ay, bx, by, threshold)) {
          changed = true;
        } else {
          kept.push(stroke);
        }
      }

      if (changed) {
        this.pageStrokes.set(pageNum, kept);
        if (this.session) this.session.dirty = true;
        this.renderPage(pageNum);
      }
    } else {
      /* PRECISION ERASER: cleanly splits strokes outside eraser radius */
      const nextStrokes = [];
      for (const stroke of strokes) {
        const [minU, minV, maxU, maxV] = stroke.bbox || this.computeBBox(stroke.points);
        if (maxU < eMinU || minU > eMaxU || maxV < eMinV || minV > eMaxV) {
          nextStrokes.push(stroke);
          continue;
        }

        const halfW = (stroke.sizeNorm * canonicalW) * 0.5;
        const threshold = radiusPx + halfW * 0.7;
        const pieces = this.splitStrokeBySegment(stroke, entry, ax, ay, bx, by, threshold);

        if (pieces.didSplit) {
          changed = true;
          for (const piece of pieces.segments) {
            nextStrokes.push(piece);
          }
        } else {
          nextStrokes.push(stroke);
        }
      }

      if (changed) {
        this.pageStrokes.set(pageNum, nextStrokes);
        if (this.session) this.session.dirty = true;
        this.renderPage(pageNum);
      }
    }
  }

  strokeHitsSegment(stroke, entry, ax, ay, bx, by, threshold) {
    const pts = stroke.points;
    if (!pts || pts.length === 0) return false;
    const threshSq = threshold * threshold;

    if (pts.length === 1) {
      const s = this.canonicalToScreen(pts[0][0], pts[0][1], entry);
      return this.pointToSegmentDistSq(s.x, s.y, ax, ay, bx, by) <= threshSq;
    }

    let prev = this.canonicalToScreen(pts[0][0], pts[0][1], entry);
    for (let i = 1; i < pts.length; i++) {
      const curr = this.canonicalToScreen(pts[i][0], pts[i][1], entry);
      if (this.segmentToSegmentDistSq(prev.x, prev.y, curr.x, curr.y, ax, ay, bx, by) <= threshSq) {
        return true;
      }
      prev = curr;
    }
    return false;
  }

  splitStrokeBySegment(stroke, entry, ax, ay, bx, by, threshold) {
    const pts = stroke.points;
    const threshSq = threshold * threshold;
    let didSplit = false;
    const runs = [];
    let currentRun = [];

    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const s = this.canonicalToScreen(p[0], p[1], entry);
      const hit = this.pointToSegmentDistSq(s.x, s.y, ax, ay, bx, by) <= threshSq;
      if (hit) {
        didSplit = true;
        if (currentRun.length > 0) {
          runs.push(currentRun);
          currentRun = [];
        }
      } else {
        currentRun.push(p);
      }
    }

    if (currentRun.length > 0) runs.push(currentRun);
    if (!didSplit) return { didSplit: false, segments: [stroke] };

    const segments = runs
      .filter((r) => r.length >= 2 || (pts.length === 1 && r.length === 1))
      .map((r, idx) => ({
        id: `${stroke.id}_${idx}_${Date.now().toString(36)}`,
        color: stroke.color,
        opacity: stroke.opacity,
        sizeNorm: stroke.sizeNorm,
        points: r,
        bbox: this.computeBBox(r)
      }));

    return { didSplit: true, segments };
  }

  /* ---------------------- VECTOR INK RENDERER ---------------------- */

  renderPage(pageNum, previewStroke = null) {
    const entry = this.canvases.get(pageNum);
    if (!entry) return;

    const { ctx, width, height, dpr } = entry;
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const strokes = this.pageStrokes.get(pageNum) || [];
    for (let i = 0; i < strokes.length; i++) {
      this.drawStroke(ctx, strokes[i], entry);
    }

    if (previewStroke) {
      this.drawStroke(ctx, previewStroke, entry);
    }

    ctx.restore();
  }

  drawStroke(ctx, stroke, entry) {
    const pts = stroke.points;
    if (!pts || pts.length === 0) return;

    const canonicalW = this.getCanonicalDisplayWidth(entry);
    const lineWidth = Math.max(1, stroke.sizeNorm * canonicalW);

    ctx.save();
    ctx.globalAlpha = stroke.opacity ?? 1;
    ctx.strokeStyle = stroke.color;
    ctx.fillStyle = stroke.color;
    ctx.lineWidth = lineWidth;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (pts.length === 1) {
      const p0 = this.canonicalToScreen(pts[0][0], pts[0][1], entry);
      ctx.beginPath();
      ctx.arc(p0.x, p0.y, lineWidth * 0.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      return;
    }

    ctx.beginPath();
    const p0 = this.canonicalToScreen(pts[0][0], pts[0][1], entry);
    ctx.moveTo(p0.x, p0.y);

    if (pts.length === 2) {
      const p1 = this.canonicalToScreen(pts[1][0], pts[1][1], entry);
      ctx.lineTo(p1.x, p1.y);
    } else {
      let prev = p0;
      for (let i = 1; i < pts.length - 1; i++) {
        const curr = this.canonicalToScreen(pts[i][0], pts[i][1], entry);
        const midX = (prev.x + curr.x) * 0.5;
        const midY = (prev.y + curr.y) * 0.5;
        ctx.quadraticCurveTo(prev.x, prev.y, midX, midY);
        prev = curr;
      }
      const last = this.canonicalToScreen(pts[pts.length - 1][0], pts[pts.length - 1][1], entry);
      ctx.quadraticCurveTo(prev.x, prev.y, last.x, last.y);
    }

    ctx.stroke();
    ctx.restore();
  }

  /* ---------------------- ROTATION-INVARIANT COORDINATE MATH ---------------------- */

  getCanonicalDisplayWidth(entry) {
    return entry.rotation === 90 || entry.rotation === 270 ? entry.height : entry.width;
  }

  getCanonicalDisplayHeight(entry) {
    return entry.rotation === 90 || entry.rotation === 270 ? entry.width : entry.height;
  }

  clientToCanonical(e, entry) {
    const rect = entry.canvas.getBoundingClientRect();
    const sx = Math.max(0, Math.min(entry.width, e.clientX - rect.left));
    const sy = Math.max(0, Math.min(entry.height, e.clientY - rect.top));
    const nx = sx / Math.max(1, entry.width);
    const ny = sy / Math.max(1, entry.height);

    let u, v;
    if (entry.rotation === 90) {
      u = ny;
      v = 1 - nx;
    } else if (entry.rotation === 180) {
      u = 1 - nx;
      v = 1 - ny;
    } else if (entry.rotation === 270) {
      u = 1 - ny;
      v = nx;
    } else {
      u = nx;
      v = ny;
    }

    return {
      u: Math.max(0, Math.min(1, +u.toFixed(5))),
      v: Math.max(0, Math.min(1, +v.toFixed(5))),
      sx,
      sy
    };
  }

  canonicalToScreen(u, v, entry) {
    let nx, ny;
    if (entry.rotation === 90) {
      nx = 1 - v;
      ny = u;
    } else if (entry.rotation === 180) {
      nx = 1 - u;
      ny = 1 - v;
    } else if (entry.rotation === 270) {
      nx = v;
      ny = 1 - u;
    } else {
      nx = u;
      ny = v;
    }
    return { x: nx * entry.width, y: ny * entry.height };
  }

  /* ---------------------- DESKTOP CUSTOM CURSOR ---------------------- */

  updateCursor(e, entry) {
    if (!this.cursorEl) return;
    const canonicalW = this.getCanonicalDisplayWidth(entry);

    let diameter;
    if (this.activeTool === 'pencil') {
      diameter = Math.max(4, (this.app.state.pencil.size / REF_CANONICAL_WIDTH) * canonicalW);
      this.cursorEl.style.borderColor = this.app.state.pencil.color;
      this.cursorEl.style.borderStyle = 'solid';
      this.cursorEl.style.background = 'transparent';
    } else {
      diameter = this.app.state.eraser.mode === 'stroke' ? 22 : Math.max(14, this.app.state.eraser.size * 1.3);
      this.cursorEl.style.borderColor = '#DC2626';
      this.cursorEl.style.borderStyle = 'dashed';
      this.cursorEl.style.background = 'rgba(220, 38, 38, 0.08)';
    }

    this.cursorEl.style.width = `${diameter}px`;
    this.cursorEl.style.height = `${diameter}px`;
    this.cursorEl.style.left = `${e.clientX}px`;
    this.cursorEl.style.top = `${e.clientY}px`;
    this.cursorEl.style.opacity = '1';
  }

  hideCursor() {
    if (this.cursorEl) this.cursorEl.style.opacity = '0';
  }

  /* ---------------------- STORAGE & GEOMETRY HELPERS ---------------------- */

  getStrokesArray(pageNum) {
    let arr = this.pageStrokes.get(pageNum);
    if (!arr) {
      arr = [];
      this.pageStrokes.set(pageNum, arr);
    }
    return arr;
  }

  persistPage(pageNum) {
    if (!this.docId) return;
    const strokes = this.pageStrokes.get(pageNum) || [];
    this.app.db.savePageStrokes(this.docId, pageNum, strokes).catch(() => {});
  }

  cloneStrokes(arr) {
    return arr.map((s) => ({
      id: s.id,
      color: s.color,
      opacity: s.opacity,
      sizeNorm: s.sizeNorm,
      bbox: s.bbox ? [...s.bbox] : this.computeBBox(s.points),
      points: s.points.map((p) => [p[0], p[1]])
    }));
  }

  computeBBox(points) {
    let minU = 1, minV = 1, maxU = 0, maxV = 0;
    for (let i = 0; i < points.length; i++) {
      const [u, v] = points[i];
      if (u < minU) minU = u;
      if (v < minV) minV = v;
      if (u > maxU) maxU = u;
      if (v > maxV) maxV = v;
    }
    return [minU, minV, maxU, maxV];
  }

  pointToSegmentDistSq(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    if (lenSq === 0) return (px - x1) * (px - x1) + (py - y1) * (py - y1);
    let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
    t = Math.max(0, Math.min(1, t));
    const projX = x1 + t * dx;
    const projY = y1 + t * dy;
    return (px - projX) * (px - projX) + (py - projY) * (py - projY);
  }

  segmentToSegmentDistSq(x1, y1, x2, y2, x3, y3, x4, y4) {
    /* Fast intersection check */
    if (this.segmentsIntersect(x1, y1, x2, y2, x3, y3, x4, y4)) return 0;
    return Math.min(
      this.pointToSegmentDistSq(x1, y1, x3, y3, x4, y4),
      this.pointToSegmentDistSq(x2, y2, x3, y3, x4, y4),
      this.pointToSegmentDistSq(x3, y3, x1, y1, x2, y2),
      this.pointToSegmentDistSq(x4, y4, x1, y1, x2, y2)
    );
  }

  segmentsIntersect(x1, y1, x2, y2, x3, y3, x4, y4) {
    const ccw = (ax, ay, bx, by, cx, cy) => (cy - ay) * (bx - ax) > (by - ay) * (cx - ax);
    return (
      ccw(x1, y1, x3, y3, x4, y4) !== ccw(x2, y2, x3, y3, x4, y4) &&
      ccw(x1, y1, x2, y2, x3, y3) !== ccw(x1, y1, x2, y2, x4, y4)
    );
  }
}