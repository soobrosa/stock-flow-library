#!/usr/bin/env node
// Daily arXiv discovery, ranking, and reporting for stock-flow model candidates.
//
// Implements the pipeline from the arXiv extraction plan (see plan §1-§2, §5):
//   1. Discover papers via a union of 14 model-family queries over a rolling
//      48-hour window (with 3s spacing and bounded 429/503 backoff).
//   2. Deduplicate by base arXiv ID across families against arxiv-seen.json.
//   3. Score each unseen paper on title + abstract (triage rubric).
//   4. Shortlist the top scorers (score >= 7, max 3/day, max 1 per family/day)
//      and run the full-text extraction gate on them.
//   5. Write reports/arxiv/YYYY-MM-DD.md and reports/arxiv/index.json.
//
// Modes:
//   node scripts/arxiv_daily.mjs               discover + rank + gate + report
//   node scripts/arxiv_daily.mjs --extract     also scaffold candidates/
//   node scripts/arxiv_daily.mjs --dry-run     report to stdout, write nothing
//   node scripts/arxiv_daily.mjs --from 2026-06-01 --to 2026-12-04   probe
//   node scripts/arxiv_daily.mjs --backfill 2026-11-20   scan one past day
//   node scripts/arxiv_daily.mjs --backfill-auto         scan next past day
//
// Backfill walks the archive backward day by day: the window is that single
// day (00:00–23:59 UTC), the report lands in backfill-<day>.md so it never
// clobbers the rolling daily report, and arxiv-seen.json dedup keeps re-runs
// idempotent (already-decided papers are never reprocessed). --backfill-auto
// picks the day before the earliest backfilled date in index.json — one sweep
// per day when chained onto the scheduled daily run.
//
// Model extraction into cases/ recipes is deliberately NOT automated here:
// per the plan, candidates stay in candidates/ until a human reviews them,
// and the first phase runs discovery-and-ranking only.

import { writeFile, readFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGate, scaffoldCandidates } from './extract_candidate.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEEN_FILE = path.join(ROOT, 'arxiv-seen.json');
const REPORTS_DIR = path.join(ROOT, 'reports', 'arxiv');
const API = 'https://export.arxiv.org/api/query';
const UA = 'stock-flow-library-arxiv-daily/1.0 (github.com/soobrosa/stock-flow-library)';

