#!/usr/bin/env node
/**
 * Phase 10.1 — batch-quality HAR analyzer.
 *
 * Productionizes the ad-hoc analysis that diagnosed the batch=3 spatial-quality
 * regression (boxes in the wrong place / overlapping / oversized vs single-page).
 * Ingests one or more captured HAR files, groups every successful provider call by
 * its REALIZED images-per-request (1 = single, ≥2 = batch — read from the request
 * body, so it is correct even when a capture mixes batch sizes or the cache wasn't
 * cleared), and prints comparative per-page box-geometry metrics by batch size.
 *
 * WHAT IT MEASURES (provider boxes only — the model's raw output, pre-snap):
 *   - region count, mean/median box area, oversized-box rate (area > 8% of page)
 *   - sibling overlap: overlapping pairs, "significant" pairs (intersection over the
 *     smaller box > 25%), and the deepest pairwise IoU
 *   - malformed boxes: degenerate (x1≤x0 or y1≤y0) and out-of-[0,1] coordinates
 *
 * The complementary "what the user actually sees" metric — how often bubbleSnap
 * ACCEPTS vs falls back to the loose provider box — is NOT in the HAR (snap runs
 * client-side). It is emitted live by the `snap` debug logger (Phase 10.1 Part B):
 * grep the capture console for `[MangaLens:snap] batch:N ... snapped=.. fallback=..`.
 *
 * Providers supported: OpenAI / OpenRouter / custom (chat completions), Anthropic
 * (messages + tool_use), Gemini (generateContent). Provider-agnostic by shape.
 *
 * USAGE (paths are read literally — safe for the user's `devtools_Archive [..].har`
 * bracket filenames, no shell globbing involved):
 *   node tools/batch-eval/analyze-har.mjs "<har1>" ["<har2>" ...] [--json] [--per-file]
 */
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { createHash } from "node:crypto";

// --- args -------------------------------------------------------------------

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith("--")));
const files = argv.filter((a) => !a.startsWith("--"));
const asJson = flags.has("--json");
const perFile = flags.has("--per-file");

if (files.length === 0) {
  console.error(
    "usage: node tools/batch-eval/analyze-har.mjs <har> [<har> ...] [--json] [--per-file]",
  );
  process.exit(2);
}

// --- HAR / provider decoding ------------------------------------------------

/** Read a HAR entry's response body, decoding base64 transfer if present. */
function responseText(entry) {
  const c = entry.response?.content;
  if (!c || typeof c.text !== "string") return "";
  return c.encoding === "base64" ? Buffer.from(c.text, "base64").toString("utf8") : c.text;
}

/** Parse a request body to JSON, or null. */
function requestBody(entry) {
  const t = entry.request?.postData?.text;
  if (typeof t !== "string" || !t) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

/**
 * Count image blocks in a request body across provider shapes. This IS the
 * realized batch size (images per request), which is how we bucket calls.
 */
function countImages(body) {
  if (!body || typeof body !== "object") return 0;
  let n = 0;
  // OpenAI / Anthropic: messages[].content[] blocks.
  for (const m of body.messages ?? []) {
    if (!Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (b?.type === "image_url" || b?.type === "image") n++;
    }
  }
  // Gemini: contents[].parts[] with inline data.
  for (const cont of body.contents ?? []) {
    for (const p of cont.parts ?? []) {
      if (p?.inlineData || p?.inline_data) n++;
    }
  }
  return n;
}

/** Pull the decoded model output object (schema JSON) out of any provider envelope. */
function extractPayload(root) {
  if (!root || typeof root !== "object") return null;

  // OpenAI / OpenRouter / custom: choices[0].message.{tool_calls|content}
  const choice = root.choices?.[0];
  if (choice?.message) {
    const tc = choice.message.tool_calls?.[0]?.function?.arguments;
    if (typeof tc === "string") return safeJson(tc);
    if (typeof choice.message.content === "string") return safeJson(choice.message.content);
  }

  // Anthropic: content[] with tool_use (.input object) or text.
  if (Array.isArray(root.content)) {
    const tool = root.content.find((b) => b?.type === "tool_use" && b.input);
    if (tool) return tool.input;
    const text = root.content.find((b) => b?.type === "text" && typeof b.text === "string");
    if (text) return safeJson(text.text);
  }

  // Gemini: candidates[0].content.parts[] with functionCall.args or text.
  const parts = root.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) {
    const fc = parts.find((p) => p?.functionCall?.args)?.functionCall?.args;
    if (fc) return fc;
    const text = parts.find((p) => typeof p?.text === "string")?.text;
    if (text) return safeJson(text);
  }
  return null;
}

