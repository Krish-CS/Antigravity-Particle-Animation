import * as THREE from "./vendor/three.module.js";
import {
  simulationVertexShader,
  simulationFragmentShader,
  renderVertexShader,
  renderFragmentShader,
} from "./shaders.js";

THREE.ColorManagement.enabled = false;

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
const remap = (value, inMin, inMax, outMin, outMax) =>
  ((value - inMin) * (outMax - outMin)) / (inMax - inMin) + outMin;

class ValueNoise1D {
  constructor() {
    this.MAX_VERTICES = 256;
    this.MAX_VERTICES_MASK = this.MAX_VERTICES - 1;
    this.amplitude = 1;
    this.scale = 1;
    this.values = new Float32Array(this.MAX_VERTICES);
    for (let i = 0; i < this.MAX_VERTICES; i++) {
      this.values[i] = Math.random();
    }
  }

  lerp(a, b, t) {
    return a * (1 - t) + b * t;
  }

  getVal(x) {
    const scaled = x * this.scale;
    const cell = Math.floor(scaled);
    const local = scaled - cell;
    const smooth = local * local * (3 - 2 * local);
    const a = cell & this.MAX_VERTICES_MASK;
    const b = (a + 1) & this.MAX_VERTICES_MASK;
    return this.lerp(this.values[a], this.values[b], smooth) * this.amplitude;
  }
}

function poissonDisk(shape, minDistance, maxDistance, tries, rng = Math.random) {
  const width = shape[0];
  const height = shape[1];
  const cellSize = minDistance / Math.SQRT2;
  const gridWidth = Math.ceil(width / cellSize);
  const gridHeight = Math.ceil(height / cellSize);
  const grid = new Int32Array(gridWidth * gridHeight).fill(-1);
  const points = [];
  const active = [];
  const squaredMinDistance = minDistance * minDistance;

  const addPoint = (x, y) => {
    points.push([x, y]);
    const gx = Math.floor(x / cellSize);
    const gy = Math.floor(y / cellSize);
    grid[gy * gridWidth + gx] = points.length - 1;
    active.push([x, y]);
  };

  const isValid = (x, y) => {
    const gx = Math.floor(x / cellSize);
    const gy = Math.floor(y / cellSize);
    const minX = Math.max(0, gx - 2);
    const maxX = Math.min(gridWidth - 1, gx + 2);
    const minY = Math.max(0, gy - 2);
    const maxY = Math.min(gridHeight - 1, gy + 2);
    for (let yy = minY; yy <= maxY; yy++) {
      for (let xx = minX; xx <= maxX; xx++) {
        const index = grid[yy * gridWidth + xx];
        if (index < 0) continue;
        const point = points[index];
        const dx = point[0] - x;
        const dy = point[1] - y;
        if (dx * dx + dy * dy < squaredMinDistance) return false;
      }
    }
    return true;
  };

  addPoint(rng() * width, rng() * height);

  while (active.length > 0) {
    const activeIndex = Math.floor(rng() * active.length);
    const origin = active[activeIndex];
    let placed = false;

    for (let attempt = 0; attempt < tries; attempt++) {
      const angle = rng() * Math.PI * 2;
      const radius = minDistance + (maxDistance - minDistance) * rng();
      const x = origin[0] + Math.cos(angle) * radius;
      const y = origin[1] + Math.sin(angle) * radius;
      if (x < 0 || x >= width || y < 0 || y >= height) continue;
      if (!isValid(x, y)) continue;
      addPoint(x, y);
      placed = true;
      break;
    }

    if (!placed) active.splice(activeIndex, 1);
  }

  return points;
}

class ParticleSimulation {
  constructor(scene) {
    this.scene = scene;
    this.renderer = scene.renderer;
    this.camera = scene.camera;
    this.lastTime = 0;
    this.everRendered = false;
    this.ringPos = new THREE.Vector2(0, 0);
    this.cursorPos = new THREE.Vector2(0, 0);
    this.colorScheme = scene.theme === "dark" ? 0 : 1;
    this.size = 256;
    this.length = this.size * this.size;
    this.particleScale =
      (this.renderer.domElement.width / this.renderer.getPixelRatio() / 2000) *
      this.scene.particlesScale;

    this.createPoints();
    this.init();
  }