// ---------------------------------------------------------------------------
// Model families (plan §1). Queries are independent so per-family yield and
// false-positive rates can be measured. The date window is appended wrapped in
// parens: "(${query}) AND submittedDate:[... TO ...]" — AND binds tighter than
// OR in the arXiv API, so the outer parens keep every family inside the window.
// ---------------------------------------------------------------------------
const FAMILIES = [
  {
    id: 'native-sd',
    label: 'Native SD and stock-flow consistent',
    // Model-type phrases use all: (title + abstract): e.g. arXiv 2603.07213 says
    // "stock-flow consistent" only in its title. Material/fleet phrases stay on
    // abs: where all: produced financial false positives (plan §1 safeguard).
    query: `(abs:"system dynamics" AND (abs:stock OR abs:flow OR abs:feedback))
         OR all:"stock-flow" OR all:"stock and flow" OR all:"stocks and flows"
         OR all:"stock-flow consistent" OR all:"sectoral balances" OR all:"transaction flow matrix"`,
  },
  {
    id: 'compartmental',
    label: 'Compartmental and epidemiological',
    query: `abs:compartmental OR abs:"compartment model" OR abs:"SIR model"
         OR abs:"SEIR model" OR abs:"SIRS model" OR abs:"SEIRS model"`,
  },
  {
    id: 'cohort',
    label: 'Cohort and structured populations',
    query: `abs:"age-structured" OR abs:"stage-structured" OR abs:"size-structured"
         OR abs:"matrix population" OR abs:"Leslie matrix" OR abs:"population balance"`,
  },
  {
    id: 'pharmacokinetic',
    label: 'Pharmacokinetics and physiology',
    query: `abs:pharmacokinetic OR abs:toxicokinetic OR abs:PBPK OR abs:"transit compartment"`,
  },
  {
    id: 'process',
    label: 'Chemical and process systems',
    query: `abs:CSTR OR abs:"continuously stirred tank reactor" OR (abs:"mass balance" AND abs:reactor)`,
  },
  {
    id: 'inventory',
    label: 'Inventory, supply chain, and workforce',
    query: `abs:"inventory dynamics" OR abs:"production-inventory" OR abs:"supply chain dynamics"
         OR abs:bullwhip OR abs:"order-up-to" OR abs:"supply line"`,
  },
  {
    id: 'materials',
    label: 'Material, vehicle, and building stocks',
    query: `abs:"material flow analysis" OR abs:"dynamic material flow analysis" OR abs:"fleet turnover"
         OR abs:"vehicle stock" OR abs:"building stock" OR abs:"dwelling stock" OR abs:scrappage
         OR abs:"urban metabolism"`,
  },
  {
    id: 'energy',
    label: 'Energy and capacity vintages',
    query: `abs:"vintage capital" OR abs:"capacity expansion" OR abs:"generation capacity"
         OR abs:"power plant retirement" OR abs:"installed capacity"`,
  },
  {
    id: 'hydrology',
    label: 'Hydrology and reservoirs',
    query: `abs:"linear reservoir" OR abs:"Nash cascade" OR abs:"unit hydrograph"
         OR abs:"rainfall-runoff" OR abs:"lumped hydrological"`,
  },
  {
    id: 'ecology',
    label: 'Ecology, fisheries, and renewable resources',
    query: `abs:"predator-prey" OR abs:"Lotka-Volterra" OR abs:"resource-consumer"
         OR abs:"surplus production" OR abs:"stock assessment" OR abs:"Gordon-Schaefer"`,
  },
  {
    id: 'diffusion',
    label: 'Diffusion and adoption',
    query: `abs:"Bass diffusion" OR abs:"technology diffusion" OR abs:"innovation diffusion"
         OR abs:"potential adopters"`,
  },
  {
    id: 'climate',
    label: 'Climate and integrated assessment',
    query: `abs:"carbon cycle" OR abs:"integrated assessment model" OR abs:"energy balance model"
         OR (abs:"box model" AND (abs:climate OR abs:carbon OR abs:ocean))`,
  },
  // abs: Bare "failure"/"degradation" terms match ML-robustness noise, so this
  // family requires reliability-engineering model phrases (plan terms tightened
  // after the 2026-12-04 dry run showed deep-learning false positives).
  {
    id: 'reliability',
    label: 'Reliability and infrastructure condition',
    query: `(abs:"degradation model" OR abs:"deterioration model" OR abs:"reliability model"
         OR abs:"Markov model" OR abs:"remaining useful life" OR abs:"state of health")
         AND (abs:maintenance OR abs:repair OR abs:"failure rate" OR abs:availability)`,
  },
  {
    id: 'projects',
    label: 'Projects and rework',
    query: `abs:"rework cycle" OR abs:"project dynamics" OR abs:"workforce planning" OR abs:"staffing dynamics"`,
  },
];