/** Trim to the outermost {..} then JSON.parse (mirrors ProviderBase.extractJsonObject). */
function safeJson(raw) {
  const first = raw.indexOf("{");
  const last = raw.lastIndexOf("}");
  if (first === -1 || last === -1 || last < first) return null;
  try {
    return JSON.parse(raw.slice(first, last + 1));
  } catch {
    return null;
  }
}

/** Payload → array of pages (each `{regions:[]}`). Single-page payloads become [one]. */
function toPages(payload) {
  if (!payload || typeof payload !== "object") return [];
  if (Array.isArray(payload.pages)) return payload.pages.filter((p) => p && typeof p === "object");
  if (Array.isArray(payload.regions)) return [payload];
  return [];
}

// --- geometry ---------------------------------------------------------------

/** Normalize a bbox (schema corners `[x0,y0,x1,y1]`) → {x0,y0,x1,y1,area,degenerate,oob}. */
function box(b) {
  if (!Array.isArray(b) || b.length < 4) return null;
  const [ax, ay, bx, by] = b.map(Number);
  if (![ax, ay, bx, by].every(Number.isFinite)) return null;
  const degenerate = !(bx > ax && by > ay);
  const oob = [ax, ay, bx, by].some((v) => v < 0 || v > 1);
  const x0 = Math.min(ax, bx),
    x1 = Math.max(ax, bx),
    y0 = Math.min(ay, by),
    y1 = Math.max(ay, by);
  return { x0, y0, x1, y1, area: (x1 - x0) * (y1 - y0), degenerate, oob };
}

function intersection(p, q) {
  const ix = Math.max(0, Math.min(p.x1, q.x1) - Math.max(p.x0, q.x0));
  const iy = Math.max(0, Math.min(p.y1, q.y1) - Math.max(p.y0, q.y0));
  return ix * iy;
}

/** Metrics for one page's provider boxes. */
function pageMetrics(regions) {
  const boxes = [];
  let degenerate = 0;
  let oob = 0;
  for (const r of regions ?? []) {
    const bx = box(r?.bbox);
    if (!bx) {
      degenerate++;
      continue;
    }
    if (bx.degenerate) degenerate++;
    if (bx.oob) oob++;
    if (bx.area > 0) boxes.push(bx);
  }
  const areas = boxes.map((b) => b.area).sort((a, b) => a - b);
  const oversized = areas.filter((a) => a > 0.08).length;
  let overlapPairs = 0;
  let sigOverlapPairs = 0;
  let maxIou = 0;
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const I = intersection(boxes[i], boxes[j]);
      if (I <= 0) continue;
      overlapPairs++;
      const contain = I / Math.min(boxes[i].area, boxes[j].area);
      if (contain > 0.25) sigOverlapPairs++;
      const iou = I / (boxes[i].area + boxes[j].area - I);
      if (iou > maxIou) maxIou = iou;
    }
  }
  return {
    regions: boxes.length,
    degenerate,
    oob,
    oversized,
    overlapPairs,
    sigOverlapPairs,
    maxIou,
    areaSum: areas.reduce((a, b) => a + b, 0),
    medianArea: areas.length ? areas[Math.floor(areas.length / 2)] : 0,
  };
}

// --- accumulate by realized batch size N ------------------------------------

/** One bucket (all pages that came from N-image requests). */
function newBucket() {
  return {
    calls: 0,
    pages: 0,
    regions: 0,
    degenerate: 0,
    oob: 0,
    oversized: 0,
    overlapPairs: 0,
    sigOverlapPairs: 0,
    maxIou: 0,
    areaSum: 0,
    medianAreaSum: 0,
  };
}

function addPage(bucket, m) {
  bucket.pages++;
  bucket.regions += m.regions;
  bucket.degenerate += m.degenerate;
  bucket.oob += m.oob;
  bucket.oversized += m.oversized;
  bucket.overlapPairs += m.overlapPairs;
  bucket.sigOverlapPairs += m.sigOverlapPairs;
  bucket.maxIou = Math.max(bucket.maxIou, m.maxIou);
  bucket.areaSum += m.areaSum;
  bucket.medianAreaSum += m.medianArea;
}

/**
 * Extract one HAR's successful vision calls as a flat list of
 * `{ key, n, pages: [pageMetrics...] }` (key = md5 of the request body). Kept at
 * call granularity so per-file reports stay self-contained while the COMBINED
 * report can dedup identical calls across overlapping captures (see main).
 */
