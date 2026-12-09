// The "Graph 3D" tab of the loop viewer: every package and every connection, in space.
//
// A node is a package, coloured by its status; the packages at work are larger. A link runs from
// the package done first to the one that waits for it, with an arrowhead on the waiting side;
// the link from a package to its fix is violet. Every connection of the plan is drawn, none left
// out. The layout is the library's: a force-directed graph kept in layers, left to right, in the
// order the work can run.
//
// The graph is drawn by 3d-force-graph (https://github.com/vasturiano/3d-force-graph), loaded
// from a CDN when the tab is first opened. It carries its own three.js (r170); the labels are
// made with the same release, from the import map of loop-view.html.
import * as THREE from "three";

const LIBRARY = "https://cdn.jsdelivr.net/npm/3d-force-graph@1.73.6/dist/3d-force-graph.min.js";
const COLOR = { passed: "#35d07f", merged: "#4a96ff", running: "#ffb224", failed: "#ff4a3d", todo: "#7a8394", unknown: "#b39ddb" };
const WORD = { passed: "passed", merged: "merged, in review", running: "running", failed: "failed", todo: "to do", unknown: "other" };
const PLAIN = "#5b6b8c"; // a connection nobody points at
const FIX = "#a78bfa"; // from a package to its fix
const NEEDS = "#58a6ff"; // into the pointed package: what it waits for
const FEEDS = "#ffb224"; // out of the pointed package: what waits for it

/** The library, as the global it defines. */
function library() {
  if (window.ForceGraph3D) return Promise.resolve(window.ForceGraph3D);
  return new Promise((done, failed) => {
    const script = document.createElement("script");
    script.src = LIBRARY;
    script.onload = () => (window.ForceGraph3D ? done(window.ForceGraph3D) : failed(new Error("3d-force-graph did not load")));
    script.onerror = () => failed(new Error("cannot fetch 3d-force-graph from cdn.jsdelivr.net"));
    document.head.append(script);
  });
}

const escape = (text) => String(text ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The package's id, as text that always faces the camera. */
function nameOf(text, height) {
  const size = 64;
  const canvas = document.createElement("canvas");
  const pen = canvas.getContext("2d");
  const font = `700 ${size}px ui-monospace, "JetBrains Mono", Menlo, Consolas, monospace`;
  pen.font = font;
  canvas.width = Math.ceil(pen.measureText(text).width) + 24;
  canvas.height = Math.ceil(size * 1.4);
  pen.font = font;
  pen.textBaseline = "middle";
  pen.shadowColor = "rgba(0, 0, 0, 0.95)";
  pen.shadowBlur = 8;
  pen.fillStyle = "#e6eeff";
  pen.fillText(text, 12, canvas.height / 2);
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map, transparent: true, depthWrite: false }));
  sprite.scale.set((canvas.width / canvas.height) * height, height, 1);
  return sprite;
}

