import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { GPUComputationRenderer } from "three/addons/misc/GPUComputationRenderer.js";

const SETTINGS = {
  density: 250,
  particlesScale: 0.72,
  ringWidth: 0.006,
  ringWidth2: 0.107,
  ringDisplacement: 0.62,
  textureSize: 192
};

const noiseSource = `
  float hash31(vec3 p) {
    p = fract(p * 0.1031);
    p += dot(p, p.yzx + 33.33);
    return fract((p.x + p.y) * p.z) * 2.0 - 1.0;
  }

  float valueNoise(vec3 p) {
    vec3 cell = floor(p);
    vec3 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float a = mix(hash31(cell), hash31(cell + vec3(1.0, 0.0, 0.0)), f.x);
    float b = mix(hash31(cell + vec3(0.0, 1.0, 0.0)), hash31(cell + vec3(1.0, 1.0, 0.0)), f.x);
    float c = mix(hash31(cell + vec3(0.0, 0.0, 1.0)), hash31(cell + vec3(1.0, 0.0, 1.0)), f.x);
    float d = mix(hash31(cell + vec3(0.0, 1.0, 1.0)), hash31(cell + vec3(1.0, 1.0, 1.0)), f.x);
    return mix(mix(a, b, f.y), mix(c, d, f.y), f.z);
  }
`;

const simulationShader = `
  uniform sampler2D uPosRefs;
  uniform float uParticleCount;
  uniform vec2 uRingPos;
  uniform float uTime;
  uniform float uRingRadius;
  uniform float uRingWidth;
  uniform float uRingWidth2;
  uniform float uRingDisplacement;
  ${noiseSource}

  void main() {
    vec2 texel = floor(gl_FragCoord.xy);
    float particleIndex = texel.y * resolution.x + texel.x;
    if (particleIndex >= uParticleCount) {
      gl_FragColor = vec4(0.0);
      return;
    }

    vec2 uv = gl_FragCoord.xy / resolution.xy;
    vec4 previous = texture2D(texturePosition, uv);
    vec2 reference = texture2D(uPosRefs, uv).xy;
    float time = uTime * 0.5;

    vec2 current = reference;
    vec2 position = previous.xy * 0.8;
    float distanceToRing = distance(current, uRingPos);
    float noise0 = valueNoise(vec3(current * 0.2 + vec2(18.4924, 72.9744), time * 0.5));
    float noisyDistance = distance(current + vec2(noise0 * 0.005), uRingPos);

    float ring = smoothstep(uRingRadius - (uRingWidth * 2.0), uRingRadius, distanceToRing)
               - smoothstep(uRingRadius, uRingRadius + uRingWidth, noisyDistance);
    float innerRing = smoothstep(uRingRadius - (uRingWidth2 * 2.0), uRingRadius, distanceToRing)
                    - smoothstep(uRingRadius, uRingRadius + uRingWidth2, noisyDistance);
    float innerFill = 1.0 - smoothstep(uRingRadius, uRingRadius + uRingWidth2, distanceToRing);

    ring = pow(ring, 2.0);
    innerRing = pow(innerRing, 3.0);
    ring += innerRing * 3.0 + innerFill * 0.4;
    ring += valueNoise(vec3(current * 30.0 + vec2(11.4924, 12.9744), time * 0.5)) * innerFill * 0.5;
    float ambient = valueNoise(vec3(current * 2.0 + vec2(18.4924, 72.9744), time * 0.5));
    ring += pow((ambient + 1.5) * 0.5, 2.0) * 0.6;

    float noiseX = valueNoise(vec3(current * 4.0 + vec2(88.494, 32.4397), time * 0.35));
    float noiseY = valueNoise(vec3(current * 4.0 + vec2(50.904, 120.947), time * 0.35));
    float fineX = valueNoise(vec3(current * 20.0 + vec2(18.4924, 72.9744), time * 0.5));
    float fineY = valueNoise(vec3(current * 20.0 + vec2(50.904, 120.947), time * 0.5));

    vec2 drift = vec2(noiseX, noiseY) * 0.03 + vec2(fineX, fineY) * 0.005;
    drift.x += sin(reference.x * 20.0 + time * 4.0) * 0.02 * clamp(distanceToRing, 0.0, 1.0);
    drift.y += cos(reference.y * 20.0 + time * 3.0) * 0.02 * clamp(distanceToRing, 0.0, 1.0);
    position -= (uRingPos - (current + drift)) * pow(innerRing, 0.75) * uRingDisplacement;

    float scale = previous.z + (ring - previous.z) * 0.2;
    vec2 finalPosition = current + drift + position * 0.25;
    float velocity = previous.w * 0.5 + scale * 0.25;
    gl_FragColor = vec4(finalPosition, scale, velocity);
  }
`;

