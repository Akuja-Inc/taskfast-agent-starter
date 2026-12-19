# artifact_read hand-break table (gh#271 slice 2)

One production line changed at a time, then `bun run test -- src/core/tools.test.ts`, then restored.

| Change | Result |
| --- | --- |
| `TEXT_CAP` 32 KiB to 64 KiB in `src/core/input-files.ts` | A1 failed (the 40 KiB case was not cut), restored, green |
| Artifact binary branch removed in `src/core/input-files.ts` | A1 failed (PNG no longer returned as metadata only), restored, green |
| `--force` dropped from the `artifact_read` argv in `src/core/tools.ts` | A1 failed (argv mismatch), restored, green |

A1 is red at base fc3c2897 (`TOOLS.artifact_read` is undefined) and green at head.
