# arXiv model-extraction instructions (droid exec / local loop)

You are extracting stock-and-flow models from arXiv papers into declarative
build recipes for the Poietic engine. Work inside the repository checkout you
were started in. The caller appends the operating context (today's date and an
optional forced arXiv ID) after these instructions.

## Paper selection

- If the context names a forced arXiv ID: extract exactly that paper, regardless
  of the daily report.
- Otherwise: find the most recent run in `reports/arxiv/index.json` — the entry
  with the newest `runAt` — and read the report file its `report` field points
  to (daily reports are `reports/arxiv/<date>.md`; backfill reports are
  `reports/arxiv/backfill-<date>.md`). Fall back to `reports/arxiv/<today>.md`
  (today = current UTC date) if the index is missing or has no `report` fields.
  Select at most **3** shortlisted
  papers whose full-text gate shows **extractable** (never needs-review, failed
  gates, or deferred). Enforce at most **1 paper per model family**. Skip any
  arXiv ID that already has a directory under `candidates/`.

## Per paper, one at a time

1. Scaffold: `node scripts/extract_candidate.mjs <arxiv-id>` — creates
   `candidates/<YYYY-MM-DD>/<id>/` with `metadata.json`, `assessment.md`, and
   `paper.pdf`.
2. Read the PDF thoroughly: displayed equations, appendices, parameter tables,
   simulation setup, reported results.
3. Write `candidates/<date>/<id>/cases/<slug>.json` following the **exact schema**
   of the existing `cases/*.json` (read `cases/36-sir.json` for the format):
   `case`, `domain`, `name`, `slug`, `source` (citation, arXiv URL, version,
   equations/sections used), `simulation` (start, final time, timestep, solver —
   use the paper's own settings), `nodes` (Stock / FlowRate / Auxiliary /
   GraphicalFunction), `flows` (material-flow direction), `checks` (finalMin /
   finalMax values justified by the paper's reported results).

## Non-negotiable extraction rules

- Prefer displayed equations and tables over diagrams.
- Preserve reported units, parameter values, and initial conditions.
- **Never invent missing values.** Record ambiguities and missing parameters in
  `assessment.md` instead.
- Distinguish direct transcription from inferred/normalized structure — label
  every inferred value and state which paper-reported ratio anchors it.
- Derive behavioral checks from the paper's reported results, never from your
  own generated model's output.
- **Set `extra: {allows_negative: true}` on every Stock unless the paper's model
  explicitly clamps the stock at zero.** The engine's non-negativity guard
  rescales a stock's outflows to the stock value whenever the outflow *rate*
  exceeds the stock level, which silently distorts any stock that turns over
  faster than once per time unit (e.g. second-order kinetics, predation).
- **Guard every ratio auxiliary whose denominator is zero at the initial time
  with `max(denominator, 1e-12)`.** The engine rejects any non-numeric cell in
  the simulation output, so a 0/0 in the t = 0 row (correlations, shares, or
  normalized ratios over stocks that all start at 0) fails the whole build
  even though every check passes.
  Papers' ODEs do not clamp; a transcription that clamps will fail its checks
  or, worse, pass wrong ones.
- If the model cannot be transcribed faithfully (missing parameters, unclear
  equations), do not write a recipe; classify the candidate **needs-review** in
  `assessment.md` with the recorded reasons.

## Boundaries

- Do NOT run `scripts/build_model.mjs` or any Poietic tooling — validation is a
  separate job that runs after you.
- Do NOT commit anything, do NOT modify `arxiv-seen.json` or `cases/`, and do
  not push. Candidates stay uncommitted until human review.
- Stop after 3 extraction attempts total, regardless of outcome.
- If nothing is extractable today, exit cleanly with a short explanation.
