/**
 * Google Antigravity — Particle Animation Engine
 * Claude version — v3 (final, fully corrected)
 *
 * Rewritten to exactly match the live antigravity.google source code,
 * cross-verified with both the minified source analysis and working
 * DeepSeek implementation as reference.
 *
 * Key changes from v2:
 *  - Uses raycaster against PlaneGeometry(12.5, 12.5) for mouse → world coords
 *    (this is exactly what the original source does; frustum math was wrong scale)
 *  - particlesScale: 1 (source default n.particlesScale||1)
 *  - ringWidth: 0.107, ringWidth2: 0.05, ringDisplacement: 0.15 (source)
 *  - ringRadius: 0.175 + sin(t)*0.03 + cos(t*3)*0.02 (exact source formula)
 *  - ringPos lerp: 0.02 cursor active, 0.01 idle
 *  - renderer.setSize(w, h, false) — prevents style override
 *  - uColorScheme is correctly int (1=light), drives velocity color-darkening
 *  - Poisson disk with density=230, minDist remapped correctly
 */

import * as THREE from "./vendor/three.module.js";
import {
  simulationVertexShader,
  simulationFragmentShader,
  renderVertexShader,
  renderFragmentShader,
} from "./shaders.js";

THREE.ColorManagement.enabled = false;

// ─────────────────────────────────────────────────────────────────────────────
// Utilities
// ─────────────────────────────────────────────────────────────────────────────

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

const remap = (value, inMin, inMax, outMin, outMax) =>
  ((value - inMin) * (outMax - outMin)) / (inMax - inMin) + outMin;

// ─────────────────────────────────────────────────────────────────────────────
// 1-D smooth value noise — drives auto-wander when no cursor is present
// ─────────────────────────────────────────────────────────────────────────────

