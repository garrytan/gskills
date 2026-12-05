# Install test fixtures

Everything here is synthetic and exists only to test the installer.

- `gskills.json` has the same shape as the repository's `gskills.json`. The tests use the real file when it exists and this copy otherwise.
- `skills-v1/` and `skills-v2/` are two releases of a made-up skill set, used to test install and upgrade. No skill here does anything.
- `skills-sets/` holds skills for optional sets; the set tests write the `sets.json` that places them.
- `skills-helpers/` holds one skill whose script imports the shared helpers from `lib/` and reads `config/models.json` by relative path, the way real skills do, to check that an installed copy can run it.
