#!/usr/bin/env node
// Full-text acquisition and candidate scaffolding for the arXiv daily pipeline.
//
// runGate(entry)          — fetch the paper's HTML full text (arXiv native HTML,
//                           falling back to ar5iv) and evaluate the five-point
//                           extraction gate from the plan (§2). The gate result
//                           is evidence for a human decision, never an automatic
//                           promotion.
// scaffoldCandidates(...) — create candidates/YYYY-MM-DD/<arxiv-id>/ with
//                           metadata.json, assessment.md, and paper.pdf (when
//                           downloadable). Recipe/model generation stays manual
//                           per the plan's review workflow.
//
// Standalone use:
//   node scripts/extract_candidate.mjs 2610.41042 [2611.13265 ...]

import { writeFile, readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UA = 'stock-flow-library-arxiv-daily/1.0 (github.com/soobrosa/stock-flow-library)';

// Gate checks (plan §2, items 1-4 automated; item 5 "representable without
// inventing equations" requires human judgement and always lands in review).
const GATE_CHECKS = [
  {
    key: 'state variable defined',
    re: /\b(state variables?|stock of \w+|compartments?\b|initial population|initial (number|stock|value)\w*|inventory (level|stock)|susceptible|in-use stock)\b/i,
    fallback: (t) => (t.match(/\bstocks?\b/gi)?.length ?? 0) >= 3,
    hint: 'no explicit stock, compartment, or state variable language found',
  },
  {
    key: 'explicit equations present',
    re: /\bdS\s*\/\s*dt|d.{1,25}\/\s*dt|frac\{d/i,
    fallback: (t) => (t.match(/\(\d{1,3}\)/g)?.length ?? 0) >= 8, // numbered equations
    hint: 'no numbered equation block or time-derivative notation found',
  },
  {
    key: 'parameters and initial conditions given',
    re: /(initial conditions?|parameter values?|values of the parameters|parameters (are |used |) (listed|given|shown|summarized)|Table\s+\d+[.:]?\s*(parameters?|initial|values?|model))/i,
    fallback: (t) => (t.match(/\bparameters?\b/gi)?.length ?? 0) >= 4 && /\binitial\b/i.test(t),
    hint: 'parameter values or initial conditions not found in text',
  },
  {
    key: 'checkable behavior or empirical result',
    re: /(simulat\w+ (results?|shows?|reproduce|matches?)|compared (with|to|against)|calibrat\w+ (to|against|with)|validation|validates?|baseline scenario|scenarios? (are |were )?(simulated|compared)|(figure|fig\.?)\s*\d+\s+(shows|compares|displays))/i,
    fallback: (t) => /\bscenario\w*\b/i.test(t) && /\bsimulat\w+/i.test(t),
    hint: 'no simulation results, calibration, or comparison to data found',
  },
];

function stripHtml(html) {
  return html
    .replace(/<(script|style|svg|math)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#x?[0-9a-f]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchWithBackoff(url, { retries = 2 } = {}) {
  let delay = 5000;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(url, { headers: { 'User-Agent': UA }, redirect: 'follow' });
    if (res.status === 429 || res.status === 503) {
      if (attempt === retries) return res;
      const retryAfter = Number(res.headers.get('retry-after'));
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : delay);
      delay = Math.min(delay * 3, 60000);
      continue;
    }
    return res;
  }
  return null;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchFullText(entry) {
  const candidates = [
    { source: `arxiv.org/html/${entry.id}`, url: `https://arxiv.org/html/${entry.id}` },
    { source: `ar5iv.labs.arxiv.org/html/${entry.id}`, url: `https://ar5iv.labs.arxiv.org/html/${entry.id}` },
  ];
  for (const c of candidates) {
    const res = await fetchWithBackoff(c.url);
    if (res && res.ok) {
      const html = await res.text();
      if (html.length > 5000) return { source: c.source, text: stripHtml(html) };
    }
  }
  return null;
}

export async function runGate(entry) {
  const full = await fetchFullText(entry);
  if (!full) {
    return {
      classification: 'needs-review',
      source: null,
      checks: {},
      evidence: {},
      note: 'no HTML full text available; inspect the PDF manually before extraction',
    };
  }
  const checks = {};
  const evidence = {};
  let allPass = true;
  for (const check of GATE_CHECKS) {
    const m = full.text.match(check.re);
    const pass = Boolean(m) || check.fallback(full.text);
    checks[check.key] = pass;
    evidence[check.key] = m ? `"${m[0].slice(0, 80)}"` : pass ? 'weak signal (count heuristic)' : check.hint;
    if (!pass) allPass = false;
  }
  return {
    classification: allPass ? 'extractable' : 'needs-review',
    source: full.source,
    checks,
    evidence,
    note: allPass
      ? 'automated gate passed; recipe transcription and item 5 (no invented values) require human review'
      : 'gate failed; classify as needs-review rather than extracting',
  };
}

function slugify(title) {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'untitled';
}

export async function scaffoldCandidates(picked, gates, date, dryRun = false) {
  if (dryRun) return 0;
  let count = 0;
  for (const p of picked) {
    const dir = path.join(ROOT, 'candidates', date, p.entry.id);
    await mkdir(path.join(dir, 'cases'), { recursive: true });
    await mkdir(path.join(dir, 'models'), { recursive: true });
    await mkdir(path.join(dir, 'output'), { recursive: true });

    const metadata = {
      arxivId: p.entry.id,
      version: p.entry.version,
      title: p.entry.title,
      authors: p.entry.authors,
      url: p.entry.url,
      published: p.entry.published,
      updated: p.entry.updated,
      categories: p.entry.categories,
      families: p.families,
      score: p.score.score,
      scoreSignals: p.score.hits,
      gate: gates[p.entry.id] ?? null,
      scaffoldedOn: date,
    };
    await writeFile(path.join(dir, 'metadata.json'), `${JSON.stringify(metadata, null, 2)}\n`);

    const g = gates[p.entry.id];
    const gateLines = g
      ? [
          `Gate classification: **${g.classification}** (source: ${g.source ?? 'none'})`,
          '',
          ...Object.entries(g.checks).map(([k, v]) => `- ${v ? 'pass' : 'FAIL'}: ${k} — ${g.evidence[k]}`),
          '',
          `Note: ${g.note}`,
        ]
      : ['Gate: not run.'];
    const assessment = [
      `# Assessment — ${p.entry.title}`,
      '',
      `- arXiv: ${p.entry.url} (v${p.entry.version})`,
      `- Discovered: ${date} via families: ${p.families.join(', ')} (quota claimed: ${p.primaryFamily})`,
      `- Triage score: ${p.score.score}`,
      `- Signals: ${p.score.hits.join('; ') || 'none'}`,
      `- Categories: ${p.entry.categories.join(', ') || 'none'}`,
      '',
      '## Full-text extraction gate',
      '',
      ...gateLines,
      '',
      '## Uncertainties',
      '',
      '- No recipe has been transcribed yet. Follow plan §3: prefer displayed equations and tables, preserve units and initial conditions, and never invent missing values.',
      '- Record here which equations/pages the recipe uses and any ambiguities before promotion into `cases/`.',
      '',
      '## Artifacts',
      '',
      '- `paper.pdf` — source paper (git-ignored; candidates/ is not committed until review).',
      '- `cases/`, `models/`, `output/` — empty placeholders for the recipe, model, and simulation output produced during review.',
    ].join('\n');
    await writeFile(path.join(dir, 'assessment.md'), `${assessment}\n`);

    // Cache the PDF when possible (arXiv PDFs; candidates/ stays out of Git).
    try {
      const res = await fetchWithBackoff(`https://arxiv.org/pdf/${p.entry.id}`, { retries: 1 });
      if (res && res.ok) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.subarray(0, 4).toString() === '%PDF') {
          await writeFile(path.join(dir, 'paper.pdf'), buf);
        }
      }
    } catch {
      // Non-fatal: metadata.json carries the source URL.
    }
    count += 1;
    await sleep(3000);
  }
  return count;
}

