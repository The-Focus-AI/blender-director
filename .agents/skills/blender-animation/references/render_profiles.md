# Render Profiles & Measured Apple M4 Max Timings

Measured on **Apple M4 Max (40-core Metal GPU)** with **Blender 5.3.0** (`/Applications/Blender.app/Contents/MacOS/Blender`) and **ffmpeg** (`/opt/homebrew/bin/ffmpeg`), rendering the 168-frame (`7.0s @ 24 fps`) `emission_spectra_lab.blend` / `emission_spectra_multicam.blend` scenes.

---

## Profile Comparison

| Stage / Mode | Script & Flag | Engine & Device | Resolution | Samples / Step | Output FPS | Measured Wall-Clock (M4 Max) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Storyboard Stills** | `storyboard.py` | `CYCLES` (Metal GPU + GPU OIDN) | `960x540` | `20` spp (`6` frames) | — | **25.022s** Blender render (16.849s cold 1st frame + 1.341s–1.849s/frame); **27.6s** total w/ Pillow + HTML |
| **Multicam Stills** | `multicam_builder.py --render-stills` | `CYCLES` (Metal GPU + GPU OIDN) | `960x540` | `20` spp (`6` frames, `adaptive_threshold=0.05`) | — | **20.70s** cold (13.63s 1st-frame shader compile + 1.05s–1.65s/still); **9.57s** warm (1.21s–2.46s/still) |
| **EEVEE Playblast** (`--mode eevee`) | `render_pipeline.py --mode eevee` | `BLENDER_EEVEE` (`use_raytracing=True`, `resolution_scale='2'`) | `1280x720` | `32` TAA spp, `step=1` (`168` frames) | `24` fps | **330.25s** render + **1.33s** ffmpeg = **331.58s** total |
| **Multicam EEVEE** | `multicam_builder.py --render-eevee` | `BLENDER_EEVEE` (`use_raytracing=True`) | `1280x720` | `24` TAA spp, `step=1` (`168` frames) | `24` fps | **140.75s** render + **0.62s** ffmpeg = **152.12s** warm total (**162.15s** cold w/ stills) |
| **Cycles Draft** (`--mode draft`) | `render_pipeline.py --mode draft` | `CYCLES` (Metal GPU + GPU OIDN) | `960x540` | `16` spp, `adaptive_threshold=0.05`, `step=2` (`84` frames) | `12` fps | **109.85s** render + **0.27s** ffmpeg = **110.13s** total |
| **3-Frame Lookdev** (`--mode lookdev`) | `render_pipeline.py --mode lookdev` | `CYCLES` (Metal GPU + GPU OIDN, `use_persistent_data=True`) | `1920x1080` | `96` spp, `adaptive_threshold=0.025`, `3` hero frames (start, midpoint, end) | — | **10.95s** per 1080p frame (smoke-tested on frame 84; `0.60s` skipped with `--resume`) |
| **Final Render** (`--mode final`) | `render_pipeline.py --mode final --resume` | `CYCLES` (Metal GPU + GPU OIDN, `use_persistent_data=True`) | `1920x1080` | `96` spp, `adaptive_threshold=0.025`, `step=1` (`168` frames) | `24` fps | ~11s/frame warm (~30 min est. for 168 frames; use `--resume` for safe chunking) |

---

## Verified Prototype MP4 Outputs (`ffprobe`)

| Artifact | Codec / Pixel Format | Resolution | Frame Rate | Frames | Duration | File Size |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `renders/eevee_playblast.mp4` | `h264`, `yuv420p` | `1280x720` | `24/1` | `168` | `7.000000s` | `1,820,572` bytes |
| `renders/multicam_eevee.mp4` | `h264` (High), `yuv420p` | `1280x720` | `24/1` | `168` | `7.000000s` | `1,931,428` bytes |
| `renders/cycles_draft.mp4` | `h264`, `yuv420p` | `960x540` | `12/1` | `84` | `7.000000s` | `1,404,382` bytes |

---

## Mode-Specific Notes (`scripts/render_pipeline.py`)

- **`eevee`**: Enables `use_raytracing = True` (`resolution_scale='2'`), `clamp_surface_indirect = 10.0`, `taa_render_samples = 32`, plus in-memory material adjustments (`use_raytrace_refraction = True` on glass, `surface_render_method = 'BLENDED'` on flames) so spectral tubes and flames match AgX + Fog Glow without washing out.
- **`draft`**: Renders odd/even half-frames (`step=2`) at `960x540` and encodes at `12 fps` so playback duration (`7.00s`) matches final timing 1:1 while running ~3x faster than 720p EEVEE raytracing on Cycles Metal.
- **`lookdev`**: Renders 3 hero frames (`start`, midpoint `(start + end) // 2`, `end`) at full `1920x1080`, `96` samples, `encode_mp4 = False`. Inspect these stills before committing to a full `--mode final` run.
- **`final`**: Full `1920x1080`, `96` samples, `adaptive_threshold = 0.025`, `use_persistent_data = True`, `step = 1`, `24 fps`, `libx264` MP4 encode. Pass `--resume` to set `use_overwrite = False` and `use_placeholder = True` so interrupted renders skip completed PNGs.
