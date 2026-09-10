#!/usr/bin/env node
/** Print a run report from output/*.summary.json (make report). */
import { readdirSync, readFileSync } from "node:fs";

const files = readdirSync("output").filter((f) => f.endsWith(".summary.json")).sort();
if (!files.length) {
  console.log("no runs yet — run make first");
  process.exit(0);
}
console.log("case  domain                              status  checks");
for (const f of files) {
  const s = JSON.parse(readFileSync(`output/${f}`, "utf8"));
  const checks = s.checks ?? [];
  const ok = checks.every((c) => c.ok);
  const vals = checks.map((c) => `${c.check}: ${c.detail}`).join("; ") || "-";
  console.log(`${String(s.case).padEnd(6)}${s.name.padEnd(36).slice(0, 36)}${ok ? "PASS" : "FAIL"}    ${vals}`);
}
