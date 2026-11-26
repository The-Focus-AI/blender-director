---
name: blender-animation
description: >-
  Use this skill when building, blocking, previewing, or rendering multi-shot
  Blender 5.3 animations using the 4-stage iterative pipeline (storyboard contact
  sheets, multi-camera shot blocking, EEVEE/Cycles draft playblasts, 1080p lookdev,
  and resumable Metal GPU final renders) alongside project-local Blender MCP.
---

# Blender 5.3 Iterative Animation Workflow (TheFocus.AI)

Use project-local Blender MCP ([mcp_config.json](../../plugins/blender-mcp/mcp_config.json), `uvx mcp-for-blender` on port `9876`) for live scene authoring and inspection, and run all multi-frame renders through headless CLI scripts to avoid MCP socket timeouts.

> Never overwrite the base scene `.blend` during automated renders or camera-rig builds. Always write multi-camera rigs to a separate `.blend` (`--out-blend`).

## Stage 1: Storyboard & Contact Sheet

Render 6 fast Cycles Metal preview stills (`960x540`, `20` samples + GPU OIDN), extract camera telemetry (`manifest.json`), composite an annotated contact sheet PNG, and build the zero-CDN interactive HTML Storyboard Playground (`storyboard/index.html`).

```bash
python3 scripts/storyboard.py \
  --blend emission_spectra_lab.blend \
  --frames 1,38,74,106,140,168 \
  --samples 20 --width 960 --height 540 \
  --out-dir storyboard \
  --title "Emission Spectra Lab — Storyboard"
```

- Key flags: `--blend`, `--frames` (mutually exclusive with `--count`, default `6`), `--samples` (`20`), `--width` (`960`), `--height` (`540`), `--out-dir` (`storyboard`), `--title`, `--shots-json`, `--multicam-stills-dir`, `--multicam-blend`, `--skip-render`, `--blender`.
- Verify outputs: `storyboard/contact_sheet.png`, `storyboard/manifest.json`, `storyboard/stills/frame_*.png`, and `storyboard/index.html`.

## Stage 2: Multi-Camera Shot Blocking & EEVEE Motion Playblast

Define shots, drift keyframes, rack focus, and lens/f-stop settings in `shots/shot_list.json` (see [shot_list_schema.md](references/shot_list_schema.md)), then generate the multi-camera `.blend`, Cycles still previews, and a `1280x720` EEVEE playblast:

```bash
python3 scripts/multicam_builder.py \
  --blend emission_spectra_lab.blend \
  --shots shots/shot_list.json \
  --out-blend emission_spectra_multicam.blend \
  --render-stills renders/multicam_stills \
  --render-eevee renders/multicam_eevee.mp4
```

- Refresh the storyboard playground with the multicam stills and `contact_sheet_multicam.png` without re-rendering Stage 1 beats:

```bash
python3 scripts/storyboard.py \
  --skip-render \
  --shots-json shots/shot_list.json \
  --multicam-stills-dir renders/multicam_stills \
  --out-dir storyboard \
  --title "Emission Spectra Lab — Storyboard"
```

- Or run an EEVEE motion playblast on any `.blend` via the unified render pipeline (`1280x720 @ 24 fps`, `32` TAA samples, raytracing enabled):

```bash
python3 scripts/render_pipeline.py \
  --blend emission_spectra_lab.blend \
  --mode eevee \
  --out renders/eevee_playblast.mp4
```

- Verify MP4 stream integrity with `ffprobe` (`h264`, `yuv420p`, `1280x720`, `24 fps`, `7.00s` for 168 frames).

## Stage 3: Cycles Draft & 3-Frame Lookdev

1. **Cycles Metal Draft** (`960x540`, `16` samples, `adaptive_threshold=0.05`, GPU OIDN, `step=2`, encoded at `12 fps` to preserve `7.00s` timing):

```bash
python3 scripts/render_pipeline.py \
  --blend emission_spectra_lab.blend \
  --mode draft \
  --out renders/cycles_draft.mp4
```

2. **3-Frame 1080p Lookdev** (renders `start`, midpoint, and `end` hero frames at `1920x1080`, `96` samples, `adaptive_threshold=0.025`, `use_persistent_data=True`):

```bash
python3 scripts/render_pipeline.py \
  --blend emission_spectra_multicam.blend \
  --mode lookdev \
  --out renders/lookdev
```

- Inspect the 3 lookdev PNGs (`renders/lookdev/frame_*.png`) for AgX highlights, CompositorNodeGlare glow, and glass refraction before launching the final render.

## Stage 4: Resumable High-Sample Cycles Final Render

Render full `1920x1080 @ 24 fps` (`96` samples, `adaptive_threshold=0.025`, `use_persistent_data=True`, Metal-only GPU + GPU OIDN) with `--resume` (`use_overwrite=False`, `use_placeholder=True`) so interrupted runs skip completed PNGs:

```bash
python3 scripts/render_pipeline.py \
  --blend emission_spectra_multicam.blend \
  --mode final \
  --resume \
  --out renders/final.mp4
```

- Optional overrides on `render_pipeline.py`: `--start`, `--end`, `--step`, `--fps`, `--frames-dir`, `--blender-bin`, `--ffmpeg-bin`.
- Verify final MP4 with `ffprobe` (`h264`, `1920x1080`, `24 fps`) and visually inspect start/mid/end frames.

## Interactive Storyboard Studio (`pnpm studio`)

Launch the wired two-way local studio server on `http://localhost:4173` to edit [shots/ignition_sequence.json](../../../shots/ignition_sequence.json), scrub the EEVEE preview MP4, nudge cue timings, jump/capture cameras from the live Blender MCP port (`9876`), and trigger single-beat (`--only-beat`, ~2s), 12-still (`~12s`), EEVEE MP4, or resumable 1080p Cycles renders:

```bash
pnpm studio
```

## Reference Guides (Progressive Disclosure)

- Render profiles, flags, `ffprobe` stats, and measured Apple M4 Max timings: [references/render_profiles.md](references/render_profiles.md)
- `shots/shot_list.json` schema and Blender timeline marker binding: [references/shot_list_schema.md](references/shot_list_schema.md)
- Master Cue-Rig sequential ignition & fly-by pattern (`scripts/ignition_animator.py` + `shots/ignition_sequence.json`): [references/cue_rig_animation.md](references/cue_rig_animation.md)
- Blender 5.3 API changes (`CompositorNodeGlare` menu sockets, `NodeGroupOutput`, Metal-only GPU, `Is Shadow Ray` glass bypass, AgX, MCP timeout avoidance): [references/blender5_gotchas.md](references/blender5_gotchas.md)
