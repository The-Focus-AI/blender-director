# Master Cue-Rig Animation Pattern (Sequential Ignition & Fly-By)

When animating multi-device sequences (turning burners, discharge tubes, power supplies, LEDs, and lights ON/OFF one by one while moving a camera), **do not scatter dozens of separate keyframes across shaders, lights, and object visibility**. Instead, drive every device from **one central Custom-Property Empty** (`Lab_Ignition_Rig`) populated from a declarative JSON timeline.

---

## 1. Architecture: Declarative JSON + Master Rig Empty + Drivers

1. **Declarative Cue Sequence (`shots/ignition_sequence.json`)**
   - `cues`: Each key (e.g. `methane_on`, `argon_on`, `neon_on`, `psu_left_on`) defines:
     - `label` & `color` (used to render the visual Dope-Sheet in contact sheets & `storyboard/index.html`)
     - `interp`: `"LINEAR"` for crisp electrical plasma stutters/switches, `"BEZIER"` for smooth gas-valve flame ramps
     - `keys`: `[[frame, value], ...]` (`0.0` = OFF, `1.3` = strike overshoot flare, `1.0` = steady ON)
   - `rim_light_energy`: Smoothly steps down overhead fill as practical lights turn ON.
   - `camera_beats`: Keyframes for `Cam_Hero`, `Cam_Target`, `lens`, and `dof.aperture_fstop` (`BEZIER` + `AUTO_CLAMPED`).
   - `storyboard_frames`: 12 showcase beats rendered to preview stills & annotated contact sheet.

2. **Master Custom-Property Empty (`Lab_Ignition_Rig`)**
   - Stores one keyframed float custom property per device (`rig["argon_on"] = 0.0 -> 1.0`).
   - Allows re-timing any ignition or plasma flicker by editing **one JSON array** and re-running `scripts/ignition_animator.py`.

3. **Driver Wiring Per Device Type**
   - **Burner Flames**:
     - `scale[0..1]`: `max(0.001, base_sx * (0.25 + 0.75 * min(1.35, k)))`
     - `scale[2]`: `max(0.001, base_sz * k)`
     - `hide_render` & `hide_viewport`: `k < 0.02` (eliminates transparent shell ghosting when OFF)
     - Flame `EMISSION` `Strength`: `base_strength * k`
     - Flame `POINT` light `energy`: `k * base_energy * (1.0 + 0.14 * sin(frame * 0.85 + phase) + ...)`
   - **Gas Discharge Tubes**:
     - `PlasmaCore`, `PlasmaBulb_Bot`, `PlasmaBulb_Top` `hide_render` & `hide_viewport`: `k < 0.02` (shows empty clear borosilicate glass & electrodes when OFF)
     - Plasma `EMISSION` `Strength`: `k * base_strength * (1.0 + 0.04 * sin(frame * 0.9 + phase))`
     - `SpectralLight` / `SpectralBackLight` `energy`: `k * base_energy`
   - **Power Supplies (`PSU_Left`, `PSU_Right`)**:
     - Duplicate LED & backlit meter materials per PSU so each unit turns ON independently (`2.5 * k`, `0.14 * k`)
     - Rocker switch `rotation_euler[0]`: `radians(14.0 - 26.0 * min(1.0, max(0.0, k)))`
     - Voltage knob `rotation_euler[1]`: `radians(160.0 * min(1.0, max(0.0, k)))`

---

## 2. Precise Commands

Build `emission_spectra_ignition.blend`, render 12 Cycles preview stills (`~13s`), composite `storyboard/contact_sheet_ignition.png` (4×3 beats + cue dope-sheet), and render the 14s (`336` frames @ `24 fps`) EEVEE preview MP4:

```bash
python3 scripts/ignition_animator.py \
  --blend emission_spectra_lab.blend \
  --sequence shots/ignition_sequence.json \
  --out-blend emission_spectra_ignition.blend \
  --render-stills renders/ignition_stills \
  --contact-sheet storyboard/contact_sheet_ignition.png \
  --render-eevee renders/ignition_preview.mp4
```

Once the ignition timing and fly-by feel right in `renders/ignition_preview.mp4`, render full 1080p Cycles Metal GPU using `scripts/render_pipeline.py`:

```bash
# 1. Check 3 lookdev frames (start, midpoint, end) at 1920x1080 Cycles 96 spp
python3 scripts/render_pipeline.py --blend emission_spectra_ignition.blend --mode lookdev --out renders/lookdev_ignition

# 2. Resumable final 1080p Cycles render
python3 scripts/render_pipeline.py --blend emission_spectra_ignition.blend --mode final --resume --out renders/ignition_final.mp4
```
