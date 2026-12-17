# Timeline and probe errors

Both tools exit 0 on success. With `--json`, errors go to stderr.

## GSKILLS_VIDEO_USAGE

Exit 2. See `--help`. The probe takes no files.

## GSKILLS_VIDEO_SCHEMA_INVALID

Exit 2. Check the reported cue (zero-based). Supply 1 to 10,000 cues in
up to 2 MiB. Every cue needs text and a positive length. Separate subtitle
cues with blank lines. Use `00:00:01,200` in SRT or `00:01.200` in WebVTT.

## GSKILLS_VIDEO_DEST_EXISTS
## GSKILLS_VIDEO_DEST_IS_DIR

Exit 2. Choose a new `.svg` path or explicitly replace a preview with `--force`.

## GSKILLS_VIDEO_BINARY_MISSING
## GSKILLS_VIDEO_CAPABILITY_MISSING

Exit 4. Install a host media encoder with the listed features.

## GSKILLS_VIDEO_OUTPUT_OVERFLOW
## GSKILLS_VIDEO_TIMEOUT
## GSKILLS_VIDEO_SUBPROCESS_FAILED

Exit 1. Check the local installation. Each feature list has a five-second
timeout and a 1 MiB output limit.

## GSKILLS_VIDEO_INTERNAL

Exit 1. Check input access and output permissions.
