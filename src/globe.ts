/**
 * globe.ts — the three.js globe.
 *
 * Everything the visitor sees is drawn from the dataset and from two bundled
 * files: the Natural Earth land polygons (from the world-atlas package) and
 * three.js itself. Nothing is fetched from a content delivery network, for the
 * same reason nothing from Google is in the page — a first paint should not
 * depend on somebody else's server, and a visit that refuses cookies should make
 * no third-party request at all.
 *
 * Three things are drawn on the sphere:
 *
 *   dots      one per excavated locality, coloured by species, sized by the
 *             population estimate where one exists
 *   threads   migration routes, drawn as tubes along the waypoints
 *   rings     the contact events — where two hominins were in the same place
 *
 * The globe is one group. Routes and dots are children of it, so a rotation
 * moves all of them together, which is the only way the dots stay on their
 * localities.
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

import { atlas, ARRIVE_MS, isLowSea, presenceStage, recordStage, TRAIL_ALPHA } from './atlas';
import { buildBase, loadLandPolygons } from './mapdraw';
import { CONTACT_COLOUR, popWeight } from './palette';
import type { Contact, MapViewApi, Presence, Selection, SelectHandler } from './types';

const R = 1;

export type { Selection, SelectHandler };

/** The globe honours the shared map interface and nothing more. */
export type GlobeApi = MapViewApi;

// ── projection ────────────────────────────────────────────────────────────────

function asTexture(canvas: HTMLCanvasElement): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/** Latitude and longitude to a point on a sphere of radius r. */
function ll2v(lat: number, lon: number, r: number): THREE.Vector3 {
  const phi = ((90 - lat) * Math.PI) / 180;
  const theta = ((lon + 180) * Math.PI) / 180;
  return new THREE.Vector3(
    -r * Math.sin(phi) * Math.cos(theta),
    r * Math.cos(phi),
    r * Math.sin(phi) * Math.sin(theta),
  );
}

// ── the globe ─────────────────────────────────────────────────────────────────

/**
 * What the reader gets when this browser will not make a WebGL context: a plain
 * sentence in the globe's box, and a view object that answers every call and does
 * nothing. The rest of the page keeps working, and nothing throws.
 */
function failedView(container: HTMLElement, error?: unknown): MapViewApi {
  container.replaceChildren();
  const note = document.createElement('p');
  note.className = 'viewfail';
  note.textContent =
    'The globe needs WebGL, and this browser would not give it a context. The flat map still works.';
  container.appendChild(note);
  // A probe that already said no is not news. Anything that gets here with a
  // context still in hand is, so only that is reported.
  if (error !== undefined) console.warn('hominin-atlas: no WebGL context for the globe:', error);
  const inert = (): void => {};
  return { setYears: inert, setFilter: inert, focusOn: inert, resetView: inert, resize: inert, dispose: inert };
}

