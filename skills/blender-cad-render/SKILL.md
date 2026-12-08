---
name: blender-cad-render
version: 1.0.0
description: |
  Headless Blender Cycles CPU studio renderer for true-geometry 3D exploded
  assemblies from STL, OBJ, or GLB meshes (tessellated from CadQuery STEP or
  KiCad GLB). Enforces zero AI geometry hallucinations, deterministic exit
  codes, Blender 3.4.x vs. 4.x API branching, and bounding-box verification.
triggers:
  - "headless blender cad render"
  - "exploded assembly 3d render"
  - "render stl assembly in blender"
  - "blender cycles cad studio"
  - "render step assembly png"
  - "cad exploded view render"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
---

# Headless Blender Studio CAD Renderer

## Binary Check & Mandatory Invocation
- Check `blender --version` first (Blender 3.4.x headless builds are common on LTS Linux; branch cleanly on `bpy.app.version` when running on Blender 4.x). ALWAYS pass `--python-exit-code 1` so script exceptions fail loudly:
  `blender -b --factory-startup --python-exit-code 1 --python render.py -- args.json result.json`

## Blender 3.4.x vs. 4.x Compatibility Rules
1. **Disable OpenImageDenoise on headless/minimal builds:** Cycles defaults to `use_denoising=True` and crashes with `RuntimeError: Build without OpenImageDenoiser` when OIDN is not compiled in. Set `scene.cycles.use_denoising = False` unconditionally unless OIDN support is explicitly verified.
2. **Deterministic Cycles CPU:** Set `scene.render.engine = 'CYCLES'`; `scene.cycles.device = 'CPU'`; `scene.cycles.samples = 64`; `scene.cycles.seed = 0`; `scene.cycles.use_animated_seed = False`.
3. **Pure white studio background:** The default Filmic view transform turns `#FFFFFF` gray. Set `scene.view_settings.view_transform = 'Standard'` and `scene.render.film_transparent = True`, then composite over pure `#FFFFFF`.
4. **No stock STEP importer in Blender:** Accepted inputs are STL, OBJ, or GLB only. Tessellate CadQuery STEP shapes first with `python3` in your CadQuery environment (`cq.exporters.export(shape, 'part.stl', tolerance=0.01, angularTolerance=0.1)`) and export PCBs via `kicad-cli pcb export glb`.
5. **Import STL with mm-to-m conversion ONCE (version-gated):**
   - On Blender 3.x: `bpy.ops.import_mesh.stl(filepath=p, global_scale=0.001)`.
   - On Blender 4.x (`bpy.app.version >= (4, 0, 0)`): `bpy.ops.wm.stl_import(filepath=p, global_scale=0.001)`.
   - Scale explosion offset vectors from mm to m once. NOTE: `kicad-cli pcb export glb` outputs glTF already in **METERS** — do NOT scale GLB by `0.001` when combining with CadQuery STLs.
6. **Principled BSDF socket names (version-gated):**
   - On Blender 3.x: use `'Transmission'` and `'Specular'`.
   - On Blender 4.x: use `'Transmission Weight'` and `'Specular IOR Level'`.
   - Convert sRGB hex colors to linear RGB before assigning.

## Structured I/O & Validation Contract
- Pass part paths, explosion vectors (mm), material presets, and camera pose in `args.json`.
- Before exploding, verify the assembled world-space bounding box of each imported part matches the source CadQuery bounding box within `0.1 mm` (bounding-box checks verify scale and placement, not full surface fidelity).
- Write `result.json` atomically ONLY after rendering completes and the output PNG is verified non-empty and non-uniform; exit nonzero on any error.

## Standard Hardware Material Presets (Principled BSDF, linear RGB)
- `petg_cf`: matte charcoal (`#1E2023`), roughness `0.58`, metallic `0.05`
- `anodized_crimson`: deep red (`#9E1B24`), roughness `0.28`, metallic `0.85`
- `brushed_stainless`: (`#C8CCD0`), roughness `0.25`, metallic `0.95`
- `brass_shim`: (`#C9A24B`), roughness `0.30`, metallic `0.90`
- `petg_orange`: (`#D95D1E`), roughness `0.45`, metallic `0.0`
- `pcb_green`: (`#17522B`), roughness `0.35`, metallic `0.05`
- `optical_glass`: Transmission `0.92`, IOR `1.51`, roughness `0.03`
