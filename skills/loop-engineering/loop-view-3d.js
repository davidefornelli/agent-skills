// The 3D tab of the loop viewer: the loop as a city under construction.
//
// Each wave is a platform, in the order the waves run, left to right. Each package is a tower on
// its wave's platform: tall and green when it passed, blue when merged and in review, pulsing
// amber while an implementer works on it, red when it failed, a flat ghost when still to do.
// The packages at work stand under a beam of light, and arcs of light run to them from the
// packages they wait for. Pointing at a tower shows its own arcs; a click opens its details.
//
// It needs three.js, loaded from a CDN (see the import map in loop-view.html) when the tab is
// first opened.
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { Reflector } from "three/addons/objects/Reflector.js";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";

const COLOR = { passed: 0x35d07f, merged: 0x4a96ff, running: 0xffb224, failed: 0xff4a3d, todo: 0x7a8394, unknown: 0xb39ddb };
const WORD = { passed: "passed", merged: "merged, in review", running: "running", failed: "failed", todo: "to do", unknown: "other" };
const HEIGHT = { passed: 2.6, merged: 1.9, running: 1.5, failed: 1.1, todo: 0.22, unknown: 0.8 };
const GLOW = { passed: 0.32, merged: 0.42, running: 0.9, failed: 0.8, todo: 0.05, unknown: 0.25 };
const CELL = 2.7; // one tower's plot
const PER_ROW = 5; // platforms in a row, before the road turns back
const PITCH_X = 4 * CELL + 1.8 + 5; // from one platform's centre to the next
const PITCH_Z = 3 * CELL + 1.8 + 9; // from one row to the next
// Labels and stars are drawn for the eye only: the mirror on the ground does not repeat them.
const EYE_ONLY = 1;
const NIGHT = 0x04060c;
const NEEDS = 0x58a6ff; // an arc from a package the pointed one waits for
const FEEDS = 0xffb224; // an arc to a package that waits for the pointed one

/** Text that always faces the camera. `height` is its height in the scene. */
function label(text, height, { color = "#aab6d3", weight = 700, mono = true } = {}) {
  const size = 72;
  const canvas = document.createElement("canvas");
  const pen = canvas.getContext("2d");
  const font = `${weight} ${size}px ${mono ? 'ui-monospace, "JetBrains Mono", Menlo, Consolas, monospace' : "system-ui, sans-serif"}`;
  pen.font = font;
  canvas.width = Math.ceil(pen.measureText(text).width) + 32;
  canvas.height = Math.ceil(size * 1.5);
  pen.font = font;
  pen.textBaseline = "middle";
  pen.shadowColor = "rgba(0, 0, 0, 0.95)";
  pen.shadowBlur = 10;
  pen.fillStyle = color;
  pen.fillText(text, 16, canvas.height / 2);
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map, transparent: true, depthWrite: false }));
  sprite.scale.set((canvas.width / canvas.height) * height, height, 1);
  sprite.layers.set(EYE_ONLY);
  return sprite;
}

/** Frees what a group holds and empties it. */
function clear(group) {
  group.traverse((o) => {
    o.geometry?.dispose();
    for (const m of [].concat(o.material ?? [])) {
      m.map?.dispose();
      m.dispose();
    }
  });
  group.clear();
}

