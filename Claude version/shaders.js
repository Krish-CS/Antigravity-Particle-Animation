/**
 * GLSL Shaders for the Google Antigravity Particle Animation
 * Claude version — extracted verbatim from antigravity.google source
 *
 * Two-pass GPU pipeline:
 *  1. simulationFragmentShader  — GPGPU physics (position, scale, velocity) stored in a 256×256 FP texture
 *  2. renderVertexShader        — reads that texture, sizes each gl_Point by vScale
 *  3. renderFragmentShader      — SDF rounded-box shape, noise-driven color gradient, ring-angle rotation
 */

import { NOISE_GLSL } from "./vendor/noise.glsl.js";

// ─────────────────────────────────────────────────────────────────────────────
// SIMULATION PASS — writes new particle state into an off-screen render target
// ─────────────────────────────────────────────────────────────────────────────

export const simulationVertexShader = /* glsl */ `
  void main() {
    gl_Position = vec4(position, 1.0);
  }
`;

export const simulationFragmentShader = /* glsl */ `
  precision highp float;

  uniform sampler2D uPosition;   // current state texture (ping-pong read)
  uniform sampler2D uPosRefs;    // reference / home positions (Poisson disk)
  uniform vec2      uRingPos;    // cursor-driven ring centre  (NDC-ish space)
  uniform float     uTime;       // accumulated time
  uniform float     uDeltaTime;  // frame delta (clamped 0..0.1)
  uniform float     uRingRadius; // animated ring radius  ~0.175 ± noise
  uniform float     uRingWidth;  // outer band width      0.107
  uniform float     uRingWidth2; // inner band width      0.05
  uniform float     uRingDisplacement; // push strength   0.15

  ${NOISE_GLSL}

  void main() {

    vec2 simTexCoords = gl_FragCoord.xy / vec2(256.0, 256.0);
    vec4 pFrame = texture2D(uPosition, simTexCoords);

    float scale    = pFrame.z;
    float velocity = pFrame.w;

    // Reference / resting position for this particle (never changes)
    vec2 refPos    = texture2D(uPosRefs, simTexCoords).xy;

    float time     = uTime * 0.5;
    vec2  curentPos = refPos;

    // Carry-over displacement dampened each frame (organic spring-back)
    vec2 pos = pFrame.xy;
    pos *= 0.8;

    // ── Ring influence ────────────────────────────────────────────────────────
    float dist  = distance(curentPos.xy, uRingPos);

    // Slight noise offset to the distance sample → fuzzy ring edge
    float noise0 = snoise(vec3(curentPos.xy * 0.2 + vec2(18.4924, 72.9744), time * 0.5));
    float dist1  = distance(curentPos.xy + (noise0 * 0.005), uRingPos);

    // Outer band  (wider, squared)
    float t  = smoothstep(uRingRadius - (uRingWidth  * 2.0), uRingRadius, dist)
             - smoothstep(uRingRadius, uRingRadius + uRingWidth,  dist1);
    // Inner band  (narrower, cubic)
    float t2 = smoothstep(uRingRadius - (uRingWidth2 * 2.0), uRingRadius, dist)
             - smoothstep(uRingRadius, uRingRadius + uRingWidth2, dist1);
    // Interior fill (particles inside the ring get a base lift)
    float t3 = smoothstep(uRingRadius + uRingWidth2, uRingRadius, dist);

    t  = pow(t,  2.0);
    t2 = pow(t2, 3.0);

    t += t2 * 3.0;
    t += t3 * 0.4;
    // Add fine-grain noise shimmer only inside the ring
    t += snoise(vec3(curentPos.xy * 30.0 + vec2(11.4924, 12.9744), time * 0.5)) * t3 * 0.5;

    // Global low-frequency scale noise
    float nS = snoise(vec3(curentPos.xy * 2.0 + vec2(18.4924, 72.9744), time * 0.5));
    t += pow((nS + 1.5) * 0.5, 2.0) * 0.6;

    // ── Spatial displacement (noise layers) ───────────────────────────────────
    // Mid-frequency wander
    float noise1 = snoise(vec3(curentPos.xy * 4.0  + vec2(88.494,  32.4397), time * 0.35));
    float noise2 = snoise(vec3(curentPos.xy * 4.0  + vec2(50.904, 120.947),  time * 0.35));
    // High-frequency micro-jitter
    float noise3 = snoise(vec3(curentPos.xy * 20.0 + vec2(18.4924, 72.9744), time * 0.5));
    float noise4 = snoise(vec3(curentPos.xy * 20.0 + vec2(50.904, 120.947),  time * 0.5));

    vec2 disp  = vec2(noise1, noise2) * 0.03;
    disp      += vec2(noise3, noise4) * 0.005;

    // Sin/cos travelling wave (undulation away from ring)
    disp.x += sin((refPos.x * 20.0) + (time * 4.0)) * 0.02 * clamp(dist, 0.0, 1.0);
    disp.y += cos((refPos.y * 20.0) + (time * 3.0)) * 0.02 * clamp(dist, 0.0, 1.0);

    // ── Ring push/pull ────────────────────────────────────────────────────────
    // Particles near the ring band are pushed outward along the ring normal
    pos -= (uRingPos - (curentPos + disp)) * pow(t2, 0.75) * uRingDisplacement;

    // ── Scale smoothing (exponential approach toward target) ──────────────────
    float scaleDiff = t - scale;
    scaleDiff *= 0.2;
    scale += scaleDiff;

    // ── Final world position ──────────────────────────────────────────────────
    vec2 finalPos = curentPos + disp + (pos * 0.25);

    // Velocity encodes recent motion magnitude (used for color darkening)
    velocity *= 0.5;
    velocity += scale * 0.25;

    gl_FragColor = vec4(finalPos, scale, velocity);
  }
`;

