# Shot List Schema & Multi-Camera Marker Binding

Reference specification for `shots/shot_list.json` consumed by `scripts/multicam_builder.py` and `scripts/storyboard.py`.

---

## Top-Level JSON Schema (`shots/shot_list.json`)

| Field | Type | Required | Description |
| :--- | :--- | :--- | :--- |
| `project` | `string` | Yes | Project identifier (e.g., `"emission_spectra_lab"`). |
| `fps` | `integer` | Yes | Timeline frames per second (e.g., `24`). Overridable via `--fps`. |
| `frame_start` | `integer` | Yes | Global timeline start frame (e.g., `1`). |
| `frame_end` | `integer` | Yes | Global timeline end frame (e.g., `168`). |
| `resolution` | `[int, int]` | No | Target final `[width, height]` (e.g., `[1920, 1080]`). |
| `shots` | `array<Shot>` | Yes | Ordered list of shot definitions spanning the timeline. |

---

## `Shot` Object Fields

| Field | Type | Required | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `string` | Yes | — | Unique shot identifier used for still filenames (`renders/multicam_stills/<id>.png`, e.g., `"shot_01"`). |
| `shot_number` | `integer` | Yes | — | 1-based display index for storyboard badges. |
| `camera_name` | `string` | Yes | — | Name assigned to the Blender camera object (`Cam_01_FlameMacro`) and its timeline marker. |
| `title` | `string` | Yes | — | Short human-readable shot title. |
| `description` | `string` | No | `""` | Shot action/framing summary. |
| `frame_start` | `integer` | Yes | — | Inclusive start frame for the shot and timeline marker cut frame. |
| `frame_end` | `integer` | Yes | — | Inclusive end frame for camera/target/focus drift keyframes. |
| `still_frame` | `integer` | No | midpoint | Hero frame rendered by `multicam_builder.py --render-stills` and indexed by `storyboard.py`. |
| `lens_mm` | `float` | Yes | — | Starting focal length in mm (36mm full-frame sensor). |
| `lens_end_mm` | `float` | No | `lens_mm` | Optional ending focal length at `frame_end` for animated zoom. |
| `fstop` | `float` | No | `3.2` | Depth-of-field aperture f-stop (`cam_data.dof.aperture_fstop`). |
| `cam_start` | `[x, y, z]` | Yes | — | Camera world location at `frame_start`. |
| `cam_end` | `[x, y, z]` | Yes | — | Camera world location at `frame_end`. |
| `target_start` | `[x, y, z]` | Yes | — | `<camera_name>_Target` empty world location at `frame_start`. |
| `target_end` | `[x, y, z]` | Yes | — | `<camera_name>_Target` empty world location at `frame_end`. |
| `focus_start` | `[x, y, z]` | No | uses target | Optional `<camera_name>_Focus` empty location at `frame_start` for rack focus. |
| `focus_end` | `[x, y, z]` | No | `focus_start` | Optional `<camera_name>_Focus` empty location at `frame_end` for rack focus. |
| `interpolation` | `string` | No | `"BEZIER"` | Keyframe interpolation mode (`BEZIER`, `LINEAR`, etc.) applied via layered-action channelbags. |
| `notes` | `string` | No | `""` | Production notes shown in contact sheets and `storyboard/index.html`. |

---

## Camera Rig & Timeline Marker Binding (`scripts/multicam_builder.py`)

Running `scripts/multicam_builder.py` never overwrites `--blend`; it builds the rig in a `Multicam_Rig` collection and writes `--out-blend` (e.g., `emission_spectra_multicam.blend`):

1. **Target Empty (`<camera_name>_Target`)**: `PLAIN_AXES` empty keyframed from `target_start` (`frame_start`) to `target_end` (`frame_end`).
2. **Focus Empty (`<camera_name>_Focus` or target fallback)**: When `focus_start` is present, a `SPHERE` empty is created and keyframed from `focus_start` to `focus_end`; otherwise `cam_data.dof.focus_object` tracks `<camera_name>_Target`.
3. **Camera (`<camera_name>`)**: 36mm sensor (`clip_start=0.02`, `clip_end=100.0`), `use_dof = True`, keyframed from `cam_start` to `cam_end`, constrained with `TRACK_TO` (`TRACK_NEGATIVE_Z`, `UP_Y`) pointing at `<camera_name>_Target`.
4. **Timeline Marker Binding**: `scene.timeline_markers` is cleared, and for each shot a marker named `camera_name` is created at `frame_start` with `marker.camera = cam_obj`. `scene.camera` is initialized to the first shot's camera.

---

## Example Shot Entry (Rack Focus)

```json
{
  "id": "shot_02",
  "shot_number": 2,
  "camera_name": "Cam_02_ArgonViolet",
  "title": "Argon Violet Rack Focus",
  "description": "Low-angle rack focus from Argon tape onto Tube_Argon vivid purple plasma glow.",
  "frame_start": 29,
  "frame_end": 56,
  "still_frame": 48,
  "lens_mm": 32.0,
  "fstop": 2.2,
  "cam_start": [-0.67, -0.63, 0.08],
  "cam_end": [-0.60, -0.57, 0.105],
  "target_start": [-0.56, 0.01, 0.125],
  "target_end": [-0.56, 0.025, 0.14],
  "focus_start": [-0.56, -0.105, 0.005],
  "focus_end": [-0.56, 0.045, 0.175],
  "interpolation": "BEZIER",
  "notes": "Low bench-level angle racking focus from Tape_Argon foreground to vivid violet plasma core."
}
```

## Prototype Shot Breakdown (`emission_spectra_multicam.blend`)

| Shot | Frames | Still | Camera | Lens / f-stop | Role |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `shot_01` | 1–28 | 14 | `Cam_01_FlameMacro` | 35mm / f/3.2 | Macro drift on `Burner_Methane` needle valve, flame & tape |
| `shot_02` | 29–56 | 48 | `Cam_02_ArgonViolet` | 32mm / f/2.2 | Low-angle rack focus `Tape_Argon` → `Tube_Argon` |
| `shot_03` | 57–84 | 70 | `Cam_03_NeonDanger` | 35mm / f/4.0 | `Tube_Neon`, `Tape_Neon` & unobstructed `PSU_Left` DANGER sticker |
| `shot_04` | 85–112 | 98 | `Cam_04_HydrogenHelium` | 44mm / f/3.2 | Lateral glide across `Tube_Hydrogen` & `Tube_Helium` |
| `shot_05` | 113–140 | 126 | `Cam_05_BenchAngle` | 32mm / f/3.5 | Diagonal 3/4 bench sweep showing reflections & HV wires |
| `shot_06` | 141–168 | 158 | `Cam_06_WideHero` | 36mm / f/5.6 | Wide 7-station establishing pullback |