function analyzeHar(json) {
  const calls = [];
  const meta = { entries: 0, providerCalls: 0, ok: 0, nonOk: 0, unparsable: 0 };
  for (const entry of json.log?.entries ?? []) {
    meta.entries++;
    const rawBody = entry.request?.postData?.text;
    const body = requestBody(entry);
    const images = countImages(body);
    if (images < 1) continue; // not a vision/translate call
    meta.providerCalls++;
    const status = entry.response?.status ?? 0;
    if (status !== 200) {
      meta.nonOk++; // e.g. the temp=0.25 → 400 downgrade wave — excluded from quality
      continue;
    }
    meta.ok++;
    const payload = extractPayload(safeParse(responseText(entry)));
    const pages = toPages(payload);
    if (pages.length === 0) {
      meta.unparsable++;
      continue;
    }
    calls.push({
      key: typeof rawBody === "string" ? createHash("md5").update(rawBody).digest("hex") : null,
      n: images,
      pages: pages.map((pg) => pageMetrics(pg.regions)),
    });
  }
  return { calls, meta };
}

function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Fold a flat call list into a Map<N, bucket>. */
function bucketsFromCalls(calls) {
  const byN = new Map();
  for (const call of calls) {
    if (!byN.has(call.n)) byN.set(call.n, newBucket());
    const bucket = byN.get(call.n);
    bucket.calls++;
    for (const m of call.pages) addPage(bucket, m);
  }
  return byN;
}

/**
 * Dedup identical calls (same request body) across the WHOLE run. Overlapping
 * captures (the user didn't clear DevTools/cache between passes) re-export the same
 * call in multiple HARs, and an identical request body ⟺ the same call (differing
 * images ⇒ differing base64 ⇒ differing body), so counting once is correct — it
 * never collapses two distinct pages or a retry (whose body differs: dropped
 * temperature / repair suffix). Calls with no body key are always kept.
 */
function dedupCalls(calls) {
  const seen = new Set();
  const out = [];
  let duplicate = 0;
  for (const call of calls) {
    if (call.key !== null) {
      if (seen.has(call.key)) {
        duplicate++;
        continue;
      }
      seen.add(call.key);
    }
    out.push(call);
  }
  return { calls: out, duplicate };
}

// --- reporting --------------------------------------------------------------

function perPage(bucket) {
  const p = bucket.pages || 1;
  return {
    N_images_per_request: undefined, // filled by caller
    calls: bucket.calls,
    pages: bucket.pages,
    regions_per_page: r2(bucket.regions / p),
    mean_box_area_pct: r2((bucket.regions ? bucket.areaSum / bucket.regions : 0) * 100),
    median_box_area_pct: r2((bucket.medianAreaSum / p) * 100),
    oversized_per_page: r2(bucket.oversized / p),
    overlap_pairs_per_page: r2(bucket.overlapPairs / p),
    significant_overlaps_per_page: r2(bucket.sigOverlapPairs / p),
    max_sibling_iou: r2(bucket.maxIou),
    degenerate_per_page: r2(bucket.degenerate / p),
    oob_per_page: r2(bucket.oob / p),
  };
}

function r2(v) {
  return Math.round(v * 100) / 100;
}

function report(label, byN) {
  const rows = [...byN.keys()]
    .sort((a, b) => a - b)
    .map((n) => {
      const row = perPage(byN.get(n));
      row.N_images_per_request = n === 1 ? "1 (single)" : `${n} (batch)`;
      return row;
    });
  if (asJson) {
    return { label, rows };
  }
  console.log(`\n=== ${label} ===`);
  if (rows.length === 0) {
    console.log("  (no successful vision calls found)");
    return;
  }
  console.table(rows);
  return null;
}

// --- main -------------------------------------------------------------------

const allCalls = [];
const jsonOut = { files: [], combined: null };

for (const file of files) {
  let json;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    console.error(`! could not read/parse ${file}: ${err.message}`);
    continue;
  }
  const { calls, meta } = analyzeHar(json);
  allCalls.push(...calls);
  if (!asJson) {
    console.log(
      `${basename(file)}: ${meta.providerCalls} vision calls ` +
        `(${meta.ok} ok, ${meta.nonOk} non-200 excluded, ${meta.unparsable} unparsable)`,
    );
  }
  if (perFile) {
    const r = report(basename(file), bucketsFromCalls(calls));
    if (asJson) jsonOut.files.push({ file: basename(file), meta, ...r });
  } else if (asJson) {
    jsonOut.files.push({ file: basename(file), meta });
  }
}

// Combined view dedups identical calls re-exported across overlapping captures.
const { calls: uniqueCalls, duplicate } = dedupCalls(allCalls);
if (!asJson && duplicate > 0) {
  console.log(`\n(deduped ${duplicate} call(s) re-exported across overlapping HARs)`);
}
const combinedReport = report(
  files.length > 1 ? "COMBINED (all HARs deduped, by batch size)" : "by batch size",
  bucketsFromCalls(uniqueCalls),
);
if (asJson) {
  jsonOut.combined = combinedReport;
  jsonOut.duplicatesRemoved = duplicate;
  console.log(JSON.stringify(jsonOut, null, 2));
}