const vertexShader = `
  uniform sampler2D uPosition;
  uniform float uTime;
  uniform float uParticleScale;
  uniform float uPixelRatio;
  uniform int uColorScheme;

  varying float vVelocity;
  varying vec2 vLocalPos;
  varying vec2 vScreenPos;
  varying float vScale;

  void main() {
    vec4 state = texture2D(uPosition, uv);
    vVelocity = state.w;
    vScale = state.z;
    vLocalPos = state.xy;

    vec4 viewPosition = modelViewMatrix * vec4(state.xy, 0.0, 1.0);
    gl_Position = projectionMatrix * viewPosition;
    vScreenPos = gl_Position.xy;
    gl_PointSize = max(1.0, state.z * 7.0 * (uPixelRatio * 0.5) * uParticleScale);
  }
`;

const fragmentShader = `
  uniform vec3 uColor1;
  uniform vec3 uColor2;
  uniform vec3 uColor3;
  uniform vec2 uRingPos;
  uniform vec2 uResolution;
  uniform float uAlpha;
  uniform float uTime;
  uniform int uColorScheme;

  varying float vVelocity;
  varying vec2 vLocalPos;
  varying vec2 vScreenPos;
  varying float vScale;
  ${noiseSource}

  float sdRoundBox(vec2 p, vec2 bounds, float radius) {
    vec2 q = abs(p) - bounds + radius;
    return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - radius;
  }

  vec2 rotate(vec2 value, float angle) {
    float s = sin(angle);
    float c = cos(angle);
    return mat2(c, s, -s, c) * value;
  }

  void main() {
    float noiseAngle = valueNoise(vec3(vLocalPos * 10.0 + vec2(18.4924, 72.9744), uTime * 0.85));
    float noiseColor = (valueNoise(vec3(vLocalPos * 2.0 + vec2(74.664, 91.556), uTime * 0.5)) + 1.0) * 0.5;
    float angle = atan(vLocalPos.y - uRingPos.y, vLocalPos.x - uRingPos.x);

    vec2 uv = gl_PointCoord - 0.5;
    uv.y *= -1.0;
    uv = rotate(uv, -angle + noiseAngle * 0.5);

    float progress = smoothstep(0.0, 0.75, pow(noiseColor, 2.0));
    float middle = 0.8;
    vec3 color = progress < middle
      ? mix(uColor1, uColor2, progress / middle)
      : mix(uColor2, uColor3, (progress - middle) / (1.0 - middle));

    float rounded = sdRoundBox(uv, vec2(0.5, 0.15), 0.21);
    float alpha = uAlpha * (1.0 - smoothstep(0.0, 0.1, rounded)) * smoothstep(0.1, 0.2, vScale);
    if (alpha < 0.01) discard;
    color = mix(color, color * clamp(vVelocity, 0.0, 1.0), float(uColorScheme));
    gl_FragColor = vec4(clamp(color, 0.0, 1.0), clamp(alpha, 0.0, 1.0));
  }
`;

function poissonPoints(width, height, minDistance, maxDistance, tries) {
  const cellSize = minDistance / Math.SQRT2;
  const columns = Math.ceil(width / cellSize);
  const rows = Math.ceil(height / cellSize);
  const grid = new Int32Array(columns * rows).fill(-1);
  const points = [];
  const active = [];

  function add(x, y) {
    const index = points.length;
    points.push([x, y]);
    active.push(index);
    grid[Math.floor(y / cellSize) * columns + Math.floor(x / cellSize)] = index;
  }

  add(Math.random() * width, Math.random() * height);
  while (active.length && points.length < SETTINGS.textureSize ** 2) {
    const activeIndex = Math.floor(Math.random() * active.length);
    const origin = points[active[activeIndex]];
    let found = false;

    for (let attempt = 0; attempt < tries; attempt++) {
      const angle = Math.random() * Math.PI * 2;
      const radius = minDistance + Math.random() * (maxDistance - minDistance);
      const x = origin[0] + Math.cos(angle) * radius;
      const y = origin[1] + Math.sin(angle) * radius;
      if (x < 0 || y < 0 || x >= width || y >= height) continue;

      const column = Math.floor(x / cellSize);
      const row = Math.floor(y / cellSize);
      let valid = true;
      for (let gy = Math.max(0, row - 2); gy <= Math.min(rows - 1, row + 2) && valid; gy++) {
        for (let gx = Math.max(0, column - 2); gx <= Math.min(columns - 1, column + 2); gx++) {
          const neighbor = grid[gy * columns + gx];
          if (neighbor < 0) continue;
          const dx = points[neighbor][0] - x;
          const dy = points[neighbor][1] - y;
          if (dx * dx + dy * dy < minDistance * minDistance) {
            valid = false;
            break;
          }
        }
      }

      if (valid) {
        add(x, y);
        found = true;
        break;
      }
    }
    if (!found) active.splice(activeIndex, 1);
  }
  return points;
}