  createPoints() {
    const reduced =
      this.scene.isSlowConnection ||
      this.scene.prefersReducedMotion ||
      (typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches);

    const density = reduced ? Math.min(this.scene.density, 110) : this.scene.density;
    const minDistance = remap(density, 0, 300, 10, 2);
    const maxDistance = remap(density, 0, 300, 11, 3);
    const points = poissonDisk(
      [500, 500],
      minDistance,
      maxDistance,
      reduced ? 12 : 20
    );

    this.pointsData = [];
    for (let i = 0; i < points.length; i++) {
      this.pointsData.push(points[i][0] - 250, points[i][1] - 250);
    }
    this.count = this.pointsData.length / 2;
  }

  createDataTexturePosition() {
    const data = new Float32Array(this.length * 4);
    for (let i = 0; i < this.count; i++) {
      const offset = i * 4;
      data[offset + 0] = this.pointsData[i * 2 + 0] * (1 / 250);
      data[offset + 1] = this.pointsData[i * 2 + 1] * (1 / 250);
      data[offset + 2] = 0;
      data[offset + 3] = 0;
    }

    const texture = new THREE.DataTexture(
      data,
      this.size,
      this.size,
      THREE.RGBAFormat,
      THREE.FloatType
    );
    texture.minFilter = THREE.NearestFilter;
    texture.magFilter = THREE.NearestFilter;
    texture.wrapS = THREE.ClampToEdgeWrapping;
    texture.wrapT = THREE.ClampToEdgeWrapping;
    texture.needsUpdate = true;
    return texture;
  }

  createRenderTarget(type) {
    return new THREE.WebGLRenderTarget(this.size, this.size, {
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      format: THREE.RGBAFormat,
      type,
      depthBuffer: false,
      stencilBuffer: false,
    });
  }

