// Scribe3D project page: interactive views of sketch strokes and the named parts built from them.
// Data: models/*.json written by sketch_bench/code/project_page_export.py (int16-quantized, same frame for strokes and parts).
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

// ---------- viewer ----------
class Viewer {
  constructor(stage, { autoRotate = false } = {}) {
    this.stage = stage;
    this.msg = stage.querySelector('.stage-msg');
    this.tip = stage.querySelector('.tip');
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.domElement.setAttribute('aria-label', 'Interactive 3D view: drag to rotate, scroll or pinch to zoom');
    this.renderer.domElement.setAttribute('role', 'img');
    stage.prepend(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(28, 1, 0.01, 100);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0xc3ccdb, 1.5));
    const key = new THREE.DirectionalLight(0xffffff, 1.7); key.position.set(2.5, 4, 3); this.scene.add(key);
    const fill = new THREE.DirectionalLight(0xffffff, 0.55); fill.position.set(-3, 1.5, -2.5); this.scene.add(fill);

    this.root = new THREE.Group(); this.scene.add(this.root);
    this.parts = new Map();
    this.strokeGroup = new THREE.Group();
    this.mode = 'both';

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.rotateSpeed = 0.8;
    this.controls.autoRotate = autoRotate && !reduceMotion;
    this.controls.autoRotateSpeed = 0.9;
    this.controls.addEventListener('start', () => { this.controls.autoRotate = false; });
    // the wheel scrolls the page until the reader clicks into the view; then it zooms until the pointer leaves
    this.controls.enableZoom = false;
    this.renderer.domElement.addEventListener('pointerdown', () => { this.controls.enableZoom = true; });
    this.renderer.domElement.addEventListener('pointerleave', () => { this.controls.enableZoom = false; });
    this.controls.addEventListener('change', () => this.request());

    this.raycaster = new THREE.Raycaster();
    this.pointer = new THREE.Vector2();
    this.hot = null;
    this.onHot = null;
    const el = this.renderer.domElement;
    el.addEventListener('pointermove', e => this.hover(e));
    el.addEventListener('pointerleave', () => { this.setHot(null); this.tip.hidden = true; });

    new ResizeObserver(() => this.resize()).observe(stage);
    this.resize();
    this.running = false;
    new IntersectionObserver(([en]) => { this.visible = en.isIntersecting; if (this.visible) this.loop(); })
      .observe(stage);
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
    this.strokeGroup = new THREE.Group();
    this.hot = null;
  }
  // m: exported model; colors: name -> css color
  setModel(m, colors, { keepView = false } = {}) {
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
    });
    this.root.add(this.strokeGroup);
    for (const p of m.parts) this.addPart(p.name, partGeometry(p), colors[p.name]);

    const box = new THREE.Box3().setFromObject(this.root);
    const grid = new THREE.GridHelper(3.2, Math.max(4, Math.round(3.2 / (10 / m.half_cm))), 0xc9d1de, 0xdde3ec);
    grid.position.y = box.min.y - 0.003;
    grid.material.transparent = true; grid.material.opacity = 0.8;
    this.root.add(grid);
    this.applyMode();
    if (!keepView) this.frame(box);
    this.msg.textContent = '';
    this.request();
  }
  addPart(name, geom, color) {
    const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.62, metalness: 0.0, side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(geom, mat);
    mesh.userData.name = name;
    mesh.userData.color = color;
    this.parts.set(name, mesh);
    this.root.add(mesh);
    return mesh;
  }
  replacePart(name, geom) {
    const old = this.parts.get(name);
    if (!old || old.geometry === geom) return;
    old.geometry = geom;          // the caller owns both geometries and disposes them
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
  fail(err) {
    this.msg.textContent = 'The 3D view could not load. ' + (err && err.message ? err.message : '');
  }
}

function webglOK() {
  try { const c = document.createElement('canvas'); return !!(c.getContext('webgl2') || c.getContext('webgl')); }
  catch { return false; }
}