// ---------------------------------------------------------------------------
// Standalone CLI: gate + scaffold specific arXiv IDs without the daily run.
// ---------------------------------------------------------------------------

async function fetchMetadata(id) {
  const url = `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(id)}&max_results=1`;
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`metadata fetch failed: HTTP ${res.status}`);
  const { entries } = parseAtom(await res.text());
  if (!entries.length) throw new Error(`no arXiv entry for ${id}`);
  return entries[0];
}

function parseAtom(xml) {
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
  return { entries };
}

async function main() {
  const ids = process.argv.slice(2);
  if (!ids.length) {
    console.error('usage: node scripts/extract_candidate.mjs <arxiv-id> [...]');
    process.exit(1);
  }
  const date = new Date().toISOString().slice(0, 10);
  const picked = [];
  const gates = {};
  for (const id of ids) {
    const entry = await fetchMetadata(id);
    console.error(`gating ${entry.id} — ${entry.title}`);
    gates[entry.id] = await runGate(entry);
    console.error(`  → ${gates[entry.id].classification} (${gates[entry.id].source ?? 'no full text'})`);
    picked.push({ entry, families: [], primaryFamily: 'manual', score: { score: 0, hits: [], structure: 0 } });
    await sleep(3000);
  }
  const n = await scaffoldCandidates(picked, gates, date);
  console.error(`scaffolded ${n} candidate${n === 1 ? '' : 's'} under candidates/${date}/`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`fatal: ${err.stack ?? err.message}`);
    process.exit(1);
  });
}
