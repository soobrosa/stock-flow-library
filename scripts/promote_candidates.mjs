#!/usr/bin/env node
// Auto-promote validated candidate recipes into cases/.
//
// Input: a validation-results.txt in the format the CI validate job writes
// ("PASS <path>" / "FAIL <path>" per candidate recipe). Only PASS recipes are
// promoted — validation is the promotion gate, exactly like the manual
// promotions before this script existed. needs-review papers never reach a
// recipe (the extraction prompt refuses to write one), so they cannot arrive
// here; FAILs stay parked in the CI artifact for review.
//
// Promotion is mechanical (matches the manual Dec-12 promotions):
//   - "case": "cand-<id>"  -> next free integer case number
//   - "slug": "<slug>"     -> "<N>-<slug>"
//   - file renamed candidates/<date>/<id>/cases/<name>.json -> cases/<N>-<slug>.json
//   - one line appended to reports/arxiv/notes.md
// Recipes are renumbered sequentially so a candidate numbered against a stale
// library can never collide (the extractor numbers against its own snapshot).
//
// Usage: node scripts/promote_candidates.mjs <validation-results.txt> [run-id]

import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';

const [resultsFile = 'validation-results.txt', runId = ''] = process.argv.slice(2);

const passPaths = readFileSync(resultsFile, 'utf8')
  .split('\n')
  .filter((line) => line.startsWith('PASS '))
  .map((line) => line.slice(5).trim())
  .filter(Boolean);

if (passPaths.length === 0) {
  console.log('Nothing to promote (no PASS lines in ' + resultsFile + ').');
  process.exit(0);
}

// Next free case number: max over committed cases (JSON "case" field, with
// the filename prefix as fallback for hand-written files).
let next = 0;
const existingUrls = new Set();
for (const file of readdirSync('cases')) {
  if (!file.endsWith('.json')) continue;
  let n = parseInt(file, 10);
  let recipe = null;
  if (!Number.isFinite(n)) {
    try {
      recipe = JSON.parse(readFileSync(join('cases', file), 'utf8'));
      n = recipe.case;
    } catch {
      n = NaN;
    }
  }
  if (Number.isInteger(n) && n > next) next = n;
  // Dedup state: the paper URL every case carries in source (object or
  // string). Makes the promote job idempotent against "re-run failed jobs",
  // which would otherwise re-promote the same paper under a fresh number.
  try {
    const src = JSON.parse(readFileSync(join('cases', file), 'utf8')).source;
    if (typeof src === 'string') existingUrls.add(src);
    else if (src && typeof src.url === 'string') existingUrls.add(src.url);
  } catch {
    // Unparsable case file: dedup simply does not see it.
  }
}
next += 1;

const promoted = [];
for (const recipePath of passPaths.sort()) {
  const recipe = JSON.parse(readFileSync(recipePath, 'utf8'));
  // candidates/<date>/<arxiv-id>/cases/<file>.json
  const [, date, arxivId] = recipePath.split('/');
  const url = `https://arxiv.org/abs/${arxivId}`;
  // Substring match: sources are usually prose ("Author 2026, 'Title',
  // arXiv:2612.10932v1 (https://arxiv.org/abs/2612.10932); ...") where the
  // URL sits mid-string, so a startsWith check lets already-promoted papers
  // through and duplicates the whole case set.
  if (existingUrls.has(url) || [...existingUrls].some((u) => u.includes(url))) {
    console.log(`SKIP ${recipePath} — arXiv ${arxivId} already has a case in the library.`);
    continue;
  }
  if (typeof recipe.slug !== 'string' || recipe.slug === '') {
    console.error(`ERROR: ${recipePath} has no slug — refusing to promote.`);
    process.exit(1);
  }
  // The extractor sometimes numbers candidate filenames against its snapshot
  // of the library; strip any such prefix before assigning the promoted number.
  const slug = recipe.slug.replace(/^\d+-/, '');
  const outFile = `${next}-${slug}.json`;
  if (existsSync(join('cases', outFile))) {
    console.error(`ERROR: cases/${outFile} already exists — refusing to overwrite.`);
    process.exit(1);
  }
  recipe.case = next;
  recipe.slug = outFile.replace(/\.json$/, '');
  writeFileSync(
    join('cases', outFile),
    JSON.stringify(recipe, null, 2) + '\n'
  );
  const notesLine =
    `${date}: auto-promoted from CI run ${runId || 'unknown'}` +
    ` (arXiv ${arxivId}) -> cases/${outFile}`;
  if (existsSync('reports/arxiv/notes.md')) {
    const notes = readFileSync('reports/arxiv/notes.md', 'utf8');
    writeFileSync('reports/arxiv/notes.md', notes.replace(/\n*$/, '\n') + notesLine + '\n');
  }
  console.log(`PROMOTED cases/${outFile} (from ${recipePath})`);
  promoted.push(outFile);
  next += 1;
}

console.log(`Promoted ${promoted.length} recipe(s): ${promoted.join(', ')}`);