  init() {
    const gl = this.renderer.getContext();
    const supportsFloatTargets = Boolean(
      this.renderer.extensions.get("EXT_color_buffer_float")
    );
    const targetType = supportsFloatTargets ? THREE.FloatType : THREE.HalfFloatType;

    this.posTex = this.createDataTexturePosition();
    this.rt1 = this.createRenderTarget(targetType);
    this.rt2 = this.createRenderTarget(targetType);

    this.renderer.setRenderTarget(this.rt1);
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.clear();
    this.renderer.setRenderTarget(this.rt2);
    this.renderer.clear();
    this.renderer.setRenderTarget(null);

    this.noise = new ValueNoise1D();

    this.simScene = new THREE.Scene();
    this.simCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

    this.simMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uPosition: { value: this.posTex },
        uPosRefs: { value: this.posTex },
        uRingPos: { value: new THREE.Vector2(0, 0) },
        uRingRadius: { value: 0.2 },
        uDeltaTime: { value: 0 },
        uRingWidth: { value: 0.05 },
        uRingWidth2: { value: 0.015 },
        uRingDisplacement: { value: this.scene.ringDisplacement },
        uTime: { value: 0 },
      },
      vertexShader: simulationVertexShader,
      fragmentShader: simulationFragmentShader,
    });

    const simQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.simMaterial);
    this.simScene.add(simQuad);

    const geometry = new THREE.BufferGeometry();
    const positions = new Float32Array(this.count * 3);
    const uvs = new Float32Array(this.count * 2);
    const seeds = new Float32Array(this.count * 4);

    for (let i = 0; i < this.count; i++) {
      const x = i % this.size;
      const y = Math.floor(i / this.size);
      uvs[i * 2 + 0] = x / this.size;
      uvs[i * 2 + 1] = y / this.size;

      seeds[i * 4 + 0] = Math.random();
      seeds[i * 4 + 1] = Math.random();
      seeds[i * 4 + 2] = Math.random();
      seeds[i * 4 + 3] = Math.random();
    }

    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
    geometry.setAttribute("seeds", new THREE.BufferAttribute(seeds, 4));
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 10);

    this.renderMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uPosition: { value: this.posTex },
        uTime: { value: 0 },
        uColor1: { value: new THREE.Color(this.scene.colorControls.color1) },
        uColor2: { value: new THREE.Color(this.scene.colorControls.color2) },
        uColor3: { value: new THREE.Color(this.scene.colorControls.color3) },
        uAlpha: { value: 1 },
        uRingPos: { value: new THREE.Vector2(0, 0) },
        uRez: {
          value: new THREE.Vector2(
            this.renderer.domElement.width,
            this.renderer.domElement.height
          ),
        },
        uParticleScale: { value: this.particleScale },
        uPixelRatio: { value: this.scene.pixelRatio },
        uColorScheme: { value: this.colorScheme },
      },
      vertexShader: renderVertexShader,
      fragmentShader: renderFragmentShader,
      transparent: true,
      depthTest: false,
      depthWrite: false,
    });

    this.mesh = new THREE.Points(geometry, this.renderMaterial);
    this.mesh.position.set(0, 0, 0);
    this.mesh.scale.set(5, 5, 5);
    this.mesh.frustumCulled = false;
    this.scene.scene.add(this.mesh);

    this.isOffscreen = false;
    const observeTarget = this.scene.container || this.renderer.domElement;
    if (typeof IntersectionObserver !== "undefined" && observeTarget) {
      this.visibilityObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            this.isOffscreen = !entry.isIntersecting;
          }
        },
        { rootMargin: "100px" }
      );
      this.visibilityObserver.observe(observeTarget);
    }
  }

  resize() {
    this.renderMaterial.uniforms.uRez.value.set(
      this.renderer.domElement.width,
      this.renderer.domElement.height
    );
    this.renderMaterial.uniforms.uPixelRatio.value = this.scene.pixelRatio;
  }

  update() {
    if (this.isOffscreen && this.everRendered) {
      this.skippedFrame = true;
      this.didUpdate = false;
      this.lastTime = this.scene.clock.getElapsedTime();
      return;
    }

    this.skippedFrame = false;
    this.didUpdate = true;

    const elapsed = this.scene.clock.getElapsedTime();
    const deltaTime = clamp(elapsed - this.lastTime, 0, 0.1);
    this.lastTime = elapsed;

    const noiseX = (this.noise.getVal(this.scene.time * 0.66 + 94.234) - 0.5) * 2;
    const noiseY = (this.noise.getVal(this.scene.time * 0.75 + 21.028) - 0.5) * 2;

    this.cursorPos.set(noiseX * 0.2, noiseY * 0.1);

    if (this.scene.isIntersecting) {
      this.cursorPos.set(
        this.scene.intersectionPoint.x * 0.175 + noiseX * 0.1,
        this.scene.intersectionPoint.y * 0.175 + noiseY * 0.1
      );
      this.ringPos.set(
        this.ringPos.x + (this.cursorPos.x - this.ringPos.x) * 0.02,
        this.ringPos.y + (this.cursorPos.y - this.ringPos.y) * 0.02
      );
    } else {
      this.ringPos.set(
        this.ringPos.x + (this.cursorPos.x - this.ringPos.x) * 0.01,
        this.ringPos.y + (this.cursorPos.y - this.ringPos.y) * 0.01
      );
    }

    this.particleScale =
      (this.renderer.domElement.width /
        this.renderer.getPixelRatio() /
        2000) *
      this.scene.particlesScale;

    const simUniforms = this.simMaterial.uniforms;
    simUniforms.uPosition.value = this.everRendered ? this.rt1.texture : this.posTex;
    simUniforms.uTime.value = this.scene.time;
    simUniforms.uDeltaTime.value = deltaTime;
    simUniforms.uRingRadius.value =
      0.175 + Math.sin(this.scene.time * 1) * 0.03 + Math.cos(this.scene.time * 3) * 0.02;
    simUniforms.uRingPos.value.copy(this.ringPos);
    simUniforms.uRingWidth.value = this.scene.ringWidth;
    simUniforms.uRingWidth2.value = this.scene.ringWidth2;
    simUniforms.uRingDisplacement.value = this.scene.ringDisplacement;

    this.renderer.setRenderTarget(this.rt2);
    this.renderer.render(this.simScene, this.simCamera);
    this.renderer.setRenderTarget(null);

    const renderUniforms = this.renderMaterial.uniforms;
    renderUniforms.uPosition.value = this.everRendered ? this.rt2.texture : this.posTex;
    renderUniforms.uTime.value = this.scene.time;
    renderUniforms.uRingPos.value.copy(this.ringPos);
    renderUniforms.uParticleScale.value = this.particleScale;
    renderUniforms.uPixelRatio.value = this.scene.pixelRatio;
    renderUniforms.uRez.value.set(
      this.renderer.domElement.width,
      this.renderer.domElement.height
    );
  }

  postRender() {
    if (this.skippedFrame || this.didUpdate === false) return;
    const previous = this.rt1;
    this.rt1 = this.rt2;
    this.rt2 = previous;
    this.everRendered = true;
  }

  kill() {
    if (this.visibilityObserver) {
      this.visibilityObserver.disconnect();
      this.visibilityObserver = null;
    }
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
    this.rt1.dispose();
    this.rt2.dispose();
    this.posTex.dispose();
    this.simMaterial.dispose();
    this.renderMaterial.dispose();
  }
}