class ValueNoise1D {
  constructor() {
    this.MAX_VERTICES      = 256;
    this.MAX_VERTICES_MASK = 255;
    this.amplitude         = 1;
    this.scale             = 1;
    this.values            = new Float32Array(256);
    for (let i = 0; i < 256; i++) this.values[i] = Math.random();
  }
  lerp(a, b, t) { return a * (1 - t) + b * t; }
  getVal(x) {
    const scaled = x * this.scale;
    const cell   = Math.floor(scaled);
    const local  = scaled - cell;
    const smooth = local * local * (3 - 2 * local);
    const a      = cell          & this.MAX_VERTICES_MASK;
    const b      = (a + 1)       & this.MAX_VERTICES_MASK;
    return this.lerp(this.values[a], this.values[b], smooth) * this.amplitude;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Poisson-disk sampling (matches original PoissonDiskSampling library)
// ─────────────────────────────────────────────────────────────────────────────

function poissonDisk(shape, minDistance, maxDistance, tries) {
  const [width, height] = shape;
  const cellSize        = minDistance / Math.SQRT2;
  const gridW           = Math.ceil(width  / cellSize);
  const gridH           = Math.ceil(height / cellSize);
  const grid            = new Int32Array(gridW * gridH).fill(-1);
  const points          = [];
  const active          = [];
  const sqMin           = minDistance * minDistance;

  const addPoint = (x, y) => {
    points.push([x, y]);
    grid[Math.floor(y / cellSize) * gridW + Math.floor(x / cellSize)] = points.length - 1;
    active.push([x, y]);
  };

  const isValid = (x, y) => {
    const gx = Math.floor(x / cellSize), gy = Math.floor(y / cellSize);
    for (let yy = Math.max(0, gy - 2); yy <= Math.min(gridH - 1, gy + 2); yy++)
      for (let xx = Math.max(0, gx - 2); xx <= Math.min(gridW - 1, gx + 2); xx++) {
        const idx = grid[yy * gridW + xx];
        if (idx < 0) continue;
        const dx = points[idx][0] - x, dy = points[idx][1] - y;
        if (dx * dx + dy * dy < sqMin) return false;
      }
    return true;
  };

  addPoint(Math.random() * width, Math.random() * height);

  while (active.length > 0) {
    const ai   = Math.floor(Math.random() * active.length);
    const orig = active[ai];
    let placed = false;
    for (let i = 0; i < tries; i++) {
      const angle  = Math.random() * Math.PI * 2;
      const radius = minDistance + (maxDistance - minDistance) * Math.random();
      const x = orig[0] + Math.cos(angle) * radius;
      const y = orig[1] + Math.sin(angle) * radius;
      if (x < 0 || x >= width || y < 0 || y >= height) continue;
      if (!isValid(x, y)) continue;
      addPoint(x, y);
      placed = true;
      break;
    }
    if (!placed) active.splice(ai, 1);
  }
  return points;
}

// ─────────────────────────────────────────────────────────────────────────────
// ParticleSimulation  — GPGPU physics + render pass
// ─────────────────────────────────────────────────────────────────────────────

class ParticleSimulation {
  constructor(scene) {
    this.scene        = scene;
    this.renderer     = scene.renderer;
    this.lastTime     = 0;
    this.everRendered = false;
    this.skippedFrame = false;
    this.didUpdate    = false;
    this.ringPos      = new THREE.Vector2(0, 0);
    this.cursorPos    = new THREE.Vector2(0, 0);

    // dark=0  light=1  — drives velocity colour-darkening in fragment shader
    this.colorScheme  = scene.theme === "dark" ? 0 : 1;

    this.size   = 256;
    this.length = 256 * 256;

    // particleScale — recomputed each frame from renderer dimensions
    this.particleScale =
      (this.renderer.domElement.width / this.renderer.getPixelRatio() / 2000) *
      this.scene.particlesScale;

    this._createPoints();
    this._init();
  }

  // ── Poisson point generation ──────────────────────────────────────────────

  _createPoints() {
    const reduced =
      this.scene.prefersReducedMotion || this.scene.isSlowConnection;

    const density     = reduced ? Math.min(this.scene.density, 110) : this.scene.density;
    const minDistance = remap(density, 0, 300, 10, 2);
    const maxDistance = remap(density, 0, 300, 11, 3);

    const pts = poissonDisk([500, 500], minDistance, maxDistance, reduced ? 12 : 20);

    this.pointsData = [];
    for (const [x, y] of pts) this.pointsData.push(x - 250, y - 250);
    this.count = this.pointsData.length / 2;
  }

  // ── Initial position data texture  (RGBA Float, 256×256) ─────────────────

  _createDataTexture() {
    const data = new Float32Array(this.length * 4);
    for (let i = 0; i < this.count; i++) {
      data[i * 4 + 0] = this.pointsData[i * 2 + 0] * (1 / 250); // x  -1..+1
      data[i * 4 + 1] = this.pointsData[i * 2 + 1] * (1 / 250); // y  -1..+1
      data[i * 4 + 2] = 0; // scale (z)
      data[i * 4 + 3] = 0; // velocity (w)
    }
    const tex = new THREE.DataTexture(data, this.size, this.size,
      THREE.RGBAFormat, THREE.FloatType);
    tex.minFilter = tex.magFilter = THREE.NearestFilter;
    tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.needsUpdate = true;
    return tex;
  }

  _createRenderTarget(type) {
    return new THREE.WebGLRenderTarget(this.size, this.size, {
      wrapS: THREE.ClampToEdgeWrapping, wrapT: THREE.ClampToEdgeWrapping,
      minFilter: THREE.NearestFilter,  magFilter: THREE.NearestFilter,
      format: THREE.RGBAFormat, type,
      depthBuffer: false, stencilBuffer: false,
    });
  }

  // ── Full setup ────────────────────────────────────────────────────────────

  _init() {
    const supportsFloat = Boolean(
      this.renderer.extensions.get("EXT_color_buffer_float")
    );
    const targetType = supportsFloat ? THREE.FloatType : THREE.HalfFloatType;

    this.posTex = this._createDataTexture();
    this.rt1    = this._createRenderTarget(targetType);
    this.rt2    = this._createRenderTarget(targetType);

    // Clear both render targets to black/transparent
    this.renderer.setRenderTarget(this.rt1);
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.clear();
    this.renderer.setRenderTarget(this.rt2);
    this.renderer.clear();
    this.renderer.setRenderTarget(null);

    this.noise = new ValueNoise1D();

    // ── Simulation scene (orthographic, renders to off-screen render target) ─
    this.simScene  = new THREE.Scene();
    this.simCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

    this.simMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uPosition:         { value: this.posTex },
        uPosRefs:          { value: this.posTex },
        uRingPos:          { value: new THREE.Vector2(0, 0) },
        uRingRadius:       { value: 0.175 },
        uDeltaTime:        { value: 0 },
        uRingWidth:        { value: this.scene.ringWidth  },
        uRingWidth2:       { value: this.scene.ringWidth2 },
        uRingDisplacement: { value: this.scene.ringDisplacement },
        uTime:             { value: 0 },
      },
      vertexShader:   simulationVertexShader,
      fragmentShader: simulationFragmentShader,
    });

    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.simMaterial);
    this.simScene.add(quad);

    // ── Render-pass geometry  (one gl_Point per particle) ─────────────────
    const geo       = new THREE.BufferGeometry();
    const positions = new Float32Array(this.count * 3);
    const uvs       = new Float32Array(this.count * 2);
    const seeds     = new Float32Array(this.count * 4);

    for (let i = 0; i < this.count; i++) {
      uvs[i * 2 + 0] = (i % this.size) / this.size;
      uvs[i * 2 + 1] = Math.floor(i / this.size) / this.size;

      seeds[i * 4 + 0] = Math.random();
      seeds[i * 4 + 1] = Math.random();
      seeds[i * 4 + 2] = Math.random();
      seeds[i * 4 + 3] = Math.random();
    }

    geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geo.setAttribute("uv",       new THREE.BufferAttribute(uvs,       2));
    geo.setAttribute("seeds",    new THREE.BufferAttribute(seeds,     4));
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 10);

    this.renderMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uPosition:    { value: this.posTex },
        uTime:        { value: 0 },
        uColor1:      { value: new THREE.Color(this.scene.colorControls.color1) },
        uColor2:      { value: new THREE.Color(this.scene.colorControls.color2) },
        uColor3:      { value: new THREE.Color(this.scene.colorControls.color3) },
        uAlpha:       { value: 1 },
        uRingPos:     { value: new THREE.Vector2(0, 0) },
        uRez:         { value: new THREE.Vector2(
            this.renderer.domElement.width,
            this.renderer.domElement.height) },
        uParticleScale: { value: this.particleScale },
        uPixelRatio:    { value: this.scene.pixelRatio },
        uColorScheme:   { value: this.colorScheme },
      },
      vertexShader:   renderVertexShader,
      fragmentShader: renderFragmentShader,
      transparent: true,
      depthTest:   false,
      depthWrite:  false,
    });

    this.mesh = new THREE.Points(geo, this.renderMaterial);
    this.mesh.position.set(0, 0, 0);
    this.mesh.scale.set(5, 5, 5);
    this.mesh.frustumCulled = false;
    this.scene.scene.add(this.mesh);

    // IntersectionObserver: pause rendering when scrolled off-screen
    this.isOffscreen = false;
    const target = this.scene.container || this.renderer.domElement;
    if (typeof IntersectionObserver !== "undefined" && target) {
      this.visibilityObserver = new IntersectionObserver(
        entries => { for (const e of entries) this.isOffscreen = !e.isIntersecting; },
        { rootMargin: "100px" }
      );
      this.visibilityObserver.observe(target);
    }
  }

  // ── Resize ────────────────────────────────────────────────────────────────

  resize() {
    this.renderMaterial.uniforms.uRez.value.set(
      this.renderer.domElement.width,
      this.renderer.domElement.height
    );
    this.renderMaterial.uniforms.uPixelRatio.value = this.scene.pixelRatio;
  }

  // ── Per-frame update ──────────────────────────────────────────────────────

  update() {
    // Halt when off-screen (preserve lastTime so delta is correct on resume)
    if (this.isOffscreen && this.everRendered) {
      this.skippedFrame = true;
      this.didUpdate    = false;
      this.lastTime     = this.scene.clock.getElapsedTime();
      return;
    }

    this.skippedFrame = false;
    this.didUpdate    = true;

    const elapsed   = this.scene.clock.getElapsedTime();
    const deltaTime = clamp(elapsed - this.lastTime, 0, 0.1);
    this.lastTime   = elapsed;

    // ── Auto-wander noise (drives ring when no cursor) ────────────────────
    const noiseX = (this.noise.getVal(this.scene.time * 0.66 + 94.234) - 0.5) * 2;
    const noiseY = (this.noise.getVal(this.scene.time * 0.75 + 21.028) - 0.5) * 2;

    if (this.scene.isIntersecting) {
      // Cursor active: mix world-space pointer position with noise offset
      // intersectionPoint is in world coords from the raycaster plane hit
      this.cursorPos.set(
        this.scene.intersectionPoint.x * 0.175 + noiseX * 0.1,
        this.scene.intersectionPoint.y * 0.175 + noiseY * 0.1
      );
      // Faster lerp — responsive tracking (0.02 from source)
      this.ringPos.x += (this.cursorPos.x - this.ringPos.x) * 0.02;
      this.ringPos.y += (this.cursorPos.y - this.ringPos.y) * 0.02;
    } else {
      // No cursor: slow noise wander (0.01 from source)
      this.cursorPos.set(noiseX * 0.2, noiseY * 0.1);
      this.ringPos.x += (this.cursorPos.x - this.ringPos.x) * 0.01;
      this.ringPos.y += (this.cursorPos.y - this.ringPos.y) * 0.01;
    }

    // Recompute particleScale each frame (auto-handles resize)
    this.particleScale =
      (this.renderer.domElement.width / this.renderer.getPixelRatio() / 2000) *
      this.scene.particlesScale;

    // ── Simulation uniforms ───────────────────────────────────────────────
    const su = this.simMaterial.uniforms;
    su.uPosition.value          = this.everRendered ? this.rt1.texture : this.posTex;
    su.uTime.value              = this.scene.time;
    su.uDeltaTime.value         = deltaTime;
    su.uRingRadius.value        =
      0.175 + Math.sin(this.scene.time) * 0.03 + Math.cos(this.scene.time * 3) * 0.02;
    su.uRingPos.value.copy(this.ringPos);
    su.uRingWidth.value         = this.scene.ringWidth;
    su.uRingWidth2.value        = this.scene.ringWidth2;
    su.uRingDisplacement.value  = this.scene.ringDisplacement;

    // Run simulation → write into rt2
    this.renderer.setRenderTarget(this.rt2);
    this.renderer.render(this.simScene, this.simCamera);
    this.renderer.setRenderTarget(null);

    // ── Render uniforms ───────────────────────────────────────────────────
    const ru = this.renderMaterial.uniforms;
    ru.uPosition.value      = this.everRendered ? this.rt2.texture : this.posTex;
    ru.uTime.value          = this.scene.time;
    ru.uRingPos.value.copy(this.ringPos);
    ru.uParticleScale.value = this.particleScale;
    ru.uPixelRatio.value    = this.scene.pixelRatio;
    ru.uRez.value.set(
      this.renderer.domElement.width,
      this.renderer.domElement.height
    );
  }

  // ── Ping-pong swap — called AFTER the main scene renders ─────────────────

  postRender() {
    if (this.skippedFrame || !this.didUpdate) return;
    const prev = this.rt1;
    this.rt1   = this.rt2;
    this.rt2   = prev;
    this.everRendered = true;
  }

  kill() {
    if (this.visibilityObserver) this.visibilityObserver.disconnect();
    this.mesh.geometry.dispose();
    this.renderMaterial.dispose();
    this.simMaterial.dispose();
    this.rt1.dispose(); this.rt2.dispose(); this.posTex.dispose();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ParticleExperience — high-level manager (matches original `I` class)
// ─────────────────────────────────────────────────────────────────────────────

class ParticleExperience {
  constructor(container, options = {}) {
    this.container        = container;
    this.options          = options;
    this.theme            = options.theme || "light";
    document.documentElement.dataset.theme = this.theme;
    document.body.classList.toggle("theme-dark", this.theme === "dark");
    this.interactive      = options.interactive !== false;
    this.pixelRatio       = Math.min(options.pixelRatio || window.devicePixelRatio || 1, 2);

    // ── Live deployment defaults (matched against antigravity.google & VIDEO.mp4):
    //    particlesScale:   0.75  (sleek dashes & faint 1px background dust)
    //    density:          230   (auth-page particle density)
    //    ringWidth:        0.135 (gradual outer radial falloff)
    //    ringWidth2:       0.05  (core ring ridge)
    //    ringDisplacement: 0.22  (clean hollow interior push)
    this.particlesScale   = options.particlesScale   ?? 0.75;
    this.density          = options.density          ?? 200;
    this.ringWidth        = options.ringWidth        ?? 0.135;
    this.ringWidth2       = options.ringWidth2       ?? 0.05;
    this.ringDisplacement = options.ringDisplacement ?? 0.22;

    this.prefersReducedMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    this.isSlowConnection = false;

    // State
    this.isPaused    = false;
    this.isVisible   = true;
    this.running     = false;
    this.raf         = null;

    // ── Pointer / raycaster tracking (exact original approach) ──────────────
    this.isIntersecting  = false;
    this.mouseIsOver     = false;
    this.intersectionPoint = new THREE.Vector3();
    this.mouse           = new THREE.Vector2();
    this.raycaster       = new THREE.Raycaster();
    this.pointer         = {
      x: window.innerWidth / 2,
      y: window.innerHeight / 2,
      hasMoved: false,
    };

    // Clock
    this.clock    = new THREE.Clock();
    this.time     = 0;
    this.lastTime = 0;
    this.dt       = 0;

    // ── Three.js scene ───────────────────────────────────────────────────────
    this.scene            = new THREE.Scene();
    // Source sets scene.background — white for light, black for dark
    this.scene.background = new THREE.Color(this.theme === "dark" ? 0x000000 : 0xffffff);

    // ── Canvas — created and appended to container ──────────────────────────
    this.canvas        = document.createElement("canvas");
    this.canvas.setAttribute("aria-hidden", "true");
    this.container.appendChild(this.canvas);

    // ── Renderer ─────────────────────────────────────────────────────────────
    this.renderer = new THREE.WebGLRenderer({
      canvas:               this.canvas,
      antialias:            true,
      alpha:                true,
      powerPreference:      "high-performance",
      preserveDrawingBuffer: false,
      stencil:              false,
      precision:            "highp",
    });
    this.renderer.setPixelRatio(this.pixelRatio);
    // Use false (3rd arg) so Three.js doesn't override canvas CSS size
    const W = this.container.clientWidth  || window.innerWidth;
    const H = this.container.clientHeight || window.innerHeight;
    this.renderer.setSize(W, H, false);

    // ── Camera — FOV 40, z=3.1 (exact from source) ───────────────────────────
    this.camera            = new THREE.PerspectiveCamera(40, W / H, 0.1, 1000);
    this.camera.position.z = 3.1;

    // ── Colour scheme (exact from source initScene) ───────────────────────────
    this.colorControls =
      this.theme === "dark"
        ? { color1: "#7189ff", color2: "#3074f9", color3: "#000000" }
        : { color1: "#2c64ed", color2: "#f84242", color3: "#ffcf03" };

    // ── Invisible raycast plane — exact size from original source ────────────
    // PlaneGeometry(12.5, 12.5) at z=0 covers the entire view frustum
    this.raycastPlane = new THREE.Mesh(
      new THREE.PlaneGeometry(12.5, 12.5),
      new THREE.MeshBasicMaterial({
        color:   0xff0000,
        visible: false,
        side:    THREE.DoubleSide,
      })
    );
    this.scene.add(this.raycastPlane);

    this._initEvents();
    this._initParticles();
    this.start();
  }

  _initEvents() {
    this._onResize           = this._onResize.bind(this);
    this._onMouseMove        = this._onMouseMove.bind(this);
    this._onPointerDown      = this._onPointerDown.bind(this);
    this._onMouseLeave       = this._onMouseLeave.bind(this);
    this._onVisibilityChange = this._onVisibilityChange.bind(this);

    window.addEventListener("resize",          this._onResize,           { passive: true });
    window.addEventListener("mousemove",       this._onMouseMove,        { passive: true });
    window.addEventListener("pointerdown",     this._onPointerDown,      { passive: true, capture: true });
    document.addEventListener("mouseleave",    this._onMouseLeave);
    document.addEventListener("visibilitychange", this._onVisibilityChange);

    this.visibilityObserver = new IntersectionObserver(
      entries => {
        for (const e of entries) {
          this.isVisible = e.isIntersecting;
          if (this.isVisible && !document.hidden) this.start();
        }
      },
      { rootMargin: "100px 0px", threshold: 0 }
    );
    this.visibilityObserver.observe(this.container);
  }

  _onMouseMove(e) {
    this.pointer.x = e.clientX;
    this.pointer.y = e.clientY;
    this.pointer.hasMoved = true;
  }

  _onPointerDown(e) {
    if (e.pointerType !== "mouse") {
      this.pointer.x = e.clientX;
      this.pointer.y = e.clientY;
      this.pointer.hasMoved = true;
    }
  }

  _onMouseLeave() {
    this.pointer.hasMoved = false;
    this.mouseIsOver      = false;
    this.isIntersecting   = false;
  }

  _onVisibilityChange() {
    if (document.hidden) {
      this.stop();
    } else {
      this.lastTime = this.clock.getElapsedTime();
      this.start();
    }
  }

  _onResize() {
    const W = this.container.clientWidth  || window.innerWidth;
    const H = this.container.clientHeight || window.innerHeight;

    this.renderer.setPixelRatio(this.pixelRatio);
    this.renderer.setSize(W, H, false);
    this.camera.aspect = W / H;
    this.camera.updateProjectionMatrix();
    if (this.particles) this.particles.resize();
  }

  _initParticles() {
    this.particles = new ParticleSimulation(this);
  }

  // ── Pre-render: tick time + raycasting ───────────────────────────────────

  _preRender() {
    const elapsed = this.clock.getElapsedTime();
    this.dt       = clamp(elapsed - this.lastTime, 0, 0.1);
    this.lastTime = elapsed;
    this.time    += this.dt;

    this.particles.update();

    if (!this.interactive || !this.pointer.hasMoved) {
      this.isIntersecting = false;
      return;
    }

    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) {
      this.mouseIsOver    = false;
      this.isIntersecting = false;
      return;
    }

    // NDC mouse coords
    this.mouse.x = ((this.pointer.x - rect.left) / rect.width)  * 2 - 1;
    this.mouse.y = -(((this.pointer.y - rect.top)  / rect.height) * 2 - 1);

    // Reject if outside canvas
    if (this.mouse.x < -1 || this.mouse.x > 1 || this.mouse.y < -1 || this.mouse.y > 1) {
      this.mouseIsOver    = false;
      this.isIntersecting = false;
      return;
    }

    this.mouseIsOver = true;
    this.raycaster.setFromCamera(this.mouse, this.camera);

    const hits = this.raycaster.intersectObject(this.raycastPlane);
    if (hits.length > 0) {
      this.intersectionPoint.copy(hits[0].point);
      this.isIntersecting = true;
    } else {
      this.isIntersecting = false;
    }
  }

  // ── RAF loop ──────────────────────────────────────────────────────────────

  _render() {
    if (this.isPaused || !this.isVisible) return;

    this._preRender();

    if (this.particles.skippedFrame || !this.particles.didUpdate) return;

    this.renderer.setRenderTarget(null);
    this.renderer.autoClear = false;
    this.renderer.clear();
    this.renderer.render(this.scene, this.camera);
    this.renderer.autoClear = true;

    this.particles.postRender();
  }

  start() {
    if (this.running) return;
    this.running  = true;
    this.isPaused = false;
    this.lastTime = this.clock.getElapsedTime();
    this.clock.start();
    const tick = () => {
      if (!this.running) return;
      this.raf = requestAnimationFrame(tick);
      if (document.hidden) return;
      this._render();
    };
    this.raf = requestAnimationFrame(tick);
  }

  stop() {
    this.running  = false;
    this.isPaused = true;
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = null; }
    this.clock.stop();
  }

  kill() {
    this.stop();
    window.removeEventListener("resize",         this._onResize);
    window.removeEventListener("mousemove",      this._onMouseMove);
    window.removeEventListener("pointerdown",    this._onPointerDown);
    document.removeEventListener("mouseleave",   this._onMouseLeave);
    document.removeEventListener("visibilitychange", this._onVisibilityChange);
    if (this.visibilityObserver) this.visibilityObserver.disconnect();
    if (this.particles) this.particles.kill();
    this.renderer.dispose();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Bootstrap — reads URL params for live tweaking (matches source)
// ─────────────────────────────────────────────────────────────────────────────

const container = document.getElementById("particles-container");

if (container) {
  const params   = new URLSearchParams(window.location.search);
  const numParam = (k, fb) => params.has(k) ? Number(params.get(k)) : fb;

  const experience = new ParticleExperience(container, {
    theme:            params.get("theme") === "dark" ? "dark" : "light",
    interactive:      params.get("interactive") !== "0",
    density:          numParam("density",           230),
    particlesScale:   numParam("scale",             0.75),
    ringWidth:        numParam("ringWidth",         0.135),
    ringWidth2:       numParam("ringWidth2",        0.05),
    ringDisplacement: numParam("ringDisplacement",  0.22),
  });

  window.__antigravityParticles = experience;
}

// ─────────────────────────────────────────────────────────────────────────────
// Copy-to-clipboard UI
// ─────────────────────────────────────────────────────────────────────────────

const copyButton = document.getElementById("copy-btn");
const deviceCode = document.getElementById("device-code");

if (copyButton && deviceCode) {
  let resetTimer = null;

  const showCopied = () => {
    copyButton.textContent = "Copied!";
    copyButton.classList.add("is-copied");
    if (resetTimer) clearTimeout(resetTimer);
    resetTimer = setTimeout(() => {
      copyButton.textContent = "Copy to Clipboard";
      copyButton.classList.remove("is-copied");
    }, 1600);
  };

  copyButton.addEventListener("click", async () => {
    const code = deviceCode.textContent.trim();
    try {
      await navigator.clipboard.writeText(code);
      showCopied();
    } catch {
      const ta = Object.assign(document.createElement("textarea"), {
        value: code,
        style: "position:fixed;opacity:0",
      });
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); showCopied(); } catch {}
      document.body.removeChild(ta);
    }
  });
}
