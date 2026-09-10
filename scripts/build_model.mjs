#!/usr/bin/env node
/**
 * Build one Poietic model from a declarative case recipe (cases/*.json).
 *
 *   node scripts/build_model.mjs cases/36-sir.json
 *
 * Steps: create the design, add nodes, wire Flow edges and GraphicalFunction
 * inputs, auto-parameterize, validate (with an explicit-edge recovery loop),
 * simulate, write CSV + summary, check expectations. Exits non-zero on any
 * failure so `make` stops. The .poietic file is kept on failure for debugging.
 *
 * Recipe schema:
 *   case, domain, name, source           — provenance
 *   slug                                 — output file name (default: basename)
 *   simulation: { startTime?, finalTime, timeStep, solver }
 *   nodes: [{ type, name, formula?, points?, interpolation?, input? }]
 *   flows: [[originName, targetName]]    — material-flow direction
 *   checks: [{ variable, finalMin?, finalMax?, desc? }]
 */
import path from "node:path";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { spawnServer } from "./poietic_client.mjs";

const LIBRARY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const recipePath = process.argv[2];
if (!recipePath) {
  console.error("usage: build_model.mjs <cases/NN-slug.json>");
  process.exit(2);
}
const recipe = JSON.parse(await fs.readFile(path.resolve(recipePath), "utf8"));
const slug = recipe.slug ?? path.basename(recipePath, ".json");
const modelPath = path.join(LIBRARY_ROOT, "models", `${slug}.poietic`);
const outDir = path.join(LIBRARY_ROOT, "output");
await fs.mkdir(path.join(LIBRARY_ROOT, "models"), { recursive: true });
await fs.mkdir(outDir, { recursive: true });

const server = spawnServer();
await server.start();
const { call } = server;

let failed = false;
try {
  // Rebuilds must start clean: new_design refuses to overwrite.
  await fs.rm(modelPath, { force: true });
  await call("poietic_new_design", { path: modelPath });

  // 1. Nodes.
  const nameToId = new Map();
  for (const node of recipe.nodes) {
    const attributes = { name: node.name };
    if (node.formula !== undefined) attributes.formula = node.formula;
    // e.g. allows_negative for accounting stocks that legitimately go negative.
    Object.assign(attributes, node.extra ?? {});
    if (node.type === "GraphicalFunction") {
      attributes.graphical_function_points = node.points;
      if (node.interpolation) attributes.interpolation_method = node.interpolation;
    }
    const res = await call("poietic_add_node", { type: node.type, attributes });
    if (!res.objectId) throw new Error(`add_node ${node.name}: no objectId in ${JSON.stringify(res)}`);
    nameToId.set(node.name, String(res.objectId));
  }

  // 2. Material-flow edges.
  for (const [origin, target] of recipe.flows ?? []) {
    if (!nameToId.has(origin)) throw new Error(`flow origin "${origin}" is not a node`);
    if (!nameToId.has(target)) throw new Error(`flow target "${target}" is not a node`);
    await call("poietic_connect", { type: "Flow", origin, target });
  }

  // 3. Parameter edges for everything else. GF inputs are wired explicitly
  //    AFTER auto_parameters — it neither wires nor tolerates GraphicalFunction
  //    edges (it drops them as "unused").
  await call("poietic_auto_parameters", {});
  for (const node of recipe.nodes) {
    if (node.type === "GraphicalFunction" && node.input) {
      await call("poietic_connect", { type: "Parameter", origin: node.input, target: node.name });
    }
  }

  // 4. Validate with a bounded recovery loop: unknown-variable issues mean a
  //    missing Parameter edge; connect it explicitly and retry.
  let validation = await call("poietic_validate", {});
  for (let round = 1; !validation.ok && round <= 5; round++) {
    const design = await call("poietic_get_design", {});
    const byName = new Map(design.nodes.filter((n) => n.name).map((n) => [n.name, n]));
    const idName = (id) => byName.get(design.nodes.find((n) => n.id === id)?.name)?.name ?? id;
    for (const issue of validation.issues) {
      const unknown = /(?:Unknown variable|is unknown or not connected).*?'(.+?)'/.exec(issue.message)
        ?? /Unknown variable '(.+?)'/.exec(issue.message);
      if (unknown && byName.has(unknown[1])) {
        await call("poietic_connect", { type: "Parameter", origin: unknown[1], target: idName(issue.objectId) });
      }
    }
    validation = await call("poietic_validate", {});
  }
  if (!validation.ok) {
    failed = true;
    console.error(`VALIDATION FAILED for ${slug}:`);
    for (const issue of validation.issues) console.error(`  - ${issue.message}`);
  }

  // 5. Simulate.
  let run = null;
  if (!failed) {
    const sim = recipe.simulation ?? {};
    const runArgs = {
      finalTime: sim.finalTime,
      timeStep: sim.timeStep,
      solver: sim.solver ?? "rk4",
    };
    if (sim.startTime !== undefined) runArgs.startTime = sim.startTime;
    runArgs.outputPath = path.join(outDir, `${slug}.csv`);
    run = await call("poietic_run", runArgs);
  }

  // 6. Check expectations against the run summary.
  const results = [];
  if (run) {
    const byVar = Object.fromEntries(run.summary.map((s) => [s.variable, s]));
    for (const check of recipe.checks ?? []) {
      const s = byVar[check.variable];
      if (!s) {
        results.push({ check: check.variable, ok: false, detail: "variable missing from run" });
        failed = true;
        continue;
      }
      const bad = [];
      if (check.finalMin !== undefined && s.final < check.finalMin) bad.push(`final ${s.final} < ${check.finalMin}`);
      if (check.finalMax !== undefined && s.final > check.finalMax) bad.push(`final ${s.final} > ${check.finalMax}`);
      if (!Number.isFinite(s.final) || !Number.isFinite(s.min) || !Number.isFinite(s.max)) bad.push("non-finite values");
      results.push({ check: check.variable, ok: bad.length === 0, detail: bad.join("; ") || `final=${s.final}` });
      if (bad.length) failed = true;
    }
  }

  await fs.writeFile(
    path.join(outDir, `${slug}.summary.json`),
    JSON.stringify(
      {
        case: recipe.case,
        domain: recipe.domain,
        name: recipe.name,
        source: recipe.source,
        model: `models/${slug}.poietic`,
        validated: !failed,
        simulation: recipe.simulation,
        variables: run ? run.summary : null,
        checks: results,
      },
      null,
      2,
    ) + "\n",
  );

  if (run) {
    console.log(`OK ${slug} (${recipe.domain}): ${recipe.nodes.length} nodes, ${run.summary.length} variables, checks ${results.every((r) => r.ok) ? "passed" : "FAILED"}`);
    for (const r of results) console.log(`   ${r.ok ? "✓" : "✗"} ${r.check}: ${r.detail}`);
  }
} catch (err) {
  failed = true;
  console.error(`BUILD FAILED for ${slug}: ${err.message}`);
} finally {
  server.close();
}
// Remove half-built models so `make` retries them instead of treating the
// stale file as up to date (KEEP_FAILED=1 skips, for debugging).
if (failed && !process.env.KEEP_FAILED) await fs.rm(modelPath, { force: true });
process.exit(failed ? 1 : 0);
