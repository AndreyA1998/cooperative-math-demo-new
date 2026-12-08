# Public Cooperative Math demo: trees of tasks

- This repository owns the static browser UI, the Python API bridge `python/math_demo` and the published runtime. It has no tests and no Python HTTP backend.
- Mathematical source belongs to the private research `codex/math-dataset-new` branch. Update `runtime.zip` and `runtime.json` with `scripts/export_runtime.py SOURCE_CHECKOUT` from a committed, verified source checkout; never patch archived generator code manually. Formal proofs and tests of the source stay out of the runtime.
- GitHub Pages publishes `main` after the workflow builds the artifact. The user authorized this public demo; do not infer authorization to push the separate research repository.
- A tree is a pure function of its request — the sizes, the split and two seeds. Seeds are decimal strings, never parsed JavaScript numbers. Keep the model text separate from presentation markup and from source IDs.
- Use the Mac only for source edits, synchronization and visual inspection; run the export and any check on the server, in the project's own environment. No local venv, package cache or model weights. Runtime and math display CDN versions are pinned.
- Do not publish private research reports, chat history or credentials. Preserve MATH license/provenance in the runtime archive.
