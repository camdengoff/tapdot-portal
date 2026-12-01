/* DoorStep Editor — editor UI: block list, generic form builder, theme,
   pop-up menus, live preview, import/export, undo/redo, autosave. */
(function () {
  const TD = window.TD;
  const STORE = 'tapdot-editor-project-v1';

  // Portal mode: opened from the DoorStep portal as /app/editor.html?church=…&page=…, the page is
  // loaded from and saved to the church's account instead of this browser.
  const CLOUD = (() => {
    try {
      if (!/^\/app\//.test(location.pathname)) return null;
      const q = new URLSearchParams(location.search);
      // Admins edit a starter template the same way, at /app/editor?tpl=<id> (no publishing).
      const tpl = q.get('tpl');
      if (tpl) return { isTemplate: true, church: 'templates', page: tpl, back: '/app/#templates', api: '/api/templates/' + encodeURIComponent(tpl), draftAt: null, name: '', churchName: '', timer: null, saving: false, dirty: false };
      const church = q.get('church'), page = q.get('page');
      if (!church || !page) return null;
      return { church, page, back: '/app/#' + church, api: '/api/churches/' + encodeURIComponent(church) + '/pages/' + encodeURIComponent(page), draftAt: null, name: '', churchName: '', timer: null, saving: false, dirty: false };
    } catch (e) { return null; }
  })();

  // RSS feed blocks read feeds through the portal's feed reader (server/feed.js). Pages made in the
  // portal use this site's address; anywhere else (like the Squarespace copy) uses the main portal.
  TD.FEED_VIA = (/\.pages\.dev$|camdengoff\.com$/.test(location.hostname) ? location.origin : 'https://tapdot-portal.pages.dev') + '/api/feed';

  // ── Tiny DOM helper ──────────────────────────────────────────────────
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const k in attrs || {}) {
      const v = attrs[k];
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'html') el.innerHTML = v;
      else if (k in el && k !== 'list' && typeof v !== 'string') el[k] = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    kids.flat(Infinity).forEach((c) => { if (c != null && c !== false) el.append(c.nodeType ? c : String(c)); });
    return el;
  }
  // replaceChildren() that accepts nested arrays and skips null/false.
  const fill = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false));
  const $ = (s) => document.querySelector(s);
  // An ⓘ button that shows a description on hover (or tap), instead of a line of small print.
  const info = (text) => h('button', { type: 'button', class: 'info', 'data-tip': text, 'aria-label': text }, 'i');
  let tipEl = null, tipFor = null;
  function showTip(b) {
    if (!tipEl) { tipEl = h('div', { class: 'tip', role: 'tooltip' }); document.body.append(tipEl); }
    tipEl.textContent = b.dataset.tip;
    tipEl.classList.add('show');
    const r = b.getBoundingClientRect();
    const x = Math.min(Math.max(8, r.left + r.width / 2 - tipEl.offsetWidth / 2), innerWidth - tipEl.offsetWidth - 8);
    let y = r.bottom + 6;
    if (y + tipEl.offsetHeight > innerHeight - 8) y = r.top - tipEl.offsetHeight - 6;
    tipEl.style.left = x + 'px'; tipEl.style.top = y + 'px';
    tipFor = b;
  }
  function hideTip() { if (tipEl) tipEl.classList.remove('show'); tipFor = null; }
  const infoBtn = (e) => e.target.closest && e.target.closest('.info');
  document.addEventListener('mouseover', (e) => { const b = infoBtn(e); if (b) showTip(b); });
  document.addEventListener('mouseout', (e) => { if (infoBtn(e)) hideTip(); });
  document.addEventListener('focusin', (e) => { const b = infoBtn(e); if (b) showTip(b); });
  document.addEventListener('focusout', (e) => { if (infoBtn(e)) hideTip(); });
  document.addEventListener('click', (e) => { const b = infoBtn(e); if (b) { e.preventDefault(); if (tipFor === b) hideTip(); else showTip(b); } });
  document.addEventListener('scroll', hideTip, true);
  const getp = (o, path) => path.split('.').reduce((a, k) => (a == null ? a : a[k]), o);
  const setp = (o, path, v) => { const ks = path.split('.'); const last = ks.pop(); ks.reduce((a, k) => a[k], o)[last] = v; };
  const kb = (n) => (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';

  // ── State, history, autosave ─────────────────────────────────────────
  let state;
  let open = new Set(); // expanded block ids
  const hist = { stack: [], i: -1, t: null };
  let tab = 'blocks';

  function load() {
    try {
      const raw = localStorage.getItem(STORE);
      if (raw) return TD.normalize(JSON.parse(raw));
    } catch (e) { /* fall through */ }
    return TD.TEMPLATES.bethany.build();
  }
  function save() {
    if (CLOUD) { cloudQueue(); autoVersion(); return; }
    try { localStorage.setItem(STORE, JSON.stringify(state)); $('#saveState').textContent = 'Saved on this device'; }
    catch (e) { $('#saveState').textContent = 'Too big to autosave: use Save project'; }
    autoVersion();
  }

  // ── Version history (kept in this browser's IndexedDB) ───────────────
  // Versions are made by hand ("Save this version"), when the HTML is copied or downloaded,
  // before a version is restored, and automatically every 10 minutes while editing.
  const VERS = { db: null, max: 100, every: 10 * 60 * 1000, lastAuto: Date.now(), lastJson: '' };
  function verDb() {
    if (VERS.db) return VERS.db;
    VERS.db = new Promise((ok, fail) => {
      if (!window.indexedDB) { fail(new Error('This browser cannot keep version history.')); return; }
      const r = indexedDB.open(CLOUD ? 'tapdot-portal-' + CLOUD.church + '-' + CLOUD.page : 'tapdot-editor', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('versions', { keyPath: 'id' });
      r.onsuccess = () => ok(r.result);
      r.onerror = () => fail(r.error || new Error('Could not open version history.'));
    });
    VERS.db.catch(() => { VERS.db = null; });
    return VERS.db;
  }
  async function verTx(mode, fn) {
    const db = await verDb();
    return new Promise((ok, fail) => {
      const tx = db.transaction('versions', mode);
      const out = fn(tx.objectStore('versions'));
      tx.oncomplete = () => ok(out && 'result' in out ? out.result : undefined);
      tx.onerror = () => fail(tx.error);
    });
  }
  const verAll = () => verTx('readonly', (st) => st.getAll()).then((l) => l.sort((a, b) => b.id - a.id));
  async function addVersion(kind, note) {
    const json = JSON.stringify(state);
    const list = await verAll();
    // Skip automatic versions when nothing changed since the newest one.
    if (kind !== 'saved' && list[0] && list[0].json === json) return false;
    const id = Math.max(Date.now(), list[0] ? list[0].id + 1 : 0);
    await verTx('readwrite', (st) => {
      st.put({ id, at: new Date(id).toISOString(), kind, note: note || '', title: state.title || '', json });
      list.slice(VERS.max - 1).forEach((v) => st.delete(v.id));
    });
    VERS.lastJson = json;
    return true;
  }
  function autoVersion() {
    if (Date.now() - VERS.lastAuto < VERS.every) return;
    VERS.lastAuto = Date.now();
    addVersion('auto').catch(() => { /* history is best effort */ });
  }
  const KIND = { saved: 'Saved', export: CLOUD ? 'Published' : 'HTML copied', auto: 'Autosave', restore: 'Before restoring' };
  async function showHistory() {
    const list = $('#verList');
    const note = h('input', { type: 'text', maxlength: 200, placeholder: 'Note, e.g. Easter service times' });
    const saveBtn = h('button', { class: 'primary', onclick: async () => {
      try { await addVersion('saved', note.value.trim()); toast('Version saved'); showHistory(); }
      catch (e) { toast(e.message); }
    } }, 'Save this version');
    const top = h('div', { class: 'vernew' }, note, saveBtn);
    if (!$('#verDlg').open) $('#verDlg').showModal();
    let vers;
    try { vers = await verAll(); }
    catch (e) { fill(list, h('p', { class: 'hint pad' }, e.message)); return; }
    const when = (at) => new Date(at).toLocaleString([], { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
    fill(list, top,
      h('p', { class: 'hint pad' }, vers.length
        ? 'Saved in this browser (the newest ' + VERS.max + '). A version is also kept each time you ' + (CLOUD ? 'publish' : 'copy or download the HTML') + ', and every 10 minutes while you edit. Use Save project to keep a copy elsewhere.'
        : 'No versions yet. Save one now, or one is kept each time you ' + (CLOUD ? 'publish' : 'copy or download the HTML') + '.'),
      vers.map((v) => h('div', { class: 'verrow' },
        h('div', { class: 'vermeta' },
          h('b', null, when(v.at)),
          h('span', null, [KIND[v.kind] || v.kind, v.note, v.title].filter(Boolean).join(' · '))),
        h('div', { class: 'veracts' },
          h('button', { class: 'ghost', onclick: async () => {
            try {
              await addVersion('restore');
              snapshot(true); // keep any not-yet-recorded edits so Undo can return to them
              state = TD.normalize(JSON.parse(v.json)); timeTab = 'normal'; open = new Set(); firstRender = true;
              $('#verDlg').close(); tab = 'blocks'; changed(true); snapshot(true);
              toast('Opened the version from ' + when(v.at) + '. Undo brings back what you had.');
            } catch (e) { toast('Could not open that version'); }
          } }, 'Open'),
          h('button', { class: 'ghost icon', title: 'Delete this version', onclick: async () => {
            await verTx('readwrite', (st) => st.delete(v.id)); showHistory();
          } }, '✕')))));
  }
  function snapshot(now) {
    clearTimeout(hist.t);
    hist.t = null;
    const go = () => {
      hist.t = null;
      const s = JSON.stringify(state);
      if (hist.stack[hist.i] === s) return;
      hist.stack = hist.stack.slice(0, hist.i + 1);
      hist.stack.push(s);
      if (hist.stack.length > 80) hist.stack.shift();
      hist.i = hist.stack.length - 1;
      updUndo();
    };
    now ? go() : (hist.t = setTimeout(go, 500));
  }
  function updUndo() { $('#undo').disabled = hist.i <= 0; $('#redo').disabled = hist.i >= hist.stack.length - 1; }
  function travel(d) {
    if (hist.t) snapshot(true); // flush a pending edit so it can be undone
    const j = hist.i + d;
    if (j < 0 || j >= hist.stack.length) return;
    hist.i = j;
    state = JSON.parse(hist.stack[j]);
    if (!tabIds().includes(timeTab)) timeTab = 'normal';
    updUndo(); drawPanel(); refresh(true); save();
  }

  // Light edits (typing) → preview only. Structural edits → redraw panel too.
  let rT;
  function changed(structural) {
    snapshot();
    save();
    if (structural) drawPanel();
    else updateSummaries();
    clearTimeout(rT);
    rT = setTimeout(() => refresh(), structural ? 0 : 220);
  }

  // ── Preview ──────────────────────────────────────────────────────────
  let firstRender = true;
  let timeTab = 'normal'; // which time tab the Blocks list is editing
  let previewLive = false; // preview the live clock instead of the tab being edited
  let onlyThisTab = false;
  const tabIds = () => ['normal'].concat(state.times.map((t) => t.id));
  const tabName = (id) => (id === 'normal' ? 'Normal' : ((state.times.find((t) => t.id === id) || {}).name || 'Special time'));
  function refresh() {
    const frame = $('#preview');
    let scroll = 0;
    try {
      const d = frame.contentDocument;
      const r = d && (d.getElementById('td-root') || d.scrollingElement);
      if (r) scroll = r.scrollTop;
    } catch (e) { scroll = previewScroll; /* sandboxed preview: use the position it last reported */ }
    // The "Preview: time tab / what's live" picker only matters once the page has time tabs.
    document.body.classList.toggle('has-times', state.times.length > 0);
    const html = TD.render(state, { preview: true, noAnim: !firstRender, forceTime: previewLive ? '' : timeTab });
    firstRender = false;
    frame.onload = () => {
      try {
        const d = frame.contentDocument;
        const r = d.getElementById('td-root') || d.scrollingElement;
        if (r) r.scrollTop = scroll;
        frame.contentWindow.postMessage({ tdPick: picking }, '*');
      } catch (e) {
        try { frame.contentWindow.postMessage({ tdPick: picking, tdScrollTo: scroll }, '*'); } catch (x) { /* ignore */ }
      }
    };
    frame.srcdoc = html;
    if (tab === 'export') drawExportCode();
  }
  let picking = false;
  let previewScroll = 0;
  window.addEventListener('message', (e) => {
    if (e.data && typeof e.data.tdScrollY === 'number') previewScroll = e.data.tdScrollY;
    if (e.data && e.data.tdSelect) {
      const id = e.data.tdSelect;
      tab = 'blocks'; open = new Set([id]);
      setPick(false); drawPanel();
      const el = document.querySelector('[data-block="' + id + '"]');
      if (el) el.scrollIntoView({ block: 'start', behavior: 'smooth' });
      document.body.classList.remove('show-preview');
    }
  });
  function setPick(on) {
    picking = on;
    $('#pickBtn').classList.toggle('on', on);
    try { $('#preview').contentWindow.postMessage({ tdPick: on }, '*'); } catch (e) { /* ignore */ }
  }
  function flash(id) { try { $('#preview').contentWindow.postMessage({ tdFlash: id }, '*'); } catch (e) { /* ignore */ } }

  // ── Image upload (resized + compressed to keep the export small) ────
  function readImage(file, maxSide) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onerror = reject;
      fr.onload = () => {
        const src = fr.result;
        if (/image\/(svg|gif)/.test(file.type)) return resolve(src);
        const im = new Image();
        im.onerror = () => resolve(src);
        im.onload = () => {
          const max = +(maxSide || state.exp.imgMax || 1400);
          const s = Math.min(1, max / Math.max(im.width, im.height));
          const c = document.createElement('canvas');
          c.width = Math.round(im.width * s); c.height = Math.round(im.height * s);
          const g = c.getContext('2d');
          g.drawImage(im, 0, 0, c.width, c.height);
          let out;
          if (file.type === 'image/png') {
            // keep transparency when the PNG actually uses it
            const px = g.getImageData(0, 0, c.width, c.height).data;
            let alpha = false;
            for (let i = 3; i < px.length; i += 4 * 97) if (px[i] < 250) { alpha = true; break; }
            out = alpha ? c.toDataURL('image/png') : c.toDataURL('image/jpeg', +(state.exp.imgQ || 0.82));
          } else out = c.toDataURL('image/jpeg', +(state.exp.imgQ || 0.82));
          resolve(out.length < src.length ? out : src);
        };
        im.src = src;
      };
      fr.readAsDataURL(file);
    });
  }
  function pickFiles(multiple, cb, maxSide) {
    const inp = h('input', { type: 'file', accept: 'image/*', multiple });
    inp.onchange = async () => {
      const out = [];
      for (const f of inp.files) out.push(await readImage(f, maxSide));
      cb(out);
    };
    inp.click();
  }
  const dataSize = (u) => (/^data:/.test(u || '') ? Math.round((u.length - u.indexOf(',')) * 0.75) : 0);
  // Photos and PDFs for the full-screen viewer: uploaded to the portal (see server/files.js), or
  // kept inside the page when the editor runs on its own.
  const FILE_MAX = 20 * 1024 * 1024, FILE_IN_PAGE_MAX = 4 * 1024 * 1024;
  // ── Find links and QR codes in an uploaded photo or PDF, to offer them as viewer buttons ──
  const scripts = {};
  const loadScript = (src, global) => scripts[src] || (scripts[src] = new Promise((ok, no) => {
    if (window[global]) return ok(window[global]);
    const el = document.createElement('script');
    el.src = src;
    el.onload = () => (window[global] ? ok(window[global]) : no(new Error('Could not load ' + src)));
    el.onerror = () => { delete scripts[src]; no(new Error('Could not load ' + src)); };
    document.head.appendChild(el);
  }));
  const PDFJS = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/';
  const pdfjs = () => loadScript(PDFJS + 'pdf.min.js', 'pdfjsLib').then((lib) => { lib.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.min.js'; return lib; });
  const jsqr = () => loadScript('https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js', 'jsQR');

  const TESS = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/';
  let ocrWorker;
  const ocr = () => ocrWorker || (ocrWorker = loadScript(TESS + 'tesseract.min.js', 'Tesseract').then((T) => T.createWorker('eng', 1, {
    workerPath: TESS + 'worker.min.js',
    corePath: 'https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.1',
    langPath: 'https://cdn.jsdelivr.net/npm/@tesseract.js-data/eng@1.0.0/4.0.0_best_int',
  })).then(async (w) => {
    // Sparse text: flyers are scattered labels, so labels side by side stay separate words.
    await w.setParameters({ tessedit_pageseg_mode: '11' });
    return w;
  }).catch((e) => { ocrWorker = null; throw e; }));
  // The lines of text in a picture (photo flyers, scanned PDFs), with where each one sits.
  // Words on top of a QR code are noise, so `skip` (the QR codes' boxes) leaves them out.
  async function ocrLines(canvas, skip) {
    const k = Math.max(1, Math.min(2.5, 1800 / Math.max(canvas.width, canvas.height)));
    let src = canvas;
    if (k > 1.05) {
      src = document.createElement('canvas'); src.width = Math.round(canvas.width * k); src.height = Math.round(canvas.height * k);
      const g = src.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(canvas, 0, 0, src.width, src.height);
    }
    const { data } = await (await ocr()).recognize(src);
    (data.words || []).forEach((w) => { if (k > 1.05) ['x0', 'y0', 'x1', 'y1'].forEach((c) => { w.bbox[c] /= k; }); });
    const inQr = (w) => (skip || []).some((b) => { const cx = (w.bbox.x0 + w.bbox.x1) / 2, cy = (w.bbox.y0 + w.bbox.y1) / 2; return cx > b.x0 - 10 && cx < b.x1 + 10 && cy > b.y0 - 10 && cy < b.y1 + 10; });
    // Tesseract puts side-by-side headings on one line, so rebuild lines from words, split at wide gaps.
    return joinRuns((data.words || []).filter((w) => w.confidence > 60 && w.text.trim() && !inQr(w)).map((w) => ({ str: w.text, x0: w.bbox.x0, y0: w.bbox.y0, x1: w.bbox.x1, y1: w.bbox.y1 })));
  }

  // Every QR code on a canvas, with where it sits. jsQR reads one code per pass, so it also looks
  // at overlapping halves and thirds of the picture to catch flyers with several codes.
  async function qrCodes(canvas) {
    const found = new Map();
    if ('BarcodeDetector' in window) {
      try {
        (await new window.BarcodeDetector({ formats: ['qr_code'] }).detect(canvas)).forEach((c) => {
          const b = c.boundingBox;
          if (!found.has(c.rawValue)) found.set(c.rawValue, { x0: b.x, y0: b.y, x1: b.x + b.width, y1: b.y + b.height });
        });
      } catch (e) { /* use jsQR */ }
    }
    // jsQR as well: it catches codes the built-in reader misses (and is all Safari and Firefox have).
    const read = await jsqr();
    const W = canvas.width, H = canvas.height;
    // Work on a copy: each code found is painted over so the next look can find another one.
    const work = document.createElement('canvas'); work.width = W; work.height = H;
    const g = work.getContext('2d', { willReadFrequently: true });
    g.drawImage(canvas, 0, 0);
    const cover = (b) => { const m = Math.max(8, (b.x1 - b.x0) * 0.12); g.fillStyle = '#fff'; g.fillRect(b.x0 - m, b.y0 - m, b.x1 - b.x0 + 2 * m, b.y1 - b.y0 + 2 * m); };
    found.forEach(cover);
    const readAt = (x, y, w, h) => {
      const img = g.getImageData(x, y, w, h);
      const c = read(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' });
      if (!c || !c.data) return false;
      const pts = ['topLeftCorner', 'topRightCorner', 'bottomLeftCorner', 'bottomRightCorner'].map((k) => c.location[k]);
      const xs = pts.map((p) => p.x + x), ys = pts.map((p) => p.y + y);
      const box = { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
      // How far the code is turned, from its top edge: a photo taken at a slant can be straightened.
      box.angle = Math.atan2(c.location.topRightCorner.y - c.location.topLeftCorner.y, c.location.topRightCorner.x - c.location.topLeftCorner.x);
      const isNew = !found.has(c.data);
      if (isNew) found.set(c.data, box);
      cover(box);
      return isNew;
    };
    // The whole picture, then overlapping halves and thirds (small codes, or a code that only
    // reads once its neighbor is painted over). Repeat while that keeps turning up new codes.
    for (let round = 0; round < 4; round++) {
      const before = found.size;
      for (let i = 0; i < 12 && readAt(0, 0, W, H); i++);
      for (const part of [1 / 2, 1 / 3]) {
        const w = Math.round(W * part), hh = Math.round(H * part);
        for (let y = 0; y + hh <= H + 1; y += Math.max(1, Math.round(hh / 2))) {
          for (let x = 0; x + w <= W + 1; x += Math.max(1, Math.round(w / 2))) readAt(x, y, Math.min(w, W - x), Math.min(hh, H - y));
        }
      }
      if (found.size === before) break;
    }
    return [...found].map(([raw, box]) => ({ raw, box }));
  }
  const canvasOf = (src, max) => new Promise((ok, no) => {
    const im = new Image();
    im.onload = () => {
      const k = Math.min(1, max / Math.max(im.naturalWidth, im.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.round(im.naturalWidth * k); c.height = Math.round(im.naturalHeight * k);
      const g = c.getContext('2d', { willReadFrequently: true });
      g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(im, 0, 0, c.width, c.height);
      ok(c);
    };
    im.onerror = () => no(new Error('The photo could not be read.'));
    im.src = src;
  });

  // Web addresses, emails (text can come split as "name @ site.org") and bare site names. A site
  // name right after an @ is part of an email, never a link of its own.
  const LINK_RE = /\b(?:https?:\/\/|www\.)[^\s<>"')\]]+|\b[\w.+-]+ ?@ ?[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b|(?<![@\w.-])[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:org|com|church|net|io|co|us|info)\b(?!\s?@)(?:\/[^\s<>"')\]]*)?/gi;
  // PDF text comes in runs; join runs that sit on the same line into one line of text.
  function joinRuns(runs) {
    const lines = [];
    const mid = (r) => (r.y0 + r.y1) / 2;
    runs.slice().sort((a, b) => mid(a) - mid(b) || a.x0 - b.x0).sort((a, b) => (Math.abs(mid(a) - mid(b)) < Math.min(a.y1 - a.y0, b.y1 - b.y0) * 0.5 ? a.x0 - b.x0 : 0)).forEach((r) => {
      const h = r.y1 - r.y0;
      // Same line: the two overlap by at least half the smaller height, and the gap between them
      // is a word space, not the gutter between two columns.
      const l = lines.find((x) => {
        const lh = x.h || x.y1 - x.y0, ov = Math.min(x.y1, r.y1) - Math.max(x.y0, r.y0);
        return ov >= Math.min(h, lh) * 0.5 && r.x0 - x.x1 < Math.max(h, lh) * 0.9 && r.x0 >= x.x0 - 1;
      });
      if (l) { l.str += (r.x0 - l.x1 > h * 0.15 && !/[\s@.]$/.test(l.str) && !/^[@.]/.test(r.str) ? ' ' : '') + r.str; l.x1 = Math.max(l.x1, r.x1); l.y0 = Math.min(l.y0, r.y0); l.y1 = Math.max(l.y1, r.y1); l.h = Math.max(l.h, h); }
      else lines.push(Object.assign({ h }, r));
    });
    return lines.filter((l) => l.str.trim());
  }
  // Links in a photo or PDF: clickable links, web/email addresses in the text, and QR codes. Each
  // comes with its page (0 for a photo), where it sits, and the lines of text on that page, so it
  // can be named after the words next to it.
  async function findLinks(blob, kind) {
    const out = [];
    const nextLine = (lines, l) => { const h = l.y1 - l.y0; return lines.find((x) => x !== l && x.y0 >= l.y1 - h * 0.3 && x.y0 - l.y1 < h * 1.2 && Math.abs(x.x0 - l.x0) < h * 3); };
    const fromLines = (lines, page) => {
      // An email split after its @ ("friendsoftulakes@" / "gmail.com by …") is one address, and
      // the site name starting the next line isn't a link of its own.
      const taken = new Set();
      lines.forEach((l) => {
        const m = /([\w.+-]+)@\s*$/.exec(l.str), next = m && nextLine(lines, l);
        const dom = next && /^\s*([\w-]+(?:\.[\w-]+)*\.[a-z]{2,})\b/i.exec(next.str);
        if (dom) { out.push({ raw: m[1] + '@' + dom[1], page, box: l, lines }); taken.add(next); }
      });
      lines.forEach((l) => (l.str.match(LINK_RE) || []).forEach((raw, i) => {
      if (i === 0 && taken.has(l) && l.str.trimStart().startsWith(raw)) return;
      // A web address that ends a line with / or - usually carries on at the start of the next line.
      if (/^(https?:|www\.)|\//i.test(raw) && /[/-]$/.test(raw) && l.str.trimEnd().endsWith(raw)) {
        const next = nextLine(lines, l);
        const rest = next && /^[\w./%?=&#-]+/.exec(next.str.trim());
        if (rest && !/^[A-Z][a-z]/.test(rest[0])) raw += rest[0].replace(/[.,;:]+$/, '');
      }
      out.push({ raw: /@/.test(raw) ? raw.replace(/\s+/g, '') : raw, page, box: l, lines });
    }));
    };
    if (kind === 'image') {
      const url = URL.createObjectURL(blob);
      let c;
      try { c = await canvasOf(url, 2000); } finally { URL.revokeObjectURL(url); }
      let qrs = await qrCodes(c);
      // A photo taken at a slant: turn it straight (by its QR codes) so the words read cleanly.
      const angles = qrs.map((q) => q.box.angle).filter((a) => typeof a === 'number').sort((a, b) => a - b);
      const tilt = angles.length ? angles[angles.length >> 1] : 0;
      if (Math.abs(tilt) > 0.03 && Math.abs(tilt) < 0.6) {
        const r = document.createElement('canvas'), cos = Math.abs(Math.cos(tilt)), sin = Math.abs(Math.sin(tilt));
        r.width = Math.round(c.width * cos + c.height * sin); r.height = Math.round(c.width * sin + c.height * cos);
        const g = r.getContext('2d', { willReadFrequently: true });
        g.fillStyle = '#fff'; g.fillRect(0, 0, r.width, r.height);
        g.translate(r.width / 2, r.height / 2); g.rotate(-tilt); g.drawImage(c, -c.width / 2, -c.height / 2);
        const again = await qrCodes(r);
        if (again.length >= qrs.length) { c = r; qrs = again; }
      }
      const lines = await ocrLines(c, qrs.map((q) => q.box)).catch(() => []);
      qrs.forEach((q) => out.push({ raw: q.raw, page: 0, box: q.box, lines, qr: true }));
      fromLines(lines, 0);
      return out;
    }
    const lib = await pdfjs();
    const pdf = await lib.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
    for (let n = 1; n <= Math.min(pdf.numPages, 30); n++) {
      const pg = await pdf.getPage(n);
      const vp0 = pg.getViewport({ scale: 1 });
      const vp = pg.getViewport({ scale: Math.min(3, 1600 / Math.max(vp0.width, vp0.height)) });
      const c = document.createElement('canvas');
      c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      const g = c.getContext('2d', { willReadFrequently: true });
      g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
      await pg.render({ canvasContext: g, viewport: vp }).promise;
      const runs = (await pg.getTextContent()).items.filter((i) => i.str && i.str.trim()).map((i) => {
        const t = lib.Util.transform(vp.transform, i.transform);
        const fh = Math.hypot(t[2], t[3]) || 10;
        return { str: i.str, x0: t[4], y0: t[5] - fh, x1: t[4] + i.width * vp.scale, y1: t[5] };
      });
      // A scanned PDF has no text of its own, so read the page like a photo.
      const qrs = await qrCodes(c);
      const lines = runs.length ? joinRuns(runs) : await ocrLines(c, qrs.map((q) => q.box)).catch(() => []);
      (await pg.getAnnotations()).forEach((a) => {
        if (a.subtype !== 'Link' || !a.url) return;
        const r = vp.convertToViewportRectangle(a.rect);
        out.push({ raw: a.url, page: n, box: { x0: Math.min(r[0], r[2]), y0: Math.min(r[1], r[3]), x1: Math.max(r[0], r[2]), y1: Math.max(r[1], r[3]) }, lines });
      });
      fromLines(lines, n);
      qrs.forEach((q) => out.push({ raw: q.raw, page: n, box: q.box, lines, qr: true }));
    }
    return out;
  }

  // ── Naming a found link after what it does ──
  const GENERIC = /^(click( here)?|here|tap here|scan( me| here)?|link|qr( code)?|(our )?(new )?(web ?site|site|page|homepage)|online|url|more info|more details|details|info|(?:learn|read|find out|see|know) more|more|or|and|at|to|visit|go|see|call|e-?mail|email us|text|contact( us)?|questions|or visit|visit us|office hours|hours|phone|tel|web)$/i;
  // FALL FESTIVAL → Fall Festival, but RSVP, VBS and FAQ stay as they are.
  const KEEP_CAPS = /^(?:[B-DF-HJ-NP-TV-XZ]+|FAQ|BFC|USA|GPS|ASL|ESL|AWANA|MOPS)$/;
  const titleCase = (s) => s.split(/(\s+|[/&-])/).map((w) => (KEEP_CAPS.test(w) ? w : w.toLowerCase().replace(/^([a-z])/, (m, a) => a.toUpperCase()))).join('');
  // A short, readable name from a line of text, or '' when the line isn't one.
  function cleanLabel(s) {
    let t = String(s || '').replace(LINK_RE, ' ').replace(/\+?\(?\d[\d\s().-]{7,}\d/g, ' ').replace(/\s+/g, ' ').trim();
    t = t.replace(/[()[\]]/g, ' ').replace(/\s+/g, ' ').replace(/^[\s:–—|•·>*-]+|[\s:–—|•·>*,.-]+$/g, '');
    t = t.replace(/^(?:(?:please\s+)?(?:scan|tap|click|visit|go to|head to|check out|see|find (?:it|us|out more))(?:\s+(?:here|me|the code|this code|this|below|the qr code|the link))?(?:\s+(?:to|for))?\s+)/i, '');
    // "Small Groups: find one at …" → Small Groups
    const head = /^([^:]{2,30}):\s+\S/.exec(t);
    if (head && head[1].split(' ').length <= 4 && !GENERIC.test(head[1].trim())) t = head[1];
    // Words that only lead into the address ("Register online at", "Sign up on").
    for (let i = 0; i < 3; i++) t = t.replace(/[\s:–—|•·>*,(-]+$/g, '').replace(/\s+(?:at|on|to|via|by|from|is|here|below|or)$/i, '').replace(/^(?:or|and)\s+/i, '');
    t = t.replace(/[?!.]+$/, '').trim();
    if (!/[a-z]/i.test(t) || t.length < 2 || t.length > 30 || t.split(' ').length > 5 || GENERIC.test(t)) return '';
    if (t === t.toUpperCase() && !KEEP_CAPS.test(t)) t = titleCase(t);
    t = t.replace(/\b([A-Z])([A-Z]+)([a-z]+)\b/g, (m, a, b, c) => a + b.toLowerCase() + c); // "YOur", misread by OCR
    return t.charAt(0).toUpperCase() + t.slice(1);
  }
  // The text right next to a link: its own words for a clickable link, or a heading just above
  // (or beside) a QR code.
  // Lines in the middle of a paragraph (three or more lines of the same size stacked tightly) are
  // sentences, not labels: "supporters." ending a paragraph beside a QR code isn't its name.
  const paraOf = new WeakMap();
  function inParagraph(lines, l) {
    if (!paraOf.has(lines)) {
      const set = new Set(), h = (x) => x.y1 - x.y0;
      const touch = (a, b) => b.y0 - a.y1 > -h(a) * 0.3 && b.y0 - a.y1 < Math.min(h(a), h(b)) * 0.7 && Math.abs(h(a) - h(b)) < Math.max(h(a), h(b)) * 0.25 && Math.min(a.x1, b.x1) > Math.max(a.x0, b.x0);
      lines.forEach((x) => {
        const chain = [x];
        for (let cur = x, nx; (nx = lines.find((y) => y !== cur && !chain.includes(y) && touch(cur, y))); cur = nx) chain.push(nx);
        if (chain.length >= 3) chain.forEach((y) => set.add(y));
      });
      paraOf.set(lines, set);
    }
    return paraOf.get(lines).has(l);
  }
  function nearbyText(f) {
    if (!f.box || !f.lines) return '';
    // A written link with words of its own on the line ("Register online at …") is named by them,
    // or by its address when those words say nothing ("Our new site: …"), never by a neighbor.
    if (!f.qr && typeof f.box.str === 'string') {
      const own = cleanLabel(f.box.str);
      if (own) return own;
      // "Learn more" on its own is named by the heading above it instead.
      const cta = /^\W*(?:(?:learn|read|find out|see|know) more|more (?:info|details)|details)\W*$/i.test(f.box.str.replace(LINK_RE, ' '));
      if (!cta && f.box.str.replace(LINK_RE, ' ').split(/[^a-z]+/i).filter((w) => w.length > 1).length) return '';
    }
    const b = f.box, bh = b.y1 - b.y0;
    // A QR code's label sits within about its own size; a written link's within two line heights.
    const reach = f.qr ? Math.max(70, bh * 1.2) : Math.max(70, bh * 2.2);
    let best = '', bestD = Infinity;
    f.lines.forEach((l) => {
      const name = cleanLabel(l.str);
      if (!name || (l !== b && inParagraph(f.lines, l))) return;
      const dx = Math.max(0, l.x0 - b.x1, b.x0 - l.x1);
      const above = l.y1 <= b.y0 + 2, below = l.y0 >= b.y1 - 2;
      const dy = above ? b.y0 - l.y1 : below ? (l.y0 - b.y1) * 1.1 : 0;
      const d = Math.hypot(dx, dy) * (/^\s*(?:please\s+)?(?:scan|tap|click)\b/i.test(l.str) ? 1.6 : 1);
      if (d <= reach && d < bestD) { best = name; bestD = d; }
    });
    return best;
  }
  const NOT_NAMES = /^(info|office|contact|hello|hi|admin|mail|email|church|team|support|welcome|connect|noreply|no-reply|web|webmaster|staff|general|questions|giving|give|pray|prayer|kids|youth|students|events|media|worship|care|missions|groups|serve|finance|accounting|reception|front|frontdesk|members|ministry|ministries)$/i;
  // "Pastor Thaddeus", "Thaddeus Smith", "Dr. Ann Lee": a title, or a first and last name.
  const TITLE = /^((?:pastor|pr\.?|rev\.?|reverend|dr\.?|mr\.?|mrs\.?|ms\.?|miss|brother|sister)\s+)/i;
  const NAME = /^([A-Z][a-z'’-]+)(?:\s+[A-Z]\.?)?(?:\s+([A-Z][a-z'’-]+))?$/;
  // `loose`: the words come from the link's own line, so a plain "Sarah Miller" counts; from a
  // nearby line, only a title ("Pastor Mike") or a name matching the email address does.
  function personIn(s, local, loose) {
    s = String(s || '').trim();
    for (let i = 0; i < 3; i++) s = s.replace(/[\s:,–—-]+$/, '').replace(/\s+(?:at|on|or|by|via)$/i, '');
    s = s.replace(/^.*[?:]\s*/, '').replace(/^(?:please\s+)?(?:e-?mail|contact|call|text|message|ask|reach(?: out to)?|questions?)\s+/i, '');
    const t = TITLE.exec(s);
    const m = NAME.exec(t ? s.slice(t[0].length) : s);
    if (!m) return '';
    const sameAsEmail = local && local.toLowerCase().indexOf(m[1].toLowerCase()) === 0;
    if (!t && !sameAsEmail && !(loose && m[2])) return ''; // "Small Groups" isn't a person
    return (t ? titleCase(t[1].trim().replace(/^pr\.?$/i, 'Pastor')) + ' ' : '') + m[1];
  }
  // Found text → a button (label + action), or null for things that aren't links.
  function linkButton(f) {
    let t = String(f.raw || '').trim().replace(/[.,;:!?)]+$/, '');
    const near = nearbyText(f);
    if (/^mailto:/i.test(t)) t = t.slice(7).split('?')[0];
    if (/^[\w.+-]+@[\w-]+\.[\w.-]+$/.test(t)) {
      const local = t.split('@')[0], parts = local.split(/[._+-]/), first = parts[0];
      // The words just before the address on its own line ("Email Pastor Thaddeus at …").
      const at = f.box && typeof f.box.str === 'string' ? f.box.str.search(new RegExp(local.replace(/[.+]/g, '\\$&') + '\\s?@', 'i')) : -1;
      const own = at > 0 ? f.box.str.slice(0, at) : '';
      // first.last@ is a person; a single word (giving@, pray@) only when the text names them.
      const fromLocal = parts.length > 1 && /^[a-z]{3,}$/i.test(first) && !NOT_NAMES.test(first) ? first.charAt(0).toUpperCase() + first.slice(1).toLowerCase() : '';
      const name = personIn(own, local, true) || personIn(near, local) || fromLocal;
      return { key: 'mailto:' + t.toLowerCase(), named: !!name, label: name ? 'Email ' + name : /^office$/i.test(first) ? 'Email the office' : 'Email us', action: Object.assign(TD.newAction('email'), { email: t }) };
    }
    const who = personIn(near);
    // "Call the church office" next to a phone link already says what it does.
    const says = (verb) => (new RegExp('^' + verb + '\\b', 'i').test(near) ? near : '');
    if (/^tel:/i.test(t)) return { key: t.toLowerCase(), named: !!(who || says('call')), label: says('call') || (who ? 'Call ' + who : 'Call us'), action: Object.assign(TD.newAction('phone'), { phone: t.slice(4) }) };
    if (/^sms(to)?:/i.test(t)) return { key: t.toLowerCase(), named: !!who, label: says('text') || (who ? 'Text ' + who : 'Text us'), action: Object.assign(TD.newAction('sms'), { phone: t.replace(/^sms(to)?:/i, '').split(/[?:]/)[0] }) };
    if (!/^https?:\/\//i.test(t)) { if (/^[\w-]+(\.[\w-]+)+(\/|$)/.test(t)) t = 'https://' + t; else return null; }
    let u;
    try { u = new URL(t); } catch (e) { return null; }
    const key = u.href.replace(/\/$/, '').toLowerCase();
    if (near) return { key, named: true, label: near, action: Object.assign(TD.newAction('link'), { url: u.href }) };
    // Nothing written next to it: guess from the address (…/give → Give).
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    const all = host + u.pathname.toLowerCase();
    const words = [
      [/give|giving|donat|tithe|pushpay|tithe\.ly|recurring gift|offering/, 'Give'], [/regist|sign-?up|rsvp|typeform|jotform|forms?\b|forms\.|\/forms/, 'Sign up'],
      [/youtube|youtu\.be|vimeo|livestream|\/live\b|watch/, 'Watch live'], [/maps\.|goo\.gl\/maps|maps\.app/, 'Get directions'], [/facebook|fb\.com/, 'Facebook'],
      [/instagram/, 'Instagram'], [/spotify|podcast/, 'Listen'], [/calendar|\/events?\b/, 'See events'], [/prayer|pray/, 'Prayer requests'],
      [/volunteer|\/serve/, 'Serve'], [/connect|card/, 'Connect card'], [/groups?\b/, 'Find a group'], [/kids|children|nursery/, 'Kids'], [/youth|students/, 'Youth'],
      [/bible|sermon|notes/, 'Sermon notes'], [/visit|plan/, 'Plan a visit'], [/contact/, 'Contact us'],
    ];
    let hit = words.find(([re]) => re.test(all));
    // A short link (qr.codes/Y3Poqe, bit.ly/…) says nothing; the sentences around it might ("scan
    // the QR code and select give…").
    if (!hit && f.box && f.lines) {
      const bx = f.box, r = Math.max(120, (bx.y1 - bx.y0) * 1.8);
      const around = f.lines.filter((l) => l !== bx && Math.hypot(Math.max(0, l.x0 - bx.x1, bx.x0 - l.x1), Math.max(0, l.y0 - bx.y1, bx.y0 - l.y1)) <= r).map((l) => l.str.replace(LINK_RE, ' ')).join(' ').toLowerCase();
      const prose = [[/\b(give|giving|donat\w*|tithe|recurring gift|offering)\b/, 'Give'], [/\b(register|sign up|rsvp)\b/, 'Sign up'], [/\b(watch|livestream)\b/, 'Watch live'], [/\bpray(er)?\b/, 'Prayer requests'], [/\b(volunteer|serve)\b/, 'Serve']];
      hit = around && prose.find(([re]) => re.test(around));
    }
    // Otherwise the last word of the address path (…/fall-festival → Fall festival), or the site name.
    const tail = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '').replace(/\.\w+$/, '').replace(/[-_]+/g, ' ').trim();
    const nice = /^[a-z][a-z ]{2,24}$/i.test(tail) ? tail.charAt(0).toUpperCase() + tail.slice(1).toLowerCase() : '';
    const site = host.split('.').slice(-2, -1)[0] || host;
    return { key, named: false, label: hit ? hit[1] : nice || site.charAt(0).toUpperCase() + site.slice(1), action: Object.assign(TD.newAction('link'), { url: u.href }) };
  }
  const LEGACY_AUTO = /^(Give|Sign up|Watch|Directions|Facebook|Instagram|Listen|Events|Prayer|Serve|Email us|Call|Gmail|Google|Qr|[A-Z][a-z0-9-]+)$/;
  const keyOf = (a) => (a.type === 'email' ? 'mailto:' + String(a.email).toLowerCase() : a.type === 'phone' ? 'tel:' + a.phone : String(a.url || '').replace(/\/$/, '').toLowerCase());
  // Adds buttons to a viewer action for what's in the file; returns a sentence about it. Each
  // button shows on the PDF page its link is on (or every page, if it's on several). Buttons it
  // made before and nobody has renamed are refreshed.
  async function addFoundLinks(o, blob, kind) {
    const found = await findLinks(blob, kind);
    if (!Array.isArray(o.links)) o.links = [];
    const byKey = new Map();
    found.map((f) => { const b = linkButton(f); return b && Object.assign(b, { page: f.page }); }).filter(Boolean).forEach((b) => {
      const had = byKey.get(b.key);
      if (!had) return byKey.set(b.key, b);
      if (had.page !== b.page) had.page = 0;
      if (!had.named && b.named) { had.label = b.label; had.named = true; }
    });
    let added = 0, updated = 0;
    byKey.forEach((b) => {
      const mine = o.links.find((l) => keyOf(l.action || {}) === b.key);
      if (mine) {
        if (!mine.autoLabel && LEGACY_AUTO.test(mine.label)) mine.autoLabel = mine.label; // made by the first version of this
        if (mine.autoLabel && mine.label === mine.autoLabel && (mine.label !== b.label || (mine.page || 0) !== b.page)) { mine.label = mine.autoLabel = b.label; mine.page = b.page; updated++; }
        return;
      }
      if (o.links.length >= 30) return;
      o.links.push({ label: b.label, autoLabel: b.label, page: b.page, action: b.action }); added++;
    });
    // Buttons made automatically before (and not changed since) that aren't in the file any more,
    // like a site link misread from an email address, are taken away.
    const before = o.links.length;
    o.links = o.links.filter((l) => !(l.autoLabel && l.label === l.autoLabel && !byKey.has(keyOf(l.action || {}))));
    updated += before - o.links.length;
    if (added || updated) {
      return (added ? 'Found ' + added + ' new link' + (added > 1 ? 's' : '') : 'Updated ' + updated + ' button' + (updated > 1 ? 's' : '')) +
        (added && updated ? ' and updated ' + updated : '') + '. Each button is named after the words next to it in the file; check they read well.';
    }
    return byKey.size ? 'The links in this file are already buttons below.' : 'No links or QR codes found in this file.';
  }
  TD.linkFinder = { findLinks, linkButton, addFoundLinks, cleanLabel, qrCodes, ocrLines, canvasOf }; // for tools/test-links
  const scanNotes = new WeakMap();
  async function uploadFile(file) {
    if (file.size > FILE_MAX) throw new Error('That file is ' + (file.size / 1048576).toFixed(1) + ' MB. Please keep it under 20 MB.');
    const r = await fetch('/api/files/' + encodeURIComponent(CLOUD.isTemplate ? '_templates' : CLOUD.church), {
      method: 'POST', credentials: 'same-origin', body: file,
      headers: { 'Content-Type': file.type, 'X-TapDot-Name': encodeURIComponent(file.name.slice(0, 120)) },
    });
    let data = {};
    try { data = await r.json(); } catch (e) { /* not JSON */ }
    if (!r.ok) throw new Error(data.error || 'The upload didn’t work (error ' + r.status + ').');
    return data.url;
  }


  // ── Hex color picker (the browser's own picker shows RGB on some systems) ──
  const hsvToHex = (hh, ss, vv) => {
    const f = (n) => { const k = (n + hh / 60) % 6; return vv - vv * ss * Math.max(0, Math.min(k, 4 - k, 1)); };
    return '#' + [f(5), f(3), f(1)].map((x) => Math.round(x * 255).toString(16).padStart(2, '0')).join('');
  };
  const hexToHsv = (hex) => {
    const m = /^#?([0-9a-f]{6})/i.exec(hex || '');
    if (!m) return [0, 0, 0];
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16) / 255);
    const mx = Math.max(r, g, b), d = mx - Math.min(r, g, b);
    let hh = 0;
    if (d) hh = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return [(hh * 60 + 360) % 360, mx ? d / mx : 0, mx];
  };
  let pickerEl = null;
  function closePicker() { if (pickerEl) { pickerEl.remove(); pickerEl = null; } }
  document.addEventListener('mousedown', (e) => { if (pickerEl && !pickerEl.contains(e.target) && !e.target.closest('.opens-picker')) closePicker(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePicker(); });
  // Close the rich-text color pop-out when clicking anywhere else.
  document.addEventListener('mousedown', (e) => {
    if (e.target.closest && e.target.closest('.rb-colors, .cpick')) return;
    document.querySelectorAll('.rb-pop.open').forEach((x) => x.classList.remove('open'));
  });
  const RECENT = 'tapdot-recent-colors';
  const recent = () => { try { return JSON.parse(localStorage.getItem(RECENT)) || []; } catch (e) { return []; } };
  const addRecent = (c) => { try { localStorage.setItem(RECENT, JSON.stringify([c].concat(recent().filter((x) => x !== c)).slice(0, 10))); } catch (e) { /* ignore */ } };

  // Opens next to `anchor`; onPick(hex) fires live while dragging or typing.
  function openPicker(anchor, start, onPick) {
    closePicker();
    let [hh, ss, vv] = hexToHsv(start || '#3b7de1');
    const sv = h('div', { class: 'cp-sv' }, h('span', { class: 'cp-dot' }));
    const hue = h('div', { class: 'cp-hue' }, h('span', { class: 'cp-hdot' }));
    const prev = h('span', { class: 'cp-prev' });
    const hexIn = h('input', { type: 'text', class: 'cp-hex', maxlength: 7, spellcheck: false });
    const draw = (from) => {
      const hex = hsvToHex(hh, ss, vv);
      sv.style.background = 'linear-gradient(to top,#000,transparent),linear-gradient(to right,#fff,hsl(' + hh + ',100%,50%))';
      sv.firstChild.style.left = ss * 100 + '%'; sv.firstChild.style.top = (1 - vv) * 100 + '%';
      hue.firstChild.style.left = (hh / 360) * 100 + '%';
      prev.style.background = hex;
      if (from !== 'hex') hexIn.value = hex;
      return hex;
    };
    const emit = (from) => onPick(draw(from));
    const drag = (el, fn) => el.addEventListener('pointerdown', (e) => {
      e.preventDefault(); el.setPointerCapture(e.pointerId);
      const move = (ev) => { const r = el.getBoundingClientRect(); fn(Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)), Math.max(0, Math.min(1, (ev.clientY - r.top) / r.height))); emit(); };
      move(e);
      el.onpointermove = move;
      el.onpointerup = () => { el.onpointermove = null; addRecent(hsvToHex(hh, ss, vv)); };
    });
    drag(sv, (x, y) => { ss = x; vv = 1 - y; });
    drag(hue, (x) => { hh = x * 360; });
    hexIn.oninput = () => {
      let t = hexIn.value.trim(); if (t[0] !== '#') t = '#' + t;
      const x = TD.hex(t);
      if (/^#[0-9a-f]{6}$/.test(x) && t.length >= 4) { [hh, ss, vv] = hexToHsv(x); emit('hex'); }
    };
    hexIn.onkeydown = (e) => { if (e.key === 'Enter') { addRecent(hsvToHex(hh, ss, vv)); closePicker(); } };
    const rec = recent();
    pickerEl = h('div', { class: 'cpick' }, sv, hue,
      h('div', { class: 'cp-row' }, prev, h('span', { class: 'cp-lab' }, 'Hex'), hexIn,
        h('button', { type: 'button', class: 'primary sm', onclick: () => { addRecent(hsvToHex(hh, ss, vv)); closePicker(); } }, 'Done')),
      rec.length ? h('div', { class: 'cp-recent' }, rec.map((c) => h('button', { type: 'button', title: c, style: { background: c }, onclick: () => { [hh, ss, vv] = hexToHsv(c); emit(); } }))) : null);
    document.body.append(pickerEl);
    draw();
    const r = anchor.getBoundingClientRect(), pw = 244, ph = pickerEl.offsetHeight;
    pickerEl.style.left = Math.max(8, Math.min(innerWidth - pw - 8, r.left)) + 'px';
    pickerEl.style.top = (r.bottom + ph + 8 > innerHeight ? Math.max(8, r.top - ph - 6) : r.bottom + 6) + 'px';
  }

  // ── Field controls ───────────────────────────────────────────────────
  // Each control gets (obj, field, onChange(structural)) and returns an element.
  const CTRL = {
    text(o, f, ch) {
      return h('input', { type: 'text', value: getp(o, f.k) || '', placeholder: f.ph || '', oninput: (e) => { setp(o, f.k, e.target.value); ch(); } });
    },
    textarea(o, f, ch) {
      return h('textarea', { rows: 4, placeholder: f.ph || '', oninput: (e) => { setp(o, f.k, e.target.value); ch(); } }, getp(o, f.k) || '');
    },
    code(o, f, ch) {
      return h('textarea', { rows: 8, class: 'mono', spellcheck: false, oninput: (e) => { setp(o, f.k, e.target.value); ch(); } }, getp(o, f.k) || '');
    },
    number(o, f, ch) {
      return h('input', { type: 'number', value: getp(o, f.k), min: f.min, max: f.max, oninput: (e) => { setp(o, f.k, +e.target.value); ch(); } });
    },
    range(o, f, ch) {
      // Slider plus a box to type any number (can go past the slider's ends).
      const v = getp(o, f.k);
      const themeable = f.min < 0; // −1 means "use the theme"
      const step = f.step || 1;
      const r = h('input', { type: 'range', min: f.min, max: f.max, step, value: v });
      const num = h('input', { type: 'number', class: 'rnum', step, value: themeable && v < 0 ? '' : v, placeholder: themeable ? 'theme' : '' });
      r.oninput = (e) => { const x = +e.target.value; num.value = themeable && x < 0 ? '' : x; setp(o, f.k, x); ch(); };
      num.oninput = (e) => {
        const raw = e.target.value.trim();
        if (raw === '') { if (themeable) { setp(o, f.k, -1); r.value = -1; ch(); } return; }
        const x = +raw;
        if (!isFinite(x)) return;
        setp(o, f.k, x); r.value = x; ch();
      };
      return h('div', { class: 'range' }, r, h('span', { class: 'rbox' }, num, f.unit ? h('span', { class: 'unit' }, f.unit) : null));
    },
    checkbox(o, f, ch) {
      return h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!getp(o, f.k), onchange: (e) => { setp(o, f.k, e.target.checked); ch(true); } }), h('span', null, f.l));
    },
    select(o, f, ch) {
      const v = getp(o, f.k);
      return h('select', { onchange: (e) => { setp(o, f.k, e.target.value); ch(true); } }, f.opts.map(([val, lab]) => h('option', { value: val, selected: String(v) === String(val) }, lab)));
    },
    time(o, f, ch) { return h('input', { type: 'time', value: getp(o, f.k) || '', oninput: (e) => { setp(o, f.k, e.target.value); ch(); } }); },
    date(o, f, ch) { return h('input', { type: 'date', value: getp(o, f.k) || '', oninput: (e) => { setp(o, f.k, e.target.value); ch(); } }); },
    datetime(o, f, ch) { return h('input', { type: 'datetime-local', value: getp(o, f.k) || '', oninput: (e) => { setp(o, f.k, e.target.value); ch(); } }); },
    days(o, f, ch) {
      const arr = getp(o, f.k);
      return h('div', { class: 'days' }, ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'].map((d, i) =>
        h('label', { class: 'day' + (arr.includes(i) ? ' on' : '') },
          h('input', { type: 'checkbox', checked: arr.includes(i), onchange: (e) => {
            const a = getp(o, f.k).filter((x) => x !== i);
            if (e.target.checked) a.push(i);
            a.sort(); setp(o, f.k, a);
            e.target.parentNode.classList.toggle('on', e.target.checked); ch();
          } }), d)));
    },
    color(o, f, ch) {
      // Hex is the base format: #rrggbb, or #rrggbbaa when an opacity below 100% is set.
      const cv = document.createElement('canvas').getContext('2d');
      const toHex = (c) => {
        const x = TD.hex(c);
        if (!x || /^#[0-9a-f]{6}([0-9a-f]{2})?$/.test(x)) return x;
        cv.fillStyle = '#000'; cv.fillStyle = x; // named colors like "red"
        return TD.hex(cv.fillStyle);
      };
      let v = getp(o, f.k) || '';
      if (v && toHex(v) !== v && /^#[0-9a-f]{6}/.test(toHex(v))) { v = toHex(v); setp(o, f.k, v); }
      const split = (x) => ({ rgb: x ? x.slice(0, 7) : '', a: x && x.length === 9 ? Math.round(parseInt(x.slice(7), 16) / 2.55) : 100 });
      let cur = split(v);
      const txt = h('input', { type: 'text', value: cur.rgb, placeholder: 'theme', class: 'ctext', maxlength: 7, spellcheck: false });
      const op = h('input', { type: 'number', class: 'cop', min: 0, max: 100, value: cur.a, title: 'Opacity %' });
      const chip = h('button', { type: 'button', class: 'chip opens-picker', title: 'Pick a color' });
      const paint = () => { chip.style.background = getp(o, f.k) || 'transparent'; };
      const commit = () => {
        const a = Math.max(0, Math.min(100, +op.value || 0));
        const val = cur.rgb ? cur.rgb + (a < 100 ? Math.round(a * 2.55).toString(16).padStart(2, '0') : '') : '';
        setp(o, f.k, val); paint(); ch();
      };
      paint();
      chip.onclick = () => (pickerEl ? closePicker() : openPicker(chip, cur.rgb, (hex) => { cur.rgb = hex; txt.value = hex; commit(); }));
      txt.oninput = (e) => {
        let t = e.target.value.trim();
        if (t && t[0] !== '#') t = '#' + t;
        if (t === '' || t === '#') { cur.rgb = ''; commit(); return; }
        const x = toHex(t);
        if (/^#[0-9a-f]{6}/.test(x) && t.replace('#', '').length >= 3) { cur.rgb = x.slice(0, 7); commit(); }
      };
      txt.onblur = () => { txt.value = cur.rgb; };
      op.oninput = () => { if (cur.rgb) commit(); };
      const clr = h('button', { class: 'ghost sm', title: 'Clear', onclick: () => { cur = { rgb: '', a: 100 }; txt.value = ''; op.value = 100; commit(); } }, '✕');
      return h('div', { class: 'color' }, chip, txt, h('span', { class: 'rbox', title: 'Opacity' }, op, h('span', { class: 'unit' }, '%')), clr);
    },
    emoji(o, f, ch) {
      // An icon is an emoji, or an uploaded / linked image (stored as its URL).
      const wrap = h('div', { class: 'emoji' });
      const isImg = (v) => /^(https?:|data:image\/)/i.test(v || '');
      const draw = () => {
        const v = getp(o, f.k) || '';
        const upload = h('button', { type: 'button', class: 'ghost sm', title: 'Upload your own icon image', onclick: () => pickFiles(false, (a) => { if (a[0]) { setp(o, f.k, a[0]); draw(); ch(); } }, 160) }, '⬆ Upload icon');
        if (isImg(v)) {
          fill(wrap, h('span', { class: 'icon-thumb' }, h('img', { src: v, alt: '' })), upload,
            h('button', { type: 'button', class: 'ghost sm', onclick: () => { setp(o, f.k, ''); draw(); ch(); } }, 'Remove'));
          return;
        }
        const inp = h('input', { type: 'text', value: v, class: 'emoji-in', oninput: (e) => { setp(o, f.k, e.target.value); ch(); } });
        const pop = h('div', { class: 'emoji-pop' }, TD.EMOJIS.map((em) => h('button', { type: 'button', onclick: () => { inp.value = em; setp(o, f.k, em); pop.classList.remove('open'); ch(); } }, em)));
        fill(wrap, inp, h('button', { type: 'button', class: 'ghost sm', onclick: () => pop.classList.toggle('open') }, 'Pick'), upload, pop);
      };
      draw();
      return wrap;
    },
    image(o, f, ch) {
      const wrap = h('div', { class: 'imgf' });
      const draw = () => {
        const v = getp(o, f.k) || '';
        const isData = /^data:/.test(v);
        wrap.replaceChildren(
          h('div', { class: 'thumb' + (v ? '' : ' empty') }, v ? h('img', { src: v, alt: '' }) : '🖼️'),
          h('div', { class: 'imgf-r' },
            isData
              ? h('div', { class: 'uploaded' }, 'Uploaded image · ' + kb(dataSize(v)))
              : h('input', { type: 'url', value: v, placeholder: 'Paste image link…', oninput: (e) => { setp(o, f.k, e.target.value.trim()); ch(); const t = wrap.querySelector('.thumb'); t.replaceChildren(e.target.value ? h('img', { src: e.target.value, alt: '' }) : '🖼️'); }, onchange: () => ch(true) }),
            h('div', { class: 'row' },
              h('button', { type: 'button', class: 'ghost sm', onclick: () => pickFiles(false, (a) => { if (a[0]) { setp(o, f.k, a[0]); draw(); ch(true); } }) }, '⬆ Upload'),
              v ? h('button', { type: 'button', class: 'ghost sm', onclick: () => { setp(o, f.k, ''); draw(); ch(true); } }, 'Remove') : null)));
      };
      draw();
      return wrap;
    },
    // Video: upload a short clip (kept in the page, so capped) or paste a link to a video file.
    video(o, f, ch) {
      const wrap = h('div', { class: 'imgf' });
      const MAX = 6 * 1024 * 1024;
      const draw = (msg) => {
        const v = getp(o, f.k) || '';
        const isData = /^data:/.test(v);
        wrap.replaceChildren(
          h('div', { class: 'thumb' + (v ? '' : ' empty') }, v ? h('video', { src: TD.mediaUrl(v), muted: true, autoplay: true, loop: true, playsinline: true }) : '🎬'),
          h('div', { class: 'imgf-r' },
            isData
              ? h('div', { class: 'uploaded' }, 'Uploaded video · ' + kb(dataSize(v)))
              : h('input', { type: 'url', value: v, placeholder: 'Paste link to an .mp4…', oninput: (e) => { setp(o, f.k, e.target.value.trim()); ch(); }, onchange: () => { ch(true); draw(); } }),
            msg ? h('div', { class: 'warn' }, msg) : null,
            h('div', { class: 'row' },
              h('button', { type: 'button', class: 'ghost sm', onclick: () => {
                const inp = h('input', { type: 'file', accept: 'video/mp4,video/webm,video/quicktime,video/*' });
                inp.onchange = () => {
                  const file = inp.files[0];
                  if (!file) return;
                  if (file.size > MAX) return draw('That video is ' + (file.size / 1048576).toFixed(1) + ' MB. Please trim it to under 6 MB (a 5–10 second clip is plenty), or paste a link instead.');
                  const fr = new FileReader();
                  fr.onload = () => { setp(o, f.k, fr.result); draw(); ch(true); };
                  fr.readAsDataURL(file);
                };
                inp.click();
              } }, '⬆ Upload'),
              v ? h('button', { type: 'button', class: 'ghost sm', onclick: () => { setp(o, f.k, ''); draw(); ch(true); } }, 'Remove') : null)));
      };
      draw();
      return wrap;
    },
    // A photo or PDF for the full-screen viewer. In the portal it is uploaded to the church's
    // account (so it doesn't make the page itself slower to load); elsewhere it is kept in the page.
    file(o, f, ch) {
      const wrap = h('div', { class: 'imgf' });
      const name = () => o.fileName || 'Uploaded file';
      const draw = (msg, busy) => {
        const v = getp(o, f.k) || '';
        const pdf = o.fileKind === 'pdf' || /^data:application\/pdf|\.pdf([?#]|$)/i.test(v);
        const stored = /^data:/.test(v) || (o.fileName && v);
        const note = scanNotes.get(o);
        wrap.replaceChildren(
          h('div', { class: 'thumb' + (v ? '' : ' empty') }, !v ? '📄' : pdf ? h('span', { class: 'thumb-pdf' }, 'PDF') : h('img', { src: v, alt: '' })),
          h('div', { class: 'imgf-r' },
            stored
              ? h('div', { class: 'uploaded' }, name() + (dataSize(v) ? ' · ' + kb(dataSize(v)) : ''))
              : h('input', { type: 'url', value: v, placeholder: 'Paste a link to a photo or PDF…', oninput: (e) => { setp(o, f.k, e.target.value.trim()); o.fileKind = /\.pdf([?#]|$)/i.test(e.target.value) ? 'pdf' : 'image'; ch(); }, onchange: () => { ch(true); draw(); } }),
            busy ? h('div', { class: 'hint' }, busy) : null,
            msg ? h('div', { class: 'warn' }, msg) : null,
            !busy && !msg && note ? h('div', { class: 'hint' }, note) : null,
            h('div', { class: 'row' },
              h('button', { type: 'button', class: 'ghost sm', disabled: !!busy, onclick: () => {
                const inp = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/gif,image/webp,application/pdf' });
                inp.onchange = async () => {
                  const file = inp.files[0];
                  if (!file) return;
                  const kind = file.type === 'application/pdf' ? 'pdf' : /^image\/(png|jpeg|gif|webp)$/.test(file.type) ? 'image' : '';
                  if (!kind) return draw('Please pick a photo (JPG, PNG, GIF or WebP) or a PDF.');
                  try {
                    draw('', 'Uploading ' + file.name + '…');
                    let url;
                    if (CLOUD) url = await uploadFile(file);
                    else if (file.size > FILE_IN_PAGE_MAX) return draw('That file is ' + (file.size / 1048576).toFixed(1) + ' MB. Outside the portal, files are saved inside the page, so keep them under ' + (FILE_IN_PAGE_MAX / 1048576) + ' MB, or paste a link instead.');
                    else if (kind === 'image') url = await readImage(file, 2400);
                    else url = await new Promise((ok, no) => { const fr = new FileReader(); fr.onload = () => ok(fr.result); fr.onerror = no; fr.readAsDataURL(file); });
                    setp(o, f.k, url); o.fileKind = kind; o.fileName = file.name;
                    await scan(file, kind);
                  } catch (e) { draw(e.message || 'The upload didn’t work. Please try again.'); }
                };
                inp.click();
              } }, '⬆ Upload'),
              v ? h('button', { type: 'button', class: 'ghost sm', disabled: !!busy, title: 'Look for links and QR codes in the file and add them as buttons', onclick: rescan }, '🔍 Find links') : null,
              v ? h('button', { type: 'button', class: 'ghost sm', onclick: () => { setp(o, f.k, ''); o.fileName = ''; o.fileKind = ''; scanNotes.delete(o); draw(); ch(true); } }, 'Remove') : null)));
      };
      // Turn links and QR codes in the file into buttons along the bottom of the viewer.
      const scan = async (blob, kind) => {
        draw('', 'Looking for links and QR codes…');
        o.scanned = true;
        try { scanNotes.set(o, await addFoundLinks(o, blob, kind)); }
        catch (e) { scanNotes.set(o, 'Couldn’t look for links in this file (' + (e.message || 'unknown error') + '). You can add buttons by hand below.'); }
        draw(); ch(true);
      };
      const rescan = async () => {
        const v = getp(o, f.k) || '';
        const pdf = o.fileKind === 'pdf' || /^data:application\/pdf|\.pdf([?#]|$)/i.test(v);
        try { const r = await fetch(TD.mediaUrl(v)); if (!r.ok) throw new Error(); await scan(await r.blob(), pdf ? 'pdf' : 'image'); }
        catch (e) { draw('The file could not be read to look for links.'); }
      };
      draw();
      // A file added before link finding existed (or pasted as a link) gets looked at once.
      if (getp(o, f.k) && !o.scanned && !(o.links || []).length) rescan();
      return wrap;
    },
    images(o, f, ch) {
      const wrap = h('div', { class: 'imgs' });
      const draw = () => {
        const arr = getp(o, f.k);
        wrap.replaceChildren(
          h('div', { class: 'imgs-grid' }, arr.map((u, i) => h('div', { class: 'imgs-item' },
            h('img', { src: u, alt: '' }),
            h('div', { class: 'imgs-tools' },
              i > 0 ? h('button', { type: 'button', title: 'Move left', onclick: () => { arr.splice(i - 1, 0, arr.splice(i, 1)[0]); draw(); ch(); } }, '‹') : null,
              h('button', { type: 'button', title: 'Remove', onclick: () => { arr.splice(i, 1); draw(); ch(); } }, '✕'),
              i < arr.length - 1 ? h('button', { type: 'button', title: 'Move right', onclick: () => { arr.splice(i + 1, 0, arr.splice(i, 1)[0]); draw(); ch(); } }, '›') : null)))),
          h('div', { class: 'row' },
            h('input', { type: 'url', placeholder: 'Paste image link and press Enter', onkeydown: (e) => { if (e.key === 'Enter' && e.target.value.trim()) { e.preventDefault(); arr.push(e.target.value.trim()); draw(); ch(); } } }),
            h('button', { type: 'button', class: 'ghost sm', onclick: () => pickFiles(true, (a) => { arr.push(...a); draw(); ch(); }) }, '⬆ Upload')));
      };
      draw();
      return wrap;
    },
    action(o, f, ch) {
      const box = h('div', { class: 'action' });
      const a = getp(o, f.k);
      const draw = () => {
        const opts = TD.ACTIONS.filter(([v]) => !(f.noSheet && v === 'sheet') && !(f.noFile && v === 'file'));
        if (a.type === 'file' && !Array.isArray(a.links)) a.links = [];
        const fields = {
          link: [{ k: 'url', t: 'text', l: 'Link', ph: 'https://…' }, { k: 'newTab', t: 'checkbox', l: 'Open in a new tab' }],
          popup: [{ k: 'url', t: 'text', l: 'Page link', ph: 'https://…', hint: state.exp.proxy ? 'Paste the normal link. bethanynaz.org pages go through the pop-up proxy automatically; other sites load as they are, and some may refuse to show in a pop-up.' : 'No pop-up proxy is set in the Export tab, so this link opens in a new tab.' },
            { k: 'direct', t: 'checkbox', l: 'Skip the pop-up proxy for this link', when: () => !!state.exp.proxy },
            { k: 'title', t: 'text', l: 'Pop-up title', ph: 'Same as the label', hint: 'Leave blank to use the label of the button or card.' }, { k: 'icon', t: 'emoji', l: 'Pop-up icon' }],
          sheet: [{ k: 'sheet', t: 'select', l: 'Menu or list', opts: [['', '— choose —']].concat(state.sheets.map((s) => [s.id, TD.iconLabel(s.icon) + s.title]),
            // RSS feed blocks set to open in a pop-up can be opened from any button too.
            state.blocks.filter((b) => b.type === 'feed' && (b.show && b.show !== 'page')).map((b) => ['feed-' + b.id, '📰 ' + ((b.show !== 'popup' && b.sheetTitle) || b.openLabel || 'RSS feed') + ' (RSS feed)']),
            // So can connect cards set to show in a pop-up.
            state.blocks.filter((b) => b.type === 'form' && b.show === 'popup').map((b) => ['form-' + b.id, '✍️ ' + String(b.title || 'Connect card').replace(/==|\*\*|__/g, '') + ' (connect card)']),
            // And invite messages shown behind a card or only in a pop-up.
            state.blocks.filter((b) => b.type === 'copy' && (b.show === 'card' || b.show === 'popup')).map((b) => ['invite-' + b.id, '💌 ' + String(b.sheetTitle || b.title || 'Invite a friend').replace(/==|\*\*|__/g, '') + ' (invite messages)'])) }],
          copy: [{ k: 'text', t: 'textarea', l: 'Text to copy' }, { k: 'toast', t: 'text', l: 'Message after copying' }],
          phone: [{ k: 'phone', t: 'text', l: 'Phone number' }],
          sms: [{ k: 'phone', t: 'text', l: 'Phone number' }, { k: 'body', t: 'text', l: 'Starting message (optional)' }],
          email: [{ k: 'email', t: 'text', l: 'Email address' }, { k: 'subject', t: 'text', l: 'Subject (optional)' }],
          scroll: [{ k: 'target', t: 'select', l: 'Scroll to', opts: [['', '— choose —']].concat(state.blocks.filter((b) => b.anchor).map((b) => [b.anchor, TD.BLOCKS[b.type].name + ': ' + (TD.BLOCKS[b.type].summary(b) || '').slice(0, 30)])), hint: CLOUD && !CLOUD.advanced ? 'Turn on Advanced editing in this page’s Settings (in the portal), then give a block an Anchor name in its Style overrides to list it here.' : 'Give a block an Anchor name (in its Style overrides) to list it here.' }],
          file: [{ k: 'file', t: 'file', l: 'Photo or PDF' },
            { k: 'title', t: 'text', l: 'Viewer title', ph: 'Same as the label', hint: 'Shown at the top of the viewer. Leave blank to use the label of the button or card.' },
            { k: 'links', t: 'list', l: 'Buttons along the bottom (optional)', itemName: 'Button', itemLabel: (i) => i.label || 'Button', item: TD.FILE_LINK_FIELDS, newItem: TD.newFileLink,
              hint: 'Each one shows as a pill button pinned to the bottom of the viewer.' }],
          share: [{ k: 'title', t: 'text', l: 'Share title (optional)' }, { k: 'url', t: 'text', l: 'Link to share (blank = this page)' }],
        }[a.type] || [];
        const shown = fields.filter((ff) => !ff.when || ff.when(a));
        fill(box,
          h('select', { onchange: (e) => { a.type = e.target.value; draw(); ch(); } }, opts.map(([v, l]) => h('option', { value: v, selected: a.type === v }, l))),
          shown.map((ff) => field(a, ff, (s) => (s && ff.t !== 'checkbox' ? (draw(), ch()) : ch()))),
          a.type === 'sheet' && !state.sheets.length ? h('div', { class: 'hint' }, 'You have no pop-up menus yet. Make one in the Pop-ups tab.') : null);
      };
      draw();
      return box;
    },
    list(o, f, ch) {
      const box = h('div', { class: 'list' });
      const openItems = new Set();
      const draw = () => {
        const arr = getp(o, f.k);
        fill(box,
          arr.map((it, i) => {
            const isOpen = openItems.has(it);
            const body = isOpen ? h('div', { class: 'li-body' }, form(it, f.item, () => { lab.textContent = f.itemLabel(it); ch(); }, () => { draw(); ch(); })) : null;
            const lab = h('span', { class: 'li-label' }, f.itemLabel(it));
            return h('div', { class: 'li' + (isOpen ? ' open' : '') },
              h('div', { class: 'li-head', onclick: () => { isOpen ? openItems.delete(it) : openItems.add(it); draw(); } },
                h('span', { class: 'caret' }, '▸'), lab,
                h('span', { class: 'tools', onclick: (e) => e.stopPropagation() },
                  h('button', { type: 'button', title: 'Move up', disabled: i === 0, onclick: () => { arr.splice(i - 1, 0, arr.splice(i, 1)[0]); draw(); ch(); } }, '↑'),
                  h('button', { type: 'button', title: 'Move down', disabled: i === arr.length - 1, onclick: () => { arr.splice(i + 1, 0, arr.splice(i, 1)[0]); draw(); ch(); } }, '↓'),
                  h('button', { type: 'button', title: 'Duplicate', onclick: () => { const c = TD.clone(it); arr.splice(i + 1, 0, c); openItems.add(c); draw(); ch(); } }, '⧉'),
                  h('button', { type: 'button', title: 'Delete', class: 'danger', onclick: () => { arr.splice(i, 1); draw(); ch(); } }, '✕'))),
              body);
          }),
          h('button', { type: 'button', class: 'add-item', onclick: () => { const n = f.newItem(); arr.push(n); openItems.add(n); draw(); ch(); } }, '+ Add ' + f.itemName.toLowerCase()));
      };
      draw();
      return box;
    },
  };

  // ── Rich text: what-you-see editor for text that supports color/bold/italic/links ──
  // The page stores simple markup ([[#e33|words]], [[accent|words]], **bold**, *italic*,
  // [text](url)); the editor shows it formatted and converts back on every change.
  const SWATCHES = ['#ef4444', '#f97316', '#facc15', '#22c55e', '#3b82f6', '#a855f7', '#ec4899', '#ffffff', '#111111'];
  const shownColor = (c) => (c === 'accent' ? state.theme.accent : c === 'muted' ? state.theme.muted : c);

  function markupToHtml(src) {
    const wrap = document.createElement('div');
    wrap.innerHTML = TD.md(src || '');
    wrap.querySelectorAll('span').forEach((sp) => {
      const m = /color:\s*([^;]+)/.exec(sp.getAttribute('style') || '');
      let c = sp.classList.contains('td-accent') ? 'accent' : m ? m[1].trim() : '';
      if (c === 'var(--td-accent)') c = 'accent';
      if (c === 'var(--td-muted)') c = 'muted';
      if (!c) return;
      sp.removeAttribute('class'); sp.dataset.c = c; sp.style.color = shownColor(c);
    });
    wrap.querySelectorAll('a').forEach((a) => {
      a.removeAttribute('target'); a.removeAttribute('rel');
      // Email links are written encoded in the page (see mailAttrs in render.js); edit the real address.
      if (a.dataset.tdMail) { try { a.setAttribute('href', decodeURIComponent(a.dataset.tdMail)); } catch (e) { /* keep # */ } a.removeAttribute('data-td-mail'); a.removeAttribute('data-td-act'); }
    });
    return wrap.innerHTML;
  }

  function htmlToMarkup(root) {
    let out = '';
    const colors = [];
    const walk = (node) => {
      node.childNodes.forEach((n, i) => {
        if (n.nodeType === 3) { out += n.nodeValue.replace(/ /g, ' '); return; }
        if (n.nodeType !== 1) return;
        const tag = n.tagName;
        if (tag === 'BR') { out += '\n'; return; }
        if ((tag === 'DIV' || tag === 'P') && (out && !out.endsWith('\n'))) out += '\n';
        if (tag === 'B' || tag === 'STRONG') { out += '**'; walk(n); out += '**'; return; }
        if (tag === 'I' || tag === 'EM') { out += '*'; walk(n); out += '*'; return; }
        if (tag === 'A') { out += '['; walk(n); out += '](' + (n.getAttribute('href') || '') + ')'; return; }
        if (tag === 'SPAN' && n.dataset.c) {
          // Colors never nest in markup: close the outer color around an inner one.
          if (colors.length) out += ']]';
          colors.push(n.dataset.c);
          out += '[[' + n.dataset.c + '|';
          walk(n);
          out += ']]';
          colors.pop();
          if (colors.length) out += '[[' + colors[colors.length - 1] + '|';
          return;
        }
        walk(n);
      });
    };
    walk(root);
    return out
      .replace(/\[\[[^|\]]*\|\]\]/g, '') // empty color runs
      .replace(/\*\*\*\*/g, '')
      .replace(/\n+$/, '');
  }

  // One listener remembers the highlight for whichever rich editor it is in.
  document.addEventListener('selectionchange', () => {
    const n = getSelection().anchorNode;
    const ed = n && (n.nodeType === 1 ? n : n.parentNode).closest && (n.nodeType === 1 ? n : n.parentNode).closest('.rich-ed');
    if (ed && ed._remember) ed._remember();
  });

  function richEditor(o, f, ch) {
    const multi = f.t === 'textarea';
    const ed = h('div', { class: 'rich-ed' + (multi ? ' multi' : ''), contenteditable: 'true', spellcheck: 'true', role: 'textbox', 'aria-label': f.l });
    ed.innerHTML = markupToHtml(getp(o, f.k));
    let saved = null;
    const inside = (node) => node && (node === ed || ed.contains(node));
    const remember = () => {
      const sel = getSelection();
      if (sel.rangeCount && inside(sel.anchorNode)) saved = sel.getRangeAt(0).cloneRange();
    };
    ed._remember = remember;
    const sync = () => { setp(o, f.k, htmlToMarkup(ed)); ch(); };
    ed.addEventListener('input', sync);
    ed.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); if (multi) { document.execCommand('insertLineBreak'); } }
    });
    ed.addEventListener('paste', (e) => {
      e.preventDefault();
      let t = (e.clipboardData || window.clipboardData).getData('text/plain');
      if (!multi) t = t.replace(/\s*\n\s*/g, ' ');
      document.execCommand('insertText', false, t);
    });

    // Put the remembered selection back (buttons and the color picker steal focus).
    const restore = () => {
      if (!saved) return null;
      ed.focus();
      const sel = getSelection(); sel.removeAllRanges(); sel.addRange(saved);
      return saved;
    };
    const selectNode = (node) => {
      const r = document.createRange(); r.selectNodeContents(node);
      if (document.activeElement === ed) { const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r); }
      saved = r.cloneRange();
    };
    const needSel = () => { toast('Highlight some words first'); };

    // Move `el` up to the top of the editor, splitting every wrapper it sits in.
    // keep=true re-applies bold/italic/link wrappers inside it; colors never nest.
    const liftOut = (el, keep) => {
      while (el.parentNode && el.parentNode !== ed) {
        const p = el.parentNode;
        const before = p.cloneNode(false), after = p.cloneNode(false);
        while (p.firstChild !== el) before.appendChild(p.firstChild);
        while (el.nextSibling) after.appendChild(el.nextSibling);
        const par = p.parentNode;
        par.insertBefore(before, p); par.insertBefore(el, p); par.insertBefore(after, p); p.remove();
        [before, after].forEach((x) => { if (!x.textContent) x.remove(); });
        if (keep && el.nodeType === 1 && !(p.tagName === 'SPAN' && p.dataset.c)) {
          const inner = p.cloneNode(false);
          while (el.firstChild) inner.appendChild(el.firstChild);
          el.appendChild(inner);
        }
      }
    };
    const unwrap = (root, sel) => root.querySelectorAll(sel).forEach((x) => x.replaceWith(...x.childNodes));

    const paint = (c) => {
      // Use the remembered range without moving focus (the hex picker may be typing).
      const r = document.activeElement === ed || !saved ? restore() : saved;
      if (!r || r.collapsed) return needSel();
      const frag = r.extractContents();
      unwrap(frag, 'span[data-c]');
      const sp = document.createElement('span');
      sp.dataset.c = c; sp.style.color = shownColor(c);
      sp.append(frag);
      r.insertNode(sp);
      liftOut(sp, true);
      ed.querySelectorAll('span[data-c]').forEach((x) => { if (!x.textContent) x.remove(); });
      ed.normalize();
      selectNode(sp); // keep the words highlighted so another color replaces this one
      sync();
    };
    const cmd = (name) => { const r = restore(); if (!r || r.collapsed) return needSel(); document.execCommand('styleWithCSS', false, false); document.execCommand(name); remember(); sync(); };
    const link = () => {
      const r = restore(); if (!r || r.collapsed) return needSel();
      const url = prompt('Link address', 'https://');
      if (!url) return;
      restore();
      const a = document.createElement('a'); a.href = url.trim();
      a.append(r.extractContents()); r.insertNode(a); selectNode(a); sync();
    };
    const clear = () => {
      const r = restore();
      if (!r || r.collapsed) { ed.textContent = ed.textContent; sync(); return; }
      const t = document.createTextNode(r.toString());
      r.deleteContents(); r.insertNode(t); liftOut(t, false);
      unwrap(ed, 'b:empty,i:empty,strong:empty,em:empty,a:empty');
      ed.querySelectorAll('span[data-c]').forEach((x) => { if (!x.textContent) x.remove(); });
      selectNode(t); sync();
    };

    const keep = (e) => e.preventDefault(); // don't steal the highlight
    const btn = (label, title, fn, cls) => h('button', { type: 'button', class: 'rb ' + (cls || ''), title, onmousedown: keep, onclick: fn }, label);
    let lastPick = '#ff6600';
    const pick = h('button', { type: 'button', class: 'rb rb-pick opens-picker', title: 'Any color (hex)', onmousedown: keep, onclick: () => {
      const r = restore(); if (!r || r.collapsed) return needSel();
      openPicker(pick, lastPick, (hex) => { lastPick = hex; paint(hex); });
    } }, '🎨');
    // The color swatches live in a small pop-out so the toolbar stays on one line.
    const pop = h('div', { class: 'rb-pop' },
      btn('Accent', 'Theme accent color', () => { paint('accent'); pop.classList.remove('open'); }, 'rb-accent'),
      SWATCHES.map((c) => { const b = btn('', c, () => { paint(c); pop.classList.remove('open'); }, 'rb-sw'); b.style.background = c; return b; }),
      pick);
    const colors = h('span', { class: 'rb-colors' },
      btn(h('span', { class: 'rb-a' }, 'A'), 'Color the highlighted words', () => pop.classList.toggle('open')), pop);
    const bar = h('div', { class: 'richbar' },
      colors,
      btn(h('b', null, 'B'), 'Bold', () => cmd('bold')),
      btn(h('i', null, 'I'), 'Italic', () => cmd('italic')),
      btn('🔗', 'Link', link),
      btn('Clear', 'Remove formatting from the highlighted words (or everything)', clear));
    ed.style.setProperty('--td-accent', state.theme.accent);
    return h('div', { class: 'rich' }, bar, ed);
  }

  function field(o, f, ch) {
    const c = f.rich ? richEditor(o, f, ch) : CTRL[f.t](o, f, ch);
    // Descriptions sit behind an ⓘ next to the label instead of a line of small print.
    if (f.t === 'checkbox') return h('div', { class: 'field row' }, c, f.hint ? info(f.hint) : null);
    const label = h('div', { class: 'fl row' }, h('label', null, f.l), f.hint ? info(f.hint) : null);
    // Short controls sit on the same line as their label.
    return h('div', { class: 'field' + (INLINE.has(f.t) && !f.rich ? ' inline' : '') }, label, c);
  }
  const INLINE = new Set(['select', 'range', 'color', 'number', 'time', 'date', 'datetime']);
  // Which collapsible groups the user opened or closed, so a redraw keeps them that way.
  const groupState = new WeakMap();

  // Build a form for `obj`. Fields with `when` re-draw the form when a
  // structural control (select/checkbox) changes, so conditional fields appear.
  function form(obj, fields, onLight, onStructural) {
    const wrap = h('div', { class: 'form' });
    const draw = () => {
      wrap.replaceChildren(...fields.map((f) => {
        if (f.group) {
          if (!groupState.has(obj)) groupState.set(obj, {});
          const gs = groupState.get(obj);
          const isOpen = f.group in gs ? gs[f.group] : typeof f.open === 'function' ? !!f.open(obj) : !!f.open;
          const d = h('details', { class: 'group', open: isOpen, ontoggle: () => { gs[f.group] = d.open; } }, h('summary', null, f.group));
          const inner = form(obj, f.fields, onLight, onStructural);
          d.append(inner);
          return d;
        }
        if (f.when && !f.when(obj)) return null;
        return field(obj, f, (structural) => {
          if (structural) { draw(); onStructural ? onStructural() : onLight(); } else onLight();
        });
      }).filter(Boolean));
    };
    draw();
    return wrap;
  }

  // ── Panel: tabs ──────────────────────────────────────────────────────
  function drawPanel() {
    document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
    const p = $('#panelBody');
    const y = p.scrollTop;
    p.replaceChildren(({ blocks: blocksTab, theme: themeTab, sheets: sheetsTab, export: exportTab })[tab]());
    p.scrollTop = y;
  }

  function updateSummaries() {
    document.querySelectorAll('[data-block]').forEach((el) => {
      const b = state.blocks.find((x) => x.id === el.dataset.block);
      if (!b) return;
      const s = el.querySelector('.bsum');
      if (s) s.textContent = summaryOf(b);
    });
  }
  const summaryOf = (b) => String(TD.BLOCKS[b.type].summary(b) || '').replace(/\[\[[^|\]]*\||\]\]|[*=]{2}|\[|\]\([^)]*\)/g, '').slice(0, 60);

  function blocksTab() {
    const list = h('div', { class: 'blocks' });
    let dragFrom = null;
    const ids = tabIds();
    state.blocks.forEach((b, i) => {
      const def = TD.BLOCKS[b.type];
      const isOpen = open.has(b.id);
      const shownHere = !b.hideIn.includes(timeTab);
      if (onlyThisTab && !shownHere) return;
      const shownIn = ids.filter((id) => !b.hideIn.includes(id));
      let chip = null;
      if (!shownIn.length) chip = h('span', { class: 'chip-t off' }, 'Hidden in every tab');
      else if (shownIn.length < ids.length) chip = shownIn.length <= ids.length / 2 || ids.length === 2
        ? h('span', { class: 'chip-t' }, 'Only: ' + shownIn.map(tabName).join(', '))
        : h('span', { class: 'chip-t' }, 'Not in: ' + ids.filter((id) => b.hideIn.includes(id)).map(tabName).join(', '));
      const toggleHere = () => {
        b.hideIn = shownHere ? b.hideIn.concat(timeTab) : b.hideIn.filter((x) => x !== timeTab);
        changed(true);
      };
      const move = (d) => { const j = i + d; if (j < 0 || j >= state.blocks.length) return; state.blocks.splice(j, 0, state.blocks.splice(i, 1)[0]); changed(true); };
      const card = h('div', {
        class: 'block' + (isOpen ? ' open' : '') + (shownHere ? '' : ' is-hidden'), 'data-block': b.id,
        ondragover: (e) => { if (dragFrom != null) { e.preventDefault(); card.classList.add('drop'); } },
        ondragleave: () => card.classList.remove('drop'),
        ondrop: (e) => { e.preventDefault(); card.classList.remove('drop'); if (dragFrom == null || dragFrom === i) return; state.blocks.splice(i, 0, state.blocks.splice(dragFrom, 1)[0]); dragFrom = null; changed(true); },
      },
      h('div', { class: 'bhead', onclick: () => { isOpen ? open.delete(b.id) : (open.add(b.id), flash(b.id)); drawPanel(); } },
        h('span', { class: 'grip', title: 'Drag to reorder', draggable: true, onclick: (e) => e.stopPropagation(), ondragstart: (e) => { dragFrom = i; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', b.id); } }, '⠿'),
        h('span', { class: 'bicon' }, def.icon),
        h('span', { class: 'btitle' }, h('b', null, def.name), h('span', { class: 'bsum' }, summaryOf(b)), chip),
        h('span', { class: 'tools', onclick: (e) => e.stopPropagation() },
          h('button', { class: 'eye' + (shownHere ? '' : ' off'), title: (shownHere ? 'Hide this block during ' : 'Show this block during ') + tabName(timeTab), onclick: toggleHere }, shownHere ? '👁' : '🚫'),
          h('button', { title: 'Move up', disabled: i === 0, onclick: () => move(-1) }, '↑'),
          h('button', { title: 'Move down', disabled: i === state.blocks.length - 1, onclick: () => move(1) }, '↓'),
          h('button', { title: 'Duplicate', onclick: () => { const c = TD.clone(b); c.id = TD.uid('b'); c.anchor = ''; state.blocks.splice(i + 1, 0, c); open.add(c.id); changed(true); } }, '⧉'),
          h('button', { title: 'Delete', class: 'danger', onclick: () => { state.blocks.splice(i, 1); changed(true); snapshot(true); toast(def.name + ' deleted. Use Undo ↶ to bring it back.'); } }, '✕'))),
      isOpen ? h('div', { class: 'bbody' }, form(b, def.fields.concat(CLOUD && !CLOUD.advanced ? [] : TD.COMMON_FIELDS), () => changed(), () => changed())) : null);
      list.append(card);
    });
    return h('div', null,
      timeTabsBar(),
      h('div', { class: 'tabhead' },
        h('button', { class: 'primary', onclick: () => addBlockDialog() }, '+ Add block'),
        state.times.length ? h('label', { class: 'check small' }, h('input', { type: 'checkbox', checked: onlyThisTab, onchange: (e) => { onlyThisTab = e.target.checked; drawPanel(); } }), h('span', null, 'Only list blocks in this tab')) : null,
        h('button', { class: 'ghost', onclick: () => { open = open.size ? new Set() : new Set(state.blocks.map((b) => b.id)); drawPanel(); } }, open.size ? 'Collapse all' : 'Expand all')),
      state.blocks.length ? list : h('div', { class: 'empty' }, 'No blocks yet. Tap “Add block” to start.'),
      state.blocks.length ? h('button', { class: 'add-bottom', onclick: () => addBlockDialog() }, '+ Add block') : null);
  }

  // Tabs across the top of the Blocks list: Normal + one per special time.
  function timeTabsBar() {
    const t = state.times.find((x) => x.id === timeTab);
    const bar = h('div', { class: 'ttabs' },
      h('button', { class: 'ttab' + (timeTab === 'normal' ? ' on' : ''), onclick: () => { timeTab = 'normal'; drawPanel(); refresh(); } },
        h('b', null, '🏠 Normal'), h('small', null, 'Any other time')),
      state.times.map((x) => h('button', { class: 'ttab' + (timeTab === x.id ? ' on' : ''), onclick: () => { timeTab = x.id; drawPanel(); refresh(); } },
        h('b', null, TD.iconLabel(x.icon) + (x.name || 'Special time')), h('small', null, TD.describeTime(x)))),
      h('button', { class: 'ttab add', title: 'Make a different version of the page for certain days or times (like Chapel on Tue/Thu mornings)', onclick: () => {
        const n = TD.newTime();
        n.name = 'Special time ' + (state.times.length + 1);
        state.times.push(n);
        // New tab starts as a copy of what Normal shows.
        state.blocks.forEach((b) => { if (b.hideIn.includes('normal')) b.hideIn.push(n.id); });
        timeTab = n.id; changed(true); refresh();
      } }, h('b', null, '+ Time'), h('small', null, 'Add a version')));
    const info = timeTab === 'normal'
      ? (state.times.length ? h('p', { class: 'tinfo' }, 'Shown when none of your special times are on. 👁 shows or hides a block here.') : null)
      : h('div', { class: 'tinfo special' },
        h('p', null, 'This is what people see during ', h('b', null, t.name || 'this time'), ' (' + TD.describeTime(t) + '). Blocks marked 🚫 are hidden during this time. New blocks you add here only show during this time.'),
        h('details', { class: 'group', open: !t.days.length && !t.start && !t.from },
          h('summary', null, 'When is “' + (t.name || 'this time') + '”?'),
          form(t, TD.TIME_FIELDS, () => { changed(); const lab = bar.querySelector('.ttab.on'); if (lab) { lab.querySelector('b').textContent = TD.iconLabel(t.icon) + (t.name || 'Special time'); lab.querySelector('small').textContent = TD.describeTime(t); } }, () => changed(true)),
          h('div', { class: 'row', style: { padding: '0 0 12px' } },
            h('button', { class: 'ghost sm danger-t', onclick: () => {
              state.times = state.times.filter((x) => x !== t);
              state.blocks.forEach((b) => { b.hideIn = b.hideIn.filter((x) => x !== t.id); });
              timeTab = 'normal'; changed(true); refresh(); snapshot(true);
              toast('Time tab deleted. Use Undo ↶ to bring it back.');
            } }, 'Delete this time tab'))));
    return h('div', { class: 'ttwrap' }, bar, info);
  }

  function addBlockDialog() {
    const dlg = $('#addDlg');
    $('#addGrid').replaceChildren(...Object.keys(TD.BLOCKS).map((type) => {
      const d = TD.BLOCKS[type];
      return h('button', { class: 'addopt', onclick: () => {
        const b = TD.newBlock(type);
        // Added while editing a special time → only shows during that time.
        if (timeTab !== 'normal') b.hideIn = tabIds().filter((id) => id !== timeTab);
        state.blocks.push(b); open = new Set([b.id]); dlg.close(); tab = 'blocks'; changed(true);
        setTimeout(() => { const el = document.querySelector('[data-block="' + b.id + '"]'); if (el) el.scrollIntoView({ behavior: 'smooth' }); flash(b.id); }, 300);
      } }, h('span', { class: 'ai' }, d.icon), h('b', null, d.name), h('small', null, d.desc));
    }));
    dlg.showModal();
  }

  function themeTab() {
    const t = state.theme;
    return h('div', { class: 'form', style: { paddingTop: 0 } },
      h('div', { class: 'field' }, h('label', { class: 'fl' }, 'Page title (browser tab)'),
        h('input', { type: 'text', value: state.title, oninput: (e) => { state.title = e.target.value; changed(); } })),
      h('div', { class: 'field' }, h('label', { class: 'fl' }, 'Color presets'),
        h('div', { class: 'palettes' }, Object.keys(TD.PALETTES).map((name) => {
          const pal = TD.PALETTES[name];
          return h('button', { class: 'pal', title: name, onclick: () => { Object.assign(t, pal); changed(true); } },
            h('span', { class: 'pal-sw', style: { background: pal.bg } }, h('i', { style: { background: pal.card } }), h('i', { style: { background: pal.accent } })), name);
        }))),
      form(t, TD.THEME_FIELDS, () => changed(), () => changed()));
  }

  function sheetsTab() {
    return h('div', null,
      h('p', { class: 'intro' }, 'Pop-up menus slide up from the bottom (like “Next Steps”). Point any button at one with the action “Open one of my pop-up menus”.'),
      CTRL.list(state, {
        k: 'sheets', itemName: 'Pop-up menu', itemLabel: (s) => TD.iconLabel(s.icon) + (s.title || 'Menu') + '  (' + s.items.length + ' items)',
        item: TD.SHEET_FIELDS, newItem: () => TD.newSheet(),
      }, () => changed()));
  }

  // ── Export ───────────────────────────────────────────────────────────
  function exportHtml() {
    return TD.render(state, { embed: state.exp.embed ? state : null });
  }
  function drawExportCode() {
    const out = $('#exportCode');
    if (!out) return;
    const html = exportHtml();
    out.value = html;
    const size = new Blob([html]).size;
    const imgBytes = JSON.stringify(state).match(/data:image[^"]+/g) || [];
    const imgs = imgBytes.reduce((a, u) => a + dataSize(u), 0) * (state.exp.embed ? 2 : 1);
    fill($('#exportSize'),
      h('b', null, kb(size)),
      imgs ? ' · uploaded images are about ' + kb(imgs) + ' of that' : '',
      size > 400 * 1024 ? h('div', { class: 'warn' }, 'This is a large block. Squarespace can get slow or refuse to save very large code blocks; use image links instead of uploads, or turn off “Keep editable copy”.') : null);
  }
  // ── Pop-up worker: which sites go through it, and the copy-and-paste worker code ──
  const ownWorker = () => { const p = String(state.exp.proxy || '').trim(); return !!p && p.replace(/\/+$/, '') !== TD.BFC_PROXY; };
  const hostOf = (u) => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.hostname.replace(/^www\./, '').toLowerCase() : ''; } catch (e) { return ''; } };
  // Every site that a pop-up link on this page points at.
  function popupHosts() {
    const out = new Set();
    (function walk(o) {
      if (!o || typeof o !== 'object') return;
      if (Array.isArray(o)) { o.forEach(walk); return; }
      if (o.type === 'popup' && o.url && hostOf(o.url)) out.add(hostOf(o.url));
      for (const k in o) if (o[k] && typeof o[k] === 'object') walk(o[k]);
    })([state.blocks, state.sheets]);
    out.delete(hostOf(state.exp.proxy));
    out.delete(hostOf(TD.BFC_PROXY)); // links already on the BFC worker don't need another one
    return out;
  }
  function proxySites() {
    const e = state.exp;
    const hosts = [...new Set([...popupHosts(), ...e.proxyHosts])].sort();
    const toggle = (host, on) => { e.proxyHosts = on ? [...new Set(e.proxyHosts.concat(host))] : e.proxyHosts.filter((x) => x !== host); changed(true); };
    const add = h('input', { type: 'text', placeholder: 'Add a site, e.g. mychurch.org', onkeydown: (ev) => {
      if (ev.key !== 'Enter') return;
      const host = hostOf(/^https?:/i.test(ev.target.value) ? ev.target.value.trim() : 'https://' + ev.target.value.trim());
      if (host) toggle(host, true);
    } });
    return h('div', { class: 'field' },
      h('div', { class: 'fl row' }, 'Sites that go through your worker',
        info('Tick a site if its pages show up blank in a pop-up. Only ticked sites go through your worker; the rest load directly. After ticking a new site, copy the worker code again and paste it into Cloudflare.')),
      hosts.length ? hosts.map((host) => h('label', { class: 'check small' },
        h('input', { type: 'checkbox', checked: e.proxyHosts.includes(host), onchange: (ev) => toggle(host, ev.target.checked) }), h('span', null, host)))
        : h('div', { class: 'hint' }, 'No pop-up links on this page yet.'),
      add,
      h('div', { id: 'workerStatus', class: 'hint' }));
  }
  // Ask the worker which sites it allows, so the editor can say when it needs the new code.
  let workerCheck = { url: '', hosts: null, err: false };
  async function checkWorker() {
    const el = $('#workerStatus');
    if (!el || !ownWorker()) return;
    const base = state.exp.proxy.trim().replace(/\/+$/, '');
    if (workerCheck.url !== base) {
      workerCheck = { url: base, hosts: null, err: false };
      try {
        const r = await fetch(base + '/_tapdot/hosts', { cache: 'no-store' });
        workerCheck.hosts = r.ok ? ((await r.json()).hosts || []) : null;
        workerCheck.err = !r.ok;
      } catch (x) { workerCheck.err = true; }
    }
    const el2 = $('#workerStatus');
    if (!el2) return;
    if (workerCheck.err || !workerCheck.hosts) { el2.textContent = 'Couldn’t check this worker. If it isn’t set up yet, follow “Set up your own worker” below.'; el2.className = 'hint warn'; return; }
    const missing = state.exp.proxyHosts.filter((x) => !workerCheck.hosts.includes(x));
    el2.textContent = missing.length ? 'Your worker doesn’t include ' + missing.join(', ') + ' yet. Copy the worker code again and paste it into Cloudflare.' : '✓ Your worker is up to date.';
    el2.className = missing.length ? 'hint warn' : 'hint ok';
  }
  function workerSetup() {
    const copy = async () => {
      const code = TD.popupWorkerCode(state.exp.proxyHosts);
      try { await navigator.clipboard.writeText(code); toast('Worker code copied'); }
      catch (x) { download('tapdot-popup-worker.js', code, 'text/javascript'); }
      workerCheck.url = ''; // check again next time
    };
    return h('details', { class: 'setup' },
      h('summary', null, 'Set up your own worker'),
      h('ol', null,
        h('li', null, 'Make a free account at ', h('a', { href: 'https://dash.cloudflare.com/sign-up', target: '_blank', rel: 'noopener' }, 'cloudflare.com'), ' and sign in.'),
        h('li', null, 'Go to Workers & Pages → Create → Start with Hello World. Name it (for example church-popups) and click Deploy.'),
        h('li', null, 'Click Edit code, delete everything there, paste the worker code, and click Deploy.'),
        h('li', null, 'Copy the worker’s address (it ends in .workers.dev) into Worker address above, then tick the sites that need it.'),
        h('li', null, 'Whenever you tick a new site, copy the code again and paste it over the old code.')),
      h('button', { class: 'primary', onclick: copy }, '📋 Copy worker code'));
  }

  function exportTab() {
    const e = state.exp;
    const opt = (k, label, hint) => h('div', { class: 'field row' }, h('label', { class: 'check' },
      h('input', { type: 'checkbox', checked: !!e[k], onchange: (ev) => { e[k] = ev.target.checked; changed(); drawExportCode(); } }), h('span', null, label)), hint ? info(hint) : null);
    // In the portal there's no HTML to copy: Publish (with the one-time install code) is the only way out.
    const paste = !CLOUD;
    const wrap = h('div', null,
      CLOUD ? publishSection() : null,
      paste ? h('div', { class: 'tabhead' },
        h('button', { class: 'primary', onclick: copyExport }, '📋 Copy HTML'),
        h('button', { class: 'ghost', onclick: downloadExport }, '⬇ Download .html'),
        h('button', { class: 'ghost', onclick: () => { const u = URL.createObjectURL(new Blob([exportHtml()], { type: 'text/html' })); window.open(u, '_blank'); } }, '↗ Open')) : null,
      paste ? h('div', { id: 'exportSize', class: 'size' }) : null,
      paste ? h('textarea', { id: 'exportCode', class: 'mono code', readOnly: true, rows: 6, onfocus: (ev) => ev.target.select() }) : null,
      h('h3', null, 'Pop-up proxy'),
      h('div', { class: 'field' }, h('div', { class: 'fl row' }, 'Worker address',
          info('Your Cloudflare worker, so sites that block framing still load in pop-ups. Until you add one, pop-up links open in a new tab instead.')),
        h('input', { type: 'url', value: e.proxy || '', placeholder: 'https://your-worker.workers.dev', onchange: (ev) => { e.proxy = ev.target.value.trim(); changed(true); } }),
      ),
      ownWorker() ? proxySites() : null,
      workerSetup(),
      SHOW_PUBLISH && !CLOUD ? publishSection() : null,
      h('h3', null, CLOUD ? 'Page options' : 'Export options'),
      opt('squarespace', 'Squarespace code block fixes', 'Forces the page background onto Squarespace wrappers, removes their padding and hides the site search bar, like base html does.'),
      h('div', { class: 'field inline' }, h('label', { class: 'fl' }, 'Layout'),
        h('select', { onchange: (ev) => { e.layout = ev.target.value; changed(); } },
          h('option', { value: 'app', selected: e.layout === 'app' }, 'Full-screen app'),
          h('option', { value: 'inline', selected: e.layout === 'inline' }, 'Inline (in the page flow)'))),
      paste ? opt('fullDoc', 'Full HTML document (<html>, <head>, <body>)', 'Turn off to get just the styles and markup, for pasting into a block on an existing page.') : null,
      paste ? opt('embed', 'Keep editable copy inside the HTML', 'Lets you reopen this exact export later with Open → .html. Roughly doubles the size of uploaded images.') : null,
      h('details', { class: 'group more' }, h('summary', null, 'Uploaded image quality'),
        h('div', { class: 'form' },
          h('div', { class: 'field inline' }, h('label', { class: 'fl' }, 'Longest side'),
            CTRL.range(e, { k: 'imgMax', min: 400, max: 2400, step: 100, unit: 'px' }, () => save())),
          h('div', { class: 'field inline' }, h('label', { class: 'fl' }, 'JPEG quality'),
            CTRL.range(e, { k: 'imgQ', min: 0.4, max: 0.95, step: 0.05 }, () => save())),
          h('div', { class: 'hint' }, 'Applies to photos you upload from now on.'))),
      paste ? h('details', { class: 'group more' }, h('summary', null, 'Restore from pasted HTML'),
        h('div', { class: 'form' },
          h('div', { class: 'hint' }, 'Paste HTML that was exported with “Keep editable copy” on.'),
          h('textarea', { id: 'pasteIn', rows: 3, class: 'mono', placeholder: '<!DOCTYPE html>…' }),
          h('button', { class: 'ghost', onclick: () => importText($('#pasteIn').value) }, 'Restore'))) : null);
    setTimeout(drawExportCode, 0);
    setTimeout(checkWorker, 0);
    return wrap;
  }
  // ── Publish to the site through the worker ───────────────────────────
  // The page is saved on the worker; a code block on the site always loads the latest version.
  // The publish key stays in this browser and is never saved into projects or exports.
  const PUBKEY = 'tapdot-publish-key';
  const pubWorker = () => (state.exp.proxy || TD.BFC_PROXY).replace(/\/+$/, '');
  const pubName = () => (state.exp.pubName || slug()).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'page';
  const pubUrl = () => pubWorker() + '/_tapdot/page/' + pubName();
  const getKey = () => { try { return localStorage.getItem(PUBKEY) || ''; } catch (e) { return ''; } };
  function loaderCode() {
    return '<div id="tapdot-live" data-src="' + pubUrl() + '"></div>\n<script>\n' +
      '(function () {\n' +
      '  var el = document.getElementById("tapdot-live");\n' +
      '  fetch(el.getAttribute("data-src"), { cache: "no-cache" })\n' +
      '    .then(function (r) { if (!r.ok) throw new Error(r.status); return r.text(); })\n' +
      '    .then(function (html) {\n' +
      '      el.innerHTML = html;\n' +
      '      el.querySelectorAll("script").forEach(function (old) {\n' +
      '        var s = document.createElement("script");\n' +
      '        for (var i = 0; i < old.attributes.length; i++) s.setAttribute(old.attributes[i].name, old.attributes[i].value);\n' +
      '        s.textContent = old.textContent;\n' +
      '        old.replaceWith(s);\n' +
      '      });\n' +
      '    })\n' +
      '    .catch(function () { el.textContent = "This page could not load. Please refresh."; });\n' +
      '})();\n</' + 'script>';
  }
  function publishHtml() {
    // Always the lightweight fragment form: the site page supplies <html>/<head>/<body>.
    // From the portal, Connect card answers go back to this page's account.
    const formUrl = CLOUD ? location.origin + '/api/form/' + encodeURIComponent(CLOUD.church) + '/' + encodeURIComponent(CLOUD.page) : '';
    return TD.render(Object.assign({}, state, { exp: Object.assign({}, state.exp, { fullDoc: false }) }), { formUrl });
  }
  async function publish(btn) {
    const key = getKey();
    if (!key) { toast('Enter the publish key first'); return; }
    btn.disabled = true; btn.textContent = 'Publishing…';
    try {
      const r = await fetch(pubUrl(), { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'text/html; charset=utf-8' }, body: publishHtml() });
      const msg = await r.text();
      if (!r.ok) throw new Error(msg || ('Error ' + r.status));
      state.exp.pubAt = new Date().toISOString(); save();
      toast('Published. The site page shows it on the next load.');
    } catch (e) {
      toast('Publish failed: ' + (e.message || 'could not reach the worker'));
    }
    btn.disabled = false; btn.textContent = '🚀 Publish';
    if (tab === 'export') drawPanel();
  }
  const SHOW_PUBLISH = false; // Publish to the site is set aside for now; flip to bring it back.
  function publishSection() {
    if (CLOUD && CLOUD.isTemplate) {
      return h('div', null, h('h3', null, 'Template'), h('div', { class: 'hint' }, 'You’re editing the “' + CLOUD.name + '” template. Edits save as you go, and new pages made from it start from this version. Pages made earlier don’t change.'));
    }
    if (CLOUD) return cloudPublishSection();
    const e = state.exp;
    const btn = h('button', { class: 'primary', onclick: () => publish(btn) }, '🚀 Publish');
    return h('div', null,
      h('h3', { class: 'row' }, 'Publish to your site', info('Publish saves this page on your worker. A code block on your Squarespace page always shows the latest published version, so you only paste the code block once.')),
      h('div', { class: 'field' }, h('div', { class: 'fl row' }, 'Page name', info('Each page name is a separate page on your site. Use a new name for a different tap page.')),
        h('input', { type: 'text', value: e.pubName || '', placeholder: slug(), oninput: (ev) => { e.pubName = ev.target.value.trim(); changed(); } })),
      h('div', { class: 'field' }, h('div', { class: 'fl row' }, 'Publish key', info('Saved only in this browser. It is never included in projects or exports.')),
        h('input', { type: 'password', value: getKey(), placeholder: 'The PUBLISH_KEY secret on your worker', autocomplete: 'off', oninput: (ev) => { try { localStorage.setItem(PUBKEY, ev.target.value.trim()); } catch (x) { /* ignore */ } } }),
        ),
      h('div', { class: 'tabhead' }, btn,
        h('button', { class: 'ghost', onclick: async () => {
          const code = loaderCode();
          try { await navigator.clipboard.writeText(code); toast('Code block copied. Paste it into a Squarespace code block once.'); }
          catch (x) { download('tapdot-code-block.html', code, 'text/html'); }
        } }, '📋 Copy code block')),
      e.pubAt ? h('div', { class: 'hint' }, 'Last published ' + new Date(e.pubAt).toLocaleString() + ' as “' + pubName() + '”.') : null);
  }

  // ── Portal: save and publish through the church's account ────────────
  async function cloudFetch(path, opts) {
    const r = await fetch(CLOUD.api + path, Object.assign({ credentials: 'same-origin' }, opts));
    let data = {};
    try { data = await r.json(); } catch (e) { /* not JSON */ }
    if (r.status === 401) { cloudState('Signed out. Sign in again in another tab, then keep editing.', true); throw Object.assign(new Error('Please sign in again.'), { status: 401 }); }
    if (!r.ok) throw Object.assign(new Error(data.error || ('Error ' + r.status)), { status: r.status, data });
    return data;
  }
  function cloudState(msg, bad) {
    const el = $('#saveState');
    if (!el) return;
    el.textContent = msg;
    el.classList.toggle('bad', !!bad);
  }
  // Each save is one write to Cloudflare KV, which allows 1,000 a day on the free plan, so edits are
  // saved at most every 15 seconds, plus right away on Publish, Ctrl/Cmd+S, the back arrow and leaving.
  const SAVE_EVERY = 15000;
  function cloudLater(ms) {
    clearTimeout(CLOUD.timer);
    CLOUD.timer = setTimeout(() => { CLOUD.timer = null; cloudSave(); }, ms);
  }
  function cloudQueue() {
    CLOUD.dirty = true;
    if (!CLOUD.saving) cloudState('Unsaved changes · saving soon');
    if (!CLOUD.timer) cloudLater(SAVE_EVERY);
  }
  async function cloudSaveNow() {
    clearTimeout(CLOUD.timer); CLOUD.timer = null;
    while (CLOUD.saving) await new Promise((r) => setTimeout(r, 100));
    if (CLOUD.dirty) await cloudSave();
  }
  async function cloudSave(force) {
    if (CLOUD.saving) { cloudLater(500); return; }
    cloudState('Saving…');
    CLOUD.saving = true; CLOUD.dirty = false;
    const headers = { 'Content-Type': 'application/json' };
    if (CLOUD.draftAt) headers['X-TapDot-Base'] = CLOUD.draftAt;
    if (force) headers['X-TapDot-Force'] = '1';
    try {
      const r = await cloudFetch('/draft', { method: 'PUT', headers, body: JSON.stringify(state) });
      CLOUD.draftAt = r.draftAt;
      if (!CLOUD.dirty) cloudState('Saved to ' + (CLOUD.churchName || 'the portal'));
    } catch (e) {
      CLOUD.dirty = true;
      if (e.status === 409) {
        CLOUD.saving = false;
        const who = (e.data && e.data.draftBy) || 'Someone else';
        if (confirm(who + ' saved this page after you opened it.\n\nOK: keep your version (replaces theirs).\nCancel: load their version (your changes since then are lost).')) return cloudSave(true);
        try {
          const p = await cloudFetch('', {});
          snapshot(true);
          state = p.draft ? TD.normalize(p.draft) : state; CLOUD.draftAt = p.draftAt; CLOUD.dirty = false;
          open = new Set(); firstRender = true; drawPanel(); refresh(); snapshot(true);
          cloudState('Loaded the newest version');
        } catch (x) { cloudState('Could not load the newest version: ' + x.message, true); }
        return;
      }
      if (e.status !== 401) cloudState('Not saved: ' + e.message, true);
    }
    CLOUD.saving = false;
  }
  async function cloudPublish(btn) {
    btn.disabled = true; btn.textContent = 'Publishing…';
    try {
      await cloudSaveNow();
      if (CLOUD.dirty) throw new Error('your latest edits could not be saved');
      const r = await cloudFetch('/publish', { method: 'POST', headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-TapDot-Title': encodeURIComponent(state.title || CLOUD.name).slice(0, 120) }, body: publishHtml() });
      CLOUD.publishedAt = r.publishedAt;
      addVersion('export').catch(() => { /* best effort */ });
      toast('Published. The live page shows it within a minute.');
    } catch (e) {
      toast('Publish failed: ' + e.message);
    }
    btn.disabled = false; btn.textContent = '🚀 Publish';
    if (tab === 'export') drawPanel();
  }
  const cloudLoader = () => '<div class="tapdot-page" data-page="' + CLOUD.church + '/' + CLOUD.page + '"></div>\n<scr' + 'ipt src="' + location.origin + '/embed.js"></' + 'script>';
  function cloudPublishSection() {
    const btn = h('button', { class: 'primary', onclick: () => cloudPublish(btn) }, '🚀 Publish');
    const view = location.origin + '/view/' + CLOUD.church + '/' + CLOUD.page;
    return h('div', null,
      h('h3', { class: 'row' }, 'Publish', info('Your edits save to ' + (CLOUD.churchName || 'the portal') + ' as you go, but visitors only see them after you publish. Paste the install code into your website once; after that, every publish updates the site.')),
      h('div', { class: 'tabhead' }, btn,
        h('button', { class: 'ghost', onclick: async () => {
          try { await navigator.clipboard.writeText(cloudLoader()); toast('Install code copied. Paste it into your site once.'); }
          catch (x) { download('doorstep-install-code.html', cloudLoader(), 'text/html'); }
        } }, '📋 Copy install code'),
        h('a', { class: 'ghost btnlink', href: view, target: '_blank', rel: 'noopener' }, '↗ Live page')),
      h('div', { class: 'hint' }, CLOUD.publishedAt ? 'Last published ' + new Date(CLOUD.publishedAt).toLocaleString() + '.' : 'Not published yet.'));
  }

  async function copyExport() {
    const html = exportHtml();
    try { await navigator.clipboard.writeText(html); }
    catch (e) { const t = $('#exportCode'); if (t) { t.value = html; t.select(); document.execCommand('copy'); } }
    toast('HTML copied. Paste it into a Squarespace code block.');
    addVersion('export').catch(() => { /* history is best effort */ });
  }
  function download(name, text, type) {
    const a = h('a', { href: URL.createObjectURL(new Blob([text], { type })), download: name });
    document.body.append(a); a.click(); a.remove();
  }
  const slug = () => (state.title || 'page').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'page';
  function downloadExport() { download(slug() + '.html', exportHtml(), 'text/html'); addVersion('export').catch(() => { /* best effort */ }); }

  // ── Open / save project files ────────────────────────────────────────
  function importText(txt) {
    try {
      let data;
      const m = /<script type="application\/json" id="tapdot-project">([\s\S]*?)<\/script>/.exec(txt);
      if (m) data = JSON.parse(m[1]);
      else data = JSON.parse(txt);
      if (!data || !Array.isArray(data.blocks)) throw new Error('no blocks');
      snapshot(true);
      state = TD.normalize(data); timeTab = 'normal';
      open = new Set(); tab = 'blocks'; firstRender = true;
      changed(true); snapshot(true);
      toast('Project opened');
    } catch (e) {
      toast('No DoorStep project found. HTML only works if exported with “Keep editable copy” on.');
    }
  }

  let toastT;
  function toast(m) { const t = $('#toast'); t.textContent = m; t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 2400); }

  // ── Boot ─────────────────────────────────────────────────────────────
  async function boot() {
    if (CLOUD) {
      cloudState('Opening…');
      try {
        const p = await cloudFetch('', {});
        CLOUD.draftAt = p.draftAt; CLOUD.name = p.name; CLOUD.churchName = p.church; CLOUD.publishedAt = p.publishedAt;
        // Style overrides only show with Advanced editing on (the page's Settings in the portal). Admins editing templates always see them.
        CLOUD.advanced = !!CLOUD.isTemplate || !!(p.settings && p.settings.advanced);
        // A brand-new page starts from the template picked in the portal (?template=…), or blank.
        const tpl = new URLSearchParams(location.search).get('template');
        state = p.draft ? TD.normalize(p.draft) : (TD.TEMPLATES[tpl] || TD.TEMPLATES.blank).build();
        if (!p.draft) { state.title = p.name; if (TD.TEMPLATES[tpl]) setTimeout(cloudSaveNow, 0); CLOUD.dirty = !!TD.TEMPLATES[tpl]; }
        if (tpl) history.replaceState(null, '', location.pathname + '?church=' + encodeURIComponent(CLOUD.church) + '&page=' + encodeURIComponent(CLOUD.page));
      } catch (e) {
        document.body.replaceChildren(h('div', { class: 'cloud-err' }, h('p', null, 'This page could not open: ' + e.message), h('a', { href: '/app/' }, 'Back to the portal')));
        return;
      }
      document.title = CLOUD.name + ' · DoorStep';
      // Pages can hold custom HTML, so the preview runs sandboxed, away from the portal's sign-in.
      $('#preview').setAttribute('sandbox', 'allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals');
      $('.brand').replaceChildren(h('a', { href: CLOUD.back, class: 'back', title: 'Back to the portal', onclick: async (e) => {
        if (!CLOUD.dirty && !CLOUD.saving) return;
        e.preventDefault();
        await cloudSaveNow();
        if (!CLOUD.dirty) location.href = CLOUD.back;
      } }, '←'), h('span', { class: 'dot' }), h('span', { class: 'bname' }, CLOUD.name));
      document.addEventListener('keydown', (e) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); cloudSaveNow(); } });
      // In the portal, pages go live only through Publish and the one-time install code, never pasted HTML.
      if (!CLOUD.isTemplate) {
        const pub = h('button', { class: 'primary', title: 'Make your saved edits live' }, '🚀 Publish');
        pub.onclick = () => cloudPublish(pub);
        $('#copyBtn').after(pub);
      }
      $('#copyBtn').remove();
      if ($('#helpBtn')) $('#helpBtn').hidden = false;
      const expTab = document.querySelector('.tabs [data-tab=export]');
      if (expTab) expTab.textContent = CLOUD.isTemplate ? 'Settings' : 'Publish';
      // Leaving with unsaved edits: start saving now, and ask the browser to hold the page until it's done.
      window.addEventListener('beforeunload', (e) => { if (CLOUD.dirty || CLOUD.saving) { cloudSaveNow(); e.preventDefault(); e.returnValue = ''; } });
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && CLOUD.dirty) cloudSaveNow(); });
      cloudState('Saved to ' + (CLOUD.churchName || 'the portal'));
    } else {
      state = load();
    }
    document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => { tab = b.dataset.tab; drawPanel(); }));
    $('#undo').onclick = () => travel(-1);
    $('#redo').onclick = () => travel(1);
    $('#newBtn').onclick = async () => {
      // In the portal, the admin-edited templates replace the built-in ones once there are any.
      let list = Object.keys(TD.TEMPLATES).filter((k) => k !== 'blank').map((k) => [k, TD.TEMPLATES[k]]);
      if (CLOUD) {
        try {
          const r = await (await fetch('/api/templates?full=1', { credentials: 'same-origin' })).json();
          const mine = (r.templates || []).filter((t) => !t.hidden && t.project);
          if (mine.length) list = mine.map((t) => [t.id, { name: t.name, desc: t.desc, build: () => TD.normalize(TD.clone(t.project)) }]);
        } catch (e) { /* keep the built-in ones */ }
      }
      list.unshift(['blank', TD.TEMPLATES.blank]);
      $('#tplGrid').replaceChildren(...list.map(([k, t]) => {
        const frame = h('iframe', { class: 'tplframe', tabindex: '-1', 'aria-hidden': 'true', loading: 'lazy' });
        frame.setAttribute('sandbox', 'allow-scripts');
        frame.srcdoc = k === 'blank' ? '' : TD.previewDoc(t.build());
        return h('button', { class: 'tplcard', onclick: () => {
          if (!confirm('Replace the current page with “' + t.name + '”? (Undo can bring it back.)')) return;
          snapshot(true); state = t.build(); timeTab = 'normal'; open = new Set(); firstRender = true; $('#tplDlg').close(); tab = 'blocks'; changed(true); snapshot(true);
        } }, h('div', { class: 'tplprev' + (k === 'blank' ? ' blank' : '') }, k === 'blank' ? h('span', null, '+') : frame),
          h('b', null, k === 'blank' ? 'Start from scratch' : t.name), h('small', null, k === 'blank' ? 'An empty page. Add blocks one at a time.' : t.desc || ''));
      }));
      $('#tplDlg').showModal();
    };
    $('#openBtn').onclick = () => {
      const inp = h('input', { type: 'file', accept: '.json,.html,.htm,.txt,application/json,text/html' });
      inp.onchange = () => { const f = inp.files[0]; if (f) f.text().then(importText); };
      inp.click();
    };
    $('#histBtn').onclick = showHistory;
    // Phones: the top bar keeps back, the page name, undo/redo, Publish and one ☰ menu with the rest.
    // Each entry clicks the real button, which wider screens show.
    (function topMenu() {
      const det = $('#topMenu'), list = $('#topMenuList');
      if (!det) return;
      const item = (icon, label, sub, sel) => {
        const b = $(sel);
        if (!b || b.hidden) return null;
        return h('button', { type: 'button', onclick: () => { det.open = false; b.click(); } }, h('span', { class: 'mi' }, icon), h('span', { class: 'ml' }, label, sub ? h('small', null, sub) : null));
      };
      const draw = () => {
        const theme = document.documentElement.getAttribute('data-theme');
        fill(list,
          item('🕘', 'History', 'Saved versions of this page', '#histBtn'),
          item('✦', CLOUD ? 'Start over from a template' : 'New', 'Replaces this page (Undo brings it back)', '#newBtn'),
          item('📂', 'Open', 'A .json project or an exported .html', '#openBtn'),
          item('⬇', 'Save project', 'Download the project file', '#saveBtn'),
          item('?', 'Help center', 'Step-by-step guides', '#helpBtn'),
          item(theme === 'dark' ? '☾' : theme === 'light' ? '☀' : '◐', 'Theme: ' + (theme === 'dark' ? 'Dark' : theme === 'light' ? 'Light' : 'Auto'), 'Tap to switch', '#themeBtn'));
      };
      det.addEventListener('toggle', () => { if (det.open) draw(); });
      document.addEventListener('click', (e) => { if (det.open && !det.contains(e.target)) det.open = false; });
    })();
    $('#saveBtn').onclick = () => { download(slug() + '.tapdot.json', JSON.stringify(state, null, 1), 'application/json'); toast('Project file saved'); };
    if ($('#copyBtn')) $('#copyBtn').onclick = copyExport;
    $('#pickBtn').onclick = () => { setPick(!picking); if (picking) document.body.classList.add('show-preview'); };
    $('#viewToggle').onclick = () => document.body.classList.toggle('show-preview');
    document.querySelectorAll('[data-dev]').forEach((b) => b.addEventListener('click', () => {
      document.querySelectorAll('[data-dev]').forEach((x) => x.classList.toggle('on', x === b));
      $('#device').dataset.dev = b.dataset.dev;
    }));
    $('#schedSel').onchange = (e) => { previewLive = e.target.value === 'live'; refresh(); };
    document.querySelectorAll('dialog').forEach((d) => d.addEventListener('click', (e) => { if (e.target === d) d.close(); }));
    document.addEventListener('keydown', (e) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'z' && !/INPUT|TEXTAREA/.test(document.activeElement.tagName)) { e.preventDefault(); travel(e.shiftKey ? 1 : -1); }
      if (mod && e.key.toLowerCase() === 'y' && !/INPUT|TEXTAREA/.test(document.activeElement.tagName)) { e.preventDefault(); travel(1); }
      // In the portal, Ctrl/Cmd+S saves to the account (set up in boot) instead of downloading the project file.
      if (mod && e.key.toLowerCase() === 's' && !CLOUD) { e.preventDefault(); $('#saveBtn').click(); }
    });
    drawPanel(); snapshot(true); refresh();
  }
  document.addEventListener('DOMContentLoaded', boot);
})();
