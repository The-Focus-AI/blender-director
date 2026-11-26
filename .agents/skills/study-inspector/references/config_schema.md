# Study Inspector Configuration & Manifest Schema

## Optional Override Config (`--config <path>`, `studies.json`, or `report_config.json`)

If `--config <path>` is omitted, `generate_study_report.py` automatically checks for `<input>/studies.json` and `<input>/report_config.json`. All fields are optional; omitted fields fall back to dynamic AST + filesystem auto-discovery.

```json
{
  "title": "TheFocus.AI — Physics & Component Study Inspector",
  "subtitle": "Controlled Blender 5.3 Cycles & Mantaflow investigations",
  "footer": "Generated with study-inspector",
  "exclude": ["*.tmp", "scratch_*"],
  "cache_policy": "metadata_only",
  "studies": {
    "study_01": {
      "title": "Volumetric Gas-Discharge Plasma + Double-Wall Glass",
      "summary": "Compares surface emission baseline against volumetric Argon and Neon.",
      "order": 1,
      "tags": ["Cycles", "Volume Principled", "Borosilicate"],
      "before_label": "Baseline",
      "after_label": "Volumetric",
      "panel_labels": [
        { "label": "BASELINE (Surface Emit)", "x": 24 },
        { "label": "VOLUMETRIC ARGON (Ar)", "x": 465 },
        { "label": "VOLUMETRIC NEON (Ne)", "x": 900 }
      ],
      "extra_assets": ["custom/reference_note.png"]
    }
  }
}
```

### Config Fields

| Key | Type | Default | Description |
|---|---|---|---|
| `title` | `string` | `"TheFocus.AI — Physics & Component Study Inspector"` | Report hero title (overridden by `--title` CLI flag) |
| `subtitle` | `string` | Auto-derived from sheet/input | Subtitle shown under hero heading |
| `footer` | `string` | Generator signature | Footer telemetry note |
| `exclude` | `string[]` | `[]` | Additional `fnmatch` glob patterns to ignore during discovery |
| `cache_policy` | `"metadata_only" \| "ignore"` | `"metadata_only"` | Summarize `cache_*/` OpenVDB/Mantaflow directories or skip them |
| `studies` | `object` | `{}` | Map keyed by study ID (`study_01`, `study_02`, …) overriding/enriching auto-discovered fields |

#### Per-Study `extra_assets` Containment Rules
- `studies.<id>.extra_assets` (`string[]`, optional): Additional files to stage into `assets/<id>/extra/`.
- Every entry **must be a relative path** (resolved relative to the study's directory in nested layouts, or `--input`) and **must resolve strictly inside `--input`**.
- Absolute paths, `..` traversal escaping `--input`, and symlinks inside `--input` whose resolved target lies outside `--input` are rejected with a `WARN:` to `stderr` and skipped.

## Generated `manifest.json` & Embedded `#study-report-data`

Both `<output>/manifest.json` and `<script id="study-report-data" type="application/json">` inside `<output>/index.html` share the exact same JSON structure:

```json
{
  "schema_version": 1,
  "generator": "study-inspector/1.0",
  "generated_at": "2026-11-26T09:55:00Z",
  "title": "TheFocus.AI — Physics & Component Study Inspector",
  "subtitle": "...",
  "footer": "...",
  "layout_mode": "flat | nested",
  "frames_mode": "all | keyframes | none",
  "include_blends": false,
  "symlink_mode": false,
  "staging_mode": "copy | symlink",
  "stats": {
    "study_count": 4,
    "helper_count": 3,
    "visual_asset_count": 104,
    "video_count": 2,
    "frame_count": 88,
    "texture_count": 4,
    "sheet_count": 1,
    "cache_count": 2,
    "cache_total_bytes": 198351502,
    "cache_vdb_count": 136,
    "staged_bytes": 43210000
  },
  "overview_sheets": [
    {
      "name": "physics_studies_sheet.png",
      "rel_path": "assets/sheets/physics_studies_sheet.png",
      "width": 1336,
      "height": 3542,
      "size_bytes": 2636731
    }
  ],
  "studies": [
    {
      "id": "study_01",
      "number": 1,
      "slug": "volumetric_plasma",
      "title": "...",
      "summary": "...",
      "tags": ["..."],
      "comparison": {
        "mode": "before_after | multi_panel | still_only | none",
        "before": null,
        "after": null,
        "composite": { "rel_path": "assets/study_01/study_01_ab_still.png", "width": 1280, "height": 720 },
        "panel_labels": []
      },
      "stills": [],
      "videos": [],
      "frame_sequences": [],
      "blends": [],
      "extra_assets": [
        {
          "name": "reference_note.png",
          "source_ref": "custom/reference_note.png",
          "rel_path": "assets/study_01/extra/reference_note.png",
          "kind": "image",
          "size_bytes": 12345,
          "size_human": "12.06 KB",
          "width": 640,
          "height": 480
        }
      ],
      "caches": [],
      "scripts": [],
      "parameters": [],
      "external_refs": []
    }
  ],
  "helpers": [],
  "shared_textures": []
}
```