// ---------------------------------------------------------------------------
// Triage rubric (plan §2). Applied to title + abstract only; the full-text
// gate in extract_candidate.mjs is authoritative for extractability.
// ---------------------------------------------------------------------------
const POSITIVE_SIGNALS = [
  { re: /\b(stock|stocks|accumulat\w+|compartment\w*|cohort\w*|vintages?|inventor\w+|backlogs?|WIP|reservoirs?|storage|biomass|population\w*|capacity|balance sheets?)\b/i, pts: 3, label: 'explicit stocks / state variables' },
  { re: /\b(inflows?|outflows?|flows?|transitions?|births?|deaths?|mortality|survival|aging|recruitment|harvest\w*|extraction|scrappage|recycling|shipments?|replenish\w+|absorption|elimination|failure rates?|repair\w*)\b/i, pts: 3, label: 'flows / rates / transitions' },
  { re: /\b(equations?|parameters?|initial conditions?|calibrat\w+|baselines?)\b/i, pts: 3, label: 'equations, parameters, initial conditions' },
  { re: /\b(feedback (loops?|structures?)|causal loops?|stock-flow diagrams?|stock and flow diagrams?)\b/i, pts: 2, label: 'feedback loops or stock-flow diagram' },
  { re: /\b(simulat\w+|numerical\w*|validation|validated|empirical\w*|trajectories?|scenarios?)\b/i, pts: 2, label: 'quantitative simulation or validation' },
  { re: /\b(ODEs?|ordinary differential equations?|difference equations?|state-space|mass balances?|conservation (laws?|equations?)|transition matri\w+|matrix recurrences?|survival functions?)\b/i, pts: 2, label: 'explicit ODE / recurrence / balance equations' },
];
const MECHANICAL_RE = /\bcontrol\b|sliding.mode|PID|haptics?|robot\w*|manipulators?|vibrat\w+|spacecraft|attitude|platoons?|Kalman|quantum|MEMS|aerial|UAV|quadrotor/i;
const NON_AGGREGATE_RE = /\bagent-based\b|multi-agent|machine learning|deep learning|neural networks?|large language models?|\bLLMs?\b|transformers?\b|benchmarks?\b|datasets?\b|systematic review|scoping review|meta.analysis|questionnaires?|conceptual (framework|model)|interviews?\b/i;
const DOMAIN_RE = /\b(epidemi\w+|pandemic\w*|economic\w*|macroeconom\w+|ecolog\w+|fisher\w+|climate\w+|hydrolog\w+|demograph\w+|pharmacok\w+|chemical engineering|operations|supply chain\w*|energy (system|transition|model)\w*|reliabilit\w+|material flow\w*|urban\w*|diffusion)\b/i;

export function scorePaper(paper, familyCount) {
  const text = `${paper.title} ${paper.abstract}`;
  const hits = [];
  const misses = [];
  let score = 0;

  let structure = 0;
  for (const sig of POSITIVE_SIGNALS) {
    if (sig.re.test(text)) {
      score += sig.pts;
      structure += sig.pts;
      hits.push(`+${sig.pts} ${sig.label}`);
    } else {
      misses.push(sig.label);
    }
  }

  const familyBonus = Math.min(2, familyCount); // +1 per matched family fingerprint, capped
  if (familyBonus > 0) {
    score += familyBonus;
    hits.push(`+${familyBonus} matches ${familyCount} model famil${familyCount === 1 ? 'y' : 'ies'}`);
  }
  if (DOMAIN_RE.test(text)) {
    score += 1;
    hits.push('+1 matches a library domain');
  }

  // Penalties always apply when their triggers match (the 2026-12-04 dry run
  // showed controls/robotics and ML papers can pad the structure score with
  // generic words like "equations" and "simulation"). A true positive with real
  // structure still clears the threshold: the strongest signals alone are +9.
  if (NON_AGGREGATE_RE.test(text)) {
    score -= 3;
    hits.push('-3 primarily conceptual, statistical, or agent-based');
  }
  if (MECHANICAL_RE.test(paper.title)) {
    score -= 4;
    hits.push('-4 mechanical/control-only "system dynamics"');
  }

  return { score, hits, structure };
}

// ---------------------------------------------------------------------------
// arXiv API client
// ---------------------------------------------------------------------------

