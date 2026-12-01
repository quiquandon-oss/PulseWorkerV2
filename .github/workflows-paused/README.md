# Paused workflows (archived, not run)

GitHub Actions reads workflows only from `.github/workflows/`. The files here can run in no way: no schedule, no manual dispatch and no `workflow_call`.

| File | Paused | Reason (research/evaluations/2026-10-31-portfolio.md) |
| -- | -- | -- |
| `exp005-source-effectiveness.yml` | 2026-12-01, owner decision (QUI-13) | predictive evaluation blocked until the first fully post-seal window (about 7 Jan 2027) |
| `exp009-event-source-evidence.yml` | same | structural-only; structural milestone (7/7) met on 31 Oct |
| `exp010-source-dialogue-validation.yml` | same | structural-only; structural milestone (6/6) met on 31 Oct |

**To resume a workflow** (this needs a recorded owner decision):
1. Move the file back to `.github/workflows/`.
2. Restore its commented `schedule` and `workflow_dispatch` lines.
3. Open a reviewed PR with the change.