// ─────────────────────────────────────────────────────────────────────────────
// RENDER PASS — vertex shader
// Reads the GPGPU texture, positions the point, sets its pixel size
// ─────────────────────────────────────────────────────────────────────────────

export const renderVertexShader = /* glsl */ `
  precision highp float;
  attribute vec4 seeds;          // 4 random floats per particle (for per-particle variety)

  uniform sampler2D uPosition;   // GPGPU output texture
  uniform float     uTime;
  uniform float     uParticleScale;
  uniform float     uPixelRatio;
  uniform int       uColorScheme; // 0 = dark, 1 = light

  varying vec4  vSeeds;
  varying float vVelocity;
  varying vec2  vLocalPos;
  varying vec2  vScreenPos;
  varying float vScale;

  void main() {
    vec4 pos = texture2D(uPosition, uv);
    vSeeds    = seeds;

    vVelocity  = pos.w;
    vScale     = pos.z;
    vLocalPos  = pos.xy;

    // Transform from local 2D sim space → clip space via Three.js model/proj matrices
    vec4 viewSpace = modelViewMatrix * vec4(vec3(pos.xy, 0.0), 1.0);
    gl_Position    = projectionMatrix * viewSpace;
    vScreenPos     = gl_Position.xy;

    // Dynamic point size:  scale factor 0..~2+  × constant 7  × pixel ratio / 2  × scene scale
    gl_PointSize = ((vScale * 7.0) * (uPixelRatio * 0.5) * uParticleScale);
  }
`;

// ─────────────────────────────────────────────────────────────────────────────
// RENDER PASS — fragment shader
// Draws each particle as a rounded bar; color driven by noise + 3-stop gradient
// ─────────────────────────────────────────────────────────────────────────────

export const renderFragmentShader = /* glsl */ `
  precision highp float;

  varying vec4  vSeeds;
  varying vec2  vScreenPos;
  varying vec2  vLocalPos;
  varying float vScale;
  varying float vVelocity;

  uniform vec3  uColor1;      // gradient stop 1
  uniform vec3  uColor2;      // gradient stop 2
  uniform vec3  uColor3;      // gradient stop 3
  uniform vec2  uRingPos;     // current ring centre (for rotation angle calc)
  uniform vec2  uRez;         // viewport resolution
  uniform float uAlpha;       // global opacity
  uniform float uTime;
  uniform int   uColorScheme; // 0 = dark, 1 = light

  ${NOISE_GLSL}

  #define PI 3.1415926535897932384626433832795

  // SDF for a rounded rectangle
  // p = sample point, b = half-extents, r = corner radii (vec4 → per-corner)
  float sdRoundBox(in vec2 p, in vec2 b, in vec4 r) {
    r.xy = (p.x > 0.0) ? r.xy : r.zw;
    r.x  = (p.y > 0.0) ? r.x  : r.y;
    vec2 q = abs(p) - b + r.x;
    return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r.x;
  }

  // Rotate a 2D vector by angle a
  vec2 rotate(vec2 v, float a) {
    float s = sin(a);
    float c = cos(a);
    mat2  m = mat2(c, s, -s, c);
    return m * v;
  }

  void main() {

    float uBorderSize = 0.2;
    float ratio       = uRez.x / uRez.y;

    // ── Noise for per-particle angle wobble & color position ──────────────────
    float noiseAngle = snoise(vec3(vLocalPos * 10.0 + vec2(18.4924, 72.9744), uTime * 0.85));
    float noiseColor = snoise(vec3(vLocalPos *  2.0 + vec2(74.664,  91.556),  uTime * 0.5));
    noiseColor = (noiseColor + 1.0) * 0.5; // remap -1..1 → 0..1

    // ── Particle orientation: points toward the ring, with noise wobble ───────
    float angle = atan(vLocalPos.y - uRingPos.y, vLocalPos.x - uRingPos.x);

    vec2 uv = gl_PointCoord.xy;
    uv -= vec2(0.5);
    uv.y *= -1.0;
    uv = rotate(uv, -angle + (noiseAngle * 0.5)); // rotate bar toward ring centre

    // ── Three-stop color gradient (noise-driven) ──────────────────────────────
    // h=0.8 biases the midpoint colour toward the lower end of the gradient
    float h        = 0.8;
    float progress = smoothstep(0.0, 0.75, pow(noiseColor, 2.0));
    vec3  col = mix(
      mix(uColor1, uColor2, progress / h),
      mix(uColor2, uColor3, (progress - h) / (1.0 - h)),
      step(h, progress)
    );
    vec3 color = col;

    // ── SDF shape: rounded bar ────────────────────────────────────────────────
    // half-extents (0.5, 0.2) + corner radius 0.25 → pill/bar appearance
    float rounded = sdRoundBox(uv, vec2(0.5, 0.2), vec4(0.25));
    rounded = smoothstep(0.1, 0.0, rounded);

    // ── Alpha: shape mask × scale fade-in (small particles fade out) ─────────
    float a = uAlpha * rounded * smoothstep(0.1, 0.2, vScale);

    if (a < 0.01) {
      discard; // GPU early-out for invisible fragments
    }

    color = clamp(color, 0.0, 1.0);

    // Light theme: darken particles proportionally to their velocity
    color = mix(color, color * clamp(vVelocity, 0.0, 1.0), float(uColorScheme));

    gl_FragColor = vec4(color, clamp(a, 0.0, 1.0));
  }
`;
