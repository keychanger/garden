# docs/

Design docs and behavioral specs for garden. Top-level entry-point docs
(`CLAUDE.md`, `DESIGN.md`, `WORKFLOWS.md`, `rules.md`) stay at the repo
root; this directory holds the rest.

Four kinds of doc live here:

- **Specs** — authoritative behavioral contracts. Open with the marker
  phrase *"if the code disagrees with this document, the code is wrong"*
  in the first paragraph. The reviewer treats them as source of truth and
  refuses to edit them to match the code; if the code disagrees, fix the
  code.
- **Design docs / plans for in-progress work** — forward-looking
  architecture for work that has at least one phase shipped or actively
  in flight. Authoritative for the design intent, not for the code yet.
- **Reference** — a map of behavior that is already implemented, written
  for an operator who must reason about it (e.g. a security posture and
  its residual risks). Not a contract in either direction: if it and the
  code disagree, whichever is wrong gets fixed.
- **Speculative designs and analyses** — anything not yet implemented, or
  external-codebase comparisons. These live under `docs/future/` so the
  path itself signals "do not act on this." Workers must not treat
  anything under `docs/future/` as a contract — see `rules.md`
  § Specifications and documentation.

Once a design doc's work ships, its content typically folds into the
relevant authoritative doc (`WORKFLOWS.md`, `DESIGN.md`, or a sibling spec)
and the original may be deleted or kept as historical record. When a
`docs/future/` doc graduates to in-progress work, move it up to `docs/`.

## Index

| Doc | Kind | Subject |
|---|---|---|
| [EXTENDING.md](EXTENDING.md) | reference | Checklists for adding a command, tmux hook, config key, garden-level setting, workflow, or harness — including the call sites that do not follow from registration |
| [STATUS.md](STATUS.md) | spec | Worker status state machine — display states, detection machinery, transition invariants |
| [SANDBOX-THREAT-MODEL.md](SANDBOX-THREAT-MODEL.md) | reference | Worker-sandbox security posture — trust boundaries, what the sandbox enforces (write confinement, egress allowlist, git-hook isolation, opt-in credential read-deny, registry guard), and the residual risks (Codex confinement, credential-deny verification, registry writability) |
| [PTY-FORK-FAILURE.md](PTY-FORK-FAILURE.md) | reference | The intermittent `fork failed: Device not configured` spawn failure — every ENXIO source in the pty path, and which failure-time capture field confirms or rules out each |
| [MULTI-MODEL.md](MULTI-MODEL.md) | design | Multi-model / multi-harness architecture. Phase 1 (provider layer: `garden provider`, worker env swap, reviewer pinning) shipped; harness adapters (Phases 2-5) are design targets. |
| [TRACKS.md](TRACKS.md) | spec (design target) | Multi-track projects and the promotion pipeline. No code yet. |
| [future/AUTONOMY-PROGRAM.md](future/AUTONOMY-PROGRAM.md) | speculative | North-star map sequencing the autonomy future-docs into one program: the three ceilings (origination, model/harness utilization, open-loop), which existing doc owns each slice, the telemetry-and-scheduler-first ordering, two net-new pieces (Codex second harness, the Advisor pattern), and two forks (Fork 1, backlog substrate, resolved to beads 2026-07-24 — the delegation loop is being built board-side; Fork 2, default-worker model, still open). |
| [future/PLAN-WORKFLOW.md](future/PLAN-WORKFLOW.md) | speculative | The plan workflow: convert human-described features into a beads graph for autonomous execution. No code today — workers must not run `bd` commands or file beads. Beads won the substrate fork (2026-07-24); sequenced after the board-side delegation loop, whose planner phase is a scaled-down first cut of this design. Sibling of designer (designer designs the doc, plan decomposes it), not superseded by it. |
| [future/DESIGNER-WORKFLOW.md](future/DESIGNER-WORKFLOW.md) | design record (shipped) | The designer workflow: a design-mode authoring workflow whose output is a design artifact rather than a commit. **Shipped 2026-07** — authoritative description now in `WORKFLOWS.md`; the doc records the design and its as-built deviations. |
| [future/GASTOWN-LESSONS.md](future/GASTOWN-LESSONS.md) | speculative | External-codebase analysis of `gastownhall/gastown` with a phased roadmap of borrowed primitives. Bead references describe gastown, not garden. |
| [future/PROJECT-CUSTOMIZATION.md](future/PROJECT-CUSTOMIZATION.md) | speculative | Brainstorm for expanding per-project (and possibly per-plot) customization: new config knobs, project-scoped skills and review rules, hardening passes, hygiene evaluator, and setup wizard. No code today. |
| [future/SPRIG.md](future/SPRIG.md) | speculative (partially superseded) | Sprig: latent self-improvement on idle quota — reviewer-enforced risk tiers, default-off surplus autoplant. Its flat-file backlog lost the substrate fork to beads (2026-07-24); the tiers, gate chain, and premature-done prerequisite survive and would re-target beads. No code today. |
| [future/MODEL-SELECTION.md](future/MODEL-SELECTION.md) | speculative | Automating model selection (Opus/Sonnet/Haiku + effort + provider): the measurement-not-prediction reframe, five code constraints, the escalate-safe/de-escalate-conservative asymmetry, a layered resolver, and Bedrock/Vertex-first multi-provider. No code today. |
| [future/CREWS.md](future/CREWS.md) | design record (shipped) | Making Codex a first-class citizen: the **crew** axis (a named bundle of role→harness/model/effort assignments, orthogonal to workflow) and the Codex **worker path**. **All six slices shipped** (2026-07-06 through 2026-07-19, incl. stored crews); residuals are live-verifying `codex resume`, Codex-aware draft detection, and grow harness selection. The doc is self-current and wins over older docs on shipped state. |
| [future/DESKTOP-NOTIFICATIONS.md](future/DESKTOP-NOTIFICATIONS.md) | speculative | Native macOS banners/sound when a worker finishes or gets stuck, riding the existing `transitionState` and `addAlert` chokepoints; plus a heavier menu-bar-app track. No code today (`garden notify`, `notify` config, `notify.ts` do not exist). |
| [future/SCHEDULED-HORIZON-REVIEW.md](future/SCHEDULED-HORIZON-REVIEW.md) | speculative | A deferred review that wakes a fresh worker days after a multi-phase merge to check whether a recorded decision drifted, using accumulated git/CI/sibling history. The longer-horizon sibling of the merge-time holistic review; gated on a pre-registered revisit hypothesis so it verifies rather than fishes. No code today. |
| [future/DRIVE-THE-DASHBOARD.md](future/DRIVE-THE-DASHBOARD.md) | speculative | Letting a worker or reviewer sandbox start a private tmux server so dashboard changes can be observed before merge. Holds the 2026-12-10 spike results (scripts in `future/drive-the-dashboard-spike/`): a scoped socket grant works on Codex, Claude Code also blocks ptys, a grant can be bent by renaming a socket in from a writable directory, and a Codex worker could reach any unix socket (closed: its network now runs through Codex's managed proxy). |

## Adding a new doc

New design docs and specs go in this directory directly (flat layout
until ~10 files; subdivide later). Speculative designs and external-
codebase analyses go under `docs/future/` instead — the path itself
signals "do not act on this." Filename in `UPPER-KEBAB-CASE.md`
matching the existing convention.

If the doc is a behavioral spec, open with the marker phrase. If it's
a forward-looking design, say so explicitly in a "Status" section near
the top. Either way, add a row to the index table above.