function fmtStamp(date) {
  // arXiv submittedDate stamp: YYYYMMDDHHMM (UTC; arXiv compares in its own tz,
  // so the window carries padding).
  return date.toISOString().replace(/[-:T]/g, '').slice(0, 12);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchText(url, { retries = 3 } = {}) {
  let delay = 5000;
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA } });
      if (res.status === 429 || res.status === 503) {
        const retryAfter = Number(res.headers.get('retry-after'));
        const wait = Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= 120
          ? retryAfter * 1000
          : delay;
        console.error(`    HTTP ${res.status} from arXiv, backing off ${Math.round(wait / 1000)}s (attempt ${attempt + 1}/${retries + 1})`);
        await sleep(wait);
        delay = Math.min(delay * 3, 60000);
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        console.error(`    ${err.message} from arXiv, retrying in ${Math.round(delay / 1000)}s`);
        await sleep(delay);
        delay = Math.min(delay * 3, 60000);
      }
    }
  }
  throw lastErr ?? new Error('arXiv request failed');
}

function parseAtom(xml) {
  const total = Number(xml.match(/<opensearch:totalResults[^>]*>(\d+)</)?.[1] ?? 0);
  const entries = [];
  for (const block of xml.split(/<entry>/).slice(1)) {
    const idWithVersion = block.match(/<id>https?:\/\/arxiv\.org\/abs\/([^<]+)<\/id>/)?.[1] ?? '';
    const base = idWithVersion.replace(/v\d+$/, '');
    if (!base) continue;
    const clean = (s) => s.replace(/\s+/g, ' ').trim();
    entries.push({
      id: base,
      version: idWithVersion.match(/v(\d+)$/)?.[1] ?? '1',
      url: `https://arxiv.org/abs/${base}`,
      title: clean(block.match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? ''),
      abstract: clean(block.match(/<summary>([\s\S]*?)<\/summary>/)?.[1] ?? ''),
      published: block.match(/<published>([^<]+)<\/published>/)?.[1] ?? '',
      updated: block.match(/<updated>([^<]+)<\/updated>/)?.[1] ?? '',
      categories: [...block.matchAll(/<category[^>]*term="([^"]+)"/g)].map((m) => m[1]),
      authors: [...block.matchAll(/<name>([^<]+)<\/name>/g)].map((m) => m[1].trim()),
    });
  }
  return { total, entries };
}

async function queryFamily(family, windowFrom, windowTo, { pageSize = 100, maxResults = 100 } = {}) {
  const windowed = `(${family.query.replaceAll(/\s+/g, ' ').trim()}) AND submittedDate:[${fmtStamp(windowFrom)} TO ${fmtStamp(windowTo)}]`;
  const entries = [];
  let start = 0;
  let total = Infinity;
  while (start < Math.min(total, maxResults)) {
    const url = `${API}?search_query=${encodeURIComponent(windowed)}&start=${start}&max_results=${pageSize}&sortBy=submittedDate&sortOrder=descending`;
    const { total: t, entries: batch } = parseAtom(await fetchText(url));
    total = t;
    if (batch.length === 0) break;
    entries.push(...batch);
    start += batch.length;
    if (start < Math.min(total, maxResults)) await sleep(3000);
  }
  return { family, windowed, count: entries.length, total, entries, truncated: total > entries.length };
}

// ---------------------------------------------------------------------------
// Seen-state (plan §1: persistent dedup index including rejected/failed papers)
// ---------------------------------------------------------------------------

async function loadSeen() {
  if (!existsSync(SEEN_FILE)) return { version: 1, papers: {} };
  return JSON.parse(await readFile(SEEN_FILE, 'utf8'));
}

function isReconsiderable(entry, seenEntry) {
  if (!seenEntry) return true;
  if (Number(entry.version) > Number(seenEntry.version ?? 1)) return true; // revised paper
  return ['deferred'].includes(seenEntry.decision); // rejected/extracted/needs-review stay put
}

// ---------------------------------------------------------------------------
// Report rendering (plan §5)
// ---------------------------------------------------------------------------

