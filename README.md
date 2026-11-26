# blender-director

**TheFocus.AI** — Blender 5.3 Director Studio for building, parameterizing, and sequencing 3D physics studies, modular scene behaviors, camera beats, and Cycles Metal / EEVEE Next renders.

## What's Included

- **Studio (`studio/`)**: Node.js server (`studio/server.mjs`), live Blender 5.3 headless/MCP bridge (`studio/blender/studio_bridge.py`), parameterized physics/behavior module catalog (`studio/lib/`, `studio/configs/`), smart quick-render (`auto` EEVEE vs. low-spp Cycles Metal + per-beat dirty skip), and browser UI (`studio/public/`).
- **Agent Skills (`.agents/skills/`)**:
  - `study-inspector`: Generates zero-CDN, self-contained HTML-in-a-directory study inspection reports from Blender study scripts and outputs.
  - `blender-animation`: 4-stage Blender 5.3 multi-shot camera & Metals Cycles pipeline.
- **Blender MCP Bridge (`.agents/plugins/blender-mcp/`, `tools/`)**: Local Blender MCP connector and headless scripts.
- **Physics & Study Scripts (`scripts/`, `shots/`, `studies/*.py`)**: Procedural scene builders, animators, and isolated Cycles Metal physics/optics studies (volumetric plasma, Mantaflow OpenVDB combustion, macro optics, chiaroscuro).
- **Tests (`studio/tests/`, `tests/e2e/`)**: Unit, integration, and opaque-box Playwright + Blender E2E tests.

> **Note:** Binary `.blend` scenes, OpenVDB caches, rendered PNG/MP4 outputs, generated textures, and generated `studies/report/` HTML bundles are intentionally excluded via `.gitignore`.

## Quick Start Recipes (`pnpm`)

### 1. Install Dependencies
```zsh
pnpm install
```

### 2. Start the Director Studio
```zsh
pnpm studio
# Opens on http://127.0.0.1:4173
```

### 3. Generate & Verify an HTML Study Report
```zsh
pnpm study:report
pnpm study:verify
# Writes studies/report/index.html + assets/ + manifest.json
```

### 4. Run Tests
```zsh
pnpm test
pnpm test:e2e
```

### 5. Reproduce Royal Study v2 Locally (requires Blender 5.3 on Apple Metal + `uv` + `ffmpeg`)
```zsh
uv run --with pillow python3 scripts/generate_study_textures.py
/Applications/Blender.app/Contents/MacOS/Blender --background --python scripts/build_gemini_study.py
/Applications/Blender.app/Contents/MacOS/Blender --background --python scripts/upgrade_gemini_study_v2.py
/Applications/Blender.app/Contents/MacOS/Blender --background --python scripts/gemini_study_v2_animator.py -- \
  --render-stills renders/gemini_v2_stills \
  --contact-sheet storyboard/contact_sheet_gemini_v2.png \
  --render-eevee renders/gemini_v2_preview.mp4
```