class ParticleExperience {
  constructor(container, options = {}) {
    this.container = container;
    this.options = options;
    this.theme = options.theme || "light";
    this.interactive = options.interactive !== false;
    this.pixelRatio = Math.min(options.pixelRatio || window.devicePixelRatio || 1, 2);
    this.particlesScale = options.particlesScale || 0.75;
    this.density = options.density || 200;
    this.ringWidth = options.ringWidth || 0.15;
    this.ringWidth2 = options.ringWidth2 || 0.05;
    this.ringDisplacement = options.ringDisplacement || 0.15;
    this.prefersReducedMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    this.isSlowConnection = false;
    this.isPaused = false;
    this.isVisible = true;
    this.isIntersecting = false;
    this.mouseIsOver = false;
    this.intersectionPoint = new THREE.Vector3();
    this.mouse = new THREE.Vector2();
    this.raycaster = new THREE.Raycaster();
    this.pointer = {
      x: window.innerWidth / 2,
      y: window.innerHeight / 2,
      hasMoved: false,
    };
    this.clock = new THREE.Clock();
    this.time = 0;
    this.lastTime = 0;
    this.dt = 0;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(this.theme === "dark" ? 0x000000 : 0xffffff);

    this.canvas = document.createElement("canvas");
    this.canvas.setAttribute("aria-hidden", "true");
    this.container.appendChild(this.canvas);

    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: true,
      alpha: true,
      powerPreference: "high-performance",
      preserveDrawingBuffer: false,
      stencil: false,
      precision: "highp",
    });
    this.renderer.setPixelRatio(this.pixelRatio);
    this.renderer.setSize(
      this.container.clientWidth || window.innerWidth,
      this.container.clientHeight || window.innerHeight,
      false
    );

    this.camera = new THREE.PerspectiveCamera(
      40,
      (this.container.clientWidth || window.innerWidth) /
        (this.container.clientHeight || window.innerHeight),
      0.1,
      1000
    );
    this.camera.position.z = 3.1;

    this.initScene();
    this.initEvents();

    this.raycastPlane = new THREE.Mesh(
      new THREE.PlaneGeometry(12.5, 12.5),
      new THREE.MeshBasicMaterial({
        color: 0xff0000,
        visible: false,
        side: THREE.DoubleSide,
      })
    );
    this.scene.add(this.raycastPlane);

    this.initParticles();
    this.start();
  }

  initScene() {
    this.colorControls = {
      color1: this.theme === "dark" ? "#7189ff" : "#2c64ed",
      color2: this.theme === "dark" ? "#3074f9" : "#f84242",
      color3: this.theme === "dark" ? "#000000" : "#ffcf03",
    };
  }

  initEvents() {
    this.onWindowResize = this.onWindowResize.bind(this);
    this.onMouseMove = this.onMouseMove.bind(this);
    this.onPointerDown = this.onPointerDown.bind(this);
    this.onVisibilityChange = this.onVisibilityChange.bind(this);

    window.addEventListener("resize", this.onWindowResize, { passive: true });
    window.addEventListener("mousemove", this.onMouseMove, { passive: true });
    window.addEventListener("pointerdown", this.onPointerDown, {
      passive: true,
      capture: true,
    });
    document.addEventListener("visibilitychange", this.onVisibilityChange);

    this.visibilityObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          this.isVisible = entry.isIntersecting;
          if (this.isVisible && !document.hidden) this.start();
        }
      },
      { root: null, rootMargin: "100px 0px", threshold: 0 }
    );
    this.visibilityObserver.observe(this.container);
  }

  onMouseMove(event) {
    this.pointer.x = event.clientX;
    this.pointer.y = event.clientY;
    this.pointer.hasMoved = true;
  }

  onPointerDown(event) {
    if (event.pointerType !== "mouse") {
      this.pointer.x = event.clientX;
      this.pointer.y = event.clientY;
      this.pointer.hasMoved = true;
    }
  }

  onVisibilityChange() {
    if (document.hidden) {
      this.stop();
    } else {
      this.lastTime = this.clock.getElapsedTime();
      this.start();
    }
  }

  onWindowResize() {
    const width = this.container.clientWidth || window.innerWidth;
    const height = this.container.clientHeight || window.innerHeight;

    this.renderer.setPixelRatio(this.pixelRatio);
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    if (this.particles) this.particles.resize();
  }

  initParticles() {
    this.particles = new ParticleSimulation(this);
  }

  preRender() {
    const elapsed = this.clock.getElapsedTime();
    this.dt = clamp(elapsed - this.lastTime, 0, 0.1);
    this.lastTime = elapsed;
    this.time += this.dt;

    this.particles.update();

    if (!this.interactive) {
      this.isIntersecting = false;
      return;
    }

    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) {
      this.mouseIsOver = false;
      this.isIntersecting = false;
      return;
    }

    this.mouse.x = ((this.pointer.x - rect.left) / rect.width) * 2 - 1;
    this.mouse.y = -(((this.pointer.y - rect.top) / rect.height) * 2 - 1);

    if (this.mouse.x < -1 || this.mouse.x > 1 || this.mouse.y < -1 || this.mouse.y > 1) {
      this.mouseIsOver = false;
      this.isIntersecting = false;
      return;
    }

    this.mouseIsOver = true;
    this.raycaster.setFromCamera(this.mouse, this.camera);

    const intersections = this.raycaster.intersectObject(this.raycastPlane);
    if (intersections.length > 0) {
      this.intersectionPoint.copy(intersections[0].point);
      this.isIntersecting = true;
    } else {
      this.isIntersecting = false;
    }
  }

  render() {
    if (this.isPaused || !this.isVisible) return;

    this.preRender();
    if (this.particles.skippedFrame || this.particles.didUpdate === false) return;

    this.renderer.setRenderTarget(null);
    this.renderer.autoClear = false;
    this.renderer.clear();
    this.renderer.render(this.scene, this.camera);
    this.renderer.autoClear = true;

    this.particles.postRender();
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.isPaused = false;
    this.lastTime = this.clock.getElapsedTime();
    this.clock.start();

    const tick = () => {
      if (!this.running) return;
      this.raf = requestAnimationFrame(tick);
      if (document.hidden) return;
      this.render();
    };

    this.raf = requestAnimationFrame(tick);
  }

  stop() {
    this.running = false;
    this.isPaused = true;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = null;
    this.clock.stop();
  }
}

const container = document.getElementById("particles-container");

if (container) {
  const params = new URLSearchParams(window.location.search);
  const numberParam = (name, fallback) =>
    params.has(name) ? Number(params.get(name)) : fallback;

  const experience = new ParticleExperience(container, {
    theme: params.get("theme") === "dark" ? "dark" : "light",
    interactive: params.get("interactive") !== "0",
    density: numberParam("density", 230),
    particlesScale: numberParam("scale", 0.75),
    ringWidth: numberParam("ringWidth", 0.15),
    ringWidth2: numberParam("ringWidth2", 0.05),
    ringDisplacement: numberParam("ringDisplacement", 0.15),
  });

  window.__antigravityParticles = experience;
}

const copyButton = document.getElementById("copy-btn");
const deviceCode = document.getElementById("device-code");

if (copyButton && deviceCode) {
  let resetTimer = null;

  const showCopied = () => {
    copyButton.textContent = "Copied";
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
    } catch (error) {
      const textarea = document.createElement("textarea");
      textarea.value = code;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      try {
        document.execCommand("copy");
        showCopied();
      } catch (fallbackError) {
        deviceCode.style.userSelect = "text";
      }
      document.body.removeChild(textarea);
    }
  });
}