function shortlistCandidates(papers, seen, { maxPerDay = 3, maxPerFamily = 1 } = {}) {
  // Rank: score desc, then newest. Enforce <= 1 paper per model family per day;
  // a paper matching several families claims its first unclaimed family and is
  // skipped only if every family it matches is already claimed.
  // Check reconsiderability BEFORE touching p.score: already-decided papers
  // (rejected/needs-review/extracted) are never rescored and carry no score.
  const eligible = papers
    .filter((p) => isReconsiderable(p.entry, seen.papers[p.entry.id]) && p.score?.score >= 7)
    .sort((a, b) => b.score.score - a.score.score
      || (a.entry.published < b.entry.published ? 1 : -1));
  const picked = [];
  const pickedIds = new Set();
  const claimed = new Set();
  for (const p of eligible) {
    if (picked.length >= maxPerDay) break;
    const free = p.families.filter((f) => !claimed.has(f));
    if (free.length === 0) continue;
    claimed.add(free[0]);
    picked.push({ ...p, primaryFamily: free[0] });
    pickedIds.add(p.entry.id);
  }
  const deferred = eligible.filter((p) => !pickedIds.has(p.entry.id));
  return { picked, deferred };
}

function fmtPaper(p) {
  return `**[${p.entry.id}](${p.entry.url})** — ${p.entry.title}`;
}

