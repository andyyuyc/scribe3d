// Scribe3D project page: an animated overview (strokes drawn in order, then the program's parts appear in place),
// an explorer for the median sketch of each category, and before/after views of single-part edits.
// Data: models/*.json written by sketch_bench/code/project_page_export.py (int16-quantized; strokes and parts share one frame).
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { toCreasedNormals } from 'three/addons/utils/BufferGeometryUtils.js';

const PALETTE = ['#5b8def', '#e9a15b', '#5fae6e', '#e2595b', '#9c83d6', '#3e9c93',
                 '#e58e3c', '#8ea2bf', '#c46fa8', '#8d6e63', '#a3b93f', '#d9b44a'];
const ORDER = ['#440154', '#3b528b', '#21918c', '#5ec962', '#fde725'];   // drawing order: first (purple) to last (yellow)
const EDIT_BASE = '#aeb8c8', EDIT_HI = '#d94f4f';
const SEE_THROUGH = '#b4bdcb';   // parts in the 'Both' view: one neutral color so the strokes stay readable
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const CAT = { airplane: 'Airplane', cabinet: 'Cabinet', chair: 'Chair', table: 'Table' };
const $ = id => document.getElementById(id);

// ---------- data ----------
const cache = new Map();
function getJSON(path) {
  if (!cache.has(path)) {
    cache.set(path, fetch(path, { cache: 'no-cache' }).then(r => { if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`); return r.json(); }));
  }
  return cache.get(path);
}
function bytes(b64) {
  const s = atob(b64), u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return u;
}
function positions(b64) {
  const q = new Int16Array(bytes(b64).buffer), f = new Float32Array(q.length);
  for (let i = 0; i < q.length; i++) f[i] = q[i] / 32767;
  return f;
}
function partGeometry(p) {
  let g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(positions(p.v), 3));
  const ib = bytes(p.i).buffer;
  g.setIndex(new THREE.BufferAttribute(p.big ? new Uint32Array(ib) : new Uint16Array(ib), 1));
  g = toCreasedNormals(g, Math.PI / 6);
  g.computeBoundingBox();
  return g;
}
function orderColor(t) {
  const x = Math.min(0.9999, Math.max(0, t)) * (ORDER.length - 1), i = Math.floor(x);
  return new THREE.Color(ORDER[i]).lerp(new THREE.Color(ORDER[i + 1]), x - i);
}
function strokeGeometry(b64, radius) {
  const f = positions(b64), pts = [];
  for (let i = 0; i < f.length; i += 3) {
    const v = new THREE.Vector3(f[i], f[i + 1], f[i + 2]);
    if (!pts.length || v.distanceToSquared(pts[pts.length - 1]) > 1e-10) pts.push(v);
  }
  if (pts.length < 2) return null;
  const curve = new THREE.CatmullRomCurve3(pts, false, 'centripetal');
  return new THREE.TubeGeometry(curve, Math.min(600, Math.max(8, pts.length * 3)), radius, 6, false);
}
function colorsFor(names) {
  const c = {}; names.forEach((n, i) => { c[n] = PALETTE[i % PALETTE.length]; }); return c;
}

// ---------- viewer ----------
class Viewer {
  constructor(stage, { autoRotate = false, rotateSpeed = 0.9, hover = true } = {}) {
    this.stage = stage;
    this.msg = stage.querySelector('.stage-msg');
    this.tip = stage.querySelector('.tip');
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    const el = this.renderer.domElement;
    el.setAttribute('role', 'img');
    el.setAttribute('aria-label', 'Interactive 3D view: drag to rotate; click, then scroll to zoom');
    stage.prepend(el);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(28, 1, 0.01, 100);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0xc3ccdb, 1.5));
    const key = new THREE.DirectionalLight(0xffffff, 1.7); key.position.set(2.5, 4, 3); this.scene.add(key);
    const fill = new THREE.DirectionalLight(0xffffff, 0.55); fill.position.set(-3, 1.5, -2.5); this.scene.add(fill);

    this.root = new THREE.Group(); this.scene.add(this.root);
    this.parts = new Map();
    this.strokes = [];
    this.strokeGroup = new THREE.Group();
    this.mode = 'both';
    this.hot = null;
    this.onHot = null;

    this.controls = new OrbitControls(this.camera, el);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.rotateSpeed = 0.8;
    this.controls.autoRotate = autoRotate && !reduceMotion;
    this.controls.autoRotateSpeed = rotateSpeed;
    this.controls.addEventListener('start', () => { this.controls.autoRotate = false; });
    this.controls.addEventListener('change', () => this.request());
    // the wheel scrolls the page until the reader clicks into the view; then it zooms until the pointer leaves
    this.controls.enableZoom = false;
    el.addEventListener('pointerdown', () => { this.controls.enableZoom = true; });
    el.addEventListener('pointerleave', () => { this.controls.enableZoom = false; });

    this.raycaster = new THREE.Raycaster();
    this.pointer = new THREE.Vector2();
    if (hover) {
      el.addEventListener('pointermove', e => this.hover(e));
      el.addEventListener('pointerleave', () => { this.setHot(null); this.tip.hidden = true; });
    }
    new ResizeObserver(() => this.resize()).observe(stage);
    this.resize();
    this.running = false;
    new IntersectionObserver(([en]) => { this.visible = en.isIntersecting; if (this.visible) this.loop(); }).observe(stage);
  }
  resize() {
    const w = this.stage.clientWidth, h = this.stage.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.request();
  }
  request() { this.dirty = true; if (this.visible) this.loop(); }
  loop() {
    if (this.running) return;
    this.running = true;
    const tick = () => {
      if (this.onFrame) this.onFrame();
      const moved = this.controls.update();
      if (moved || this.dirty || this.controls.autoRotate) {
        this.renderer.render(this.scene, this.camera);
        this.dirty = false;
      }
      if (this.visible) requestAnimationFrame(tick); else this.running = false;
    };
    requestAnimationFrame(tick);
  }
  clear() {
    this.root.traverse(o => { if (o.geometry) o.geometry.dispose(); if (o.material) o.material.dispose(); });
    this.root.clear();
    this.parts.clear();
    this.strokes = [];
    this.strokeGroup = new THREE.Group();
    this.hot = null;
  }
  setModel(m, colors) {
    this.clear();
    this.model = m;
    const radius = Math.max(0.0035, 0.32 / m.half_cm);      // about 3 mm tubes
    const n = m.strokes.length;
    m.strokes.forEach((s, i) => {
      const g = strokeGeometry(s, radius);
      if (!g) return;
      const mesh = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: orderColor(n > 1 ? i / (n - 1) : 0), roughness: 0.55 }));
      mesh.renderOrder = 1;
      this.strokeGroup.add(mesh);
      this.strokes.push(mesh);
    });
    this.root.add(this.strokeGroup);
    for (const p of m.parts) {
      const mat = new THREE.MeshStandardMaterial({ color: colors[p.name], roughness: 0.62, metalness: 0, side: THREE.DoubleSide });
      const mesh = new THREE.Mesh(partGeometry(p), mat);
      mesh.userData.name = p.name;
      mesh.userData.color = colors[p.name];
      this.parts.set(p.name, mesh);
      this.root.add(mesh);
    }
    const box = new THREE.Box3().setFromObject(this.root);
    const grid = new THREE.GridHelper(3.2, Math.max(4, Math.round(3.2 / (10 / m.half_cm))), 0xc9d1de, 0xdde3ec);
    grid.position.y = box.min.y - 0.003;
    grid.material.transparent = true; grid.material.opacity = 0.8;
    this.root.add(grid);
    this.applyMode();
    this.frame(box);
    this.msg.textContent = '';
    this.request();
  }
  replacePart(name, geom) {
    const mesh = this.parts.get(name);
    if (!mesh || mesh.geometry === geom) return;
    mesh.geometry = geom;          // the caller owns both geometries and disposes them
    this.request();
  }
  frame(box) {
    // fit the 8 box corners inside the view (with a margin) for a camera looking from the front right, slightly above
    const center = box.getCenter(new THREE.Vector3());
    const dir = new THREE.Vector3(0.62, 0.42, 1).normalize();       // the front of the object faces +Z
    const xAxis = new THREE.Vector3(0, 1, 0).cross(dir).normalize(), yAxis = dir.clone().cross(xAxis);
    const tanV = Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)) * 0.86, tanH = tanV * this.camera.aspect;
    let dist = 0;
    for (const sx of [box.min.x, box.max.x]) for (const sy of [box.min.y, box.max.y]) for (const sz of [box.min.z, box.max.z]) {
      const d = new THREE.Vector3(sx, sy, sz).sub(center);
      const pz = d.dot(dir);
      dist = Math.max(dist, pz + Math.abs(d.dot(xAxis)) / tanH, pz + Math.abs(d.dot(yAxis)) / tanV);
    }
    this.controls.target.copy(center);
    this.camera.position.copy(center).addScaledVector(dir, dist);
    this.controls.minDistance = dist * 0.35;
    this.controls.maxDistance = dist * 3;
    this.controls.update();
  }
  setMode(mode) { this.mode = mode; this.applyMode(); this.request(); }
  applyMode() {
    this.strokeGroup.visible = this.mode !== 'parts';
    for (const mesh of this.parts.values()) this.paint(mesh);
  }
  paint(mesh) {
    mesh.visible = this.mode !== 'strokes';
    const see = this.mode === 'both', hot = mesh.userData.name === this.hot;
    mesh.material.color.set(see && !hot ? SEE_THROUGH : mesh.userData.color);
    mesh.material.transparent = see;
    mesh.material.opacity = see ? (hot ? 0.85 : 0.38) : 1;
    mesh.material.depthWrite = !see;
    mesh.material.emissive.setHex(hot && !see ? 0x3a3a3a : 0x000000);
    mesh.material.needsUpdate = true;
  }
  hover(e) {
    if (this.mode === 'strokes' || !this.parts.size) return;
    const r = this.renderer.domElement.getBoundingClientRect();
    this.pointer.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hit = this.raycaster.intersectObjects([...this.parts.values()].filter(m => m.visible), false)[0];
    const name = hit ? hit.object.userData.name : null;
    this.setHot(name);
    if (name) {
      this.tip.textContent = name;
      this.tip.style.left = `${e.clientX - r.left}px`;
      this.tip.style.top = `${e.clientY - r.top}px`;
      this.tip.hidden = false;
    } else this.tip.hidden = true;
  }
  setHot(name, fromOutside = false) {
    if (this.hot === name) return;
    const prev = this.parts.get(this.hot);
    this.hot = name;
    if (prev) this.paint(prev);
    if (name && this.parts.get(name)) this.paint(this.parts.get(name));
    if (!fromOutside && this.onHot) this.onHot(name);
    this.request();
  }
  fail(err) { this.msg.textContent = 'The 3D view could not load. ' + (err && err.message ? err.message : ''); }
}

function webglOK() {
  try { const c = document.createElement('canvas'); return !!(c.getContext('webgl2') || c.getContext('webgl')); }
  catch { return false; }
}

// ---------- page helpers ----------
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function radioGroup(container, items, onPick) {
  container.innerHTML = '';
  const buttons = items.map((it, i) => {
    const b = document.createElement('button');
    b.type = 'button'; b.setAttribute('role', 'radio'); b.textContent = it.label;
    b.setAttribute('aria-checked', i === 0 ? 'true' : 'false');
    b.tabIndex = i === 0 ? 0 : -1;
    b.addEventListener('click', () => select(i));
    container.appendChild(b);
    return b;
  });
  function select(i, focus = false) {
    buttons.forEach((b, j) => { b.setAttribute('aria-checked', j === i ? 'true' : 'false'); b.tabIndex = j === i ? 0 : -1; });
    if (focus) buttons[i].focus();
    onPick(items[i], i);
  }
  container.addEventListener('keydown', e => {
    const cur = buttons.findIndex(b => b.getAttribute('aria-checked') === 'true');
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { e.preventDefault(); select((cur + 1) % buttons.length, true); }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { e.preventDefault(); select((cur - 1 + buttons.length) % buttons.length, true); }
  });
  return select;
}
// script with part-name string literals colored like their parts
function highlightScript(src, colors) {
  const names = Object.keys(colors).sort((a, b) => b.length - a.length);
  let html = esc(src);
  html = html.replace(/^(\s*#.*)$/gm, '<span class="cm">$1</span>');
  if (names.length) {
    const re = new RegExp(`(["'])(${names.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\1`, 'g');
    html = html.replace(re, (m, q, n) => `${q}<span class="pn" data-part="${n}" style="color:${colors[n]}">${n}</span>${q}`);
  }
  return html;
}
function wireHot(viewer, codeEls, list) {
  const mark = name => {
    for (const el of codeEls) el.querySelectorAll('.pn').forEach(s => {
      const on = s.dataset.part === name;
      s.classList.toggle('is-hot', on);
      s.style.background = on ? s.style.color : '';
    });
    if (list) list.querySelectorAll('li').forEach(li => li.classList.toggle('is-hot', li.dataset.part === name));
  };
  viewer.onHot = mark;
  const enter = e => { const t = e.target.closest('[data-part]'); if (t) { viewer.setHot(t.dataset.part, true); mark(t.dataset.part); } };
  const leave = e => { const t = e.target.closest('[data-part]'); if (t) { viewer.setHot(null, true); mark(null); } };
  for (const el of [...codeEls, list].filter(Boolean)) {
    el.addEventListener('mouseover', enter);
    el.addEventListener('mouseout', leave);
  }
}
// where in the program each part is first named (program order) and the line that names it
function partLines(script, names) {
  const lines = script.split('\n');
  return names.map(n => {
    let at = -1;
    for (const q of ['"', "'"]) { const k = script.indexOf(q + n + q); if (k >= 0 && (at < 0 || k < at)) at = k; }
    if (at < 0) {
      const stem = n.replace(/[LR]$|(Left|Right)$/, '');
      const k = stem.length > 2 ? script.indexOf(stem) : -1;
      at = k;
    }
    const lineNo = at < 0 ? -1 : script.slice(0, at).split('\n').length - 1;
    return { name: n, at: at < 0 ? Infinity : at, line: lineNo < 0 ? `# ${n}` : lines[lineNo].trim() };
  }).sort((a, b) => a.at - b.at);
}

// ---------- animated overview ----------
async function initHero(index) {
  const stage = $('stage-hero');
  const viewer = new Viewer(stage, { autoRotate: true, rotateSpeed: 0.55, hover: false });
  const label = $('hero-label'), text = $('hero-text'), cat = $('hero-cat'), btn = $('hero-play');
  const items = ['airplane', 'chair', 'table', 'cabinet']
    .map(c => index.find(x => x.kind === 'gallery' && x.category === c)).filter(Boolean);
  let k = 0, m = null, plan = null, clock = 0, last = null, playing = !reduceMotion, loading = false;

  const setText = (lab, s, fromEnd) => {
    if (label.textContent !== lab) label.textContent = lab;
    text.classList.toggle('from-start', !fromEnd);
    const span = text.firstElementChild || text.appendChild(document.createElement('span'));
    if (span.textContent !== s) span.textContent = s;
  };
  const strokeJSON = mm => { const t = mm.prompt.text, a = t.indexOf('[{'), b = t.lastIndexOf('}]'); return a >= 0 ? t.slice(a, b + 2) : ''; };

  async function load(i) {
    loading = true;
    try {
      m = await getJSON('models/' + items[i].file);
      const names = m.parts.map(p => p.name);
      viewer.setModel(m, colorsFor(names));
      viewer.setMode('parts');
      viewer.strokeGroup.visible = true;
      const order = partLines(m.script, names);
      const nS = viewer.strokes.length, nP = order.length;
      const T1 = Math.min(4.5, Math.max(2.6, nS * 0.04)), T2 = Math.min(4.8, Math.max(2.2, nP * 0.42));
      plan = { order, json: strokeJSON(m), T1, P0: T1 + 0.4, T2, F0: T1 + 0.4 + T2 + 0.3, end: T1 + 0.4 + T2 + 0.3 + 1.0 + 2.6 };
      for (const s of viewer.strokes) { s.material.transparent = true; s.material.opacity = 1; }
      for (const mesh of viewer.parts.values()) { mesh.material.transparent = true; mesh.material.depthWrite = false; }
      cat.textContent = `${CAT[m.category]}, the median sketch`;
      clock = reduceMotion ? plan.end - 0.01 : 0;
      apply();
    } catch (err) { viewer.fail(err); }
    loading = false;
  }
  function apply() {
    if (!plan) return;
    const t = clock, S = viewer.strokes, nS = S.length;
    // strokes, drawn one after another in drawing order
    const pS = Math.min(1, t / plan.T1) * nS;
    S.forEach((s, i) => {
      const g = s.geometry, seg = g.parameters.tubularSegments, rad = g.parameters.radialSegments;
      const f = Math.min(1, Math.max(0, pS - i));
      g.setDrawRange(0, Math.floor(f * seg) * rad * 6);
      s.material.opacity = t < plan.F0 ? 1 : Math.max(0.12, 1 - (t - plan.F0) / 1.0 * 0.88);
    });
    // parts, in program order, each fading in where it belongs
    const per = plan.T2 / Math.max(1, plan.order.length);
    let cur = null;
    plan.order.forEach((o, j) => {
      const mesh = viewer.parts.get(o.name);
      const a = Math.min(1, Math.max(0, (t - plan.P0 - j * per) / 0.45));
      mesh.visible = a > 0;
      mesh.material.opacity = a;
      const solid = a >= 1 && t >= plan.F0;
      mesh.material.transparent = !solid; mesh.material.depthWrite = solid;
      if (t >= plan.P0 + j * per) cur = o;
    });
    if (t < plan.T1 + 0.2) setText('Strokes as text', plan.json.slice(0, Math.floor(Math.min(1, t / plan.T1) * plan.json.length)), true);
    else if (t < plan.F0) setText('Program', cur ? cur.line : 'import bpy', false);
    else setText('Result', `${plan.order.length} named parts, built where the strokes were drawn`, false);
    viewer.request();
  }
  viewer.onFrame = () => {
    const now = performance.now();
    const dt = last == null ? 0 : Math.min(0.1, (now - last) / 1000);
    last = now;
    if (!playing || loading || !plan) return;
    clock += dt;
    if (clock >= plan.end) { k = (k + 1) % items.length; plan = null; load(k); return; }
    apply();
  };
  const setPlaying = p => {
    playing = p;
    btn.textContent = p ? 'Pause' : 'Play';
    btn.setAttribute('aria-label', p ? 'Pause the animation' : 'Play the animation');
    viewer.controls.autoRotate = p && !reduceMotion;
    if (p && plan && clock >= plan.end - 0.02) { k = (k + 1) % items.length; plan = null; load(k); }
    viewer.request();
  };
  btn.addEventListener('click', () => setPlaying(!playing));
  viewer.renderer.domElement.addEventListener('pointerdown', () => { if (playing) setPlaying(false); });
  setPlaying(playing);
  await load(0);
}

// ---------- explorer ----------
async function initMain(index) {
  const stage = $('stage-main');
  const viewer = new Viewer(stage);
  const ioIn = $('io-in'), ioOut = $('io-out'), list = $('parts-list'), note = $('main-note');
  wireHot(viewer, [ioOut], list);
  const gallery = index.filter(x => x.kind === 'gallery');
  let token = 0;
  const show = async item => {
    const my = ++token;
    viewer.msg.textContent = 'Loading…';
    try {
      const m = await getJSON('models/' + item.file);
      if (my !== token) return;
      const names = m.parts.map(p => p.name);
      const colors = colorsFor(names);
      viewer.setModel(m, colors);
      ioIn.textContent = m.prompt.text;
      ioOut.innerHTML = highlightScript(m.script, colors);
      ioIn.scrollTop = 0; ioOut.scrollTop = 0;
      list.innerHTML = names.map(n => `<li data-part="${esc(n)}"><i style="background:${colors[n]}"></i>${esc(n)}</li>`).join('');
      const f = m.fscore;
      note.innerHTML = `The ${esc(m.category)} at the median F-score of Scribe3D among the ${m.n_in_category} test ${esc(m.category)}s. ` +
        `F-score on this sketch: <strong>Scribe3D ${f.ours.toFixed(1)}</strong>, trained VRSketch2Shape ${f.trained.toFixed(1)}. ` +
        `Drag to rotate, click and scroll to zoom, point at a part to see its name.`;
    } catch (err) { viewer.fail(err); }
  };
  radioGroup($('pick-example'), gallery.map(g => ({ ...g, label: CAT[g.category] || g.category })), it => show(it));
  const modeBtns = [...document.querySelectorAll('#pick-mode button')];
  const setMode = (mode, focus) => {
    modeBtns.forEach(b => { const on = b.dataset.mode === mode; b.setAttribute('aria-checked', on); b.tabIndex = on ? 0 : -1; if (on && focus) b.focus(); });
    viewer.setMode(mode);
    stage.querySelector('.order-key').style.visibility = mode === 'parts' ? 'hidden' : 'visible';
  };
  modeBtns.forEach(b => b.addEventListener('click', () => setMode(b.dataset.mode)));
  $('pick-mode').addEventListener('keydown', e => {
    const cur = modeBtns.findIndex(b => b.getAttribute('aria-checked') === 'true');
    const d = (e.key === 'ArrowRight' || e.key === 'ArrowDown') ? 1 : (e.key === 'ArrowLeft' || e.key === 'ArrowUp') ? -1 : 0;
    if (d) { e.preventDefault(); setMode(modeBtns[(cur + d + modeBtns.length) % modeBtns.length].dataset.mode, true); }
  });
  setMode('both');
  show(gallery[0]);
}

// ---------- edit explorer ----------
async function initEdit(index) {
  const viewer = new Viewer($('stage-edit'));
  viewer.setMode('parts');
  const toggle = $('toggle-edit'), req = $('edit-request'), check = $('edit-check'), diff = $('edit-diff'), note = $('edit-note');
  const edits = index.filter(x => x.kind === 'edit');
  const LABEL = { WingL: 'Airplane wing', SeatCushion: 'Chair cushion', RightFrontLeg: 'Table leg', Seat: 'Chair seat' };
  let cur = null, after = false, token = 0;
  const geoms = new Map();
  const apply = () => {
    if (!cur) return;
    for (const p of cur.parts) {
      const g = geoms.get((after && cur.changed.includes(p.name) ? 'after:' : 'before:') + p.name);
      if (g) viewer.replacePart(p.name, g);
    }
    toggle.setAttribute('aria-pressed', after);
    toggle.textContent = after ? 'Show before the edit' : 'Show after the edit';
    note.textContent = after
      ? `After the edit. ${cur.unchanged.length} of ${cur.parts.length - 1} other parts are identical to before, triangle for triangle.`
      : 'Before the edit. The part addressed by the request is red.';
  };
  const show = async item => {
    const my = ++token;
    viewer.msg.textContent = 'Loading…';
    try {
      const m = await getJSON('models/' + item.file);
      if (my !== token) return;
      cur = m; after = false;
      geoms.forEach(g => g.dispose()); geoms.clear();
      const colors = {}; m.parts.forEach(p => { colors[p.name] = p.name === m.target ? EDIT_HI : EDIT_BASE; });
      viewer.setModel(m, colors);
      viewer.setMode('parts');
      for (const p of m.parts) geoms.set('before:' + p.name, viewer.parts.get(p.name).geometry.clone());
      for (const p of m.after) geoms.set('after:' + p.name, partGeometry(p));
      req.innerHTML = `<span class="target">${esc(m.target)}</span>&ldquo;${esc(m.prompt)}&rdquo;`;
      check.innerHTML = `<strong>${m.unchanged.length} of ${m.parts.length - 1}</strong> other parts are rebuilt identically; ` +
        `only <strong>${esc(m.changed.join(', '))}</strong> changed.`;
      diff.innerHTML = m.diff.split('\n').map(l => {
        const cls = l.startsWith('@@') ? 'hunk' : l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : '';
        return `<span class="${cls}">${esc(l) || ' '}</span>`;
      }).join('');
      diff.scrollTop = 0;
      apply();
    } catch (err) { viewer.fail(err); }
  };
  toggle.addEventListener('click', () => { after = !after; apply(); });
  radioGroup($('pick-edit'), edits.map(e => ({ ...e, label: LABEL[e.target] || e.target })), it => show(it));
  show(edits[0]);
}

// ---------- boot ----------
$('copy-bib').addEventListener('click', async e => {
  const b = e.currentTarget;
  try {
    await navigator.clipboard.writeText($('bib-text').textContent);
    b.classList.add('done'); b.setAttribute('aria-label', 'Copied');
    setTimeout(() => { b.classList.remove('done'); b.setAttribute('aria-label', 'Copy BibTeX'); }, 1800);
  } catch { b.setAttribute('aria-label', 'Copy failed: select the text to copy it'); }
});

(async () => {
  const stages = document.querySelectorAll('.stage');
  if (!webglOK()) {
    stages.forEach(s => { s.querySelector('.stage-msg').textContent = 'This browser cannot show WebGL, so the 3D views are off. The figures on this page show the same results.'; });
    document.querySelector('.hero-bar').hidden = true;
    return;
  }
  let index;
  try { index = await getJSON('models/index.json'); }
  catch (err) { stages.forEach(s => { s.querySelector('.stage-msg').textContent = 'The 3D examples could not load. ' + err.message; }); return; }
  initHero(index);
  const lazy = (id, fn) => {
    const io = new IntersectionObserver(([en]) => { if (en.isIntersecting) { io.disconnect(); fn(index); } }, { rootMargin: '500px' });
    io.observe($(id));
  };
  lazy('stage-main', initMain);
  lazy('stage-edit', initEdit);
})();
