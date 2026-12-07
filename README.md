# Google Antigravity — GPGPU Particle Animation Collection

Multiple faithful recreations of the interactive WebGL/GPGPU hover-ring particle animation from `antigravity.google`, built without external animation frameworks using **Three.js** and custom **GLSL shaders**.

Each implementation simulates thousands of Poisson-disk-distributed particles inside a GPU ping-pong frame buffer (`WebGLRenderTarget`), expanding particles outward into a vivid, radially oriented rounded-dash ring around the cursor while gently drifting via 3D Simplex noise.

---

## Comparison Overview

| Version | Folder | Architecture | Bundler Required? | Highlights |
| :--- | :--- | :--- | :--- | :--- |
| **Claude Version** | [`Claude version/`](./Claude%20version) | Vanilla ES Modules + Three.js (`vendor/`) | **No** (static files) | Frame-matched to `VIDEO.mp4` & live `antigravity.google` (`particlesScale: 0.75`, `ringWidth: 0.135`, `ringDisplacement: 0.22`), full **Light & Dark (`?theme=dark`) UI + particle palettes**, live URL tuning params, `IntersectionObserver` pause, `prefers-reduced-motion`. |
| **DeepSeek Version** | [`deepseek version/`](./deepseek%20version) | Vanilla JS (`app.bundle.js`) + ES Module sources | **No** (pre-bundled + ES sources) | Clean standalone `ParticleSimulation` + `ParticleExperience` architecture with bundled `app.bundle.js`, `main.js`, `shaders.js`, and vendored Three.js + Simplex noise. |
| **GPT Version** | [`GPT version/`](./GPT%20version) | React 19 + Vite + `GPUComputationRenderer` | **Yes** (`npm install` + Vite) | Single-component React implementation (`src/ParticleField.jsx`) using Three.js `GPUComputationRenderer`, procedural 3D value noise, and `ResizeObserver` / `IntersectionObserver`. |

---

## Visual Previews (Hover Ring State)

### 1. Claude Version (`Claude version/`)

**Light Theme (Default)** — matches `antigravity.google` hover ring proportions, cobalt-blue → coral-red → amber-gold gradient, and fine 1px resting background specs:

![Claude Version - Light Mode Hover Ring](./screenshots/claude-version.png)

**Dark Theme (`?theme=dark`)** — switches both Three.js particle palette (`#7189ff` / `#3074f9` on `#000000`) and the authentication UI surface:

![Claude Version - Dark Mode Hover Ring](./screenshots/claude-version-dark.png)

---

### 2. DeepSeek Version (`deepseek version/`)

Standalone GPGPU ping-pong render target build with bundled `app.bundle.js` and modular `main.js` / `shaders.js`:

![DeepSeek Version - Hover Ring](./screenshots/deepseek-version.png)

---

### 3. GPT Version (`GPT version/`)

React + Vite component (`src/ParticleField.jsx`) powered by Three.js `GPUComputationRenderer`:

![GPT Version - Hover Ring](./screenshots/gpt-version.png)

---

## How to Run Locally

> Because `Claude version` and `deepseek version` use ES modules / canvas assets, serve them over HTTP rather than opening `index.html` via `file://`.

### 1. Claude Version (Zero Build Steps)

```bash
cd "Claude version"
python -m http.server 7742
```

Then open:
- Light theme: `http://localhost:7742/`
- Dark theme: `http://localhost:7742/?theme=dark`
- Live URL parameter tuning: `http://localhost:7742/?density=250&scale=0.8&ringWidth=0.14&ringDisplacement=0.25`

### 2. DeepSeek Version (Zero Build Steps)

```bash
cd "deepseek version"
python -m http.server 7743
```

Then open `http://localhost:7743/` (supports `?theme=dark`, `?density=...`, `?scale=...`, `?ringWidth=...`, `?ringDisplacement=...`).

### 3. GPT Version (React + Vite)

```bash
cd "GPT version"
npm install
npm run dev
```

Then open the local Vite URL printed in the terminal (e.g. `http://127.0.0.1:5173/`). For a production build:

```bash
npm run build
npm run preview
```

---

## How to Use in Your Own Project

### Option A: Vanilla HTML / JavaScript (`Claude version` or `deepseek version`)

1. Copy these files from `Claude version/` into your project:
   - `main.js`
   - `shaders.js`
   - `vendor/three.module.js`
   - `vendor/noise.glsl.js`

2. Add a full-viewport (or section-scoped) container element behind your content:

```html
<div id="particles-container" style="position: fixed; inset: 0; z-index: 0;"></div>
<main style="position: relative; z-index: 1;">
  <!-- Your page content -->
</main>
<script type="module" src="./main.js"></script>
```

3. Customize via URL query params or instantiate `ParticleExperience` directly with your preferred configuration:

| Option / Query Param | Default (`Claude version`) | Description |
| :--- | :--- | :--- |
| `theme` | `"light"` | `"light"` (blue/red/gold on `#ffffff`) or `"dark"` (blue accents on `#000000`) |
| `density` | `230` | Poisson-disk sampling density (`100`–`300`) |
| `scale` (`particlesScale`) | `0.75` | Multiplier for `gl_PointSize` dash thickness |
| `ringWidth` | `0.135` | Outer hover-ring band falloff width |
| `ringWidth2` | `0.05` | Inner core hover-ring band width |
| `ringDisplacement` | `0.22` | Outward radial push strength on hover |
| `interactive` | `true` (`"1"`) | Set `"0"` or `false` to disable cursor tracking and keep gentle noise wander |

> Note: Keep parent layout containers unobstructed for `mousemove` events (avoid `pointer-events: none` on `window`/`document` wrappers if raycasting relies on hover coordinates) and keep your UI layer at `z-index: 1` above `.particles-container` (`z-index: 0`).

---

### Option B: React / Vite / Next.js (`GPT version`)

1. Install Three.js in your React project:

```bash
npm install three
```

2. Copy `GPT version/src/ParticleField.jsx` into your `src/components/` directory.

3. Mount `<ParticleField />` behind your UI and style `.particle-canvas` with fixed or absolute positioning:

```jsx
import ParticleField from "./components/ParticleField";

export default function HeroSection() {
  return (
    <div style={{ position: "relative", minHeight: "100vh" }}>
      <ParticleField />
      <div style={{ position: "relative", zIndex: 1 }}>
        <h1>Your Heading</h1>
      </div>
    </div>
  );
}
```

```css
.particle-canvas {
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100%;
  z-index: 0;
  pointer-events: none;
}
```

4. Tune particle density, ring size, and displacement directly in the `SETTINGS` object at the top of `ParticleField.jsx`.

---

## How the GPGPU Pipeline Works

1. **Poisson-Disk Distribution**: Generates evenly spaced reference coordinates (`[-1, +1]`) stored in a `FloatType` `DataTexture` (`256×256`, up to 65,536 slots).
2. **Simulation Pass (`rt1` ↔ `rt2` Ping-Pong)**: Each frame, a full-screen quad shader reads previous state (`xy` offset, `z` scale, `w` velocity), applies 3D Simplex noise + wave undulation + radial ring push near `uRingPos`, and writes the next frame's RGBA float texture.
3. **Render Pass (`THREE.Points`)**: Reads the latest simulation texture in the vertex shader to set `gl_Position` and `gl_PointSize`, then uses `sdRoundBox` in the fragment shader rotated toward `uRingPos` (`atan`) with a 3-stop noise gradient.
4. **Performance Safeguards**: Automatically throttles/downsamples for `prefers-reduced-motion: reduce`, pauses rendering when off-screen via `IntersectionObserver`, and halts updates when `document.hidden` is true.
