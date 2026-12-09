# stock-flow-library

A collection of books and papers containing system dynamics (stock-and-flow) models,
or models directly convertible to stocks and flows, curated as build cases for
[poietic-mcp](https://github.com/soobrosa/poietic-mcp).

- `system-dynamics-stock-flow-sources.md` — the annotated bibliography (books, papers,
  twelve convertible domains, collection status).
- `poietic-mcp-cases.md` — 48 build cases: stocks, flows, and key auxiliaries for each,
  re-specified with full stock/flow/auxiliary detail (fidelity-tagged `[full-text]` / `[canonical]`).
- `cases/`, `Makefile`, `scripts/` — one declarative build recipe per convertible domain
  (cases 36–48), converted to validated, simulated Poietic models via
  [poietic-mcp](https://github.com/soobrosa/poietic-mcp). `make` builds all thirteen into
  `models/*.poietic`, validates, runs, and checks expected behavior (`output/*.csv`);
  `make report` summarizes results.
- `figures/` — original figures extracted from the source papers (rasterized at 150 dpi
  by `extract_figures.py`, which locates captions geometrically and crops the figure zone).
- `.github/workflows/arxiv-daily.yml`, `scripts/arxiv_daily.mjs` — daily arXiv discovery:
  14 model-family queries over a rolling 48-hour window, cross-family dedup
  (`arxiv-seen.json`), triage scoring, full-text extraction gate, and a daily report
  under `reports/arxiv/`. Dispatch the workflow with `backfill_from`/`backfill_to`
  to walk the archive backward day by day (reports under `reports/arxiv/backfill-*.md`,
  capped at 30 days per dispatch). Backfill yield so far (Nov 13 – Dec 3, 2026):
  109 new papers, 10 gate-extractable, 2 promoted into `cases/`.
- `.github/workflows/arxiv-extract.yml`, `scripts/EXTRACTION_PROMPT.md` — LLM extraction
  in CI: after the daily discovery run (or on manual dispatch with a forced arXiv ID),
  a headless droid agent reads the gate-passing papers and transcribes them into
  candidate build recipes, which a macOS job then validates through the real Poietic
  build path. Results are posted to the "arXiv model builds" tracking issue (GitHub
  notifications deliver them by email); candidates stay unreviewed in artifacts and
  promotion into `cases/` remains manual. A local scheduled loop doing the same
  extraction runs as a fallback — see `docs/arxiv-ci-extraction.md` for the
  architecture, provisioning, and rollout state.
  - Known tuning knob: the triage rubric rejects papers below score 7 before the
    full-text gate runs. Backfill days average ~1 shortlisted paper per day at that
    bar; if yield stays thin, `--max-per-day` and the `score >= 7` threshold in
    `scripts/arxiv_daily.mjs` (plus the rubric in `scorePaper`) can be relaxed for
    backfill sweeps to let borderline papers reach the extraction gate — at the
    cost of more needs-review noise in the tracking issue.

| | |
|---|---|
| ![rework cycle](figures/rework_cycle.png) | ![SFD Zhang](figures/zhang_sfd.png) |
| ![C-ROADS](figures/croads_overview.png) | ![FREE carbon cycle](figures/fiddaman_carbon.png) |

All 12: rework cycle, PM control loops, PM ripple effects (Lyneis-Ford 2007), C-ROADS
overview (Sterman 2013), Zhang SFD (2021), WEEE SFD (Guo et al.), US iron cycle
(Müller 2006), Lotka figs 13-14 (1925), Gordon figs 4 and 6 (1954), FREE carbon cycle
(Fiddaman 1997).

## Disclaimer

This repository is a **non-commercial, educational research project**. Its purpose is to
study and document the structure of system-dynamics models for teaching and model-building
practice. No copyrighted source documents (PDFs, epubs) are distributed here — only
original written summaries, equation transcriptions for scholarly reference, and limited
low-resolution figure excerpts reproduced for citation, criticism, and review purposes,
which we believe constitutes fair use. All rights to the underlying works remain with
their authors and publishers. If you are a rights holder and believe any content here
infringes your rights, please open an issue and we will promptly remove or replace it.

The PDFs themselves are **not committed** (copyright). To fetch the open-access subset:

```bash
./download.sh
```

Paywalled sources (Godley & Lavoie, Sterman 2000, Cooper 1980, etc.) remain to be obtained
via institutional access, library lending, or author request — see the status
section of the sources file for the full missing list and what worked/failed.