// ---------- page helpers ----------
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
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
function colorsFor(names) {
  const c = {}; names.forEach((n, i) => { c[n] = PALETTE[i % PALETTE.length]; }); return c;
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

// ---------- main explorer ----------
async function initMain(index) {
  const stage = document.getElementById('stage-main');
  const viewer = new Viewer(stage, { autoRotate: true });
  const ioIn = document.getElementById('io-in'), ioOut = document.getElementById('io-out');
  const list = document.getElementById('parts-list'), note = document.getElementById('main-note');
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
      viewer.controls.autoRotate = viewer.controls.autoRotate && !reduceMotion;
      ioIn.textContent = m.prompt.text;
      ioOut.innerHTML = highlightScript(m.script, colors);
      ioIn.scrollTop = 0; ioOut.scrollTop = 0;
      list.innerHTML = names.map(n => `<li data-part="${esc(n)}"><i style="background:${colors[n]}"></i>${esc(n)}</li>`).join('');
      const f = m.fscore;
      note.innerHTML = `The ${esc(m.category)} at the median F-score of Scribe3D among the ${m.n_in_category} test ${esc(m.category)}s, ` +
        `so it was not picked for looks. F-score on this sketch: <strong>Scribe3D ${f.ours.toFixed(1)}</strong>, trained VRSketch2Shape ${f.trained.toFixed(1)}. ` +
        `${m.parts.length} named parts. Drag to rotate, click and scroll to zoom, point at a part to see its name.`;
    } catch (err) { viewer.fail(err); }
  };
  radioGroup(document.getElementById('pick-example'), gallery.map(g => ({ ...g, label: CAT[g.category] || g.category })), it => show(it));
  const modeBtns = [...document.querySelectorAll('#pick-mode button')];
  const setMode = (mode, focus) => {
    modeBtns.forEach(b => { const on = b.dataset.mode === mode; b.setAttribute('aria-checked', on); b.tabIndex = on ? 0 : -1; if (on && focus) b.focus(); });
    viewer.setMode(mode);
    stage.querySelector('.order-key').style.visibility = mode === 'parts' ? 'hidden' : 'visible';
  };
  modeBtns.forEach(b => b.addEventListener('click', () => setMode(b.dataset.mode)));
  document.getElementById('pick-mode').addEventListener('keydown', e => {
    const cur = modeBtns.findIndex(b => b.getAttribute('aria-checked') === 'true');
    const d = (e.key === 'ArrowRight' || e.key === 'ArrowDown') ? 1 : (e.key === 'ArrowLeft' || e.key === 'ArrowUp') ? -1 : 0;
    if (d) { e.preventDefault(); setMode(modeBtns[(cur + d + modeBtns.length) % modeBtns.length].dataset.mode, true); }
  });
  setMode('both');
  show(gallery[0]);
}

// ---------- edit explorer ----------
async function initEdit(index) {
  const stage = document.getElementById('stage-edit');
  const viewer = new Viewer(stage);
  viewer.setMode('parts');
  const toggle = document.getElementById('toggle-edit');
  const req = document.getElementById('edit-request'), check = document.getElementById('edit-check');
  const diff = document.getElementById('edit-diff'), note = document.getElementById('edit-note');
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
      // the viewer owns the "before" geometry; keep copies so the toggle can swap
      for (const p of m.parts) geoms.set('before:' + p.name, viewer.parts.get(p.name).geometry.clone());
      for (const p of m.after) geoms.set('after:' + p.name, partGeometry(p));
      req.innerHTML = `<span class="target">${esc(m.target)}</span>&ldquo;${esc(m.prompt)}&rdquo;`;
      const others = m.parts.length - 1;
      check.innerHTML = `<strong>${m.unchanged.length} of ${others}</strong> other parts are rebuilt identically; ` +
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
  radioGroup(document.getElementById('pick-edit'), edits.map(e => ({ ...e, label: LABEL[e.target] || e.target })), it => show(it));
  show(edits[0]);
}

// ---------- boot ----------
document.getElementById('copy-bib').addEventListener('click', async e => {
  const b = e.currentTarget;
  try { await navigator.clipboard.writeText(document.getElementById('bib-text').textContent); b.textContent = 'Copied'; }
  catch { b.textContent = 'Select the text above to copy'; }
  setTimeout(() => { b.textContent = 'Copy BibTeX'; }, 2000);
});

(async () => {
  const stages = document.querySelectorAll('.stage');
  if (!webglOK()) {
    stages.forEach(s => { s.querySelector('.stage-msg').textContent = 'This browser cannot show WebGL, so the 3D views are off. The figures below show the same results.'; });
    return;
  }
  let index;
  try { index = await getJSON('models/index.json'); }
  catch (err) { stages.forEach(s => { s.querySelector('.stage-msg').textContent = 'The 3D examples could not load. ' + err.message; }); return; }
  initMain(index);
  const editStage = document.getElementById('stage-edit');
  const io = new IntersectionObserver(([en]) => { if (en.isIntersecting) { io.disconnect(); initEdit(index); } }, { rootMargin: '400px' });
  io.observe(editStage);
})();
