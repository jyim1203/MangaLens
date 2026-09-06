#!/usr/bin/env node
/**
 * Phase 10.1 — snap-accept log analyzer (the "what the user actually sees" metric).
 *
 * Ingests one or more extension background-console exports containing the Part-B
 * `[MangaLens:snap] <origin> hash=.. regions=.. eligible=.. snapped=.. fallback=..`
 * lines (bubbleSnap.ts `SNAP_STATS`). A `fallback` region is an eligible
 * bubble/thought box that did NOT snap → it renders the loose provider box, which
 * is the visible batch-degradation defect.
 *
 * Reports:
 *  - aggregate snap-accept + fallback rate per origin (solo / batch:N / region);
 *  - a PAIRED-by-hash comparison (same page, solo baseline vs each batch:N run) so
 *    the batch effect is measured on identical pages, not different samples.
 *
 * USAGE (literal paths — bracketed HAR/log names are fine):
 *   node tools/batch-eval/analyze-snap-logs.mjs "<log1>" ["<log2>" ...] [--pairs] [--json]
 */
import { readFileSync } from "node:fs";
import { basename } from "node:path";

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith("--")));
const files = argv.filter((a) => !a.startsWith("--"));
const asJson = flags.has("--json");
const showPairs = flags.has("--pairs");

if (files.length === 0) {
  console.error("usage: node tools/batch-eval/analyze-snap-logs.mjs <log> [<log> ...] [--pairs] [--json]");
  process.exit(2);
}

const LINE =
  /\[MangaLens:snap\]\s+(\S+)\s+hash=(\w+)\s+regions=(\d+)\s+eligible=(\d+)\s+snapped=(\d+)\s+fallback=(\d+)/;

/** Parse all snap entries out of a console export. */
function parseLog(text) {
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const m = LINE.exec(raw);
    if (!m) continue;
    out.push({
      origin: m[1],
      hash: m[2],
      regions: Number(m[3]),
      eligible: Number(m[4]),
      snapped: Number(m[5]),
      fallback: Number(m[6]),
    });
  }
  return out;
}

const all = [];
for (const f of files) {
  try {
    const entries = parseLog(readFileSync(f, "utf8"));
    if (!asJson) console.log(`${basename(f)}: ${entries.length} snap lines`);
    for (const e of entries) all.push({ ...e, file: basename(f) });
  } catch (err) {
    console.error(`! could not read ${f}: ${err.message}`);
  }
}

function r2(v) {
  return Math.round(v * 100) / 100;
}

// --- aggregate by origin ----------------------------------------------------

const byOrigin = new Map();
for (const e of all) {
  if (!byOrigin.has(e.origin)) {
    byOrigin.set(e.origin, { pages: 0, regions: 0, eligible: 0, snapped: 0, fallback: 0 });
  }
  const b = byOrigin.get(e.origin);
  b.pages++;
  b.regions += e.regions;
  b.eligible += e.eligible;
  b.snapped += e.snapped;
  b.fallback += e.fallback;
}

const originRows = [...byOrigin.entries()]
  .sort((a, b) => a[0].localeCompare(b[0]))
  .map(([origin, b]) => ({
    origin,
    pages: b.pages,
    eligible: b.eligible,
    snap_accept_pct: r2(b.eligible ? (b.snapped / b.eligible) * 100 : 0),
    fallback_pct: r2(b.eligible ? (b.fallback / b.eligible) * 100 : 0),
    fallbacks: b.fallback,
    fallbacks_per_page: r2(b.fallback / b.pages),
    regions_per_page: r2(b.regions / b.pages),
    eligible_per_page: r2(b.eligible / b.pages),
  }));

// --- paired by hash: solo baseline vs each batch:N --------------------------

const soloByHash = new Map(); // hash -> solo entry (prefer first seen)
for (const e of all) {
  if (e.origin === "solo" && !soloByHash.has(e.hash)) soloByHash.set(e.hash, e);
}

const pairs = [];
for (const e of all) {
  if (!e.origin.startsWith("batch")) continue;
  const solo = soloByHash.get(e.hash);
  if (!solo) continue;
  pairs.push({
    hash: e.hash,
    batch: e.origin,
    solo_eligible: solo.eligible,
    solo_fallback: solo.fallback,
    batch_eligible: e.eligible,
    batch_fallback: e.fallback,
    d_eligible: e.eligible - solo.eligible, // negative = batch detected fewer bubbles
    d_fallback: e.fallback - solo.fallback, // positive = batch snapped worse
  });
}

const pairAgg = { pages: pairs.length };
if (pairs.length) {
  const sum = (k) => pairs.reduce((a, p) => a + p[k], 0);
  pairAgg.solo_eligible = sum("solo_eligible");
  pairAgg.batch_eligible = sum("batch_eligible");
  pairAgg.solo_fallbacks = sum("solo_fallback");
  pairAgg.batch_fallbacks = sum("batch_fallback");
  pairAgg.solo_accept_pct = r2((1 - sum("solo_fallback") / sum("solo_eligible")) * 100);
  pairAgg.batch_accept_pct = r2((1 - sum("batch_fallback") / sum("batch_eligible")) * 100);
  pairAgg.pages_batch_more_fallback = pairs.filter((p) => p.d_fallback > 0).length;
  pairAgg.pages_batch_fewer_regions = pairs.filter((p) => p.d_eligible < 0).length;
  pairAgg.net_eligible_delta = sum("d_eligible"); // bubbles lost to batching (if negative)
}

// --- output -----------------------------------------------------------------

if (asJson) {
  console.log(JSON.stringify({ byOrigin: originRows, pairAgg, pairs: showPairs ? pairs : undefined }, null, 2));
} else {
  console.log("\n=== snap-accept by origin ===");
  console.table(originRows);
  console.log("\n=== paired by hash (same page: solo baseline vs batch) ===");
  if (pairs.length === 0) {
    console.log("  (no hashes appear as both solo and batch — need a solo pass + a batch pass on the same pages)");
  } else {
    console.table([pairAgg]);
    if (showPairs) console.table(pairs);
  }
}