export function mount(container, { onPick }) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
  container.prepend(renderer.domElement);

  const scene = new THREE.Scene();
  // The sky: night, with a glow low on the horizon.
  const sky = document.createElement("canvas");
  sky.width = 4;
  sky.height = 512;
  const paint = sky.getContext("2d");
  const fade = paint.createLinearGradient(0, 0, 0, 512);
  fade.addColorStop(0, "#02030a");
  fade.addColorStop(0.5, "#0a1634");
  fade.addColorStop(0.62, "#13264f");
  fade.addColorStop(0.7, "#04060c");
  fade.addColorStop(1, "#04060c");
  paint.fillStyle = fade;
  paint.fillRect(0, 0, 4, 512);
  scene.background = new THREE.CanvasTexture(sky);
  scene.background.colorSpace = THREE.SRGBColorSpace;
  scene.fog = new THREE.FogExp2(NIGHT, 0.0055);
  const camera = new THREE.PerspectiveCamera(46, 1, 0.1, 900);
  camera.position.set(-30, 40, 70);
  camera.layers.enable(EYE_ONLY);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.07;
  controls.maxPolarAngle = Math.PI * 0.485;
  controls.minDistance = 5;
  controls.maxDistance = 260;
  controls.autoRotateSpeed = 0.35;

  scene.add(new THREE.HemisphereLight(0x9bbcff, 0x06070c, 0.35));
  const sun = new THREE.DirectionalLight(0xdfe9ff, 0.8);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  Object.assign(sun.shadow.camera, { left: -45, right: 45, top: 45, bottom: -45, near: 1, far: 160 });
  sun.shadow.bias = -0.0004;
  scene.add(sun, sun.target);

  // The ground: a mirror under a dark veil, so the towers' light shows on it like on wet asphalt.
  const mirror = new Reflector(new THREE.PlaneGeometry(1200, 1200), { textureWidth: 1024, textureHeight: 1024, color: 0x8899aa, clipBias: 0.003 });
  mirror.rotation.x = -Math.PI / 2;
  mirror.position.y = -0.02;
  const veil = new THREE.Mesh(new THREE.PlaneGeometry(1200, 1200), new THREE.MeshStandardMaterial({ color: 0x05070e, transparent: true, opacity: 0.9, roughness: 0.55, metalness: 0.3 }));
  veil.rotation.x = -Math.PI / 2;
  veil.receiveShadow = true;
  const grid = new THREE.GridHelper(1200, 480, 0x24427a, 0x101b33);
  grid.position.y = 0.01;
  grid.material.transparent = true;
  grid.material.opacity = 0.55;
  scene.add(mirror, veil, grid);

  // Stars above, and embers rising around the packages at work.
  const dots = (count, place, size, color, opacity) => {
    const at = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) at.set(place(), i * 3);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(at, 3));
    return new THREE.Points(geometry, new THREE.PointsMaterial({ size, color, transparent: true, opacity, depthWrite: false, fog: false, blending: THREE.AdditiveBlending, sizeAttenuation: true }));
  };
  const stars = dots(1800, () => {
    const a = Math.random() * Math.PI * 2;
    const up = Math.random() * 0.9 + 0.05;
    const r = 420;
    return [Math.cos(a) * r * Math.sqrt(1 - up * up), up * r, Math.sin(a) * r * Math.sqrt(1 - up * up)];
  }, 1.6, 0xbcd0ff, 0.8);
  stars.layers.set(EYE_ONLY);
  scene.add(stars);
  const embers = dots(260, () => [(Math.random() - 0.5) * 16, Math.random() * 14, (Math.random() - 0.5) * 16], 0.14, 0xffc45a, 0.9);
  embers.visible = false;
  scene.add(embers);

  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.6, 0.65, 0.45);
  composer.addPass(bloom);
  composer.addPass(new OutputPass());

  const world = new THREE.Group(); // platforms, towers, labels: rebuilt when the loop changes
  const links = new THREE.Group(); // the arcs: rebuilt when the pointer moves to another tower
  scene.add(world, links);

  const tip = document.createElement("div");
  tip.className = "tip3d";
  tip.hidden = true;
  container.append(tip);

  let loop = null;
  let towers = new Map(); // package id → its mesh
  let pulsing = []; // what moves: { kind, object, … }
  let flows = []; // the lights that run along the arcs
  let places = { now: null, all: null }; // where the camera goes
  let flight = null; // the camera on its way somewhere
  let pointed = null;
  let built = "";
  let active = false;

  function fly(place, seconds = 1.6) {
    if (!place) return;
    flight = { fromEye: camera.position.clone(), fromTarget: controls.target.clone(), eye: place.eye, target: place.target, start: performance.now(), ms: seconds * 1000 };
  }

  function build() {
    clear(world);
    towers = new Map();
    pulsing = [];
    const nowIds = new Set(loop.now.packages);
    let nowCentre = null;
    let lastDone = null;
    const centres = [];
    loop.waves.forEach((wave, index) => {
      const count = wave.packages.length;
      const columns = Math.min(4, count);
      const rows = Math.ceil(count / columns);
      const width = columns * CELL + 1.8;
      const depth = rows * CELL + 1.8;
      // The platforms follow a road that runs a row, turns, and runs back.
      const row = Math.floor(index / PER_ROW);
      const along = index % PER_ROW;
      const cx = (row % 2 === 0 ? along : PER_ROW - 1 - along) * PITCH_X;
      const cz = row * PITCH_Z;
      const isNow = index === loop.now.wave;
      const over = !wave.planned && wave.packages.every((p) => p.status === "passed");
      const tint = isNow ? COLOR.running : over ? COLOR.passed : wave.planned ? 0x3b4456 : COLOR.merged;

      const slab = new THREE.Mesh(new THREE.BoxGeometry(width, 0.5, depth), new THREE.MeshStandardMaterial({ color: 0x0b1120, roughness: 0.35, metalness: 0.6, emissive: tint, emissiveIntensity: isNow ? 0.1 : 0.035 }));
      slab.position.set(cx, 0.25, cz);
      slab.receiveShadow = true;
      slab.castShadow = true;
      const rim = new THREE.LineSegments(new THREE.EdgesGeometry(slab.geometry), new THREE.LineBasicMaterial({ color: tint, transparent: true, opacity: wave.planned ? 0.5 : 1 }));
      rim.position.copy(slab.position);
      world.add(slab, rim);
      if (isNow) pulsing.push({ kind: "rim", object: rim });

      const title = label(wave.title.length > 38 ? `${wave.title.slice(0, 37)}…` : wave.title, 1.05, { color: isNow ? "#d9ae5c" : over ? "#6fbf93" : "#8f9cba", mono: false });
      title.position.set(cx, 0.95, cz + depth / 2 + 1.5);
      const sub = label(`${count} package${count === 1 ? "" : "s"}${isNow ? " · now" : wave.planned ? " · coming" : ""}`, 0.62, { color: "#7f8db0", weight: 500, mono: false });
      sub.position.set(cx, 0.2, cz + depth / 2 + 1.5);
      world.add(title, sub);

      wave.packages.forEach((p, k) => {
        const px = cx - ((columns - 1) * CELL) / 2 + (k % columns) * CELL;
        const pz = cz - ((rows - 1) * CELL) / 2 + Math.floor(k / columns) * CELL;
        const h = HEIGHT[p.status];
        const hue = new THREE.Color(COLOR[p.status]);
        const ghost = p.status === "todo";
        const tower = new THREE.Mesh(
          new THREE.BoxGeometry(1.75, 1, 1.75),
          new THREE.MeshStandardMaterial({ color: hue.clone().multiplyScalar(0.5), emissive: hue, emissiveIntensity: GLOW[p.status], roughness: 0.28, metalness: 0.55, transparent: ghost, opacity: ghost ? 0.4 : 1 }),
        );
        tower.scale.y = h;
        tower.position.set(px, 0.5 + h / 2, pz);
        tower.castShadow = !ghost;
        tower.userData = { p, h, glow: GLOW[p.status] };
        tower.add(new THREE.LineSegments(new THREE.EdgesGeometry(tower.geometry), new THREE.LineBasicMaterial({ color: hue.clone().lerp(new THREE.Color(0xffffff), 0.35) })));
        const name = label(p.id, 0.8);
        name.position.set(px, 0.5 + h + 0.75, pz);
        tower.userData.name = name;
        world.add(tower, name);
        towers.set(p.id, tower);
        if (p.status === "running") pulsing.push({ kind: "tower", object: tower });

        if (nowIds.has(p.id)) {
          const beam = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.5, 60, 32, 1, true), new THREE.MeshBasicMaterial({ color: COLOR.running, transparent: true, opacity: 0.06, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, depthWrite: false, fog: false }));
          beam.position.set(px, 30, pz);
          const ring = new THREE.Mesh(new THREE.RingGeometry(1.5, 1.72, 64), new THREE.MeshBasicMaterial({ color: COLOR.running, transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthWrite: false }));
          ring.rotation.x = -Math.PI / 2;
          ring.position.set(px, 0.53, pz);
          const lamp = new THREE.PointLight(COLOR.running, 14, 14, 1.8);
          lamp.position.set(px, 0.5 + h + 2.2, pz);
          world.add(beam, ring, lamp);
          pulsing.push({ kind: "beam", object: beam }, { kind: "ring", object: ring });
          nowCentre ??= new THREE.Vector3(px, 1, pz);
        }
      });

      centres.push({ at: new THREE.Vector3(cx, 0, cz), over });
      if (isNow) nowCentre ??= new THREE.Vector3(cx, 1, cz);
      if (!wave.planned) lastDone = new THREE.Vector3(cx, 1, cz);
    });
    // The road from each platform to the next: lit once the wave it leaves is through.
    for (let i = 0; i < centres.length - 1; i++) {
      const from = centres[i].at;
      const to = centres[i + 1].at;
      const road = new THREE.Mesh(new THREE.BoxGeometry(from.distanceTo(to), 0.1, 0.8), new THREE.MeshStandardMaterial({ color: 0x0b1120, emissive: centres[i].over ? COLOR.passed : 0x26324a, emissiveIntensity: centres[i].over ? 0.9 : 0.3 }));
      road.position.copy(from).lerp(to, 0.5).setY(0.12);
      road.rotation.y = -Math.atan2(to.z - from.z, to.x - from.x);
      world.add(road);
    }

    const box = new THREE.Box3().setFromPoints(centres.length > 0 ? centres.map((c) => c.at) : [new THREE.Vector3()]);
    const middle = box.getCenter(new THREE.Vector3());
    const span = Math.max(24, box.max.x - box.min.x + PITCH_X, (box.max.z - box.min.z + PITCH_Z) * 1.5);
    const focus = nowCentre ?? lastDone ?? middle;
    places = {
      now: { target: focus.clone(), eye: focus.clone().add(new THREE.Vector3(-15, 15, 27)) },
      all: { target: middle, eye: middle.clone().add(new THREE.Vector3(-span * 0.08, span * 0.46, span * 0.58)) },
    };
    embers.visible = nowIds.size > 0;
    embers.position.set(focus.x, 0.6, focus.z);
    sun.target.position.copy(focus);
    sun.position.copy(focus).add(new THREE.Vector3(18, 42, 22));
    arcs();
  }

  /** The arcs of the pointed package, else those that reach the packages at work. */
  function arcs() {
    clear(links);
    flows = [];
    if (!loop) return;
    const all = loop.waves.flatMap((w) => w.packages);
    const byId = new Map(all.map((p) => [p.id, p]));
    const pairs = []; // [from, to, colour]
    const into = (p, colour) => [...new Set([...p.blocked_by, p.fixes])].filter((id) => id && towers.has(id)).forEach((id) => pairs.push([id, p.id, colour]));
    if (pointed) {
      into(pointed, NEEDS);
      for (const q of all) if (q.blocked_by.includes(pointed.id) || q.fixes === pointed.id) pairs.push([pointed.id, q.id, FEEDS]);
    } else {
      for (const id of loop.now.packages) if (byId.has(id)) into(byId.get(id), 0xffd27a);
    }
    for (const [from, to, colour] of pairs) {
      const a = towers.get(from);
      const b = towers.get(to);
      const start = a.position.clone().setY(0.5 + a.userData.h);
      const end = b.position.clone().setY(0.5 + b.userData.h);
      const top = start.clone().lerp(end, 0.5).setY(Math.max(start.y, end.y) + 2.5 + start.distanceTo(end) * 0.16);
      const curve = new THREE.QuadraticBezierCurve3(start, top, end);
      links.add(new THREE.Mesh(new THREE.TubeGeometry(curve, 48, 0.045, 6), new THREE.MeshBasicMaterial({ color: new THREE.Color(colour).multiplyScalar(0.6), transparent: true, opacity: 0.8 })));
      // A light running the way the work flows: from the package done first to the one that waits.
      for (let n = 0; n < 2; n++) {
        const spark = new THREE.Mesh(new THREE.SphereGeometry(0.11, 12, 12), new THREE.MeshBasicMaterial({ color: 0xffffff }));
        links.add(spark);
        flows.push({ curve, spark, offset: n / 2 + Math.random() * 0.2 });
      }
    }
  }

  // ---- the pointer
  const ray = new THREE.Raycaster();
  const mouse = new THREE.Vector2();
  let pressed = null;
  const towerAt = (event) => {
    const box = renderer.domElement.getBoundingClientRect();
    mouse.set(((event.clientX - box.left) / box.width) * 2 - 1, -((event.clientY - box.top) / box.height) * 2 + 1);
    ray.setFromCamera(mouse, camera);
    return ray.intersectObjects([...towers.values()], false)[0]?.object ?? null;
  };
  renderer.domElement.addEventListener("pointermove", (event) => {
    const hit = towerAt(event);
    const p = hit?.userData.p ?? null;
    if (p?.id !== pointed?.id) {
      pointed = p;
      arcs();
    }
    renderer.domElement.style.cursor = p ? "pointer" : "grab";
    tip.hidden = !p;
    if (p) {
      const box = container.getBoundingClientRect();
      tip.replaceChildren();
      const head = document.createElement("b");
      head.textContent = p.id;
      const status = document.createElement("span");
      status.textContent = ` ${WORD[p.status]}`;
      status.style.color = `#${COLOR[p.status].toString(16).padStart(6, "0")}`;
      const title = document.createElement("div");
      title.textContent = p.title || p.raw || "";
      tip.append(head, status, title);
      tip.style.left = `${Math.min(event.clientX - box.left + 16, box.width - 300)}px`;
      tip.style.top = `${event.clientY - box.top + 16}px`;
    }
  });
  renderer.domElement.addEventListener("pointerleave", () => {
    tip.hidden = true;
    if (pointed) {
      pointed = null;
      arcs();
    }
  });
  renderer.domElement.addEventListener("pointerdown", (event) => (pressed = { x: event.clientX, y: event.clientY }));
  renderer.domElement.addEventListener("pointerup", (event) => {
    // A click, not the end of a drag.
    if (pressed && Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) < 5) {
      const hit = towerAt(event);
      if (hit) onPick(hit.userData.p);
    }
    pressed = null;
  });
  controls.addEventListener("start", () => {
    controls.autoRotate = false;
    flight = null;
  });

  // ---- size and frames
  const resize = () => {
    const w = container.clientWidth;
    const h = container.clientHeight;
    if (w === 0 || h === 0) return;
    renderer.setSize(w, h);
    composer.setSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  new ResizeObserver(resize).observe(container);

  const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
  function frame(ms) {
    if (!active) return;
    requestAnimationFrame(frame);
    const t = ms / 1000;
    if (flight) {
      const k = Math.min(1, (ms - flight.start) / flight.ms);
      camera.position.lerpVectors(flight.fromEye, flight.eye, ease(k));
      controls.target.lerpVectors(flight.fromTarget, flight.target, ease(k));
      if (k === 1) flight = null;
    }
    const beat = (Math.sin(t * 3.2) + 1) / 2;
    for (const { kind, object } of pulsing) {
      if (kind === "tower") {
        // A tower still being built: it rises and falls, and its light breathes.
        const h = object.userData.h * (0.72 + 0.28 * beat);
        object.scale.y = h;
        object.position.y = 0.5 + h / 2;
        object.material.emissiveIntensity = 0.45 + 0.6 * beat;
        object.userData.name.position.y = 0.5 + h + 0.75;
      } else if (kind === "beam") object.material.opacity = 0.04 + 0.04 * beat;
      else if (kind === "ring") {
        const s = 1 + ((t * 0.6) % 1) * 0.9;
        object.scale.set(s, s, 1);
        object.material.opacity = 0.95 - ((t * 0.6) % 1) * 0.9;
      } else if (kind === "rim") object.material.opacity = 0.55 + 0.45 * beat;
    }
    for (const { curve, spark, offset } of flows) spark.position.copy(curve.getPoint((t * 0.45 + offset) % 1));
    if (embers.visible) {
      const at = embers.geometry.attributes.position;
      for (let i = 0; i < at.count; i++) at.setY(i, (at.getY(i) + 0.012 + (i % 7) * 0.002) % 14);
      at.needsUpdate = true;
    }
    controls.update();
    composer.render();
  }

  return {
    /** Shows the loop as it is now. The scene is rebuilt only when something in it changed. */
    update(next) {
      const first = loop === null;
      loop = next;
      const shape = JSON.stringify([next.id, next.now.wave, next.now.packages, next.waves.map((w) => [w.title, w.packages.map((p) => [p.id, p.status])])]);
      if (shape === built) return;
      const moved = first || built.split(",")[0] !== shape.split(",")[0];
      built = shape;
      pointed = null;
      build();
      if (moved) {
        // A new loop: start from above the whole city and come down to where the work is.
        camera.position.copy(places.all.eye);
        controls.target.copy(places.all.target);
        fly(places.now, 2.6);
        controls.autoRotate = true;
      }
    },
    /** Frames are drawn only while the tab is shown. */
    setActive(on) {
      if (on === active) return;
      active = on;
      if (on) {
        resize();
        requestAnimationFrame(frame);
      }
    },
    goNow: () => fly(places.now),
    goAll: () => fly(places.all),
  };
}
