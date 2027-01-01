# CI deployment plan: LLM extraction on GitHub Actions

Status: **implemented and verified end-to-end in CI** (run
[47525278812](https://github.com/soobrosa/stock-flow-library/actions/runs/47525278812),
2026-12-05). The deterministic half of
the arXiv pipeline (discovery, ranking, full-text gate, reports) runs daily as
the `arxiv-daily` workflow. The LLM half — paper reading, recipe transcription
via `droid exec`, and Poietic validation on a macOS runner — runs as
`arxiv-extract`, chained onto the daily discovery run and available manually
with an optional forced arXiv ID. Dispatch with `arxiv_ids` (comma- or
newline-separated) to force a whole list: each paper runs in its own
`droid exec` session so one failure cannot sink the batch, per-paper
transcripts and an `extraction-status.txt` summary land in the transcript
artifact, and batches must stay under the 75-minute job timeout (~10 papers at
the observed ~5 min/paper). Ground truth for validating the CI path: the
local extraction of
[arXiv:2610.41042](https://arxiv.org/abs/2610.41042) (2026-12-05), whose recipe,
simulation results, and checks live in `candidates/2026-12-05/2610.41042/`.

First CI acceptance run (forced `arxiv_id=2610.41042`): the agent transcribed
the paper's fully-specified sub-models (network adequacy, road-user charge),
classified the full fleet model needs-review with the missing parameters
listed, and both recipes **passed** the real Poietic build path. Results were
posted to the tracking issue. Three CI quirks were fixed on the way: the
candidate glob must span `candidates/<date>/<id>/cases/` (two levels), the
runner needs the Swift 6.4.2 toolchain installed from swift.org (images ship
6.3.3 even in the newest Xcode), and the tracking-issue notification must fire
even when validation fails.

What local verification established before writing the workflow:

- The Poietic CLI build from `OpenPoiesis/poietic-tool` **main** (commit
  `c9b4ab7`, engine version 0.10) reproduces the local candidate bit-identically
  (same 4 checks, same simulation values).
- The `v0.9` and `v0.11` **tags no longer compile** against Swift 6.4 — so CI
  pins the commit, not a tag. Upstream still publishes no release binaries.
- `poietic-mcp` is public, and its `dist/` is not committed, so CI clones it and
  runs `npm ci && npm run build`.
- Droid Exec in CI: install `@factory/cli` from npm at a pinned version, expose
  a Factory API key as the `FACTORY_API_KEY` env secret (no interactive login),
  and run `droid exec --auto medium` — the default autonomy is read-only, which
  cannot write candidate files. Exit code 0 means the turn completed, not that
  extraction succeeded, so the validate job re-checks the work.

## Target architecture

| Job | Runner | Does | Needs |
|---|---|---|---|
| 1. discover | `ubuntu-latest` | existing `arxiv-daily` workflow, unchanged | nothing new |
| 2. extract | `ubuntu-latest` | droid CLI headless with the loop prompt: reads today's report, picks gate-passing papers (max 3, 1 per family), scaffolds `candidates/`, reads each PDF, transcribes a `cases/*.json` recipe + `assessment.md` | `FACTORY_API_KEY` repo secret |
| 3. validate | `macos-latest` | provisions the poietic CLI (below), installs poietic-mcp, runs `scripts/build_model.mjs` on each candidate recipe; failures keep their classification and logs | none |
| 4. promote | `ubuntu-latest` | commits every PASS recipe into `cases/` via `scripts/promote_candidates.mjs` (renumbered, notes.md line) and comments the outcome on the tracking issue | `contents: write` |
| 5. backfill-sweep | `macos-latest` | separate `backfill-promote.yml` workflow, daily: downloads the parked `candidates-` artifacts and recorded PASS verdicts of all `arxiv-extract` runs from the last 30 days, re-validates recipes that never got a verdict (runner shortage, job-level failure), promotes via the same idempotent script, comments on the tracking issue | `actions: read`, `contents: write` |

## Auto-promotion policy

Validation is the promotion gate. A recipe only exists after the extractor's
own gate accepted the paper (the extraction prompt refuses to write recipes
for needs-review papers), and `scripts/build_model.mjs` must pass every
check. The promote job therefore promotes exactly the PASS recipes of a run —
the same rule the manual promotions followed (all 8 CI-validated candidates
parked up to 2026-12-12 were promoted; no PASS candidate was ever rejected on
review). Judgment lives upstream in extraction and validation; the promote
step is mechanical renumbering (`case` integer, `N-` slug prefix, file
rename) plus a `reports/arxiv/notes.md` line. FAILs and job-level failures
stay parked in the CI artifacts for review. Rollback is a plain `git revert`
of the promote commit.

Coverage of the promote job is per-run: it only sees the run that produced it.
The daily backfill sweep (job 5) covers everything else — candidates parked
before auto-promotion went live, and candidates from runs whose validate job
died before checking (e.g. macOS runner shortage). It trusts a recorded PASS
verdict and re-validates anything without one, so no candidate ever depends on
a manual local run to reach `cases/`. Its window is 30 days, inside the
60-day artifact retention; past that the artifacts are gone entirely.

Triggering: job 2+3 run on `workflow_dispatch` (with optional `arxiv_id` input)
while staged; only attach them to the daily schedule after they reproduce the
local `2610.41042` result. Candidate artifacts are uploaded as workflow artifacts
(60-day retention); the promote job (job 4) commits PASS recipes to `main`
automatically — see "Auto-promotion policy" above.

## Poietic CLI provisioning (no daily builds)

`OpenPoiesis/poietic-tool` is public and MIT-licensed. It publishes **tags**
but **no releases** — there are no prebuilt binaries to download (checked
2026-12-05) — and the published tags no longer compile against current Swift,
so "use the latest release" is not currently possible. Provisioning strategy:

1. **Upstream release assets (preferred, once they exist).** If a
   `OpenPoiesis/poietic-tool` release ships a macOS (arm64) binary asset, the
   validate job should download it instead of building — worth an upstream issue.
2. **Pinned-commit build, cached (current implementation).** CI builds commit
   `c9b4ab7` once and caches `.build` via `actions/cache` keyed on that commit,
   so daily runs hit the cache and never rebuild. A build happens only on the
   first run or an intentional pin bump.
3. **Self-hosted release asset (fallback).** A separate `poietic-release`
   workflow builds the binary once and attaches it as a release asset **on this
   repository**; the validate job then downloads our asset.

**Version pinning:** local 0.9-binary vs upstream tags vs main. The pinned
commit `c9b4ab7` (engine 0.10) was validated against the local candidate and
reproduces it exactly. Upgrade deliberately: verify the local candidate against
a newer build, confirm the four checks still pass, then bump the pin here and
re-extract the ground-truth candidate in CI.

## Staged rollout

1. ~~Job 3 alone (`workflow_dispatch`, input `arxiv_id = 2610.41042`): validate
   the already-transcribed local recipe in CI.~~ — the recipe-level equivalent
   was verified locally: the pinned-commit Poietic build reproduces the local
   candidate bit-identically.
2. ~~Add job 2 (droid CLI + `FACTORY_API_KEY`)~~ — **done and verified**: the
   secret was added, the forced-ID run extracted and validated in CI (both
   recipes PASS), and the notification landed on the tracking issue. The daily
   chain (workflow_run on the scheduled arxiv-daily run) is wired and takes
   effect on the next scheduled discovery run. Remaining decision: retire the
   local 10:05 loop or keep it as fallback — pick one authoritative environment.

## Costs and guardrails

- LLM tokens bill to the Factory key; the max-3-attempts cap and the
  gate-passing precondition keep a quiet day at near-zero cost.
- macOS minutes: cached build amortizes to minutes per quarter; free on public repos.
- Secret hygiene: `FACTORY_API_KEY` as an Actions secret only, never in logs;
  the droid CLI must run non-interactively with a scoped project directory
  (the checkout), not the user's home.
- Failure handling mirrors the local loop: failures are classified
  (`missing-parameters`, `unsupported-structure`, `validation-failure`,
  `simulation-failure`, `unclear-source`) and logged in `assessment.md`; never
  repair parameters until output looks plausible.

## Open questions

- macOS runner Swift toolchain vs the pinned commit: the build is verified on
  local Swift 6.4 but not yet on the runner image's toolchain. If the runner's
  Xcode is older, pin it with a setup-xcode step.
- Whether upstream would accept an issue/PR adding release assets to
  `OpenPoiesis/poietic-tool` (would let CI drop the build + cache entirely).
- Long-term: retire the local 10:05 loop once CI extraction is proven, or keep
  it as the fallback when runners/credits are unavailable.
