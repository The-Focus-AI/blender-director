---
name: study-inspector
description: >-
  Use this skill when inspecting, documenting, or sharing Blender physics,
  optics, and component studies as a self-contained HTML-in-a-directory
  artifact (`<output>/index.html` + `<output>/assets/`) with zero CDN
  dependencies, interactive before/after comparisons, video players, frame
  sequence scrubbers, AST code/parameter inspection, and OpenVDB cache stats.
---

# Study Inspector — Standalone HTML Artifact Workflow (TheFocus.AI)

Generate a zero-CDN, `file://`-ready HTML inspection portal (`<output>/index.html` + `<output>/manifest.json` + `<output>/assets/`) from any directory of Blender physics, optics, or component studies. The generator uses pure Python 3 stdlib (zero pip dependencies) to inspect `.py` scripts via AST, stage viewable renders/videos/frames/textures/scripts locally, and summarize multi-hundred-MB OpenVDB/Mantaflow caches without duplicating `.vdb` voxel binaries.

> Never modify, overwrite, or delete source `.py`, `.blend`, `.png`, `.mp4`, texture, or OpenVDB cache files inside `--input`. All staged assets and report files are written strictly inside `--output`.

## Quick Start Recipes

Generate the standalone report for `studies/` into `studies/report/`:

```bash
python3 .agents/skills/study-inspector/scripts/generate_study_report.py \
  --input studies \
  --output studies/report
```

Verify every DOM reference, manifest asset path, PNG/MP4 header, and zero-CDN constraint:

```bash
python3 .agents/skills/study-inspector/scripts/verify_report.py \
  --report studies/report
```

Optional flags for custom titles, custom JSON overrides, lightweight frame sampling, or symlinks (replace `path/to/studies.json` with your config file, or omit `--config` if none):

```bash
python3 .agents/skills/study-inspector/scripts/generate_study_report.py \
  --input studies \
  --output studies/report \
  --title "TheFocus.AI — Physics & Component Study Inspector" \
  --config path/to/studies.json \
  --frames-mode all \
  --include-blends \
  --symlink
```

- Key flags on `generate_study_report.py`:
  - `--input` (required): Source directory containing studies, renders, helpers, textures, and caches.
  - `--output` (required): Target directory for `index.html`, `manifest.json`, and `assets/`.
  - `--title`: Custom report title (default `"TheFocus.AI — Physics & Component Study Inspector"`).
  - `--config`: Optional JSON override file (auto-detects `studies.json` or `report_config.json` in `--input` if present; see [references/config_schema.md](references/config_schema.md)). Any `extra_assets` paths in the config must be relative and resolve strictly inside `--input` (absolute paths, `..` escapes, and outward-pointing symlinks are rejected with a warning).
  - `--frames-mode {all,keyframes,none}`: Controls frame sequence staging (`all` default; `keyframes` samples evenly up to `--max-frames`; `none` skips sequence frames).
  - `--max-frames`: Maximum frames staged per sequence when `--frames-mode keyframes` (default `12`).
  - `--symlink`: Symlink staged assets instead of copying with `shutil.copy2` (records `"symlink_mode": true` in `manifest.json` so `verify_report.py` validates non-broken staged symlinks while still rejecting `../` path traversal).
  - `--include-blends`: Also stage `.blend` scene files into `assets/` and link them (by default `.blend` metadata is recorded without copying multi-MB binaries).

## Auto-Discovery Conventions

The generator supports both **flat** study directories (`study_01_volumetric_plasma.py` + sibling files) and **nested** study subdirectories (`01_plasma/study_01_plasma.py` + local assets). Nothing is hardcoded to specific study names:

| Pattern / Location | Discovered As | Report Behavior |
|---|---|---|
| `study_NN_<slug>.py` or `NN_<slug>/` | Primary Study (`study_01`, …) | AST docstring, constants, functions, parameters, CLI flags, path refs |
| `*_before.(png\|jpg\|webp)` + `*_after.*` | Before / After Pair | Interactive drag split slider + side-by-side toggle + lightbox |
| `*_ab_still.*`, `*_flames_still.*`, `*still*.png` | Comparison / Hero Still | Zoomable still with optional panel callout badges |
| `*sheet*.png`, `*contact*.png`, `*overview*.png` | Master Contact Sheet | Overview section hero sheet with lightbox zoom |
| `*.mp4`, `*.webm`, `*.mov` | Study Video | Native HTML5 `<video>` player with `0.5x`/`1x`/`2x` speed & `ffprobe` telemetry |
| `frames_*/` or `<study>/frames/` | Frame Sequence | Interactive scrubber, Play/Pause loop, `12`/`24` fps toggle, thumbnail filmstrip |
| `textures/` (`*_bump.*`, `*_normal.*`, albedo) | Texture Lab | Albedo + bump/normal paired cards with PNG pixel dimensions |
| `cache_*/` (`data/*.vdb`, `config/*.uni`) | OpenVDB / Fluid Cache | Summarized (`.vdb`/`.uni` counts, frame range, total/min/avg/max bytes); **not copied** |
| Non-`study_NN_*` `*.py` (`study_utils.py`, etc.) | Helper / Pipeline Module | AST signature & docstring catalog + source viewer |
| `*.blend` (excluding `.blend1`, `.blend2`) | Blender Scene | Metadata pill (filename + size); staged only when `--include-blends` is set |

## Output Directory Layout

```text
<output>/
├── index.html                  # Zero-CDN standalone HTML/CSS/JS + embedded #study-report-data JSON
├── manifest.json               # Machine-readable JSON manifest matching embedded data
├── .study_report_marker        # Marker preventing recursive self-ingestion if <output> is inside <input>
└── assets/
    ├── sheets/                 # Master contact sheets (*sheet*.png)
    ├── textures/               # Shared textures (albedo + bump/normal maps)
    ├── helpers/                # Shared helper .py modules (study_utils.py, etc.)
    └── <study_id>/             # Per-study stills, before/after, videos, scripts, and frames/
```

## Verification & Visual Inspection

1. Run the automated link & binary header verifier:

```bash
python3 .agents/skills/study-inspector/scripts/verify_report.py --report studies/report
```

- Pass criteria (exit code `0`):
  - Zero `http://`, `https://`, or `//` external URLs in HTML DOM, `<style>` tags, inline `style="..."` attributes, or manifest.
  - Every `<img>`, `<video>`, `<source>`, `<a>`, `<link>`, and `<script>` local reference resolves lexically inside `<output>/` (`../` traversal always fails) and has `st_size > 0`.
  - Escaping symlinks in default copy mode fail unless `--allow-symlinks` is explicitly passed or the report was generated with `--symlink` (`"symlink_mode": true`); broken symlinks always fail.
  - All PNG files validate `IHDR` magic + `width > 0, height > 0`; all MP4 files validate `ftyp` magic box.
  - Embedded `<script id="study-report-data" type="application/json">` parses cleanly and matches `manifest.json`.
  - No duplicate `rel_path` entries in `manifest.json` report conflicting metadata (`width`, `height`, or `size_bytes`).
  - Optional flags: `--json` for machine-readable output, `--allow-symlinks` to explicitly allow symlinks pointing outside copy-mode reports, `--min-studies N` (default `0`; fails with exit `1` if fewer than `N` studies are present, while `0` studies with `--min-studies 0` emits a warning and exits `0`).

2. Inspect directly in a browser via `file://` (`open studies/report/index.html`) or local HTTP (`python3 -m http.server -d studies/report 8123`), confirming before/after sliders, video playback, frame scrubbers, and AST/code drawers operate with zero console errors.

## Reference Guides (Progressive Disclosure)

- Optional `--config` override schema and `manifest.json` structure: [references/config_schema.md](references/config_schema.md)
