/*!
 * XmlTool UI Enhancements — pure additive script, no build step, no dependency on the app bundle.
 * Every feature probes for its target element and silently disables itself when absent,
 * so route/version differences can never break the host application.
 *
 * Features:
 *   1. Floating toolbox (bottom-right): canvas zoom in/out, fullscreen,
 *      collapse-all tree nodes, compact density, back-to-top.
 *   2. Leave-page guard while an edit dialog/drawer with input controls is open.
 *   3. Compact preference persisted in localStorage.
 */
(function () {
  'use strict';

  var LS_COMPACT = 'xmltool.compact';

  function safe(fn) {
    try { return fn(); } catch (e) { return undefined; }
  }

  function storageGet(key) {
    try { return window.localStorage.getItem(key); } catch (e) { return null; }
  }
  function storageSet(key, val) {
    try { window.localStorage.setItem(key, val); } catch (e) { /* private mode etc. */ }
  }

  /* ---------------- map rename (frontend-only, localStorage-backed) ---------------- */
  var LS_MAP_NAMES = 'xmltool.mapNames';
  try { window.localStorage.removeItem('xmltool.mapOrder'); } catch (e) { /* leftover from removed drag-reorder feature */ }
  function getMapNames() {
    try { return JSON.parse(storageGet(LS_MAP_NAMES) || '{}') || {}; } catch (e) { return {}; }
  }
  function setMapName(mapId, name) {
    var all = getMapNames();
    if (name) all[mapId] = name; else delete all[mapId];
    storageSet(LS_MAP_NAMES, JSON.stringify(all));
  }
  function getMapName(mapId, fallback) {
    var all = getMapNames();
    return all[mapId] != null ? all[mapId] : fallback;
  }

  function isVisible(el) {
    if (!el) return false;
    if (el.offsetParent === null && el.getClientRects().length === 0) return false;
    var cs = window.getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
  }

  /* ---------------- tiny toast (no Element UI dependency) ---------------- */
  var toastEl = null, toastTimer = 0;
  function toast(msg) {
    safe(function () {
      if (!toastEl) {
        toastEl = document.createElement('div');
        toastEl.className = 'xt-toast';
        document.body.appendChild(toastEl);
      }
      toastEl.textContent = msg;
      toastEl.classList.add('is-show');
      window.clearTimeout(toastTimer);
      toastTimer = window.setTimeout(function () {
        toastEl.classList.remove('is-show');
      }, 2200);
    });
  }

  /* ---------------- in-app confirm dialog ----------------
   * window.confirm 在 Tauri 的 WebView2 里会弹出带 origin 标题的原生框
   * （"127.0.0.1:9964 显示"），跟应用自己的 UI 完全两个风格，所以统一换成
   * 这里自绘的对话框：同样的标题/正文/两个按钮，Esc 与遮罩点击都算取消。 */
  var dlgMask = null;
  function xtConfirm(opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      var done = false;
      function close(val) {
        if (done) return;
        done = true;
        document.removeEventListener('keydown', onKey, true);
        if (dlgMask && dlgMask.parentNode) dlgMask.parentNode.removeChild(dlgMask);
        dlgMask = null;
        resolve(val);
      }
      function onKey(ev) {
        if (ev.key === 'Escape') { ev.stopPropagation(); close(false); }
        else if (ev.key === 'Enter') { ev.stopPropagation(); close(true); }
      }
      safe(function () {
        if (dlgMask && dlgMask.parentNode) dlgMask.parentNode.removeChild(dlgMask);
        dlgMask = document.createElement('div');
        dlgMask.className = 'xt-dialog-mask';

        var card = document.createElement('div');
        card.className = 'xt-dialog';
        card.setAttribute('role', 'dialog');
        card.setAttribute('aria-modal', 'true');
        card.tabIndex = -1;

        var title = document.createElement('div');
        title.className = 'xt-dialog__title';
        title.textContent = opts.title || '确认';

        var body = document.createElement('div');
        body.className = 'xt-dialog__body';
        body.textContent = opts.message || '';

        var foot = document.createElement('div');
        foot.className = 'xt-dialog__foot';
        var cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'xt-dialog__btn';
        cancel.textContent = opts.cancelText || '取消';
        var ok = document.createElement('button');
        ok.type = 'button';
        ok.className = 'xt-dialog__btn xt-dialog__btn--primary';
        ok.textContent = opts.okText || '确定';
        cancel.addEventListener('click', function () { close(false); });
        ok.addEventListener('click', function () { close(true); });

        foot.appendChild(cancel);
        foot.appendChild(ok);
        card.appendChild(title);
        card.appendChild(body);
        card.appendChild(foot);
        dlgMask.appendChild(card);
        dlgMask.addEventListener('click', function (ev) { if (ev.target === dlgMask) close(false); });
        document.body.appendChild(dlgMask);
        document.addEventListener('keydown', onKey, true);
        window.setTimeout(function () { try { card.focus(); } catch (e) {} }, 30);
      });
    });
  }

  /* ---------------- in-app tooltip ----------------
   * 原生 title 的气泡是系统样式（灰底、宽、位置乱），这里统一改成自绘的
   * 小浮层：元素上用 data-xt-tip 存文案，鼠标进入时贴元素下方居中显示。
   * 顺带把残留的 title 属性摘掉，避免两套气泡同时出现。 */
  var tipEl = null, tipTimer = 0;
  function setTip(el, text, delay) {
    if (!el) return;
    if (text) el.setAttribute('data-xt-tip', text);
    else el.removeAttribute('data-xt-tip');
    if (delay > 0) el.setAttribute('data-xt-tip-delay', String(delay));
    else el.removeAttribute('data-xt-tip-delay');
    if (el.hasAttribute('title')) el.removeAttribute('title');
  }
  function hideTip() {
    window.clearTimeout(tipTimer);
    if (tipEl && tipEl.parentNode) tipEl.parentNode.removeChild(tipEl);
    tipEl = null;
  }
  function showTip(target) {
    safe(function () {
      var text = target.getAttribute('data-xt-tip');
      if (!text) { hideTip(); return; }
      hideTip();
      tipEl = document.createElement('div');
      tipEl.className = 'xt-tip';
      tipEl.textContent = text;
      document.body.appendChild(tipEl);
      var r = target.getBoundingClientRect();
      var w = tipEl.offsetWidth, h = tipEl.offsetHeight;
      var left, top;
      if (r.height > 80) {
        // 细高条（右栏展开把手、拖拽分隔条）贴着竖直中线放到右侧
        left = r.right + 8;
        top = r.top + r.height / 2 - h / 2;
        if (left + w > window.innerWidth - 8) left = r.left - w - 8;
      } else {
        left = r.left + r.width / 2 - w / 2;
        top = r.bottom + 8;
        if (top + h > window.innerHeight - 8) top = r.top - h - 8;
      }
      left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
      top = Math.max(8, Math.min(top, window.innerHeight - h - 8));
      tipEl.style.left = Math.round(left) + 'px';
      tipEl.style.top = Math.round(top) + 'px';
      tipEl.classList.add('is-show');
    });
  }
  document.addEventListener('mouseover', function (ev) {
    var t = ev.target && ev.target.closest ? ev.target.closest('[data-xt-tip]') : null;
    if (!t) return;
    window.clearTimeout(tipTimer);
    /* thin strips (panel walls) sit right on the path between canvas and panel,
     * so they only explain themselves after a short dwell instead of popping
     * up on every pass-by */
    var d = parseInt(t.getAttribute('data-xt-tip-delay'), 10);
    if (d > 0) tipTimer = window.setTimeout(function () { showTip(t); }, d);
    else showTip(t);
  });
  document.addEventListener('mouseout', function (ev) {
    var t = ev.target && ev.target.closest ? ev.target.closest('[data-xt-tip]') : null;
    if (t) hideTip();
  });
  document.addEventListener('click', hideTip, true);

  /* ---------------- floating toolbox ---------------- */
  var SVGNS = 'http://www.w3.org/2000/svg';
  function iconBtn(name, title, paths) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'xt-fab-btn';
    setTip(b, title);
    b.setAttribute('aria-label', title);
    b.dataset.feature = name;
    var svg = document.createElementNS(SVGNS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '20');
    svg.setAttribute('height', '20');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.style.display = 'block';
    svg.style.flex = '0 0 auto';
    for (var i = 0; i < paths.length; i++) {
      var p = document.createElementNS(SVGNS, 'path');
      p.setAttribute('d', paths[i]);
      svg.appendChild(p);
    }
    b.appendChild(svg);
    return b;
  }

  var ICON_COMPACT   = ['M4 14h6v6', 'M20 10h-6V4', 'M14 10l7-7', 'M3 21l7-7'];
  var ICON_COLLAPSE  = ['M6 13l6-6 6 6', 'M6 19l6-6 6 6'];
  var ICON_FS_ENTER  = ['M8 3H5a2 2 0 0 0-2 2v3', 'M21 8V5a2 2 0 0 0-2-2h-3',
                        'M3 16v3a2 2 0 0 0 2 2h3', 'M16 21h3a2 2 0 0 0 2-2v-3'];
  var ICON_FS_EXIT   = ['M8 3v3a2 2 0 0 1-2 2H3', 'M21 8h-3a2 2 0 0 1-2-2V3',
                        'M3 16h3a2 2 0 0 1 2 2v3', 'M16 21v-3a2 2 0 0 1 2-2h3'];
  var ICON_TOP       = ['M12 19V5', 'M5 12l7-7 7 7'];

  function buildFab() {
    var box = document.createElement('div');
    box.className = 'xt-fab';
    box.innerHTML = '';

    var btnFs       = iconBtn('fullscreen', '画布全屏（快捷键 F，Esc 退出）', ICON_FS_ENTER);
    var btnCollapse = iconBtn('collapse', '折叠全部树节点', ICON_COLLAPSE);
    var btnCompact  = iconBtn('compact',  '紧凑模式：一屏显示更多内容（再次点击恢复）', ICON_COMPACT);
    var btnTop      = iconBtn('top',      '回到顶部', ICON_TOP);

    box.appendChild(btnFs);
    box.appendChild(btnCollapse);
    box.appendChild(btnCompact);
    box.appendChild(btnTop);
    document.body.appendChild(box);
    return { box: box, fs: btnFs, collapse: btnCollapse, compact: btnCompact, top: btnTop };
  }

  function setIcon(btn, paths) {
    var svg = btn.firstChild;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    for (var i = 0; i < paths.length; i++) {
      var p = document.createElementNS(SVGNS, 'path');
      p.setAttribute('d', paths[i]);
      svg.appendChild(p);
    }
  }

  /* ========================================================================
   * Canvas dock — editor/viewer-only controls injected into .canvas-wrap:
   * zoom out / exact-percent / zoom in, fit-to-window, 1:1.
   * Drives the fabric canvas through the window.__mapDebug() bridge that is
   * exposed by both MapEditorView and MapDisplayView.
   * ===================================================================== */
  var DOCK_ZOOM_MIN = 0.05, DOCK_ZOOM_MAX = 100, DOCK_ZOOM_STEP = 1.3;
  var dock = { wrap: null, api: null, c: null, root: null, pct: null, boundKeys: false };

  function findCanvasWrap() {
    return document.querySelector('.canvas-wrap') || document.querySelector('.canvas-container');
  }

  /* The bridge function snapshots all map objects on every call (expensive),
   * so the snapshot/api is cached per canvas and re-acquired only when the
   * canvas DOM node disappears (route change / view unmount). */
  function liveCanvas() {
    if (dock.c && dock.c.upperCanvasEl && dock.c.upperCanvasEl.isConnected) {
      return { api: dock.api, c: dock.c };
    }
    dock.c = null;
    dock.api = null;
    var wrap = findCanvasWrap();
    if (!wrap) return null;
    var api = null;
    try {
      if (typeof window.__mapDebug === 'function') api = window.__mapDebug();
    } catch (e) { api = null; }
    if (!api || typeof api.canvasRef !== 'function') return null;
    var c = null;
    try { c = api.canvasRef(); } catch (e) { c = null; }
    if (!c || !c.upperCanvasEl || !c.upperCanvasEl.isConnected) return null;
    dock.wrap = wrap;
    dock.api = api;
    dock.c = c;
    return { api: api, c: c };
  }

  /* ========================================================================
   * Constant on-screen size for points / routes.
   *
   * The editor derives point radius and path stroke width from the zoom
   * (`radius = 3.2/z` below 100%, `min(3.2, 8/z)` above; path stroke
   * `min(.625, 2.5/z)`), but it only replays that pass on zoom changes. Every
   * data reload rebuilds the fabric objects at their default world sizes, so
   * after an edit / undo / compare the dots and routes come back visibly fat.
   * The bridge exposed at window.__mapDebug() has a setZoom() that runs the
   * app's own pass, so whenever the objects drift we replay it at the current
   * zoom: thickness then stays put no matter how the map was rebuilt.
   * ===================================================================== */
  var sizeFix = { timer: 0, last: 0, dragging: false, wired: null };

  function expectedPointRadius(z) { return z <= 1 ? 3.2 / z : Math.min(3.2, 8 / z); }
  function expectedPathStroke(z) { return z <= 1 ? Math.min(2, 0.625 / z) : Math.min(0.625, 2.5 / z); }

  /* A rebuild resets EVERY point to its default world radius; the compare
   * ("对比原图") highlight only recolours objects and thickens the changed
   * paths, so a point-radius drift is the reliable signal that the object
   * batch was rebuilt and needs the zoom pass replayed. */
  function sizesDrifted(c) {
    var z = c.getZoom() || 1;
    var objs = c.getObjects ? c.getObjects() : (c._objects || []);
    var wantR = expectedPointRadius(z), wantW = expectedPathStroke(z);
    var pts = 0, badPts = 0, badPaths = 0;
    for (var i = 0; i < objs.length; i++) {
      var o = objs[i];
      if (!o || !o.objType) continue;
      if (o.objType === 'point') {
        if (typeof o.radius !== 'number') continue;
        pts++;
        if (Math.abs(o.radius - wantR) > wantR * 0.08) badPts++;
      } else if (o.objType === 'path') {
        if (typeof o.strokeWidth === 'number' && Math.abs(o.strokeWidth - wantW) > wantW * 0.08) badPaths++;
      }
    }
    if (badPaths > 0 && badPts === 0) return false;      /* compare highlight */
    return pts > 0 && badPts >= Math.max(1, Math.ceil(pts * 0.25));
  }

  function replayZoomPass(force) {
    var lc = liveCanvas();
    if (!lc || sizeFix.dragging) return;
    if (!force && !sizesDrifted(lc.c)) return;
    var now = Date.now();
    if (now - sizeFix.last < 220) return;
    sizeFix.last = now;
    try { lc.api.setZoom(lc.c.getZoom()); } catch (e) {}
  }

  function queueSizeFix(delay) {
    window.clearTimeout(sizeFix.timer);
    sizeFix.timer = window.setTimeout(function () { replayZoomPass(true); }, delay || 90);
  }

  function wireSizeWatch() {
    var lc = liveCanvas();
    if (!lc) return;
    if (sizeFix.wired === lc.c) { replayZoomPass(false); return; }
    sizeFix.wired = lc.c;
    try {
      lc.c.on('object:added', function () { queueSizeFix(80); });
      lc.c.on('object:removed', function () { queueSizeFix(80); });
      lc.c.on('object:modified', function () { queueSizeFix(120); });
      lc.c.on('mouse:down', function (opt) { curveDrag.canvas = lc.c; trackPointLinks(lc.c, opt && opt.target); });
      lc.c.on('object:moving', function (opt) { followCurves(lc.c, opt && opt.target); });
    } catch (e) {}
    var up = lc.c.upperCanvasEl;
    if (up) up.addEventListener('mousedown', function () { sizeFix.dragging = true; }, true);
    window.addEventListener('mouseup', function () {
      if (!sizeFix.dragging) return;
      sizeFix.dragging = false;
      queueSizeFix(180);
    }, true);
    replayZoomPass(true);
  }

  /* ========================================================================
   * Curve paths follow the point while it is dragged.
   *
   * The editor's own object:moving handler only drags the path's first (or
   * last) sample along with the dot, so a 33-sample Bezier keeps its old
   * shape and a straight spike stretches from the dot to the stale sample —
   * it only looks right again after drop + rebuild. Here every connected path
   * is re-sampled from the moved endpoint each frame (control points kept),
   * so curvature is preserved and the path tracks the dot in real time.
   * ===================================================================== */
  var curveDrag = { canvas: null, links: [] };

  function pointCentre(p) {
    return { x: p.left + p.radius + p.strokeWidth / 2, y: p.top + p.radius + p.strokeWidth / 2 };
  }

  function trackPointLinks(c, target) {
    curveDrag.canvas = c;
    curveDrag.links = [];
    if (!target || target.objType !== 'point') return;
    var ctr = pointCentre(target);
    var tol = Math.max(2, 6 / (c.getZoom() || 1));
    var objs = c.getObjects();
    for (var i = 0; i < objs.length; i++) {
      var o = objs[i];
      if (!o || o.objType !== 'path' || !o.points || o.points.length < 2) continue;
      var a = o.points[0], b = o.points[o.points.length - 1];
      var da = Math.hypot(a.x - ctr.x, a.y - ctr.y);
      var db = Math.hypot(b.x - ctr.x, b.y - ctr.y);
      /* short segments have both ends within tolerance — always take the nearer one */
      if (da <= tol && da <= db) curveDrag.links.push({ path: o, end: 'a' });
      else if (db <= tol) curveDrag.links.push({ path: o, end: 'b' });
    }
  }

  function sampleCubic(p0, cp1, cp2, p3, segs) {
    var out = [];
    for (var i = 0; i <= segs; i++) {
      var t = i / segs, u = 1 - t;
      out.push({
        x: u * u * u * p0.x + 3 * u * u * t * cp1.x + 3 * u * t * t * cp2.x + t * t * t * p3.x,
        y: u * u * u * p0.y + 3 * u * u * t * cp1.y + 3 * u * t * t * cp2.y + t * t * t * p3.y
      });
    }
    return out;
  }

  function offsetPolyline(pts, dist) {
    var n = pts.length;
    if (!n) return pts;
    var r = Math.min(3, Math.max(1, Math.floor(n / 2) - (n % 2 === 0 ? 1 : 0)));
    var out = [];
    for (var a = 0; a < n; a++) {
      var ox = 0, oy = 0;
      if (a > 0) { ox += pts[a].x - pts[a - 1].x; oy += pts[a].y - pts[a - 1].y; }
      if (a < n - 1) { ox += pts[a + 1].x - pts[a].x; oy += pts[a + 1].y - pts[a].y; }
      var l = Math.hypot(ox, oy);
      if (l < 1e-9) { out.push({ x: pts[a].x, y: pts[a].y }); continue; }
      var f = Math.min(1, Math.min(a, n - 1 - a) / r);
      out.push({ x: pts[a].x + (-oy / l) * dist * f, y: pts[a].y + (ox / l) * dist * f });
    }
    return out;
  }

  function refreshPathBox(o) {
    var pts = o.points;
    if (!pts || !pts.length) return;
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (var i = 0; i < pts.length; i++) {
      if (pts[i].x < minX) minX = pts[i].x;
      if (pts[i].x > maxX) maxX = pts[i].x;
      if (pts[i].y < minY) minY = pts[i].y;
      if (pts[i].y > maxY) maxY = pts[i].y;
    }
    var sw = o.strokeWidth || 0;
    o.set({
      left: minX - sw / 2, top: minY - sw / 2,
      width: Math.max(maxX - minX, 0), height: Math.max(maxY - minY, 0),
      pathOffset: { x: minX + (maxX - minX) / 2, y: minY + (maxY - minY) / 2 }
    });
  }

  function nearestIndex(pts, x, y) {
    var best = 0, bd = Infinity;
    for (var i = 0; i < pts.length; i++) {
      var d = (pts[i].x - x) * (pts[i].x - x) + (pts[i].y - y) * (pts[i].y - y);
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  }

  function refreshCurveArrows(path, oldPts) {
    var arrows = path.arrow;
    if (!arrows || !arrows.length || !path.points || path.points.length < 2) return;
    for (var i = 0; i < arrows.length; i++) {
      var a = arrows[i];
      if (!a || a.visible === false) continue;
      var idx = nearestIndex(oldPts, a.left, a.top);
      if (idx < 1) idx = 1;
      if (idx > path.points.length - 1) idx = path.points.length - 1;
      var oldTan = Math.atan2(oldPts[idx].y - oldPts[idx - 1].y, oldPts[idx].x - oldPts[idx - 1].x);
      var newTan = Math.atan2(path.points[idx].y - path.points[idx - 1].y,
                              path.points[idx].x - path.points[idx - 1].x);
      a.set({
        left: path.points[idx].x,
        top: path.points[idx].y,
        angle: (a.angle || 0) + (newTan - oldTan) * 180 / Math.PI
      });
      if (a.setCoords) a.setCoords();
    }
  }

  function followCurves(c, target) {
    if (!target || target.objType !== 'point' || !curveDrag.links.length) return;
    var ctr = pointCentre(target);
    for (var i = 0; i < curveDrag.links.length; i++) {
      var link = curveDrag.links[i], path = link.path;
      if (!path || !path.points || path.points.length < 2) continue;
      var oldPts = path.points.slice();
      var bz = path._bezier;
      var pts;
      if (bz && bz.cp1 && bz.cp2) {
        var p0 = link.end === 'a' ? { x: ctr.x, y: ctr.y } : bz.p0;
        var p3 = link.end === 'b' ? { x: ctr.x, y: ctr.y } : bz.p3;
        pts = sampleCubic(p0, bz.cp1, bz.cp2, p3, Math.max(8, oldPts.length - 1));
        bz.p0 = p0; bz.p3 = p3;
      } else {
        pts = oldPts.map(function (p) { return { x: p.x, y: p.y }; });
        if (link.end === 'a') pts[0] = { x: ctr.x, y: ctr.y };
        else pts[pts.length - 1] = { x: ctr.x, y: ctr.y };
      }
      if (path._pathSide) {
        path._basePoints = pts;
        var spacing = path._pathOffsetSpacing;
        path.set({ points: spacing ? offsetPolyline(pts, path._pathSide * spacing) : pts });
      } else {
        path.set({ points: pts });
      }
      refreshPathBox(path);
      path.setCoords();
      refreshCurveArrows(path, oldPts);
    }
    c.requestRenderAll();
  }

  function contentBounds(c) {
    var objs = c.getObjects();
    for (var i = 0; i < objs.length; i++) {
      var g = objs[i];
      if (g.objType === 'grid' && g.getScaledWidth) {
        var gl = g.left || 0, gt = g.top || 0;
        return { left: gl, top: gt, w: g.getScaledWidth(), h: g.getScaledHeight() };
      }
    }
    /* fallback: scene-coordinate bounding box of drawable objects */
    var vt = c.viewportTransform, any = false, minX = 0, minY = 0, maxX = 0, maxY = 0;
    function feed(sx, sy) {
      if (!any) { any = true; minX = maxX = sx; minY = maxY = sy; }
      else { if (sx < minX) minX = sx; if (sx > maxX) maxX = sx; if (sy < minY) minY = sy; if (sy > maxY) maxY = sy; }
    }
    for (var k = 0; k < objs.length; k++) {
      var o = objs[k];
      if (o.objType !== 'point' && o.objType !== 'path' && o.objType !== 'polygon') continue;
      if (o.visible === false) continue;
      if (o.setCoords) { try { o.setCoords(); } catch (e) {} }
      var ac = o.aCoords;
      if (!ac || !ac.tl) continue;
      var pts = [ac.tl, ac.tr, ac.br, ac.bl];
      for (var m = 0; m < pts.length; m++) {
        feed((pts[m].x - vt[4]) / vt[0], (pts[m].y - vt[5]) / vt[3]);
      }
    }
    if (!any) return null;
    return { left: minX, top: minY, w: maxX - minX, h: maxY - minY };
  }

  function applyZoomAtCenter(z) {
    var live = liveCanvas();
    if (!live) { toast('请先打开地图画布'); return; }
    var c = live.c;
    z = Math.max(DOCK_ZOOM_MIN, Math.min(DOCK_ZOOM_MAX, z));
    live.api.setZoom(z);
    var b = contentBounds(c);
    if (b) {
      var vt = c.viewportTransform;
      vt[4] = c.getWidth() / 2 - (b.left + b.w / 2) * z;
      vt[5] = c.getHeight() / 2 - (b.top + b.h / 2) * z;
      c.requestRenderAll();
    }
    syncDockPct();
  }

  function zoomCanvas(factor) {
    var live = liveCanvas();
    if (!live) { toast('请先打开地图画布'); return; }
    var z = live.c.getZoom();
    var next = Math.max(DOCK_ZOOM_MIN, Math.min(DOCK_ZOOM_MAX, z * factor));
    if (Math.abs(next - z) < 1e-4) { toast(factor > 1 ? '已经放到最大了' : '已经缩到最小了'); return; }
    live.api.setZoom(next);
    syncDockPct();
  }

  function fitCanvas() {
    var live = liveCanvas();
    if (!live) { toast('请先打开地图画布'); return; }
    var c = live.c, b = contentBounds(c);
    if (!b || !b.w || !b.h) { toast('地图内容为空'); return; }
    var z = Math.min(c.getWidth() / b.w, c.getHeight() / b.h) * 0.95;
    z = Math.max(DOCK_ZOOM_MIN, Math.min(DOCK_ZOOM_MAX, z));
    live.api.setZoom(z);
    var vt = c.viewportTransform;
    vt[4] = c.getWidth() / 2 - (b.left + b.w / 2) * z;
    vt[5] = c.getHeight() / 2 - (b.top + b.h / 2) * z;
    c.requestRenderAll();
    syncDockPct();
    toast('已适应窗口');
  }

  function dockButton(text, title, cls, handler) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'xt-dock-btn' + (cls ? ' ' + cls : '');
    setTip(b, title);
    b.textContent = text;
    b.addEventListener('click', function (e) {
      e.stopPropagation();
      safe(handler);
    });
    return b;
  }

  function buildDock() {
    var root = document.createElement('div');
    root.className = 'xt-map-dock';

    var bar = document.createElement('div');
    bar.className = 'xt-dock-bar';
    var btnOut = dockButton('−', '缩小画布（快捷键 −）', 'xt-dock-icon', function () { zoomCanvas(1 / DOCK_ZOOM_STEP); });
    var pct = document.createElement('button');
    pct.type = 'button';
    pct.className = 'xt-dock-pct';
    pct.title = '';
    setTip(pct, '点击直接输入缩放比例（百分比，100 = 实际大小）');
    var btnIn = dockButton('+', '放大画布（快捷键 +）', 'xt-dock-icon', function () { zoomCanvas(DOCK_ZOOM_STEP); });
    var btnFit = dockButton('适应', '适应窗口（快捷键 0）', '', fitCanvas);
    var btnOne = dockButton('1:1', '实际大小 100%', '', function () { applyZoomAtCenter(1); });

    pct.addEventListener('click', function (e) {
      e.stopPropagation();
      openPctEditor();
    });

    bar.appendChild(btnOut);
    bar.appendChild(pct);
    bar.appendChild(btnIn);
    var sep = document.createElement('span');
    sep.className = 'xt-dock-sep';
    bar.appendChild(sep);
    bar.appendChild(btnFit);
    bar.appendChild(btnOne);

    root.appendChild(bar);

    if (window.getComputedStyle(dock.wrap).position === 'static') {
      dock.wrap.style.position = 'relative';
    }
    dock.wrap.appendChild(root);

    dock.root = root;
    dock.pct = pct;

    syncDockPct();
  }

  function teardownDock() {
    if (dock.root && dock.root.parentNode) dock.root.parentNode.removeChild(dock.root);
    dock.root = null; dock.pct = null;
    dock.wrap = null; dock.c = null; dock.api = null;
  }

  function syncDockPct() {
    safe(function () {
      if (dock.pct && dock.c) dock.pct.textContent = Math.round(dock.c.getZoom() * 100) + '%';
    });
  }

  function openPctEditor() {
    if (!dock.pct || !dock.c) return;
    var live = liveCanvas();
    if (!live) return;
    var input = document.createElement('input');
    input.type = 'text';
    input.className = 'xt-dock-input';
    input.value = String(Math.round(live.c.getZoom() * 100));
    dock.pct.style.display = 'none';
    dock.pct.parentNode.insertBefore(input, dock.pct.nextSibling);
    input.focus();
    input.select();
    var done = false;
    function commit(apply) {
      if (done) return;
      done = true;
      var v = parseFloat(String(input.value).replace(/[^\d.]/g, ''));
      if (apply && isFinite(v) && v > 0) applyZoomAtCenter(v / 100);
      if (input.parentNode) input.parentNode.removeChild(input);
      dock.pct.style.display = '';
      syncDockPct();
    }
    input.addEventListener('keydown', function (e) {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); commit(true); }
      else if (e.key === 'Escape') { e.preventDefault(); commit(false); }
    });
    input.addEventListener('blur', function () { commit(true); });
    input.addEventListener('click', function (e) { e.stopPropagation(); });
  }

  function ensureDock() {
    safe(function () {
      var live = liveCanvas();
      if (!live) {
        if (dock.root) teardownDock();
        return;
      }
      if (!dock.root || dock.root.parentNode !== dock.wrap) {
        if (dock.root) teardownDock();
        buildDock();
      }
      syncDockPct();
    });
  }

  function isEditableTarget(e) {
    var t = e.target;
    if (!t || !t.tagName) return false;
    var tag = t.tagName.toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!t.isContentEditable;
  }

  function initMapShortcuts(fab) {
    if (dock.boundKeys) return;
    dock.boundKeys = true;
    document.addEventListener('keydown', function (e) {
      if (isEditableTarget(e)) return;
      var k = e.key;
      if (e.ctrlKey || e.metaKey || e.altKey) {
        var low = k.toLowerCase();
        if (low === 'z' && !e.shiftKey) {
          safe(function () {
            var lv = liveCanvas();
            if (lv && typeof lv.api.undo === 'function') { e.preventDefault(); lv.api.undo(); }
          });
          return;
        }
        if (low === '=' || low === '+' || low === '-' || low === '0') {
          if (!liveCanvas()) return;
          e.preventDefault();
          if (low === '0') fitCanvas();
          else zoomCanvas(low === '-' ? 1 / DOCK_ZOOM_STEP : DOCK_ZOOM_STEP);
        }
        return;
      }
      if (k === '+' || k === '=') zoomCanvas(DOCK_ZOOM_STEP);
      else if (k === '-' || k === '_') zoomCanvas(1 / DOCK_ZOOM_STEP);
      else if (k === '0') fitCanvas();
      else if ((k === 'f' || k === 'F') && findCanvasWrap()) fab.fs.click();
    });
  }

  /* ========================================================================
   * Resizable / collapsible side panels (MapEditorView only).
   * Each of .editor-left / .editor-right gets a drag strip on its inner edge
   * (double-click resets the default width) and a chevron button that
   * collapses the panel; a collapsed panel becomes a slim edge rail.
   * Widths and collapsed state persist in localStorage. The editor already
   * observes .canvas-wrap with a ResizeObserver, so the fabric canvas resizes
   * itself automatically while a panel is being dragged.
   * ===================================================================== */
  var PANEL_DEFAULTS = { left: 230, right: 260 };
  var PANEL_MIN = 150;
  var panelState = { body: null, left: null, right: null, displayBody: null, display: null };

  /* chevron pointing outward = "collapse this side", inward = "expand" */
  var ICON_CHEV_L = 'M14 6l-6 6 6 6';
  var ICON_CHEV_R = 'M10 6l6 6-6 6';

  function chevronBtn(iconPath, title) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'xt-panel-toggle';
    setTip(b, title);
    b.setAttribute('aria-label', title);
    var svg = document.createElementNS(SVGNS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.6');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    var p = document.createElementNS(SVGNS, 'path');
    p.setAttribute('d', iconPath);
    svg.appendChild(p);
    b.appendChild(svg);
    return b;
  }

  function makePanelController(body, panel, side, keyPrefix, defaultWidth) {
    var key = keyPrefix || side;
    var lsW = 'xmltool.panel.' + key + '.width';
    var lsC = 'xmltool.panel.' + key + '.collapsed';
    var collapsedClass = side === 'left' ? 'xt-l-collapsed' : 'xt-r-collapsed';
    var defaultW = defaultWidth || PANEL_DEFAULTS[side];

    /* The panel's own wall IS the drag strip: a 12px hit zone centred on the
     * border, painting a 2px accent line exactly on that border while hovered
     * or dragged. No floating pill anymore — the old chevron tab stuck 10px out
     * into the canvas and never lined up with the panel edge. */
    if (window.getComputedStyle(panel).position === 'static') {
      panel.style.position = 'relative';
    }
    var handle = document.createElement('div');
    handle.className = 'xt-resize-handle xt-resize-' + side;
    setTip(handle, '拖动调整宽度，双击恢复默认宽度', 700);
    var grip = document.createElement('span');
    grip.className = 'xt-resize-grip';
    handle.appendChild(grip);

    /* the collapse chevron moves onto the panel's own top corner, so the wall
     * stays a clean line and the control no longer overlaps the canvas */
    var collapseIcon = side === 'left' ? ICON_CHEV_L : ICON_CHEV_R;
    var collapseTitle = side === 'left' ? '收起左侧节点树' : '收起右侧属性面板';
    var toggle = chevronBtn(collapseIcon, collapseTitle);
    toggle.className = 'xt-panel-toggle xt-panel-corner';

    var rail = document.createElement('div');
    rail.className = 'xt-panel-rail xt-panel-rail-' + side;
    var expandTitle = side === 'left' ? '展开左侧节点树' : '展开右侧属性面板';
    rail.appendChild(chevronBtn(side === 'left' ? ICON_CHEV_R : ICON_CHEV_L, expandTitle));
    rail.title = '';
    setTip(rail, expandTitle);

    body.appendChild(handle);
    body.appendChild(toggle);
    body.appendChild(rail);

    var st = { panel: panel, side: side, handle: handle, rail: rail,
               width: defaultW, collapsed: false };

    function persist() {
      storageSet(lsW, String(Math.round(st.width)));
      storageSet(lsC, st.collapsed ? '1' : '0');
    }

    /* measured, not computed: the panel is a flex sibling that may carry its
     * own margin/border, so the strip is anchored to its real border box.
     * `left` is resolved against the padding box, so the body's own border
     * width has to come off the percentage-free offset (the display page's
     * .display-body has a 1px border, which used to shift the line 1px). */
    function positionHandle() {
      var br = body.getBoundingClientRect();
      var pr = panel.getBoundingClientRect();
      if (!br.width || !pr.width) return;
      var bl = parseFloat(window.getComputedStyle(body).borderLeftWidth) || 0;
      var bt = parseFloat(window.getComputedStyle(body).borderTopWidth) || 0;
      var base = br.left + bl;
      var x = (side === 'left' ? pr.right : pr.left) - base;
      handle.style.left = x.toFixed(2) + 'px';
      handle.style.right = 'auto';
      /* 纵向也按面板真实边框盒定位：之前 top:0;bottom:0 撑满的是 .editor-body，
         面板底部还有 6px 的容器内边距，拉伸条会探出面板下沿，现在与面板等高 */
      handle.style.top = (pr.top - br.top - bt).toFixed(2) + 'px';
      handle.style.height = pr.height.toFixed(2) + 'px';
      handle.style.bottom = 'auto';
      toggle.style.left = (pr.right - base - 30).toFixed(2) + 'px';
      toggle.style.top = (pr.top - br.top - bt + 6).toFixed(2) + 'px';
    }

    function render() {
      if (st.collapsed) {
        panel.style.width = '0px';
        handle.style.display = 'none';
        toggle.style.display = 'none';
        rail.style.display = 'flex';
        body.classList.add(collapsedClass);
      } else {
        panel.style.width = st.width + 'px';
        handle.style.display = 'flex';
        toggle.style.display = 'flex';
        rail.style.display = 'none';
        body.classList.remove(collapsedClass);
        positionHandle();
      }
    }

    function setCollapsed(v) {
      if (v === st.collapsed) return;
      st.collapsed = v;
      render();
      persist();
    }

    /* clicks on the chevron must never start a drag-session */
    toggle.addEventListener('mousedown', function (e) { e.stopPropagation(); });
    toggle.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      setCollapsed(true);
    });
    rail.addEventListener('click', function () { setCollapsed(false); });

    handle.addEventListener('dblclick', function (e) {
      e.preventDefault();
      st.width = defaultW;
      if (st.collapsed) { st.collapsed = false; }
      render();
      persist();
    });

    handle.addEventListener('mousedown', function (e) {
      if (e.button !== 0) return;
      e.preventDefault();
      var startX = e.clientX;
      var startW = st.width;
      handle.classList.add('is-dragging');
      document.documentElement.classList.add('xt-resizing');

      function onMove(ev) {
        var max = Math.floor(body.getBoundingClientRect().width * 0.5);
        var w = side === 'left'
          ? startW + (ev.clientX - startX)
          : startW - (ev.clientX - startX);
        w = Math.max(PANEL_MIN, Math.min(max, Math.round(w)));
        if (w === st.width) return;
        st.collapsed = false;
        st.width = w;
        panel.style.width = w + 'px';
        body.classList.remove(collapsedClass);
        rail.style.display = 'none';
        handle.style.display = 'flex';
        toggle.style.display = 'flex';
        positionHandle();
      }
      function onUp() {
        handle.classList.remove('is-dragging');
        document.documentElement.classList.remove('xt-resizing');
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        if (st.collapsed) render();
        persist();
      }
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });

    /* the strip tracks the panel border through every relayout (window resize,
     * scrollbar appearing, the property panel's content growing) */
    if (typeof ResizeObserver === 'function') {
      var ro = new ResizeObserver(function () { if (!st.collapsed) positionHandle(); });
      ro.observe(panel);
      ro.observe(body);
    }
    window.addEventListener('resize', function () { if (!st.collapsed) positionHandle(); });

    var savedW = parseInt(storageGet(lsW), 10);
    if (isFinite(savedW) && savedW >= PANEL_MIN) st.width = savedW;
    st.collapsed = storageGet(lsC) === '1';
    render();
    return st;
  }

  /* ---- 属性面板底部「+ 新增属性 / 保存修改」：按实测边缘贴齐上面的属性行 ----
   * 纯 CSS 用 flex 1 1 0 分宽，遇到滚动条 / 内边距差异时按钮会比属性行宽出一截。
   * 这里直接量第一行 .attr-row 的实际左右边缘，把两个按钮的宽度和外边距写成
   * 具体像素，保证左缘等于属性行左缘、右缘等于属性行右缘。 */
  function alignAttrButtons() {
    var eds = document.querySelectorAll('.attrs-editor');
    for (var i = 0; i < eds.length; i++) {
      var ed = eds[i];
      var row = ed.querySelector('.attr-row');
      if (!row) continue;
      var btns = [];
      for (var j = 0; j < ed.children.length; j++) {
        var k = ed.children[j];
        if (k.tagName === 'BUTTON' && k.className && k.className.indexOf('el-button') >= 0) btns.push(k);
      }
      if (btns.length !== 2) continue;
      var er = ed.getBoundingClientRect();
      if (!er.width) continue;
      var inputs = row.querySelectorAll('.el-input');
      var i1 = inputs[0] ? inputs[0].getBoundingClientRect() : null;
      var i2 = inputs[1] ? inputs[1].getBoundingClientRect() : null;
      var cs = window.getComputedStyle(ed);
      var contentL = er.left + (parseFloat(cs.paddingLeft) || 0);
      var contentR = er.right - (parseFloat(cs.paddingRight) || 0);
      var avail = contentR - contentL;
      var b1 = btns[0], b2 = btns[1];
      var leftOff, w1, gap, w2, rightOff;
      if (i1 && i2 && i1.width > 10 && i2.width > 10) {
        /* 两个按钮分别对齐上方第一行的「属性名」「属性值」输入框，
           不再按整行（含右侧「删」按钮）撑满，右缘不会压到删除列。 */
        leftOff = Math.max(0, i1.left - contentL);
        w1 = i1.width;
        gap = Math.max(0, i2.left - i1.right);
        w2 = i2.width;
        rightOff = Math.max(0, avail - leftOff - w1 - gap - w2);
      } else {
        var rr = row.getBoundingClientRect();
        leftOff = Math.max(0, rr.left - contentL);
        rightOff = Math.max(0, contentR - rr.right);
        var total = avail - leftOff - rightOff;
        if (total < 40) { leftOff = 0; rightOff = 0; total = avail; }
        gap = 8;
        w1 = Math.floor((total - gap) / 2);
        w2 = total - gap - w1;
      }
      function px(v) { return (Math.round(v * 100) / 100) + 'px'; }
      b1.style.setProperty('flex', '0 0 auto', 'important');
      b1.style.setProperty('width', px(w1), 'important');
      b1.style.setProperty('margin-left', px(leftOff), 'important');
      b1.style.setProperty('margin-right', px(gap), 'important');
      b2.style.setProperty('flex', '0 0 auto', 'important');
      b2.style.setProperty('width', px(w2), 'important');
      b2.style.setProperty('margin-left', '0px', 'important');
      b2.style.setProperty('margin-right', px(rightOff), 'important');
      /* 面板拖动改宽时立刻重算，不用等 1.2s 的巡检 */
      if (!ed.__xtRo && typeof ResizeObserver === 'function') {
        ed.__xtRo = new ResizeObserver(function () { alignAttrButtons(); });
        ed.__xtRo.observe(ed);
      }
    }
  }

  function ensurePanelResizers() {
    safe(function () {
      var body = document.querySelector('.editor-body');
      if (!body) {
        panelState.body = null; panelState.left = null; panelState.right = null;
      } else if (panelState.body !== body) {
        /* new editor mount (route change): previous handles were removed with
         * the old body node, so build fresh controllers for this one. */
        panelState.body = body;
        if (window.getComputedStyle(body).position === 'static') {
          body.style.position = 'relative';
        }
        var left = body.querySelector('.editor-left');
        var right = body.querySelector('.editor-right');
        panelState.left = left ? makePanelController(body, left, 'left') : null;
        panelState.right = right ? makePanelController(body, right, 'right') : null;
      }

      /* display (read-only) page: .display-right holds the property panel and
       * gets the same drag / collapse behaviour as the editor side panels. */
      var disp = document.querySelector('.display-body');
      if (!disp) {
        panelState.displayBody = null; panelState.display = null;
        return;
      }
      if (panelState.displayBody === disp) return;
      panelState.displayBody = disp;
      if (window.getComputedStyle(disp).position === 'static') {
        disp.style.position = 'relative';
      }
      var dpanel = disp.querySelector('.display-right');
      panelState.display = dpanel
        ? makePanelController(disp, dpanel, 'right', 'display-right', 320)
        : null;
    });
  }

  /* ---- map list rename: inject edit button + apply localStorage name overrides ---- */
  var _mapRenameObs = null;
  var _mapRenameBusy = false;

  /* fallback id source when a thumbnail <img> is missing/broken/lazy: the map
   * list API. Ids are snowflake Longs, so they are read as raw digit strings. */
  var _mapListCache = null, _mapListMtime = 0, _mapListLoading = false;
  function ensureMapListLoaded() {
    if (_mapListLoading) return;
    if (_mapListCache && Date.now() - _mapListMtime < 30000) return;
    if (typeof fetch !== 'function') return;
    _mapListLoading = true;
    fetch('/map/list', { headers: { Accept: 'application/json' }, cache: 'no-store' })
      .then(function (r) { return r.text(); })
      .then(function (txt) {
        var list = [];
        var re = /"id"\s*:\s*(\d+)[\s\S]*?"mapName"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
        var m;
        while ((m = re.exec(txt)) !== null) {
          list.push({ id: m[1], mapName: m[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\') });
        }
        if (list.length) {
          _mapListCache = list;
          _mapListMtime = Date.now();
          applyMapRename();
        }
      })
      .catch(function () {})
      .then(function () { _mapListLoading = false; });
  }

  /* Vue reuses table rows in place on data changes (e.g. after a delete or a
   * re-import): it patches img.src to the new row's URL but leaves our
   * data-xt-map-id attribute untouched. A live /map/{id}/pgm src is therefore
   * the ONLY authoritative id source; the attribute is just a fallback for
   * rows whose src we already swapped to a cached dataURL thumbnail. */
  function resolveImgMapId(img) {
    if (!img) return null;
    var src = img.currentSrc || img.src || '';
    var m = src.match(/\/map\/(\d+)\/pgm/);
    if (m) {
      if (img.getAttribute('data-xt-map-id') !== m[1]) img.setAttribute('data-xt-map-id', m[1]);
      return m[1];
    }
    return img.getAttribute('data-xt-map-id');
  }

  function applyMapRename() {
    if (_mapRenameBusy) return;
    if (document.hidden) return;                     /* nothing renders while hidden */
    _mapRenameBusy = true;
    safe(function () {
      var tables = document.querySelectorAll('.el-table');
      if (!tables.length) return;                    /* cheap exit: not the map list page */
      var table = null;
      /* pick the table that has a "地图名称" header (the map list) */
      for (var ti = 0; ti < tables.length; ti++) {
        var ths = tables[ti].querySelectorAll('th .cell');
        for (var k = 0; k < ths.length; k++) {
          if ((ths[k].textContent || '').indexOf('\u5730\u56fe\u540d\u79f0') >= 0) { table = tables[ti]; break; }
        }
        if (table) break;
      }
      if (!table) return;

      /* locate the name column index from the header */
      var headers = table.querySelectorAll('th .cell');
      var nameColIdx = -1;
      for (var hi = 0; hi < headers.length; hi++) {
        if ((headers[hi].textContent || '').indexOf('\u5730\u56fe\u540d\u79f0') >= 0) { nameColIdx = hi; break; }
      }
      if (nameColIdx < 0) nameColIdx = 1; /* fallback: 2nd column is the map name */

      var rows = table.querySelectorAll('.el-table__body tr, tbody tr');

      /* pass 1: snapshot each row and resolve its mapId — thumbnail
       * <img src="/map/{id}/pgm"> first; rows without a usable img fall back
       * to a name->id match against /map/list (broken/lazy thumbnails) */
      var infos = [];
      var needFallback = false;
      for (var ri = 0; ri < rows.length; ri++) {
        var r0 = rows[ri];
        var cells0 = r0.querySelectorAll('td .cell');
        if (cells0.length <= nameColIdx) continue;
        var nameCell0 = cells0[nameColIdx];
        var img0 = r0.querySelector('img');
        var mapId0 = img0 ? resolveImgMapId(img0) : null;
        var wrap0 = nameCell0.querySelector('.xt-map-name-wrap');
        var orig0 = (nameCell0.textContent || '').trim();
        if (wrap0) orig0 = wrap0.getAttribute('data-orig') || orig0;
        if (!mapId0) needFallback = true;
        infos.push({ nameCell: nameCell0, mapId: mapId0, orig: orig0 });
      }
      if (needFallback) {
        if (_mapListCache && infos.length === _mapListCache.length) {
          var claimed = {};
          for (var ci = 0; ci < infos.length; ci++) {
            if (infos[ci].mapId) claimed[infos[ci].mapId] = true;
          }
          for (var fi = 0; fi < infos.length; fi++) {
            if (infos[fi].mapId) continue;
            for (var li = 0; li < _mapListCache.length; li++) {
              var ent = _mapListCache[li];
              if (!claimed[ent.id] && ent.mapName === infos[fi].orig) {
                infos[fi].mapId = ent.id;
                claimed[ent.id] = true;
                break;
              }
            }
          }
        }
        ensureMapListLoaded();
      }

      /* pass 2: build/sync the name wrapper + buttons for resolved rows */
      for (var ii = 0; ii < infos.length; ii++) {
        var info = infos[ii];
        if (!info.mapId) continue;
        var nameCell = info.nameCell;
        var mapId = info.mapId;

        var wrap = nameCell.querySelector('.xt-map-name-wrap');
        var origText;
        if (wrap && wrap.getAttribute('data-map-id') !== String(mapId)) {
          /* this row was reused for another map: the wrapper, its data-orig
           * and both button click closures all belong to the previous map,
           * and the cell text still shows the previous map's name (so it is
           * NOT a valid source). Rebuild from the server list instead; if the
           * list has not arrived yet, skip this row — the fetch completion
           * re-runs applyMapRename and rebuilds it then. */
          var se = null;
          if (_mapListCache) {
            for (var si = 0; si < _mapListCache.length; si++) {
              if (String(_mapListCache[si].id) === String(mapId)) { se = _mapListCache[si]; break; }
            }
          }
          if (!se) { _mapListMtime = 0; ensureMapListLoaded(); continue; }
          nameCell.innerHTML = '';
          wrap = null;
          origText = se.mapName;
        } else if (wrap) {
          origText = wrap.getAttribute('data-orig') || (nameCell.textContent || '').trim();
        } else {
          origText = (nameCell.textContent || '').trim();
        }
        var renamed = getMapName(mapId, origText);

        /* build/reuse a wrapper for the name text + edit button */
        if (!wrap) {
          nameCell.innerHTML = '';
          wrap = document.createElement('span');
          wrap.className = 'xt-map-name-wrap';
          wrap.setAttribute('data-orig', origText);
          wrap.setAttribute('data-map-id', String(mapId));
          wrap.style.cssText = 'display:inline-flex;align-items:center;gap:6px;max-width:100%;';
          var txt = document.createElement('span');
          txt.className = 'xt-map-name-text';
          txt.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'xt-map-rename-btn';
          setTip(btn, '\u91cd\u547d\u540d\u5730\u56fe');
          btn.style.cssText = 'flex:0 0 auto;width:22px;height:22px;padding:0;border:1px solid #dcdfe6;border-radius:4px;background:#fff;color:#909399;cursor:pointer;font-size:13px;line-height:1;';
          btn.innerHTML = '&#9998;';
          btn.onmouseover = function () { this.style.color = '#409eff'; this.style.borderColor = '#a0cfff'; };
          btn.onmouseout = function () { this.style.color = '#909399'; this.style.borderColor = '#dcdfe6'; };
          (function (mid, cell, textEl, orig) {
            btn.addEventListener('click', function (ev) {
              ev.stopPropagation();
              startRenameInline(mid, cell, textEl, orig);
            });
          })(mapId, nameCell, txt, origText);
          var riBtn = document.createElement('button');
          riBtn.type = 'button';
          riBtn.className = 'xt-map-reimport-btn';
          setTip(riBtn, '重新导入：用新文件夹替换此地图文件（保留自定义名称）');
          riBtn.style.cssText = 'flex:0 0 auto;width:22px;height:22px;padding:0;border:1px solid #dcdfe6;border-radius:4px;background:#fff;color:#909399;cursor:pointer;font-size:13px;line-height:1;';
          riBtn.innerHTML = '&#8635;';
          riBtn.onmouseover = function () { this.style.color = '#e6a23c'; this.style.borderColor = '#f3d19e'; };
          riBtn.onmouseout = function () { this.style.color = '#909399'; this.style.borderColor = '#dcdfe6'; };
          (function (mid, orig) {
            riBtn.addEventListener('click', function (ev) {
              ev.stopPropagation();
              ev.preventDefault();
              startReimport(mid, orig, riBtn);
            });
          })(mapId, origText);
          wrap.appendChild(txt);
          wrap.appendChild(btn);
          wrap.appendChild(riBtn);
          nameCell.appendChild(wrap);
        }
        var txtEl = wrap.querySelector('.xt-map-name-text');
        /* only touch the DOM when values actually change, otherwise the
           MutationObserver re-fires on our own writes -> infinite loop */
        if (txtEl.textContent !== renamed) { txtEl.textContent = renamed; setTip(txtEl, renamed); }
        var wantColor = renamed !== origText ? '#409eff' : '';
        if (txtEl.style.color !== wantColor) txtEl.style.color = wantColor;
        var wantTitle = renamed !== origText ? ('原名：' + origText) : '';
        if ((wrap.getAttribute('data-xt-tip') || '') !== wantTitle) setTip(wrap, wantTitle);
      }

      /* paginate first (decides which rows are on screen), then load only
       * the thumbnails of the current page */
      applyMapPagination(table, rows);
      processMapThumbs(rows);
    });
    _mapRenameBusy = false;
  }

  /* ---------------- map list pagination (frontend-only) ----------------
   * The backend /map/list returns ALL maps and MapListView renders every row
   * — there is no hard cap. We paginate client-side: 10 rows per page, pager
   * bar appears only when needed. Page state lives in memory. */
  var MAP_PAGE_SIZE = 10;
  var _mapPage = 1;

  function applyMapPagination(table, rows) {
    if (!table || !rows) return;
    var total = rows.length;
    var parent = table.parentNode;
    var pager = parent ? parent.querySelector(':scope > .xt-map-pager') : null;

    if (total <= MAP_PAGE_SIZE) {
      for (var a = 0; a < total; a++) { if (rows[a].style.display === 'none') rows[a].style.display = ''; }
      if (pager) pager.parentNode.removeChild(pager);
      return;
    }

    var pages = Math.ceil(total / MAP_PAGE_SIZE);
    if (_mapPage > pages) _mapPage = pages;
    if (_mapPage < 1) _mapPage = 1;
    var start = (_mapPage - 1) * MAP_PAGE_SIZE;
    for (var i = 0; i < total; i++) {
      var want = (i >= start && i < start + MAP_PAGE_SIZE) ? '' : 'none';
      if (rows[i].style.display !== want) rows[i].style.display = want;
    }

    if (!pager && parent) {
      pager = document.createElement('div');
      pager.className = 'xt-map-pager';
      pager.style.cssText = 'display:flex;align-items:center;gap:6px;justify-content:flex-end;padding:10px 4px;font-size:13px;color:#606266;user-select:none;';
      parent.insertBefore(pager, table.nextSibling);
    }
    if (pager) syncMapPager(pager, pages, total);
  }

  function syncMapPager(pager, pages, total) {
    var sig = _mapPage + '/' + pages + '/' + total;
    if (pager.__sig === sig) return; /* no DOM churn -> no observer loop */
    pager.__sig = sig;
    pager.innerHTML = '';

    var label = document.createElement('span');
    label.textContent = '共 ' + total + ' 张';
    label.style.marginRight = '8px';
    pager.appendChild(label);

    function btn(text, page, disabled, active) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = text;
      b.disabled = !!disabled;
      b.style.cssText = 'min-width:28px;height:28px;padding:0 6px;border:1px solid ' +
        (active ? '#409eff' : '#dcdfe6') + ';border-radius:3px;font-size:13px;line-height:1;' +
        'background:' + (active ? '#409eff' : (disabled ? '#f5f7fa' : '#fff')) + ';' +
        'color:' + (active ? '#fff' : (disabled ? '#c0c4cc' : '#606266')) + ';' +
        'cursor:' + (disabled ? 'not-allowed' : 'pointer') + ';';
      if (!disabled) {
        b.addEventListener('click', function () {
          _mapPage = page;
          applyMapRename();
        });
      }
      return b;
    }

    pager.appendChild(btn('‹', _mapPage - 1, _mapPage <= 1, false));
    for (var p = 1; p <= pages; p++) {
      pager.appendChild(btn(String(p), p, false, p === _mapPage));
    }
    pager.appendChild(btn('›', _mapPage + 1, _mapPage >= pages, false));
  }

  /* ---------------- thumbnail downscale ----------------
   * The backend serves thumbnails via /map/{id}/pgm with Cache-Control:
   * no-cache, no-store and no ETag, at FULL map resolution (measured up to
   * 13317x5140 — ~273MB decoded bitmap each). Every SPA route change back to
   * the map list re-downloads and re-decodes all of them -> the page freezes.
   * Fix: fetch each thumbnail once, downscale to <=240px wide, cache the tiny
   * dataURL in memory, and swap img.src in the same frame the row renders
   * (MutationObserver runs as a microtask, before the browser dispatches the
   * original request — so revisits cost zero network and zero big decodes). */
  var _thumbCache = {};    /* mapId -> small dataURL */
  var _thumbInflight = {}; /* mapId -> true while a downscale is running */
  var THUMB_MAX_W = 240;
  var THUMB_PLACEHOLDER = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

  /* Cache-first service worker for /map/{id}/pgm so el-image's own repeat
   * requests on route revisits never hit the network twice. */
  try {
    if ('serviceWorker' in navigator && !window.__xtPgmSw) {
      window.__xtPgmSw = true;
      navigator.serviceWorker.register('/sw-pgm-cache.js').catch(function () {});
    }
  } catch (e) {}

  function downscaleThumb(id, url) {
    if (_thumbInflight[id]) return;
    _thumbInflight[id] = true;
    fetch(url, { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('http'); return r.blob(); })
      .then(function (blob) {
        if (typeof createImageBitmap === 'function') return createImageBitmap(blob);
        return new Promise(function (res, rej) {
          var u = URL.createObjectURL(blob);
          var im = new Image();
          im.onload = function () { URL.revokeObjectURL(u); res(im); };
          im.onerror = function () { URL.revokeObjectURL(u); rej(new Error('img')); };
          im.src = u;
        });
      })
      .then(function (bmp) {
        var w = bmp.width, h = bmp.height;
        if (!w || !h) throw new Error('empty');
        var scale = Math.min(1, THUMB_MAX_W / w);
        var cw = Math.max(1, Math.round(w * scale));
        var ch = Math.max(1, Math.round(h * scale));
        var cv = document.createElement('canvas');
        cv.width = cw; cv.height = ch;
        cv.getContext('2d').drawImage(bmp, 0, 0, cw, ch);
        if (bmp.close) { try { bmp.close(); } catch (e) {} }
        _thumbCache[id] = cv.toDataURL('image/jpeg', 0.82);
        /* swap any currently-rendered rows for this id right away */
        applyMapRename();
      })
      .catch(function () {})
      .then(function () { _thumbInflight[id] = false; });
  }

  /* 只让当前页真正加载缩略图。分页把其余行 display:none，但 el-image 仍会
   * 请求全分辨率 PGM（单张可达几十 MB、解码上百 MB）。这里在首次渲染的同一
   * 个任务内把非当前页的 src 摘掉（Vue 已渲染但浏览器尚未发出图片请求），
   * 翻页时再按需恢复，避免首屏同时解码几十张大图。 */
  function processMapThumbs(rows) {
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var img = row.querySelector('img');
      if (!img) continue;
      var visible = row.style.display !== 'none';
      var src = img.getAttribute('src') || '';
      var deferred = img.getAttribute('data-xt-defer-src');

      if (!visible) {
        if (deferred || src.indexOf('/map/') < 0) continue; /* parked or already small */
        resolveImgMapId(img);                               /* record id before dropping src */
        img.setAttribute('data-xt-defer-src', src);
        img.setAttribute('src', THUMB_PLACEHOLDER);
        continue;
      }

      if (deferred) {
        img.removeAttribute('data-xt-defer-src');
        var did = resolveImgMapId(img);
        if (did && _thumbCache[did]) { img.setAttribute('src', _thumbCache[did]); continue; }
        img.setAttribute('src', deferred);
      }

      var url = img.getAttribute('src') || '';
      var m = url.match(/\/map\/(\d+)\/pgm(\?.*)?$/);
      var id = resolveImgMapId(img);
      if (!id) continue;
      if (_thumbCache[id]) {
        if (url.indexOf('data:') !== 0) img.setAttribute('src', _thumbCache[id]);
        continue;
      }
      if (m) downscaleThumb(id, m[0]);
    }
  }

  function startRenameInline(mapId, cell, textEl, origText) {
    safe(function () {
      var current = getMapName(mapId, origText);
      var input = document.createElement('input');
      input.type = 'text';
      input.value = current;
      input.style.cssText = 'width:140px;height:24px;padding:0 6px;border:1px solid #409eff;border-radius:4px;font-size:13px;outline:none;';
      var wrap = cell.querySelector('.xt-map-name-wrap');
      if (wrap) wrap.style.display = 'none';
      cell.appendChild(input);
      input.focus();
      input.select();
      function commit() {
        var val = input.value.trim();
        setMapName(mapId, val);
        input.remove();
        if (wrap) wrap.style.display = '';
        applyMapRename();
      }
      function cancel() {
        input.remove();
        if (wrap) wrap.style.display = '';
      }
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); commit(); }
        else if (e.key === 'Escape') { e.preventDefault(); cancel(); }
      });
      input.addEventListener('blur', commit);
    });
  }

  /* ---------------- per-map re-import (replace files, keep custom name) ----------------
   * Mirrors MapFolderUpload's smart selection (auto-pick the right pgm/yaml/xml when a
   * folder contains extras) and its PNG -> P5 PGM conversion. Flow:
   *   1. pick a folder, select exactly one pgm/png + yaml + xml
   *   2. POST /map/upload-folder (field "files") -> new snowflake id (read as raw string,
   *      JSON.parse would lose precision on the 19-digit Long)
   *   3. if the backend rejects with "map code already exists" (same mapCode as the old
   *      record), delete the old map first and retry once
   *   4. delete the old map, migrate the localStorage display name oldId -> newId, reload
   * -------------------------------------------------------------------------------------- */
  function readFileText(file) {
    if (file && typeof file.text === 'function') {
      return Promise.resolve().then(function () { return file.text(); });
    }
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(String(r.result || '')); };
      r.onerror = function () { reject(new Error('文件读取失败')); };
      r.readAsText(file);
    });
  }

  function probeFiles(files, probe) {
    var i = 0;
    function next() {
      if (i >= files.length) return Promise.resolve(null);
      var f = files[i++];
      return Promise.resolve().then(function () { return probe(f); })
        .then(function (ok) { return ok ? f : next(); })
        .catch(function () { return next(); });
    }
    return next();
  }

  function blobHead(file, bytes) {
    return Promise.resolve().then(function () {
      if (file && file.slice) return file.slice(0, bytes).text();
      return readFileText(file).then(function (t) { return t.slice(0, bytes); });
    });
  }

  function convertPngToPgm(pngFile, pgmName, yamlFile) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(pngFile);
      var img = new Image();
      img.onload = function () {
        try {
          var cv = document.createElement('canvas');
          cv.width = img.naturalWidth || img.width;
          cv.height = img.naturalHeight || img.height;
          var cx = cv.getContext('2d');
          cx.drawImage(img, 0, 0);
          URL.revokeObjectURL(url);
          var id = cx.getImageData(0, 0, cv.width, cv.height);
          var pd = new Uint8Array(cv.width * cv.height);
          for (var j = 0; j < pd.length; j++) {
            pd[j] = Math.round(0.299 * id.data[4 * j] + 0.587 * id.data[4 * j + 1] + 0.114 * id.data[4 * j + 2]);
          }
          var hdr = new TextEncoder().encode('P5\n' + cv.width + ' ' + cv.height + '\n255\n');
          var buf = new Uint8Array(hdr.length + pd.length);
          buf.set(hdr, 0);
          buf.set(pd, hdr.length);
          var pgm = new File([buf], pgmName, { type: 'application/octet-stream' });
          readFileText(yamlFile).then(function (yt) {
            var ny = new File([yt.replace(/^(\s*image\s*:\s*)\S+/m, '$1' + pgmName)], yamlFile.name, { type: 'text/yaml' });
            resolve({ pgm: pgm, yaml: ny });
          }).catch(reject);
        } catch (e) {
          URL.revokeObjectURL(url);
          reject(e);
        }
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error('PNG 图片加载失败'));
      };
      img.src = url;
    });
  }

  function pickMapFiles(fileList) {
    var all = Array.prototype.slice.call(fileList || []);
    function lower(f) { return (f.name || '').toLowerCase(); }
    function base(f) { return lower(f).replace(/\.[^.]+$/, ''); }
    var pgms = all.filter(function (f) { return lower(f).endsWith('.pgm'); });
    var pngs = all.filter(function (f) { return lower(f).endsWith('.png'); });
    var yamls = all.filter(function (f) { var n = lower(f); return n.endsWith('.yaml') || n.endsWith('.yml'); });
    var xmls = all.filter(function (f) { return lower(f).endsWith('.xml'); });
    var miss = [];
    if (!pgms.length && !pngs.length) miss.push('.pgm');
    if (!yamls.length) miss.push('.yaml');
    if (!xmls.length) miss.push('.xml');
    if (miss.length) return Promise.reject(new Error('文件夹缺少 ' + miss.join(' / ') + ' 文件，无法导入'));

    var yaml = yamls[0];
    var imageBase = '';

    function finalize(pgm, xml) {
      if (pgm) return Promise.resolve({ pgm: pgm, yaml: yaml, xml: xml, usedPng: false });
      var png = pngs[0];
      if (pngs.length > 1) {
        png = (imageBase && pngs.filter(function (f) { return base(f) === imageBase; })[0]) ||
          pngs.filter(function (f) { return base(f) === base(yaml); })[0] || pngs[0];
      }
      toast('未找到 .pgm，正在将 PNG 转换为 PGM…');
      return convertPngToPgm(png, base(png) + '.pgm', yaml)
        .then(function (r) { return { pgm: r.pgm, yaml: r.yaml, xml: xml, usedPng: true }; });
    }

    return Promise.resolve()
      .then(function () {
        if (yamls.length <= 1) return;
        return probeFiles(yamls, function (f) {
          return readFileText(f).then(function (t) {
            return /^\s*image\s*:/m.test(t) && /^\s*resolution\s*:/m.test(t);
          });
        }).then(function (f) { if (f) yaml = f; });
      })
      .then(function () {
        return readFileText(yaml).then(function (txt) {
          var mm = txt.match(/^\s*image\s*:\s*(\S+)/m);
          if (mm) imageBase = mm[1].split(/[\\/]/).pop().toLowerCase().replace(/\.[^.]+$/, '');
        });
      })
      .then(function () {
        var pgm = pgms[0];
        if (pgms.length > 1) {
          var byImage = imageBase && pgms.filter(function (f) { return base(f) === imageBase; })[0];
          var byYaml = pgms.filter(function (f) { return base(f) === base(yaml); })[0];
          if (byImage) pgm = byImage;
          else if (byYaml) pgm = byYaml;
          else return probeFiles(pgms, function (f) {
            return blobHead(f, 2).then(function (h) { return h === 'P5' || h === 'P2'; });
          }).then(function (f) {
            if (f) pgm = f;
            return pickXml(pgm);
          });
        }
        return pickXml(pgm);
      });

    function pickXml(pgm) {
      var xml = xmls[0];
      if (xmls.length <= 1) return finalize(pgm, xml);
      var hints = [pgm ? base(pgm) : '', base(yaml), imageBase].filter(Boolean);
      var byHint = xmls.filter(function (f) { return hints.indexOf(base(f)) >= 0; })[0];
      if (byHint) return finalize(pgm, byHint);
      return probeFiles(xmls, function (f) {
        return blobHead(f, 65536).then(function (t) { return /<\s*(point|path)\b/i.test(t); });
      }).then(function (f) {
        if (f) xml = f;
        return finalize(pgm, xml);
      });
    }
  }

  function extractResultInfo(txt) {
    txt = String(txt || '');
    var dm = txt.match(/"data"\s*:\s*(?:"(\d+)"|(\d+))/);
    var newId = dm ? (dm[1] || dm[2]) : null;
    var mm = txt.match(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    var msg = mm ? mm[1].replace(/\\"/g, '"').replace(/\\n/g, '\n').replace(/\\\\/g, '\\') : '';
    return { newId: newId, msg: msg };
  }

  function uploadMapFiles(files) {
    return new Promise(function (resolve, reject) {
      var fd = new FormData();
      for (var i = 0; i < files.length; i++) fd.append('files', files[i], files[i].name);
      var x = new XMLHttpRequest();
      x.open('POST', '/map/upload-folder');
      x.timeout = 300000;
      x.onload = function () {
        var txt = x.responseText || '';
        var info = extractResultInfo(txt);
        if (x.status >= 200 && x.status < 300 && /"code"\s*:\s*200\b/.test(txt)) {
          resolve(info.newId);
        } else {
          var err = new Error(info.msg || ('上传失败（HTTP ' + x.status + '）'));
          err.raw = txt;
          reject(err);
        }
      };
      x.onerror = function () { reject(new Error('网络错误，上传失败')); };
      x.ontimeout = function () { reject(new Error('上传超时')); };
      x.send(fd);
    });
  }

  function deleteMapById(mapId) {
    return new Promise(function (resolve, reject) {
      var x = new XMLHttpRequest();
      x.open('DELETE', '/map/' + encodeURIComponent(mapId));
      x.timeout = 60000;
      x.onload = function () {
        var txt = x.responseText || '';
        if (x.status >= 200 && x.status < 300 && /"code"\s*:\s*200\b/.test(txt)) {
          resolve();
        } else {
          var info = extractResultInfo(txt);
          reject(new Error(info.msg || ('删除失败（HTTP ' + x.status + '）')));
        }
      };
      x.onerror = function () { reject(new Error('网络错误，删除旧地图失败')); };
      x.ontimeout = function () { reject(new Error('删除旧地图超时')); };
      x.send();
    });
  }

  function isDupMapError(err) {
    var msg = (err && (err.message || '') + ' ' + (err.raw || '')) || '';
    return /200002|地图编码|已存在|重复/.test(msg);
  }

  function migrateMapName(oldId, newId) {
    if (!newId || String(newId) === String(oldId)) return;
    safe(function () {
      var all = getMapNames();
      if (all[oldId] != null) {
        all[String(newId)] = all[oldId];
        delete all[oldId];
        storageSet(LS_MAP_NAMES, JSON.stringify(all));
      }
    });
  }

  /* ---------------- 目录选择：走 File System Access ----------------
   * <input webkitdirectory> 选完文件夹后，Chromium 会弹一个
   * “是否将 N 个文件上传到此站点？” 的浏览器原生确认框（不是我们的 UI），
   * 这个框没法改样式。WebView2 已经是 Chromium 158，支持 showDirectoryPicker，
   * 直接用系统目录选择框拿目录句柄自己读文件，就不会再出现那个框。 */
  function canPickDir() {
    return !!(window.showDirectoryPicker && window.isSecureContext);
  }
  function readDirFiles(dir) {
    var it = dir.values();
    var out = [];
    function step() {
      return it.next().then(function (r) {
        if (r.done) return out;
        var h = r.value;
        if (h.kind === 'file' && /\.(pgm|png|ya?ml|xml)$/i.test(h.name)) {
          return h.getFile().then(function (f) { out.push(f); return step(); });
        }
        return step();
      });
    }
    return step();
  }
  function pickDirFiles() {
    return window.showDirectoryPicker({ id: 'xt-map-folder', mode: 'read' }).then(readDirFiles);
  }
  /* 兼容回退：万一某些运行环境不弹目录框，仍用老的 input 方式（会有那个原生确认框） */
  function legacyFolderPick(onFiles) {
    var input = document.createElement('input');
    input.type = 'file';
    input.setAttribute('webkitdirectory', '');
    input.setAttribute('directory', '');
    input.multiple = true;
    input.style.display = 'none';
    input.addEventListener('change', function () {
      if (input.files && input.files.length) onFiles(input.files);
    });
    document.body.appendChild(input);
    input.click();
    window.setTimeout(function () { if (input.parentNode) input.parentNode.removeChild(input); }, 120000);
  }
  function importFolderFiles(files) {
    return pickMapFiles(files).then(function (p) {
      return uploadMapFiles([p.pgm, p.yaml, p.xml]);
    }).then(function () {
      toast('导入成功，正在刷新…');
      window.setTimeout(function () { window.location.reload(); }, 1200);
    });
  }

  /* 主路径：让主进程弹系统文件夹对话框（标题是“选择地图文件夹”，没有“网站”字样），
     选完直接把路径交给后端从磁盘读文件——66MB 的 pgm 也不用经过浏览器上传。 */
  function pickFolderNative() {
    return new Promise(function (resolve, reject) {
      var x = new XMLHttpRequest();
      x.open('POST', '/dialog/pick-folder');
      x.setRequestHeader('Content-Type', 'application/json');
      x.timeout = 0; // 用户可能翻很久，不设超时
      x.onload = function () {
        var j = null;
        try { j = JSON.parse(x.responseText || '{}'); } catch (e) {}
        if (x.status >= 200 && x.status < 300 && j && j.code === 200) resolve(j.data || {});
        else reject(new Error('系统目录框不可用（HTTP ' + x.status + '）'));
      };
      x.onerror = function () { reject(new Error('系统目录框不可用（网络错误）')); };
      x.ontimeout = function () { reject(new Error('系统目录框不可用（超时）')); };
      x.send('{}');
    });
  }
  function importFolderByPath(dirPath) {
    return new Promise(function (resolve, reject) {
      var x = new XMLHttpRequest();
      x.open('POST', '/map/import-folder');
      x.setRequestHeader('Content-Type', 'application/json');
      x.timeout = 600000;
      x.onload = function () {
        var txt = x.responseText || '';
        var info = extractResultInfo(txt);
        if (x.status >= 200 && x.status < 300 && /"code"\s*:\s*200\b/.test(txt)) {
          resolve(info.newId);
        } else {
          var err = new Error(info.msg || ('导入失败（HTTP ' + x.status + '）'));
          err.raw = txt;
          reject(err);
        }
      };
      x.onerror = function () { reject(new Error('网络错误，导入失败')); };
      x.ontimeout = function () { reject(new Error('导入超时')); };
      x.send(JSON.stringify({ path: dirPath }));
    });
  }
  function startFolderImport() {
    pickFolderNative().then(function (r) {
      if (!r || r.canceled || !r.path) return null;
      toast('正在读取文件夹…');
      return importFolderByPath(r.path).then(function () {
        toast('导入成功，正在刷新…');
        window.setTimeout(function () { window.location.reload(); }, 900);
      });
    }).catch(function (err) {
      var msg = String((err && err.message) || err || '');
      if (/系统目录框不可用/.test(msg)) {
        toast('系统目录框不可用，改用其他方式选择…');
        return importFolderViaDirPicker();
      }
      toast('导入失败：' + msg);
    });
  }
  function importFolderViaDirPicker() {
    pickDirFiles().then(function (files) {
      if (!files || !files.length) {
        toast('这个文件夹里没有 .pgm / .yaml / .xml 文件');
        return null;
      }
      return importFolderFiles(files);
    }).catch(function (err) {
      if (err && (err.name === 'AbortError' || err.name === 'NotAllowedError')) return;
      toast('系统目录选择不可用，改用兼容方式…');
      legacyFolderPick(function (files) { importFolderFiles(files); });
    });
  }

  function startReimport(oldId, origName, btn) {
    var showName = getMapName(oldId, origName);
    xtConfirm({
      title: '重新导入「' + showName + '」',
      message: '将用新的地图文件夹替换「' + showName + '」的文件。\n' +
        '自定义名称会自动保留，其他地图不受影响。\n\n' +
        '请选择包含 .pgm（或 .png）、.yaml、.xml 的地图文件夹。',
      okText: '选择文件夹',
      cancelText: '取消'
    }).then(function (ok) {
      if (ok) pickFolder();
    });

    function setBtn(on) {
      if (!btn) return;
      btn.disabled = !on;
      btn.style.opacity = on ? '' : '0.55';
      btn.style.cursor = on ? 'pointer' : 'wait';
    }

    /* 优先走系统目录选择框（File System Access）：<input webkitdirectory> 会让
       Chromium 弹“是否将 N 个文件上传到此站点？”，那个框是浏览器原生的，改不了样式。 */
    /* 优先用主进程的系统对话框 + 后端按路径导入；不可用时退回浏览器目录选择 */
    function pickFolder() {
      setBtn(false);
      pickFolderNative().then(function (r) {
        if (!r || r.canceled || !r.path) { setBtn(true); return null; }
        toast('正在读取文件夹…');
        return applyImport(function () { return importFolderByPath(r.path); });
      }).catch(function (err) {
        var msg = String((err && err.message) || err || '');
        if (/系统目录框不可用/.test(msg)) {
          toast('系统目录框不可用，改用浏览器目录选择…');
          pickByBrowserDir();
          return;
        }
        setBtn(true);
        toast('重新导入失败：' + msg);
      });
    }
    function pickByBrowserDir() {
      setBtn(false);
      if (canPickDir()) {
        pickDirFiles().then(function (files) {
          if (!files || !files.length) {
            setBtn(true);
            toast('这个文件夹里没有 .pgm / .yaml / .xml 文件');
            return;
          }
          runWithFiles(files);
        }).catch(function (err) {
          setBtn(true);
          if (err && (err.name === 'AbortError' || err.name === 'NotAllowedError')) return;
          legacyFolderPick(function (files) { runWithFiles(files); });
        });
        return;
      }
      legacyFolderPick(function (files) { runWithFiles(files); });
    }

    function runWithFiles(files) {
      setBtn(false);
      toast('正在检查并导入地图文件…');
      applyImport(function () {
        return pickMapFiles(files).then(function (p) {
          return uploadMapFiles([p.pgm, p.yaml, p.xml]);
        });
      });
    }

    /* importer 只负责“产出新地图 id”，同名冲突时先删旧图再重试一次，
       毕竟“重新导入”的语义就是替换。 */
    function applyImport(importer) {
      var oldDeleted = false;
      return importer().catch(function (err) {
        if (isDupMapError(err)) {
          toast('地图编码与旧地图相同，正在替换旧地图…');
          return deleteMapById(oldId).then(function () {
            oldDeleted = true;
            return importer();
          });
        }
        throw err;
      }).then(function (newId) {
        function finish() {
          migrateMapName(oldId, newId);
          toast('重新导入成功，正在刷新…');
          window.setTimeout(function () { window.location.reload(); }, 700);
        }
        if (oldDeleted) { finish(); return; }
        toast('新地图导入成功，正在移除旧地图…');
        deleteMapById(oldId).then(finish, function (err) {
          migrateMapName(oldId, newId);
          toast('新地图已导入，但旧地图删除失败：' + ((err && err.message) || err) + '，请手动删除旧地图');
          window.setTimeout(function () { window.location.reload(); }, 2200);
        });
      }).catch(function (err) {
        setBtn(true);
        toast('重新导入失败：' + ((err && err.message) || err || '未知错误'));
      });
    }
  }

  /* ---------------- upload progress for /map/upload-folder ----------------
   * MapFolderUpload 用 axios(XHR) 上传，进度条绑定的 percentage 恒为 0（没有任何
   * 进度回调），看起来像卡死。这里在底层 XHR 的 upload 事件上取真实进度，直接
   * 画到已渲染的进度条上。Vue 只在 loading 状态变化时重渲染该节点，不会立刻
   * 覆盖这里写入的宽度，因此无需改动已编译的组件代码。 */
  function patchUploadProgress() {
    if (window.__xtUploadPatch || !window.XMLHttpRequest) return;
    window.__xtUploadPatch = true;
    var proto = window.XMLHttpRequest.prototype;
    var rawOpen = proto.open;
    var rawSend = proto.send;
    proto.open = function (method, url) {
      this.__xtUrl = String(url || '');
      return rawOpen.apply(this, arguments);
    };
    proto.send = function () {
      var xhr = this;
      if (xhr.upload && xhr.__xtUrl && xhr.__xtUrl.indexOf('/map/upload-folder') >= 0) {
        var last = -1;
        xhr.upload.addEventListener('progress', function (ev) {
          if (!ev.lengthComputable) return;
          var pct = Math.max(0, Math.min(99, Math.round(ev.loaded / ev.total * 100)));
          if (pct === last) return;
          last = pct;
          safe(function () {
            var root = document.querySelector('.map-folder-upload');
            if (!root) return;
            var bar = root.querySelector('.el-progress-bar__inner');
            var txt = root.querySelector('.el-progress__text');
            if (bar) bar.style.width = pct + '%';
            if (txt) txt.textContent = pct + '%';
          });
        });
      }
      return rawSend.apply(this, arguments);
    };
  }

  function watchMapRename() {
    if (_mapRenameObs) return;
    /* observe the whole body so SPA route changes and table re-renders are
       caught in the same frame; rAF-throttled to avoid mutation storms */
    var scheduled = false;
    _mapRenameObs = new MutationObserver(function () {
      if (scheduled || document.hidden) return;
      scheduled = true;
      requestAnimationFrame(function () { scheduled = false; applyMapRename(); });
    });
    _mapRenameObs.observe(document.body, { childList: true, subtree: true });
    applyMapRename();
  }

  function init() {
    if (!document.body || document.querySelector('.xt-fab')) return;

    patchUploadProgress();

    /* 「导入新地图文件夹」改走系统目录选择：拦下组件自己的 webkitdirectory 输入，
       否则会弹 Chromium 的“是否将 N 个文件上传到此站点？”原生确认框。 */
    document.addEventListener('click', function (ev) {
      var host = ev.target && ev.target.closest ? ev.target.closest('.map-folder-upload') : null;
      if (!host) return;
      ev.preventDefault();
      ev.stopPropagation();
      startFolderImport();
    }, true);

    var fab = buildFab();

    /* ---- 1. compact density ---- */
    var compact = storageGet(LS_COMPACT) === '1';
    function applyCompact(v) {
      compact = v;
      document.documentElement.classList.toggle('compact', compact);
      fab.compact.classList.toggle('is-active', compact);
      storageSet(LS_COMPACT, compact ? '1' : '0');
    }
    applyCompact(compact);
    fab.compact.addEventListener('click', function () {
      applyCompact(!compact);
      toast(compact ? '已切换为紧凑模式' : '已恢复标准密度');
    });

    /* ---- 2. collapse all expanded tree nodes (batched, static NodeList) ---- */
    fab.collapse.addEventListener('click', function () {
      safe(function () {
        var tree = document.querySelector('.map-node-tree') || document.querySelector('.el-tree');
        if (!tree) { toast('当前页面没有树'); return; }
        var icons = tree.querySelectorAll('.el-tree-node__expand-icon.expanded:not(.is-leaf)');
        if (!icons.length) { toast('没有已展开的节点'); return; }
        var list = Array.prototype.slice.call(icons);
        var i = 0, n = 0;
        function step() {
          var end = Math.min(i + 30, list.length);
          for (; i < end; i++) {
            var node = list[i].parentNode;
            if (node && node.getAttribute('aria-expanded') === 'false') continue;
            list[i].click();
            n++;
          }
          if (i < list.length) {
            (window.requestAnimationFrame || window.setTimeout)(step, 16);
          } else {
            toast('已折叠 ' + n + ' 个树节点');
          }
        }
        step();
      });
    });

    /* ---- 2b. in-canvas dock (zoom/fit) + keyboard shortcuts ---- */
    initMapShortcuts();

    /* ---- 3. canvas fullscreen ---- */
    function fullscreenElement() {
      return document.fullscreenElement || document.webkitFullscreenElement || null;
    }
    function syncFsIcon() {
      var on = !!fullscreenElement();
      fab.fs.classList.toggle('is-active', on);
      setIcon(fab.fs, on ? ICON_FS_EXIT : ICON_FS_ENTER);
    }
    fab.fs.addEventListener('click', function () {
      safe(function () {
        if (fullscreenElement()) {
          (document.exitFullscreen || document.webkitExitFullscreen || function () {}).call(document);
          return;
        }
        var canvas = document.querySelector('.canvas-wrap') || document.querySelector('.canvas-container');
        if (!canvas) { toast('当前页面没有画布'); return; }
        var req = canvas.requestFullscreen || canvas.webkitRequestFullscreen;
        if (!req) { toast('当前浏览器不支持全屏'); return; }
        try {
          var ret = req.call(canvas);
          if (ret && typeof ret['catch'] === 'function') ret['catch'](function () { toast('全屏被浏览器拒绝'); });
        } catch (e) { toast('无法进入全屏'); }
      });
    });
    document.addEventListener('fullscreenchange', syncFsIcon);
    document.addEventListener('webkitfullscreenchange', syncFsIcon);

    /* ---- 4. back to top (window + common inner scroll containers) ---- */
    function scrollContainers() {
      var out = [];
      var nodes = document.querySelectorAll('.el-main, .app-main, .main-container, #app');
      for (var i = 0; i < nodes.length; i++) {
        if (nodes[i].scrollHeight > nodes[i].clientHeight + 40) out.push(nodes[i]);
      }
      return out;
    }
    fab.top.addEventListener('click', function () {
      safe(function () {
        window.scrollTo({ top: 0, behavior: 'smooth' });
        var cs = scrollContainers();
        for (var i = 0; i < cs.length; i++) cs[i].scrollTo({ top: 0, behavior: 'smooth' });
      });
    });

    /* ---- 工具栏布局：回到浏览器天然的 flex-wrap 流式换行 ---- */
    /* 之前用注入换行符 flex-basis:100% + order 类（xt-lift / xt-row2）强排两行。
       问题是 vue 在勾选/取消复选框时会重写该节点的 class，把我们加的 order 类冲掉，
       那个复选框就掉回第一行末尾，整条工具栏错位（且冷启动时观测器先于渲染跑，
       第一次渲染就会变成另一套排布）。这里不再干预 DOM 顺序与间距，由 CSS 的
       flex-wrap + gap 自己决定；复选框勾选前后宽度完全一致，换行点也就不会漂。 */
    function ensureToolbarLineBreak() {}

    /* ---- 路线总长：在状态栏里追加当前地图所有 path 的长度合计 ---- */
    function fmtLen(m) {
      if (!isFinite(m)) return '';
      if (m >= 1000) {
        var s = (m / 1000).toFixed(4);
        if (s.indexOf('.') >= 0) {
          s = s.replace(/0+$/, '');
          if (/\.\d$/.test(s)) s = (m / 1000).toFixed(2);
          s = s.replace(/\.$/, '');
        }
        return s + ' km';
      }
      return m.toFixed(1) + ' m';
    }
    /* 路线总长 = 当前地图下所有 path 节点 length 之和，单位毫米，÷1000 得米。
       编辑页与展示页都有；新增/删除/修改路径的任何写请求落地后立刻重算，
       另有 2.5s 兜底轮询，保证手画一条线后数字马上跟着变。 */
    var pathStats = { id: '', last: 0, timer: 0, busy: false };
    function pathStatsSpan() {
      var bar = document.querySelector('.status-bar');
      if (!bar) return null;
      var span = bar.querySelector('.xt-path-total');
      if (!span) {
        span = document.createElement('span');
        span.className = 'xt-path-total';
        bar.appendChild(span);
      }
      return span;
    }
    function loadPathStats(force) {
      var mh = location.hash.match(/#\/(?:map|display)\/(\d+)/);
      if (!mh) return;
      var id = mh[1];
      var span = pathStatsSpan();
      if (!span) return;
      var now = Date.now();
      if (!force && id === pathStats.id && now - pathStats.last < 1200) return;
      if (pathStats.busy) {
        window.clearTimeout(pathStats.timer);
        pathStats.timer = window.setTimeout(function () { loadPathStats(true); }, 240);
        return;
      }
      pathStats.busy = true;
      pathStats.id = id;
      pathStats.last = now;
      if (!span.textContent) span.textContent = '｜ 路线总长 计算中…';
      fetch('/map/path-stats/' + id, { cache: 'no-store' })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          pathStats.busy = false;
          var d = j && j.data;
          if (!d || !d.pathCount) { span.textContent = ''; return; }
          var txt = '｜ 路线总长 ' + fmtLen(d.totalMeters) + '（' + d.pathCount + ' 条）';
          if (span.textContent !== txt) span.textContent = txt;
          var parts = (d.byType || []).map(function (t) {
            return t.type + ' ' + t.count + ' 条 ' + fmtLen(t.meters);
          });
          setTip(span, (parts.join('；') || '') +
            '\n口径：当前地图全部 path 节点 length 之和（XML 原始值为毫米，1 单位 = 1 mm）' +
            '\n合计 ' + Math.round(d.totalMeters) + ' m');
        })
        .catch(function () { pathStats.busy = false; });
    }
    function queuePathStats(delay) {
      window.clearTimeout(pathStats.timer);
      pathStats.timer = window.setTimeout(function () { loadPathStats(true); }, delay == null ? 300 : delay);
    }
    function ensurePathTotal() { loadPathStats(false); }

    /* ---- 让总长“实时”：拦一层 XHR / fetch，写操作一落地就重算 ---- */
    function isWriteToTopology(method, url) {
      if (!url) return false;
      var m = (method || 'GET').toUpperCase();
      if (m === 'GET' || m === 'HEAD') return false;
      return /\/xml\/node|\/xml\/record|\/xml\/upload|\/xml\/restore|\/map\/upload-folder|\/map\/snapshot|\/yaml\/xml/.test(url);
    }
    var progEl = null;
    var progTimer = 0;
    (function hookNetwork() {
      safe(function () {
        var open = XMLHttpRequest.prototype.open;
        var send = XMLHttpRequest.prototype.send;
        XMLHttpRequest.prototype.open = function (method, url) {
          try { this.__xtMethod = String(method || 'GET'); this.__xtUrl = String(url || ''); } catch (e) {}
          return open.apply(this, arguments);
        };
        XMLHttpRequest.prototype.send = function () {
          try {
            var u = this.__xtUrl || '', m = this.__xtMethod || 'GET';
            if (isWriteToTopology(m, u)) {
              this.addEventListener('load', function () { queuePathStats(280); });
            }
            attachUploadProgress(this, u);
          } catch (e) {}
          return send.apply(this, arguments);
        };
      });
      try {
        if (window.fetch && !window.fetch.__xtHooked) {
          var rawFetch = window.fetch;
          var hooked = function (input, init) {
            var u = typeof input === 'string' ? input : (input && input.url) || '';
            var m = (init && init.method) || 'GET';
            var p = rawFetch.apply(this, arguments);
            if (isWriteToTopology(m, u)) {
              p.then(function () { queuePathStats(280); }, function () {});
            }
            return p;
          };
          hooked.__xtHooked = true;
          window.fetch = hooked;
        }
      } catch (e) {}
    })();

    /* ---- 大文件夹上传进度（66MB 的 pgm 不能干等着） ---- */
    function fmtMB(n) { return (n / 1048576).toFixed(1) + ' MB'; }
    function progressEl() {
      if (progEl && progEl.parentNode) return progEl;
      progEl = document.createElement('div');
      progEl.className = 'xt-progress';
      progEl.innerHTML = '<div class="xt-progress__head">' +
        '<span class="xt-progress__label"></span><span class="xt-progress__pct">0%</span></div>' +
        '<div class="xt-progress__bar"><i></i></div>' +
        '<div class="xt-progress__sub"></div>';
      document.body.appendChild(progEl);
      return progEl;
    }
    function updateProgress(label, ratio, sub) {
      var el = progressEl();
      el.classList.add('is-show');
      el.classList.remove('is-done', 'is-fail');
      document.body.classList.add('xt-progress-on');
      el.querySelector('.xt-progress__label').textContent = label || '上传中';
      var pct = Math.max(0, Math.min(100, Math.round((ratio || 0) * 100)));
      el.querySelector('.xt-progress__pct').textContent = pct + '%';
      el.querySelector('.xt-progress__bar > i').style.width = pct + '%';
      el.querySelector('.xt-progress__sub').textContent = sub || '';
      window.clearTimeout(progTimer);
    }
    function finishProgress(ok) {
      if (!progEl || !progEl.parentNode) return;
      var el = progEl;
      el.classList.add(ok ? 'is-done' : 'is-fail');
      el.querySelector('.xt-progress__label').textContent = ok ? '导入完成' : '导入失败';
      el.querySelector('.xt-progress__pct').textContent = ok ? '100%' : '';
      if (ok) el.querySelector('.xt-progress__bar > i').style.width = '100%';
      el.querySelector('.xt-progress__sub').textContent = ok ? '' : '请换一个小一点的文件夹或重试';
      window.clearTimeout(progTimer);
      progTimer = window.setTimeout(function () {
        el.classList.remove('is-show');
        window.setTimeout(function () {
          if (el.parentNode) el.parentNode.removeChild(el);
          document.body.classList.remove('xt-progress-on');
        }, 260);
      }, ok ? 1100 : 2600);
    }
    function attachUploadProgress(xhr, url) {
      if (!url || !/upload-folder|\/xml\/upload/.test(url) || !xhr.upload) return;
      var label = /upload-folder/.test(url) ? '正在导入地图文件夹' : '正在上传 XML';
      var started = false;
      xhr.upload.addEventListener('progress', function (ev) {
        if (!ev.lengthComputable || !ev.total) return;
        started = true;
        updateProgress(label, ev.loaded / ev.total, fmtMB(ev.loaded) + ' / ' + fmtMB(ev.total));
      });
      xhr.upload.addEventListener('load', function () {
        started = true;
        updateProgress(label, 1, '');
      });
      xhr.addEventListener('loadend', function () {
        if (!started) return;
        finishProgress(xhr.status >= 200 && xhr.status < 300);
      });
    }

    /* ---- table view filter bar: pin it into the sticky tab-header row ----
     * NodeTablePanel renders .filter-bar in flow above the table. override.css §17 makes it
     * position:fixed; here we mirror the tab header's viewport rect onto it so it sits exactly
     * on the header row and stays glued to it while scrolling/sticking. The original
     * .filter-tip text is moved into a hover-only ⓘ icon appended to the form. */
    var _fbRaf = 0;
    function syncTableFilterBar() {
      safe(function () {
        var bar = document.querySelector('.detail-card .filter-bar');
        if (!bar) return;
        var tip = bar.querySelector('.filter-tip');
        var form = bar.querySelector('.el-form');
        if (form) {
          var help = form.querySelector('.xt-filter-help');
          if (!help) {
            help = document.createElement('span');
            help.className = 'xt-filter-help';
            help.setAttribute('role', 'img');
            help.setAttribute('aria-label', '筛选说明');
            help.textContent = 'i';
            form.appendChild(help);
          }
          var text = tip ? (tip.textContent || '').trim() : '';
          if (text && help.getAttribute('data-xt-tip') !== text) help.setAttribute('data-xt-tip', text);
          if (form.lastElementChild !== help) form.appendChild(help);
        }
        var header = document.querySelector('.detail-card .detail-tabs .el-tabs__header');
        if (!header) return;
        var r = header.getBoundingClientRect();
        if (!r.width) return;
        bar.style.setProperty('top', r.top + 'px', 'important');
        bar.style.setProperty('left', r.left + 'px', 'important');
        bar.style.setProperty('width', r.width + 'px', 'important');
        bar.style.setProperty('height', r.height + 'px', 'important');
      });
    }
    function scheduleFilterBarSync() {
      if (_fbRaf) return;
      _fbRaf = window.requestAnimationFrame(function () {
        _fbRaf = 0;
        syncTableFilterBar();
        positionFab();
        alignAttrButtons();
      });
    }

    /* ---- floating toolbox: on editor/display pages keep the 3 round buttons off the right
     * property panel (they used to sit at viewport bottom-right, covering the delete column
     * and save button). Anchor them to the canvas bottom-right corner instead: 12px left of
     * the panel and flush with the bottom bars (18px from the bottom). Only lift them when
     * their horizontal footprint would intersect the status bar / zoom dock (e.g. wide panel),
     * in which case they clear the bar top by 8px. ---- */
    var _fabObsPanel = null, _fabRo = null;
    function positionFab() {
      safe(function () {
        var box = document.querySelector('.xt-fab');
        if (!box) return;
        var panel = document.querySelector('.editor-right') || document.querySelector('.display-right');
        var right = 18, bottom = 18;
        var vw = window.innerWidth || document.documentElement.clientWidth || 0;
        var vh = window.innerHeight || document.documentElement.clientHeight || 0;
        if (panel) {
          var pr = panel.getBoundingClientRect();
          if (pr.width > 60 && pr.right >= vw - 32) {
            right = Math.round(vw - pr.left + 12);
          }
          if (_fabObsPanel !== panel && typeof ResizeObserver === 'function') {
            if (_fabRo) _fabRo.disconnect();
            _fabObsPanel = panel;
            _fabRo = new ResizeObserver(function () { positionFab(); });
            _fabRo.observe(panel);
          }
        } else if (_fabObsPanel) {
          if (_fabRo) _fabRo.disconnect();
          _fabRo = null;
          _fabObsPanel = null;
        }
        // Avoid covering the bottom bars only when they actually share horizontal space.
        var bw = box.offsetWidth || 38;
        var fabLeft = vw - right - bw, fabRight = vw - right;
        var bars = document.querySelectorAll('.status-bar, .xt-map-dock');
        for (var i = 0; i < bars.length; i++) {
          var br = bars[i].getBoundingClientRect();
          if (!br.width || !br.height) continue;
          var shareX = fabRight > br.left - 6 && fabLeft < br.right + 6;
          if (shareX && vh - bottom > br.top - 8) {
            bottom = Math.max(bottom, Math.round(vh - br.top) + 8);
          }
        }
        box.style.setProperty('right', right + 'px', 'important');
        box.style.setProperty('bottom', bottom + 'px', 'important');
      });
    }

    /* ---- availability refresh (SPA: nodes appear/disappear after route change) ---- */
    function refresh() {
      safe(function () {
        ensureDock();
        ensurePanelResizers();
        wireSizeWatch();
        alignAttrButtons();
        ensurePathTotal();
        syncTableFilterBar();
        positionFab();
        var hasTree = !!document.querySelector('.map-node-tree') || !!document.querySelector('.el-tree');
        var hasCanvas = !!document.querySelector('.canvas-wrap') || !!document.querySelector('.canvas-container');
        fab.collapse.classList.toggle('is-disabled', !hasTree);
        fab.fs.classList.toggle('is-disabled', !hasCanvas);
        var scrolled = window.scrollY > 200;
        if (!scrolled) {
          var cs = scrollContainers();
          for (var i = 0; i < cs.length; i++) { if (cs[i].scrollTop > 200) { scrolled = true; break; } }
        }
        fab.top.classList.toggle('is-disabled', !scrolled);
        applyMapRename();
      });
    }
    window.setInterval(function () { if (!document.hidden) refresh(); }, 1200);
    // 兜底：万一某次写入没走上被拦截的路径，2.5s 内也会自动对齐
    window.setInterval(function () { if (!document.hidden) loadPathStats(false); }, 2500);
    document.addEventListener('scroll', refresh, true);
    document.addEventListener('click', scheduleFilterBarSync, true);
    window.addEventListener('hashchange', scheduleFilterBarSync);
    if (window.MutationObserver) {
      new MutationObserver(scheduleFilterBarSync).observe(document.body, { childList: true, subtree: true });
    }
    var _tbResize = null;
    window.addEventListener('resize', function () {
      if (_tbResize) window.clearTimeout(_tbResize);
      _tbResize = window.setTimeout(function () {
        safe(function () { syncTableFilterBar(); positionFab(); alignAttrButtons(); });
      }, 120);
    });
    refresh();
    watchMapRename();

    /* ---- 5. leave-page guard only while a dialog/drawer containing inputs is open ---- */
    var editing = false;
    function detectEditing() {
      safe(function () {
        var wrappers = document.querySelectorAll('.el-dialog__wrapper, .el-drawer__wrapper');
        var open = false;
        for (var i = 0; i < wrappers.length; i++) {
          var w = wrappers[i];
          if (!isVisible(w)) continue;
          var input = w.querySelector(
            'input:not([type=hidden]):not([type=button]):not([type=submit]), textarea, .el-textarea__inner, select'
          );
          if (input && isVisible(input)) { open = true; break; }
        }
        editing = open;
      });
    }
    window.setInterval(function () { if (!document.hidden) detectEditing(); }, 1500);
    window.addEventListener('beforeunload', function (e) {
      if (!editing) return;
      e.preventDefault();
      e.returnValue = '';
      return '';
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

/* ---------------------------------------------------------------------------
 * Connection warm-up after idle (2026-10-16)
 * After a long idle the browser may reuse a socket the server already closed,
 * so the first request fails with a network error. Re-opening the connection as
 * soon as the window regains focus absorbs that failure in a throwaway request
 * instead of showing it to the user.
 * ------------------------------------------------------------------------- */
(function () {
  var IDLE_GAP_MS = 20000;
  var WARM_PATH = '/xml/record/list';
  var RETRY_DELAY_MS = 800;

  var lastActiveAt = Date.now();

  function warmUp() {
    var attempt = 0;
    function run() {
      attempt++;
      var xhr = new XMLHttpRequest();
      xhr.open('GET', WARM_PATH, true);
      xhr.timeout = 8000;
      xhr.onloadend = function () {
        if (xhr.status === 0 && attempt < 2) window.setTimeout(run, RETRY_DELAY_MS);
      };
      try {
        xhr.send(null);
      } catch (e) {}
    }
    run();
  }

  function warmIfIdle() {
    var now = Date.now();
    var idleFor = now - lastActiveAt;
    lastActiveAt = now;
    if (idleFor >= IDLE_GAP_MS) warmUp();
  }

  window.addEventListener('focus', warmIfIdle);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') warmIfIdle();
  });
})();