export function createGlobe(
  container: HTMLElement,
  onSelect: SelectHandler,
  onHover?: (presence: Presence | null, at?: { x: number; y: number }) => void,
): GlobeApi {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#120703');

  const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 100);
  camera.position.set(0, 0.6, 3.1);
  scene.add(camera);

  const ambient = new THREE.AmbientLight(0xffffff, 1.35);
  scene.add(ambient);
  const key = new THREE.DirectionalLight(0xfff0dd, 1.5);
  key.position.set(1.2, 0.7, 1.6);
  camera.add(key);

  // Ask for a context on a throwaway canvas first. Constructing the renderer to
  // find out costs three console errors before it throws, and a browser with
  // hardware acceleration off is a common way to land here.
  let probe: WebGLRenderingContext | WebGL2RenderingContext | null = null;
  try {
    const test = document.createElement('canvas');
    probe = (test.getContext('webgl2') ?? test.getContext('webgl')) as WebGL2RenderingContext | null;
  } catch {
    probe = null;
  }
  if (!probe) return failedView(container);

  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
  } catch (error) {
    // A browser with hardware acceleration off, or a driver that refuses a
    // context, makes this constructor throw. Uncaught, that took the whole page
    // down — the flat map, the charts and the buttons with it — for a feature
    // the reader never asked for. Paint the reason in the same box instead and
    // hand back the same API, inert.
    return failedView(container, error);
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.domElement.classList.add('globecanvas');
  container.appendChild(renderer.domElement);

  // The reader's system has asked for reduced motion: no idle spin, no pulsing ring, no dot
  // growing in — the same three things flatmap.ts switches off (site standard 6h, 21 December 2026).
  const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

  const globe = new THREE.Group();
  globe.rotation.order = 'YXZ';
  scene.add(globe);

  // The base map is painted once, twice — with and without the glacial shelf —
  // and the globe swaps between the two textures as the timeline crosses into
  // and out of a glacial period.
  const polygons = loadLandPolygons();
  const texPlain = asTexture(buildBase(polygons, { shelf: false }));
  const texShelf = asTexture(buildBase(polygons, { shelf: true }));

  const surface = new THREE.Mesh(
    new THREE.SphereGeometry(R, 128, 80),
    new THREE.MeshStandardMaterial({ map: texPlain, roughness: 1, metalness: 0 }),
  );
  globe.add(surface);

  const atmosphere = new THREE.Mesh(
    new THREE.SphereGeometry(R * 1.035, 64, 40),
    new THREE.ShaderMaterial({
      uniforms: { uColor: { value: new THREE.Color('#e08a3c') } },
      vertexShader: `varying vec3 vN;
        void main(){ vN = normalize(normalMatrix * normal);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `varying vec3 vN; uniform vec3 uColor;
        void main(){ float i = pow(0.68 - dot(vN, vec3(0.0, 0.0, 1.0)), 3.0);
          gl_FragColor = vec4(uColor, 1.0) * max(i, 0.0); }`,
      side: THREE.BackSide,
      blending: THREE.AdditiveBlending,
      transparent: true,
      depthWrite: false,
    }),
  );
  globe.add(atmosphere);

  // A thin star field, well outside the globe, so the sphere reads as a body in
  // space rather than a disc on a page.
  const starCount = 900;
  const starPos = new Float32Array(starCount * 3);
  for (let i = 0; i < starCount; i++) {
    const v = new THREE.Vector3().randomDirection().multiplyScalar(28 + Math.random() * 12);
    starPos.set([v.x, v.y, v.z], i * 3);
  }
  const starGeo = new THREE.BufferGeometry();
  starGeo.setAttribute('position', new THREE.BufferAttribute(starPos, 3));
  scene.add(
    new THREE.Points(
      starGeo,
      new THREE.PointsMaterial({ color: 0x9a8470, size: 0.11, sizeAttenuation: true }),
    ),
  );

  // ── dots ────────────────────────────────────────────────────────────────────
  const dotGeo = new THREE.SphereGeometry(1, 10, 8);
  const dotMat = new THREE.MeshBasicMaterial({ transparent: true });
  const dots = atlas.presences.map((p) => {
    const species = atlas.speciesById.get(p.s);
    const mesh = new THREE.Mesh(dotGeo, dotMat.clone());
    (mesh.material as THREE.MeshBasicMaterial).color = new THREE.Color(species?.colour ?? '#ffffff');
    mesh.position.copy(ll2v(p.lat, p.lon, R * 1.009));
    mesh.userData.presence = p;
    globe.add(mesh);
    return mesh;
  });

  // ── routes ──────────────────────────────────────────────────────────────────
  const routes = atlas.routes.map((r) => {
    const species = atlas.speciesById.get(r.s);
    const curve = new THREE.CatmullRomCurve3(
      r.pts.map(([lon, lat]) => ll2v(lat, lon, R * 1.014)),
      false,
      'catmullrom',
      0.4,
    );
    const geo = new THREE.TubeGeometry(curve, Math.max(24, r.pts.length * 10), 0.0035, 6, false);
    const mat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(species?.colour ?? '#ffffff'),
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.userData.route = r;
    globe.add(mesh);
    return mesh;
  });

  // ── contact rings ───────────────────────────────────────────────────────────
  const ringGeo = new THREE.RingGeometry(0.019, 0.027, 40);
  const contacts = atlas.contacts.map((c) => {
    const group = new THREE.Group();
    group.position.copy(ll2v(c.lat, c.lon, R * 1.012));
    group.lookAt(0, 0, 0);
    const mat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(CONTACT_COLOUR[c.kind]),
      transparent: true,
      opacity: 0,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const ring = new THREE.Mesh(ringGeo, mat);
    ring.userData.contact = c;
    group.add(ring);
    globe.add(group);
    return ring;
  });

  // ── controls ────────────────────────────────────────────────────────────────
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.enablePan = false;
  controls.minDistance = 1.6;
  controls.maxDistance = 6;
  controls.autoRotate = !reduceMotion;
  controls.autoRotateSpeed = 0.32;
  controls.rotateSpeed = 0.55;

  let spinX = 0;
  let spinY = 0;
  let targetX: number | null = null;
  let targetY: number | null = null;

  renderer.domElement.addEventListener('pointerdown', () => {
    controls.autoRotate = false;
    targetX = null;
    targetY = null;
  });

  // ── picking ─────────────────────────────────────────────────────────────────
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  let hovered: THREE.Mesh | null = null;

  function pick(event: PointerEvent): THREE.Mesh | null {
    const rect = renderer.domElement.getBoundingClientRect();
    pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
    raycaster.params.Points = { threshold: 0 };
    const live = dots.filter((d) => d.visible && d.scale.x > 0.0001);
    const hit = raycaster.intersectObjects(live, false)[0];
    return (hit?.object as THREE.Mesh | undefined) ?? null;
  }

  renderer.domElement.addEventListener('pointermove', (event) => {
    const hit = pick(event);
    // Published for the page's own tests, the same way the dot count is: a
    // screenshot can show a card and cannot say whether the picking itself
    // found the dot that raised it.
    container.dataset.hover = hit ? '1' : '0';
    if (hit !== hovered) {
      hovered = hit;
      renderer.domElement.style.cursor = hit ? 'pointer' : 'grab';
      const presence = (hit?.userData.presence as Presence | undefined) ?? null;
      onHover?.(presence, presence ? { x: event.clientX, y: event.clientY } : undefined);
    }
  });

  renderer.domElement.addEventListener('pointerleave', () => {
    if (!hovered) return;
    hovered = null;
    renderer.domElement.style.cursor = 'grab';
    onHover?.(null);
  });

  renderer.domElement.addEventListener('click', (event) => {
    const hit = pick(event);
    const presence = hit?.userData.presence as Presence | undefined;
    onSelect(presence ? { kind: 'presence', presence } : null);
  });

  // ── state ───────────────────────────────────────────────────────────────────
  let years = 0;
  let filter: Set<string> | null = null;
  let shelfShowing = false;

  /** When each dot appeared, so it grows into place instead of blinking on. */
  const arrivedAt = new Float64Array(dots.length).fill(-1);

  function applyTime(): void {
    const low = isLowSea(years);
    if (low !== shelfShowing) {
      shelfShowing = low;
      const material = surface.material as THREE.MeshStandardMaterial;
      material.map = low ? texShelf : texPlain;
      material.needsUpdate = true;
    }

    for (let i = 0; i < dots.length; i++) {
      const dot = dots[i]!;
      const p = dot.userData.presence as Presence;
      const species = atlas.speciesById.get(p.s);
      const stage = presenceStage(p, species, years);
      dot.visible = stage !== 'coming' && (!filter || filter.has(p.s));
      if (!dot.visible) {
        // It leaves the map, so the next time it appears it arrives again.
        arrivedAt[i] = -1;
        continue;
      }
      const live = stage === 'live' ? 1 : TRAIL_ALPHA;
      dot.userData.base = dotScale(p);
      dot.userData.target = live * (p.pop === null ? 0.55 : 0.95);
      (dot.material as THREE.MeshBasicMaterial).transparent = true;
    }
    // See the note in flatmap.ts: the counts the trail and the arrival animation
    // are claimed on, published for the page's own tests.
    container.dataset.dots = String(dots.reduce((n, d) => n + (d.visible ? 1 : 0), 0));
    container.dataset.routes = String(routes.reduce((n, m) => n + (m.visible ? 1 : 0), 0));

    for (let i = 0; i < routes.length; i++) {
      const mesh = routes[i]!;
      const r = mesh.userData.route as (typeof atlas.routes)[number];
      const species = atlas.speciesById.get(r.s);
      const stage = recordStage(species, r.from, r.to, years);
      mesh.visible = stage !== 'coming' && (!filter || filter.has(r.s));
      const span = Math.max(1, r.from - r.to);
      const through = (r.from - years) / span;
      const ramp = stage === 'trail' ? 1 : Math.min(1, Math.max(0, through / 0.15));
      (mesh.material as THREE.MeshBasicMaterial).opacity =
        ramp * (stage === 'live' ? 0.7 : 0.7 * TRAIL_ALPHA);
    }

    for (let i = 0; i < contacts.length; i++) {
      contacts[i]!.userData.live = years <= (contacts[i]!.userData.contact as Contact).from
        && years >= (contacts[i]!.userData.contact as Contact).to;
    }
  }

  function dotScale(p: Presence): number {
    // A locality with no estimate weighs nothing, so it lands on the minimum.
    return 0.0055 + 0.019 * popWeight(p.pop);
  }

  function resize(): void {
    const w = container.clientWidth || 1;
    const h = container.clientHeight || 1;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }

  let raf = 0;
  let t0 = performance.now();

  function frame(now: number): void {
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.05, (now - t0) / 1000);
    t0 = now;
    let arriving = 0;

    if (targetX !== null && targetY !== null) {
      spinX += (targetX - spinX) * 0.08;
      spinY += (targetY - spinY) * 0.08;
      globe.rotation.x = spinX;
      globe.rotation.y = spinY;
      if (Math.abs(targetY - spinY) < 0.002 && Math.abs(targetX - spinX) < 0.002) {
        targetX = null;
        targetY = null;
      }
    } else if (controls.autoRotate) {
      globe.rotation.y += dt * 0.06;
    }

    // The rings pulse so a contact event reads as an event rather than a mark — and hold still
    // when the reader asked for reduced motion.
    const pulse = reduceMotion ? 0.35 : (now % 2400) / 2400;
    for (const ring of contacts) {
      const live = ring.userData.live === true;
      ring.visible = live;
      if (!live) continue;
      const s = 1 + pulse * 0.9;
      ring.scale.setScalar(s);
      (ring.material as THREE.MeshBasicMaterial).opacity = (1 - pulse) * 0.9;
    }

    // A dot that has just appeared grows into place. Keyed to the dot, so
    // scrubbing the timeline back and forth replays the arrival.
    for (let i = 0; i < dots.length; i++) {
      const dot = dots[i]!;
      if (!dot.visible) continue;
      if (arrivedAt[i]! < 0) arrivedAt[i] = now;
      const grow = reduceMotion ? 1 : Math.min(1, (now - arrivedAt[i]!) / ARRIVE_MS);
      if (grow < 1) arriving += 1;
      const ease = 1 - Math.pow(1 - grow, 3);
      dot.scale.setScalar(((dot.userData.base as number) ?? 0.01) * (0.35 + 0.65 * ease));
      (dot.material as THREE.MeshBasicMaterial).opacity =
        ((dot.userData.target as number) ?? 1) * ease;
    }
    container.dataset.arriving = String(arriving);

    controls.update();
    renderer.render(scene, camera);
  }

  resize();
  applyTime();
  raf = requestAnimationFrame(frame);

  const onResize = () => resize();
  window.addEventListener('resize', onResize);

  return {
    setYears(y: number) {
      years = y;
      applyTime();
    },
    setFilter(ids: Set<string> | null) {
      filter = ids;
      applyTime();
    },
    focusOn(lat: number, lon: number) {
      controls.autoRotate = false;
      const v = ll2v(lat, lon, 1);
      targetY = Math.atan2(-v.x, v.z);
      targetX = (lat * Math.PI) / 180;
      // Take the short way round rather than unwinding the globe.
      while (targetY - spinY > Math.PI) targetY -= Math.PI * 2;
      while (targetY - spinY < -Math.PI) targetY += Math.PI * 2;
    },
    resetView() {
      targetY = 0;
      targetX = 0;
      controls.autoRotate = !reduceMotion;
    },
    resize,
    dispose() {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', onResize);
      controls.dispose();
      texPlain.dispose();
      texShelf.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}
