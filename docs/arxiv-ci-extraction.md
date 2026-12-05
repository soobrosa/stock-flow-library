# CI deployment plan: LLM extraction on GitHub Actions

Status: **planned, not implemented** (2026-12-05). The deterministic half of the
arXiv pipeline (discovery, ranking, full-text gate, reports) already runs daily as
the `arxiv-daily` workflow. This plan moves the LLM half — paper reading, recipe
transcription, Poietic validation — into CI so the pipeline runs when the local
machine is off. Ground truth for validating the CI path: the local extraction of
[arXiv:2610.41042](https://arxiv.org/abs/2610.41042) (2026-12-05), whose recipe,
simulation results, and checks live in `candidates/2026-12-05/2610.41042/`.

## Target architecture

| Job | Runner | Does | Needs |
|---|---|---|---|
| 1. discover | `ubuntu-latest` | existing `arxiv-daily` workflow, unchanged | nothing new |
| 2. extract | `ubuntu-latest` | droid CLI headless with the loop prompt: reads today's report, picks gate-passing papers (max 3, 1 per family), scaffolds `candidates/`, reads each PDF, transcribes a `cases/*.json` recipe + `assessment.md` | `FACTORY_API_KEY` repo secret |
| 3. validate | `macos-latest` | provisions the poietic CLI (below), installs poietic-mcp, runs `scripts/build_model.mjs` on each candidate recipe; failures keep their classification and logs | none |

Triggering: job 2+3 run on `workflow_dispatch` (with optional `arxiv_id` input)
while staged; only attach them to the daily schedule after they reproduce the
local `2610.41042` result. Candidate artifacts are uploaded as workflow artifacts
(60-day retention); nothing unreviewed is committed to `main`, and `cases/`
promotion stays a manual step per the extraction plan.

## Poietic CLI provisioning (no daily builds)

`OpenPoiesis/poietic-tool` is public and MIT-licensed. It publishes **tags**
(latest `v0.11`) but **no releases** — there are no prebuilt binaries to download
yet (checked 2026-12-05). Provisioning strategy, in order of preference:

1. **Upstream release assets (preferred, once they exist).** If a
   `OpenPoiesis/poietic-tool` release ships a macOS (arm64) binary asset, job 3
   downloads it, chmods it onto `PATH`, done — no Swift toolchain, no build
   minutes. Worth an upstream issue asking for release assets; the local install
   (0.9) already proves the binary runs standalone.
2. **Build once, cache, never daily.** Until assets exist: `swift build -c release`
   at a **pinned tag** with `actions/cache` keyed on that tag (`poietic-cli-v0.9`).
   Cache hit = zero build. A build happens only on the first run or an intentional
   version bump. macOS runners bill at 10x Linux minutes on private repos, so the
   cache is what makes this economical; on a public repo minutes are free anyway.
3. **Self-hosted release asset (fallback).** A separate `poietic-release`
   workflow (manual or tag-triggered) builds the binary once and attaches it as a
   release asset **on this repository**; job 3 then just downloads our asset, same
   as option 1 without waiting on upstream.

**Version pinning:** the local validated binary reports **0.9**; upstream's latest
tag is **v0.11**. Pin CI to the same version as local (0.9) so CI validation
matches the local ground truth exactly. Upgrade to v0.11 deliberately: validate
the local candidate against 0.11 first, confirm the four checks still pass, then
bump the pin in both places.

## Staged rollout

1. Job 3 alone (`workflow_dispatch`, input `arxiv_id = 2610.41042`): validate the
   already-transcribed local recipe in CI; expect the same 4/4 checks and
   simulation values. This tests provisioning + poietic-mcp on the runner with
   zero LLM cost.
2. Add job 2 (droid CLI + `FACTORY_API_KEY`): re-extract `2610.41042` from the
   PDF and compare the generated recipe's checks and key outputs against the
   local candidate. Expect close-but-not-identical numbers (LLM nondeterminism);
   the paper's reported values are the acceptance bar, not byte equality.
3. Wire jobs 2–3 into the daily schedule behind the shortlist check, with the
   local loop retired or kept as fallback. Pick one authoritative environment;
   the other becomes documented fallback.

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

- droid CLI headless mode: confirm install method and `exec` flags for
  non-interactive CI use with a pinned model (same model as the local loop, or a
  deliberate upgrade).
- Candidate artifacts in CI: workflow artifacts (expiring) vs a `candidates`
  branch (durable, reviewable in PRs). Leaning branch for review ergonomics.
- Whether upstream would accept an issue/PR adding release assets to
  `OpenPoiesis/poietic-tool`.