function smoothNoise(value, seed) {
  const cell = Math.floor(value);
  let blend = value - cell;
  blend *= blend * (3 - 2 * blend);
  const a = Math.sin((cell + seed) * 127.1) * 43758.5453;
  const b = Math.sin((cell + 1 + seed) * 127.1) * 43758.5453;
  const start = (a - Math.floor(a)) * 2 - 1;
  const end = (b - Math.floor(b)) * 2 - 1;
  return start + (end - start) * blend;
}

export default function ParticleField() {
  const canvasRef = useRef(null);
  const [error, setError] = useState("");

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;

    let renderer;
    let geometry;
    let material;
    let gpuCompute;
    let positionVariable;
    let referenceTexture;
    let resizeObserver;
    let visibilityObserver;
    let frameId = 0;
    let visible = true;
    let disposed = false;

    try {
      const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
      renderer = new THREE.WebGLRenderer({
        canvas,
        alpha: true,
        antialias: true,
        powerPreference: "high-performance",
        precision: "highp"
      });
      renderer.setPixelRatio(pixelRatio);
      renderer.setClearColor(0x000000, 0);

      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 1000);
      camera.position.z = 3.1;

      const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const density = reducedMotion ? Math.min(SETTINGS.density, 110) : SETTINGS.density;
      const minDistance = 10 + (2 - 10) * density / 300;
      const maxDistance = 11 + (3 - 11) * density / 300;
      const points = poissonPoints(500, 500, minDistance, maxDistance, reducedMotion ? 12 : 20);
      const size = SETTINGS.textureSize;
      const stateData = new Float32Array(size * size * 4);

      points.forEach(([x, y], index) => {
        stateData[index * 4] = (x - 250) / 250;
        stateData[index * 4 + 1] = (y - 250) / 250;
      });

      gpuCompute = new GPUComputationRenderer(size, size, renderer);
      const initialTexture = gpuCompute.createTexture();
      initialTexture.image.data.set(stateData);
      initialTexture.minFilter = THREE.NearestFilter;
      initialTexture.magFilter = THREE.NearestFilter;
      initialTexture.wrapS = THREE.ClampToEdgeWrapping;
      initialTexture.wrapT = THREE.ClampToEdgeWrapping;

      referenceTexture = new THREE.DataTexture(
        new Float32Array(stateData),
        size,
        size,
        THREE.RGBAFormat,
        THREE.FloatType
      );
      referenceTexture.minFilter = THREE.NearestFilter;
      referenceTexture.magFilter = THREE.NearestFilter;
      referenceTexture.wrapS = THREE.ClampToEdgeWrapping;
      referenceTexture.wrapT = THREE.ClampToEdgeWrapping;
      referenceTexture.needsUpdate = true;

      positionVariable = gpuCompute.addVariable("texturePosition", simulationShader, initialTexture);
      gpuCompute.setVariableDependencies(positionVariable, [positionVariable]);
      positionVariable.wrapS = THREE.ClampToEdgeWrapping;
      positionVariable.wrapT = THREE.ClampToEdgeWrapping;
      Object.assign(positionVariable.material.uniforms, {
        uPosRefs: { value: referenceTexture },
        uParticleCount: { value: points.length },
        uRingPos: { value: new THREE.Vector2() },
        uTime: { value: 0 },
        uRingRadius: { value: 0.175 },
        uRingWidth: { value: SETTINGS.ringWidth },
        uRingWidth2: { value: SETTINGS.ringWidth2 },
        uRingDisplacement: { value: SETTINGS.ringDisplacement }
      });

      const computeError = gpuCompute.init();
      if (computeError) throw new Error(computeError);

      const uvs = new Float32Array(points.length * 2);
      for (let i = 0; i < points.length; i++) {
        uvs[i * 2] = ((i % size) + 0.5) / size;
        uvs[i * 2 + 1] = (Math.floor(i / size) + 0.5) / size;
      }

      geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(points.length * 3), 3));
      geometry.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
      material = new THREE.ShaderMaterial({
        uniforms: {
          uPosition: { value: null },
          uTime: { value: 0 },
          uColor1: { value: new THREE.Color("#2c64ed") },
          uColor2: { value: new THREE.Color("#f84242") },
          uColor3: { value: new THREE.Color("#ffcf03") },
          uAlpha: { value: 1 },
          uRingPos: { value: new THREE.Vector2() },
          uResolution: { value: new THREE.Vector2() },
          uParticleScale: { value: 0 },
          uPixelRatio: { value: pixelRatio },
          uColorScheme: { value: 1 }
        },
        vertexShader,
        fragmentShader,
        transparent: true,
        depthTest: false,
        depthWrite: false
      });

      const particles = new THREE.Points(geometry, material);
      particles.scale.setScalar(5);
      particles.frustumCulled = false;
      scene.add(particles);

      const pointer = { x: 0, y: 0, active: false };
      const ringPosition = new THREE.Vector2();
      const clock = new THREE.Clock();

      function resize() {
        const bounds = canvas.getBoundingClientRect();
        const width = Math.max(bounds.width, 1);
        const height = Math.max(bounds.height, 1);
        renderer.setSize(width, height, false);
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
        material.uniforms.uResolution.value.set(width, height);
        material.uniforms.uParticleScale.value = width / 2000 * SETTINGS.particlesScale;
        material.uniforms.uPixelRatio.value = renderer.getPixelRatio();
      }

      function movePointer(event) {
        const bounds = canvas.getBoundingClientRect();
        const inside = event.clientX >= bounds.left && event.clientX <= bounds.right
          && event.clientY >= bounds.top && event.clientY <= bounds.bottom;
        pointer.active = inside;
        if (!inside) return;

        const halfHeight = camera.position.z * Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5));
        const halfWidth = halfHeight * camera.aspect;
        pointer.x = ((event.clientX - bounds.left) / bounds.width * 2 - 1) * halfWidth * 0.175;
        pointer.y = (1 - (event.clientY - bounds.top) / bounds.height * 2) * halfHeight * 0.175;
      }

      function renderFrame() {
        if (disposed || !visible || document.hidden) return;
        frameId = requestAnimationFrame(renderFrame);

        const time = clock.getElapsedTime();
        const noiseX = smoothNoise(time * 0.66 + 94.234, 12.7);
        const noiseY = smoothNoise(time * 0.75 + 21.028, 38.2);
        const targetX = pointer.active ? pointer.x + noiseX * 0.1 : noiseX * 0.2;
        const targetY = pointer.active ? pointer.y + noiseY * 0.1 : noiseY * 0.1;
        const easing = pointer.active ? 0.02 : 0.01;
        ringPosition.x += (targetX - ringPosition.x) * easing;
        ringPosition.y += (targetY - ringPosition.y) * easing;

        const uniforms = positionVariable.material.uniforms;
        uniforms.uTime.value = time;
        uniforms.uRingRadius.value = 0.175 + Math.sin(time) * 0.03 + Math.cos(time * 3) * 0.02;
        uniforms.uRingPos.value.copy(ringPosition);
        gpuCompute.compute();

        material.uniforms.uPosition.value = gpuCompute.getCurrentRenderTarget(positionVariable).texture;
        material.uniforms.uTime.value = time;
        material.uniforms.uRingPos.value.copy(ringPosition);
        renderer.render(scene, camera);
      }

      function syncAnimation() {
        if (frameId) cancelAnimationFrame(frameId);
        frameId = 0;
        if (!disposed && visible && !document.hidden) {
          clock.start();
          frameId = requestAnimationFrame(renderFrame);
        } else {
          clock.stop();
        }
      }

      resize();
      resizeObserver = new ResizeObserver(resize);
      resizeObserver.observe(canvas);
      visibilityObserver = new IntersectionObserver(([entry]) => {
        visible = entry.isIntersecting;
        syncAnimation();
      }, { rootMargin: "100px" });
      visibilityObserver.observe(canvas);
      window.addEventListener("pointermove", movePointer, { passive: true });
      document.addEventListener("visibilitychange", syncAnimation);
      syncAnimation();

      return () => {
        disposed = true;
        if (frameId) cancelAnimationFrame(frameId);
        resizeObserver?.disconnect();
        visibilityObserver?.disconnect();
        window.removeEventListener("pointermove", movePointer);
        document.removeEventListener("visibilitychange", syncAnimation);
        geometry.dispose();
        material.dispose();
        positionVariable.material.dispose();
        referenceTexture.dispose();
        gpuCompute.dispose();
        renderer.dispose();
      };
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The particle field could not be initialized.");
      return () => {
        disposed = true;
        resizeObserver?.disconnect();
        visibilityObserver?.disconnect();
        geometry?.dispose();
        material?.dispose();
        positionVariable?.material.dispose();
        referenceTexture?.dispose();
        gpuCompute?.dispose();
        renderer?.dispose();
      };
    }
  }, []);

  return (
    <>
      <canvas ref={canvasRef} className="particle-canvas" aria-hidden="true" />
      {error && <div className="error" role="status">{error}</div>}
    </>
  );
}