function renderReport(ctx) {
  const {
    date, title, windowLabel, mode, windowFrom, windowTo, familyResults, errors, merged, scoredNew,
    picked, deferred, gates, extractedCount, truncatedFamilies, check,
  } = ctx;
  const lines = [];
  lines.push(`# ${title}`);
  lines.push('');
  lines.push(`- Mode: \`${mode}\``);
  lines.push(`- Window: ${windowFrom.toISOString()} → ${windowTo.toISOString()} (${windowLabel})`);
  lines.push(`- Families queried: ${familyResults.length}/${FAMILIES.length}${errors.length ? ` — **${errors.length} failed (partial run)**` : ''}`);
  lines.push(`- Raw records: ${merged.raw} → unique IDs this window: ${merged.unique.size} (${merged.newCount} new, ${merged.unique.size - merged.newCount} already seen)`);
  if (extractedCount !== null) lines.push(`- Candidate extractions scaffolded: ${extractedCount}`);
  lines.push('');
  if (errors.length) {
    lines.push(`## Partial run — failed family queries`);
    lines.push('');
    for (const e of errors) lines.push(`- \`${e.family}\`: ${e.error}`);
    lines.push('');
  }

  lines.push('## Per-family yield');
  lines.push('');
  lines.push('| Family | New records in window | Total in window | Truncated |');
  lines.push('|---|---:|---:|---|');
  for (const r of familyResults) {
    lines.push(`| ${r.family.label} | ${r.newCount} | ${r.count}${r.truncated ? ` of ${r.total}` : ''} | ${r.truncated ? 'yes' : 'no'} |`);
  }
  for (const f of truncatedFamilies) lines.push(`> \`${f}\` hit the per-family fetch cap; widen the window probe or paginate further if this family matters.`);
  lines.push('');

  lines.push(`## Ranked shortlist (${picked.length} of ${picked.length + deferred.length} eligible at score >= 7; max 3/day, 1/family/day)`);
  lines.push('');
  if (picked.length === 0 && deferred.length === 0) {
    lines.push('No unseen paper reached the extraction threshold. Extraction is an opportunistic weekly-to-monthly outcome; the daily product is this shortlist.');
    lines.push('');
  }
  for (const p of picked) {
    const g = gates[p.entry.id];
    lines.push(`### ${fmtPaper(p)} — score ${p.score.score}`);
    lines.push('');
    lines.push(`- Families: ${p.families.join(', ')} (quota claimed: ${p.primaryFamily})`);
    lines.push(`- Gate: **${g ? g.classification : 'not run'}**${g ? ` (${g.source ?? 'no full text'})` : ''}`);
    if (g) {
      for (const [check, pass] of Object.entries(g.checks)) {
        lines.push(`  - ${pass ? 'pass' : 'FAIL'}: ${check}${g.evidence[check] ? ` — ${g.evidence[check]}` : ''}`);
      }
    }
    lines.push(`- Signals: ${p.score.hits.join('; ') || 'none'}`);
    lines.push(`- Categories: ${p.entry.categories.join(', ') || 'none'}`);
    lines.push('');
  }
  if (deferred.length) {
    lines.push('### Below the daily cap (remain eligible tomorrow)');
    lines.push('');
    for (const p of deferred.slice(0, 15)) {
      lines.push(`- ${fmtPaper(p)} — score ${p.score.score} — ${p.families.join(', ')}`);
    }
    if (deferred.length > 15) lines.push(`- …and ${deferred.length - 15} more (see arxiv-seen.json)`);
    lines.push('');
  }

  if (ctx.check) {
    lines.push(`## Known-positive recall check`);
    lines.push('');
    for (const c of ctx.check) {
      if (c.found) {
        lines.push(`- ${c.id}: found — families: ${c.families.join(', ')}, score: ${c.score ?? 'n/a'}, decision: ${c.decision}`);
      } else {
        lines.push(`- ${c.id}: **NOT FOUND** in this window by any family query`);
      }
    }
    lines.push('');
  }

  const rejected = scoredNew.filter((p) => p.score.score < 7);
  lines.push(`## Rejected at triage (${rejected.length} new this run)`);
  lines.push('');
  const shown = rejected.slice(0, 40);
  for (const p of shown) {
    const why = p.score.structure < 6
      ? (MECHANICAL_RE.test(p.entry.title) ? 'mechanical/control-only' : 'lacks aggregate structure')
      : `score ${p.score.score} < 7`;
    lines.push(`- ${fmtPaper(p)} — ${why} — ${p.families.join(', ')}`);
  }
  if (rejected.length > shown.length) lines.push(`- …and ${rejected.length - shown.length} more (recorded in arxiv-seen.json)`);
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('Triage scores are a filter, not a verdict: only full-text gate results and human review establish extractability (plan §2). Nothing from this run is promoted into `cases/`.');
  lines.push('');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { extract: false, dryRun: false, maxPerDay: 3, from: null, to: null, backfill: null, backfillAuto: false, maxPerFamily: 100, check: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--extract') args.extract = true;
    else if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i] === '--from') args.from = argv[++i];
    else if (argv[i] === '--to') args.to = argv[++i];
    else if (argv[i] === '--backfill') args.backfill = argv[++i];
    else if (argv[i] === '--backfill-auto') args.backfillAuto = true;
    else if (argv[i] === '--max-per-day') args.maxPerDay = Number(argv[++i]);
    else if (argv[i] === '--max-per-family') args.maxPerFamily = Number(argv[++i]);
    else if (argv[i] === '--check') args.check = argv[++i].split(',');
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  if (args.backfill && !/^\d{4}-\d{2}-\d{2}$/.test(args.backfill)) {
    throw new Error(`--backfill expects YYYY-MM-DD, got: ${args.backfill}`);
  }
  if (args.backfill && args.backfillAuto) {
    throw new Error('--backfill and --backfill-auto are mutually exclusive');
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const now = new Date();
  const runDate = now.toISOString().slice(0, 10);
  let backfillDate = args.backfill;
  if (args.backfillAuto) {
    // One sweep per day: walk one day before the earliest backfilled date
    // recorded in the index (self-tracking; dedup keeps re-runs idempotent,
    // so a re-picked day simply produces an empty report).
    let index = null;
    try {
      index = JSON.parse(await readFile(path.join(REPORTS_DIR, 'index.json'), 'utf8'));
    } catch { /* first run: no index yet */ }
    const backfillDays = (index?.days ?? [])
      .filter((d) => typeof d.mode === 'string' && d.mode.startsWith('backfill'))
      .map((d) => d.date)
      .sort();
    const anchor = backfillDays[0] ?? runDate;
    const next = new Date(`${anchor}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() - 1);
    backfillDate = next.toISOString().slice(0, 10);
    console.error(`backfill-auto: next day ${backfillDate} (earliest backfilled: ${anchor})`);
  }
  const date = backfillDate ?? runDate;
  const windowTo = backfillDate
    ? new Date(`${backfillDate}T23:59:00Z`)
    : args.to ? new Date(`${args.to}T23:59:00Z`) : new Date(now.getTime() + 2 * 3600e3);
  const windowFrom = backfillDate
    ? new Date(`${backfillDate}T00:00:00Z`)
    : args.from ? new Date(`${args.from}T00:00:00Z`) : new Date(now.getTime() - 48 * 3600e3);

  console.error(`arXiv daily discovery ${date} (mode=${args.dryRun ? 'dry-run' : args.extract ? 'extract' : 'discover'}, window=${windowFrom.toISOString()} → ${windowTo.toISOString()})`);

  // 1. Discover: run family queries sequentially with >= 3s spacing (plan safeguard).
  const familyResults = [];
  const errors = [];
  for (const family of FAMILIES) {
    process.stdout.write(`  querying ${family.id}… `);
    try {
      const r = await queryFamily(family, windowFrom, windowTo, { maxResults: args.maxPerFamily, pageSize: Math.min(100, args.maxPerFamily) });
      familyResults.push(r);
      console.error(`${r.count}${r.truncated ? ` of ${r.total}` : ''} records`);
    } catch (err) {
      console.error(`FAILED after backoff: ${err.message}`);
      errors.push({ family: family.id, error: err.message });
    }
    await sleep(3000);
  }

  // 2. Merge and deduplicate across families by base arXiv ID.
  const merged = { raw: 0, unique: new Map(), newCount: 0 };
  for (const r of familyResults) {
    merged.raw += r.count;
    for (const entry of r.entries) {
      if (!merged.unique.has(entry.id)) {
        merged.unique.set(entry.id, { entry, families: new Set() });
      }
      merged.unique.get(entry.id).families.add(r.family.id);
      r.newCount = undefined; // computed after merge below
    }
  }
  const seen = await loadSeen();
  const papers = [];
  for (const [id, { entry, families }] of merged.unique) {
    const prev = seen.papers[id];
    const reconsider = isReconsiderable(entry, prev);
    if (prev) prev.families = [...new Set([...(prev.families ?? []), ...families])];
    else merged.newCount++;
    papers.push({ entry, families: [...families], prev, isNew: !prev, reconsider });
  }
  for (const r of familyResults) {
    r.newCount = r.entries.filter((e) => !seen.papers[e.id]).length;
  }

  // 3. Score unseen / reconsiderable papers.
  const scoredNew = [];
  for (const p of papers) {
    if (!p.reconsider) continue;
    p.score = scorePaper(p.entry, p.families.length);
    scoredNew.push(p);
  }

  // 4. Shortlist under the daily caps.
  const { picked, deferred } = shortlistCandidates(papers, seen, { maxPerDay: args.maxPerDay });

  // 5. Full-text gate on the shortlist (plan §2); optionally scaffold candidates.
  const gates = {};
  let extractedCount = null;
  for (const p of picked) {
    process.stderr.write(`  full-text gate: ${p.entry.id}… `);
    gates[p.entry.id] = await runGate(p.entry);
    console.error(gates[p.entry.id].classification);
    await sleep(3000);
  }
  if (args.extract && picked.length) {
    extractedCount = await scaffoldCandidates(picked, gates, runDate, args.dryRun);
  }

  // 6. Report + state.
  const checkResults = args.check.map((id) => {
    const base = id.replace(/v\d+$/, '');
    const p = scoredNew.find((q) => q.entry.id === base);
    if (p) return { id, found: true, families: p.families, score: p.score.score, decision: seen.papers[base]?.decision ?? 'new' };
    const prev = seen.papers[base];
    if (prev) return { id, found: true, families: prev.families ?? [], score: prev.score, decision: `${prev.decision} (seen ${prev.firstSeen})` };
    return { id, found: false };
  });
  const ctx = {
    date,
    title: backfillDate ? `arXiv backfill discovery — ${backfillDate}` : `arXiv daily discovery — ${date}`,
    windowLabel: backfillDate ? `single day ${backfillDate} (backfill)` : 'rolling 48h',
    mode: args.dryRun
      ? `dry-run${backfillDate ? ` (backfill ${backfillDate})` : ''} (discovery + ranking only, nothing written)`
      : args.extract ? 'extract' : backfillDate ? `backfill ${backfillDate}` : 'discovery-and-ranking',
    windowFrom, windowTo, familyResults, errors, merged, scoredNew, picked, deferred,
    gates, extractedCount, check: checkResults.length ? checkResults : null,
    truncatedFamilies: familyResults.filter((r) => r.truncated).map((r) => r.family.id),
  };
  const report = renderReport(ctx);

  if (args.dryRun) {
    console.log(report);
    console.error(`dry run complete: ${merged.unique.size} unique papers in window, ${scoredNew.length} scored, ${picked.length} shortlisted. Nothing written.`);
    return;
  }

  const reportFile = backfillDate ? `backfill-${backfillDate}.md` : `${date}.md`;
  await mkdir(REPORTS_DIR, { recursive: true });
  await writeFile(path.join(REPORTS_DIR, reportFile), report);

  // Update the seen index: every paper this run decided on gets a durable decision.
  for (const p of scoredNew) {
    const id = p.entry.id;
    const prev = seen.papers[id];
    const pickedEntry = picked.find((q) => q.entry.id === id);
    const gate = gates[id];
    const decision = pickedEntry
      ? (gate?.classification === 'extractable' ? 'extractable' : 'needs-review')
      : p.score.score >= 7 ? 'deferred' : 'rejected';
    seen.papers[id] = {
      title: p.entry.title,
      firstSeen: prev?.firstSeen ?? runDate,
      lastSeen: runDate,
      version: p.entry.version,
      families: p.families,
      score: p.score.score,
      decision,
      reason: pickedEntry
        ? `shortlisted ${backfillDate ? `backfill ${backfillDate}` : date}; gate: ${gate?.classification ?? 'n/a'}`
        : p.score.hits.join('; ') || `score ${p.score.score}`,
      url: p.entry.url,
      published: p.entry.published,
    };
  }
  await writeFile(SEEN_FILE, `${JSON.stringify(seen, null, 2)}\n`);

  // Machine-readable history (plan §5).
  const indexPath = path.join(REPORTS_DIR, 'index.json');
  const index = existsSync(indexPath) ? JSON.parse(await readFile(indexPath, 'utf8')) : { generated: null, days: [] };
  index.generated = now.toISOString();
  index.days = index.days.filter((d) => d.date !== date);
  index.days.push({
    date,
    mode: ctx.mode,
    report: `reports/arxiv/${reportFile}`,
    runAt: now.toISOString(),
    window: [windowFrom.toISOString(), windowTo.toISOString()],
    rawRecords: merged.raw,
    uniqueInWindow: merged.unique.size,
    newPapers: merged.newCount,
    scored: scoredNew.length,
    shortlisted: picked.length,
    deferred: deferred.length,
    gateResults: Object.fromEntries(Object.entries(gates).map(([id, g]) => [id, g.classification])),
    extracted: extractedCount ?? 0,
    errors,
    perFamily: Object.fromEntries(familyResults.map((r) => [r.family.id, { count: r.count, newCount: r.newCount }])),
  });
  // Keep days in date order (backfill entries for past days slot into place);
  // recency is carried by runAt, which the extraction prompt uses to find the
  // latest run's report.
  index.days.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  if (index.days.length > 400) index.days = index.days.slice(-400);
  await writeFile(indexPath, `${JSON.stringify(index, null, 2)}\n`);

  console.log(report);
  console.error(`done: ${merged.unique.size} unique in window, ${scoredNew.length} scored, ${picked.length} shortlisted, ${extractedCount ?? 0} scaffolded. Report: reports/arxiv/${reportFile}`);
}

// Run only when invoked as a script, not when imported (e.g. for scorePaper).
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`fatal: ${err.stack ?? err.message}`);
    process.exit(1);
  });
}
