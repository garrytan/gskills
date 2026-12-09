---
name: parametric-cad-prototype
version: 1.0.0
description: "Design a 3D-printable prototype, CNC bracket or housing, or STEP/STL part with CadQuery: avoids thin-cover BRep fillet failures, exports STEP and STL, checks watertightness and print metrics with trimesh, and renders a headless multi-angle 3D preview PNG."
triggers:
  - "parametric cad prototype"
  - "cadquery step and stl part"
  - "design 3d printable enclosure"
  - "check watertight stl with trimesh"
  - "render headless cad preview png"
  - "design cnc bracket in cadquery"
tools:
  - exec
  - read
  - write
mutating: true
proactive: on-request
composes:
  - skill: dfm-bralla
    mode: optional
    sections:
      - "Section 2"
      - "Section 3"
    role: "CNC fillet/wall and polymer/heat-set insert DFM rules"
---

# Parametric CAD Prototype (CadQuery -> STEP/STL + 3D Preview)

Use this procedure whenever designing physical parts, 3D-printable enclosures, or CNC brackets in a headless Python/CadQuery environment.

## Composed Skills
- `dfm-bralla` (optional, Sections 2–3): CNC internal radii/wall minimums and polymer/composite heat-set insert boss DFM guardrails.

For studio-lit Cycles CPU exploded assembly renders beyond a quick matplotlib preview, pair with `blender-cad-render`.

## 1. Run CadQuery in the CAD Python Environment
- Execute CAD build and verification scripts with `python3` in your CadQuery virtual environment (with `cadquery`, `trimesh`, `numpy`, and `matplotlib` installed) rather than reinstalling packages or hitting missing-module errors on bare system Python.
- Keep parametric source scripts in the project's `cad/` directory and export artifacts to `cad/exports/`.

## 2. Avoid BRep Fillet Failures on Thin Covers
- Never apply a large body-corner fillet radius to an edge shorter than the fillet radius (such as a 3–4 mm rear cover plate); OpenCASCADE fails with `StdFail_NotDone`.
- For thin covers or plates, sketch the silhouette on the face plane, extrude along the thickness axis, and fillet only the outer perimeter corners along the normal axis (e.g., `.edges("|Y").fillet(4.0)`).

## 3. Export Both CNC and 3D-Print Formats
- Export every part to both `.step` (for CNC machining shops) and `.stl` (`cq.exporters.export(solid, stl_path, tolerance=0.05, angularTolerance=0.1)` for FDM/SLA slicers).
- Respect the repository's `.gitignore`: if `*.stl` is ignored, keep `.stl` outputs untracked unless the user explicitly asks to commit binary meshes alongside `.step` (and confirm before running `git add -f <path>`).

## 4. Verify Watertightness and Print Metrics with trimesh
- Load every exported `.stl` with `trimesh.load(path)` and verify:
  - `mesh.is_watertight` is `True` (do not ship non-watertight meshes).
  - `mesh.bounding_box.extents` fits the target printer bed (e.g., `<= 256 x 256 mm` for common mid-size enclosed FDM printers).
  - Estimated PLA mass: `(mesh.volume / 1000.0) * 1.24 * 0.35` grams (assuming ~35% effective walls + infill).

## 5. Render a Headless 3D Multi-Angle Preview PNG
- Render without an X server or OpenGL display by using `matplotlib.use("Agg")` and `mpl_toolkits.mplot3d.art3d.Poly3DCollection` with Lambert face-normal shading (`shade = np.clip(0.38 + 0.62 * np.abs(mesh.face_normals @ light), 0.25, 1.0)`).
- Plot Front 3/4, Rear 3/4, and Exploded views on a high-contrast background (`#0f1419`) with distinct part colors so assemblies read clearly on small screens.
- Save the PNG to a local scratch or output directory, inspect it visually to verify orientation and geometry before delivery, and attach or return the verified render path.

## 6. Standing Delivery Summary
- Summarize the part in plain English: outer dimensions in mm, estimated filament weight and rough print time, key cutouts/mounting features, and what plastic validates versus when to transition to CNC metal.