export async function mount(container, { onPick }) {
  const ForceGraph3D = await library();
  const end = (side) => (typeof side === "object" ? side.id : side); // the library swaps ids for nodes
  let loop = null;
  let now = new Set();
  let pointed = null;
  let shape = "";
  let settled = false;

  const size = (node) => (now.has(node.id) ? 14 : 5);
  const tone = (link) => (pointed === null ? (link.fix ? FIX : PLAIN) : end(link.target) === pointed ? NEEDS : end(link.source) === pointed ? FEEDS : "#27324a");
  const lit = (link) => (pointed !== null ? end(link.target) === pointed || end(link.source) === pointed : now.has(end(link.target)));

  const graph = ForceGraph3D({ controlType: "orbit" })(container)
    .backgroundColor("#04060c")
    .showNavInfo(false)
    .nodeId("id")
    .nodeVal(size)
    .nodeRelSize(2.4)
    .nodeResolution(20)
    .nodeOpacity(0.95)
    .nodeColor((node) => COLOR[node.p.status])
    .nodeLabel((node) => `<div class="tip3d" style="position:static"><b>${escape(node.id)}</b> <span style="color:${COLOR[node.p.status]}">${WORD[node.p.status]}</span><div>${escape(node.p.title || node.p.raw)}</div></div>`)
    .nodeThreeObjectExtend(true)
    .nodeThreeObject((node) => {
      const name = nameOf(node.id, now.has(node.id) ? 9 : 6);
      name.position.y = now.has(node.id) ? 13 : 8.5;
      return name;
    })
    .linkColor(tone)
    .linkOpacity(0.55)
    .linkWidth((link) => (lit(link) ? 1.3 : 0.35))
    .linkDirectionalArrowLength(4.5)
    .linkDirectionalArrowRelPos(1)
    .linkDirectionalArrowColor(tone)
    // Lights run along the connections of the packages at work, or of the pointed one.
    .linkDirectionalParticles((link) => (lit(link) ? 3 : 0))
    .linkDirectionalParticleWidth(1.6)
    .linkDirectionalParticleSpeed(0.008)
    .linkDirectionalParticleColor(() => "#ffffff")
    // Layers left to right: a package sits after everything it waits for.
    .dagMode("lr")
    .dagLevelDistance(48)
    .onDagError(() => {}) // a cycle is a plan error the Waves tab reports: draw what there is
    .cooldownTime(6000)
    .onEngineStop(() => {
      if (settled) return;
      settled = true;
      goNow(1400);
    })
    .onNodeHover((node) => {
      container.style.cursor = node ? "pointer" : "grab";
      const id = node?.id ?? null;
      if (id === pointed) return;
      pointed = id;
      repaint();
    })
    .onNodeClick((node) => onPick(node.p));
  graph.d3Force("charge").strength(-140);

  /** The colours and widths again, with the nodes where they are. */
  function repaint() {
    graph.linkColor(graph.linkColor()).linkWidth(graph.linkWidth()).linkDirectionalArrowColor(graph.linkDirectionalArrowColor()).linkDirectionalParticles(graph.linkDirectionalParticles());
  }

  function goNow(ms = 1200) {
    const nodes = graph.graphData().nodes.filter((n) => now.has(n.id) && Number.isFinite(n.x));
    if (nodes.length === 0) return goAll(ms);
    const at = { x: 0, y: 0, z: 0 };
    for (const n of nodes) for (const axis of ["x", "y", "z"]) at[axis] += n[axis] / nodes.length;
    graph.cameraPosition({ x: at.x - 60, y: at.y + 70, z: at.z + 210 }, at, ms);
  }

  /** The camera far enough to hold every package, looking at their middle. */
  function goAll(ms = 1200) {
    const nodes = graph.graphData().nodes.filter((n) => Number.isFinite(n.x));
    if (nodes.length === 0) return;
    const low = { x: Infinity, y: Infinity, z: Infinity };
    const high = { x: -Infinity, y: -Infinity, z: -Infinity };
    for (const n of nodes) {
      for (const axis of ["x", "y", "z"]) {
        low[axis] = Math.min(low[axis], n[axis]);
        high[axis] = Math.max(high[axis], n[axis]);
      }
    }
    const at = { x: (low.x + high.x) / 2, y: (low.y + high.y) / 2, z: (low.z + high.z) / 2 };
    const camera = graph.camera();
    // Wide enough for the graph's length, which lies left to right, and for its height.
    const half = Math.max((high.x - low.x) / 2 / camera.aspect, (high.y - low.y) / 2) + 30;
    const back = half / Math.tan((camera.fov * Math.PI) / 360) + (high.z - low.z) / 2;
    graph.cameraPosition({ x: at.x, y: at.y + back * 0.25, z: at.z + back }, at, ms);
  }

  const resize = () => {
    if (container.clientWidth > 0 && container.clientHeight > 0) graph.width(container.clientWidth).height(container.clientHeight);
  };
  new ResizeObserver(resize).observe(container);
  resize();

  return {
    /** Shows the loop as it is now. Nodes keep their place while only statuses change. */
    update(next) {
      loop = next;
      now = new Set(loop.now.packages);
      const packages = loop.waves.flatMap((w) => w.packages);
      const ids = new Set(packages.map((p) => p.id));
      const links = [];
      for (const p of packages) {
        for (const from of new Set([...p.blocked_by, p.fixes])) {
          if (from && from !== p.id && ids.has(from)) links.push({ source: from, target: p.id, fix: p.fixes === from });
        }
      }
      const drawn = JSON.stringify([loop.id, packages.map((p) => p.id), links.map((l) => [l.source, l.target]), [...now]]);
      const old = new Map(graph.graphData().nodes.map((n) => [n.id, n]));
      if (drawn !== shape) {
        const sameLoop = shape.startsWith(JSON.stringify([loop.id]).slice(0, -1));
        shape = drawn;
        if (!sameLoop) settled = false;
        // A package already on the page stays where it is: only what is new finds its place.
        graph.graphData({ nodes: packages.map((p) => Object.assign(sameLoop ? (old.get(p.id) ?? { id: p.id }) : { id: p.id }, { p })), links });
        graph.nodeThreeObject(graph.nodeThreeObject());
      } else {
        for (const p of packages) if (old.has(p.id)) old.get(p.id).p = p;
        graph.nodeColor(graph.nodeColor()).nodeVal(graph.nodeVal());
        repaint();
      }
    },
    /** Frames are drawn only while the tab is shown. */
    setActive(on) {
      if (on) {
        resize();
        graph.resumeAnimation();
      } else graph.pauseAnimation();
    },
    goNow: () => goNow(),
    goAll: () => goAll(),
  };
}
