// Retrieval latency benchmark: times client.prepare() (the s column downloads of one lookup) on each retrieval server.
// Per provider: a warm-up that opens the connection (and, on GitHub Pages, brings every shard into the CDN cache),
// then N lookups with a pause between them. The results hold no URLs: the Drive URL carries the API key and the
// OneDrive URL the owner's user name and share token.
import { GitHubPages, GoogleDrive, OneDrive, RcPirClient } from "./vendor/rcpir/index.js";
import { COMPUTE, GDRIVE_FILE_ID, GITHUB_SITE, ONEDRIVE_LINK, PIN_SHA256 } from "./config.js";
import { GDRIVE_API_KEY } from "./gdrive-key.js";

const N = 30;              // lookups per provider
const OUTLIER_FACTOR = 10; // a lookup whose slowest request exceeds this times its median request is an outlier

const PROVIDERS = [
  { id: "github", name: "GitHub Pages", pauseS: 15, sharded: true, make: () => new GitHubPages(GITHUB_SITE) },
  { id: "gdrive", name: "Google Drive", pauseS: 15, make: () => new GoogleDrive(GDRIVE_FILE_ID, GDRIVE_API_KEY),
    off: !GDRIVE_API_KEY && "no API key configured" },
  { id: "onedrive", name: "OneDrive", pauseS: 30, make: () => new OneDrive(ONEDRIVE_LINK) },
];

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
};
const ms = (x) => (x == null ? "–" : x >= 1000 ? (x / 1000).toFixed(2) + " s" : Math.round(x) + " ms");
const sleep = (t) => new Promise((r) => setTimeout(r, t));

// ---- request recording -----------------------------------------------------------------------------
// fetch is wrapped while a phase runs: per request its start, response headers and end of body (relative to the
// start of the lookup), status, x-cache and age (readable only for same-origin responses, i.e. GitHub Pages), and
// the byte offset of the range. URLs are not recorded.
let recorder = null; // { t0, list, locate } while a lookup or warm-up runs
const origFetch = window.fetch.bind(window);
window.fetch = async (input, init = {}) => {
  const r = recorder;
  if (!r) return origFetch(input, init);
  const range = new Headers(init.headers).get("Range");
  const rec = { start: performance.now() - r.t0, offset: range ? Number(/bytes=(\d+)/.exec(range)?.[1]) : null };
  const url = new URL(input instanceof Request ? input.url : input);
  if (r.sharded) rec.shard = parseInt(url.pathname.split("/").pop(), 16);
  r.list.push(rec);
  let res;
  try {
    res = await origFetch(input, init);
  } catch (e) {
    rec.error = String(e?.message ?? e);
    rec.end = performance.now() - r.t0;
    throw e;
  }
  rec.headers = performance.now() - r.t0;
  rec.status = res.status;
  rec.xcache = res.headers.get("x-cache");
  rec.age = res.headers.get("age");
  const ab = res.arrayBuffer.bind(res);
  res.arrayBuffer = async () => {
    try {
      const b = await ab();
      rec.bytes = b.byteLength;
      return b;
    } catch (e) {
      rec.error = String(e?.message ?? e);
      throw e;
    } finally {
      rec.end = performance.now() - r.t0;
    }
  };
  return res;
};

async function recorded(sharded, run) {
  const r = { t0: performance.now(), list: [], sharded };
  recorder = r;
  try {
    return { value: await run(), requests: r.list, error: null };
  } catch (e) {
    return { value: null, requests: r.list, error: String(e?.message ?? e) };
  } finally {
    recorder = null;
  }
}

// ---- statistics ----------------------------------------------------------------------------------
function stats(xs) {
  if (!xs.length) return null;
  const a = [...xs].sort((x, y) => x - y), n = a.length;
  const mean = a.reduce((s, x) => s + x, 0) / n;
  const sd = n > 1 ? Math.sqrt(a.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1)) : 0;
  const median = n % 2 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2;
  const p95 = a[Math.min(n - 1, Math.ceil(0.95 * n) - 1)];
  return { n, mean, sd, median, p95, min: a[0], max: a[n - 1] };
}

// ---- one card per provider -----------------------------------------------------------------------
let params = null, paramsBytes = null, abortAll = false, busy = false;
const runs = {}; // id -> result object (what is downloaded)

function card(p) {
  const c = { p, stop: false };
  c.badge = el("span", { className: "badge", textContent: p.off ? "disabled" : "idle" });
  c.run = el("button", { className: "primary", textContent: "Run", disabled: true });
  c.stopBtn = el("button", { textContent: "Stop", disabled: true });
  c.dl = el("button", { textContent: "Download JSON", disabled: true });
  c.bar = el("div");
  c.status = el("div", { className: "status", textContent: p.off ? `Disabled: ${p.off}.` : "" });
  c.chart = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  c.chart.setAttribute("class", "chart");
  c.summary = el("div");
  c.logBody = el("tbody");
  const warm = p.sharded ? "one 1-byte range request to each shard" : "one 1-byte range request to the file";
  const head = el("tr", {}, ...["#", "start", "time", "slowest req.", "median req.", "x-cache", "tab", "class"]
    .map((h, k) => el("th", { className: k >= 5 ? "l" : "", textContent: h })));
  c.root = el("section", { className: "card" },
    el("h2", {}, p.name, c.badge, el("span", { className: "buttons" }, c.run, c.stopBtn, c.dl)),
    el("div", { className: "method", textContent: `Warm-up: ${warm}. Then ${N} lookups, ${p.pauseS} s apart.` }),
    el("div", { className: "progress" }, c.bar), c.status, c.chart,
    el("div", { className: "legend" }, "lookup time:",
      el("i", { style: "background: var(--link)" }), "counted",
      el("i", { style: "background: var(--warn)" }), "cache miss",
      el("i", { style: "background: var(--bad)" }), "outlier / failed"),
    c.summary,
    el("details", {}, el("summary", { textContent: "Per-lookup log" }), el("table", {}, el("thead", {}, head), c.logBody)));
  c.run.onclick = () => runOne(c);
  c.stopBtn.onclick = () => { c.stop = true; c.stopBtn.disabled = true; };
  c.dl.onclick = () => download(`rcpir-bench-${p.id}`, runs[p.id]);
  return c;
}

function setBadge(c, cls, text) { c.badge.className = "badge " + cls; c.badge.textContent = text; }
function setStatus(c, text, err = false) { c.status.textContent = text; c.status.className = "status" + (err ? " err" : ""); }

function classify(lk) {
  if (lk.error) return "failed";
  if (lk.requests.some((q) => /MISS/i.test(q.xcache ?? ""))) return "miss";
  const d = lk.requests.filter((q) => q.end != null).map((q) => q.end - q.start);
  const st = stats(d);
  lk.slowestReq = st?.max ?? null;
  lk.medianReq = st?.median ?? null;
  return st && st.max > OUTLIER_FACTOR * st.median ? "outlier" : "ok";
}

const COLORS = { ok: "var(--link)", miss: "var(--warn)", outlier: "var(--bad)", failed: "var(--bad)" };

function drawChart(c, lookups) {
  const svg = c.chart, W = svg.clientWidth || 900, H = 180, pl = 44, pr = 8, pt = 8, pb = 18;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  const done = lookups.filter((l) => l.timeMs != null);
  const ymax = Math.max(100, ...done.map((l) => l.timeMs)) * 1.1;
  const x = (k) => pl + (W - pl - pr) * (N > 1 ? k / (N - 1) : 0.5);
  const y = (v) => pt + (H - pt - pb) * (1 - v / ymax);
  const ns = "http://www.w3.org/2000/svg", mk = (t, a) => {
    const e = document.createElementNS(ns, t);
    for (const [k, v] of Object.entries(a)) e.setAttribute(k, v);
    return e;
  };
  const kids = [];
  for (const f of [0, 0.25, 0.5, 0.75, 1]) {
    const v = ymax * f;
    kids.push(mk("line", { x1: pl, x2: W - pr, y1: y(v), y2: y(v), stroke: "#eaecf0" }));
    const t = mk("text", { x: pl - 4, y: y(v) + 3, "text-anchor": "end" }); t.textContent = ms(v); kids.push(t);
  }
  const ok = done.filter((l) => l.cls === "ok").map((l) => l.timeMs);
  const med = stats(ok)?.median;
  if (med != null) kids.push(mk("line", { x1: pl, x2: W - pr, y1: y(med), y2: y(med), stroke: "var(--ok)", "stroke-dasharray": "4 3" }));
  for (const l of done) {
    const cc = mk("circle", { cx: x(l.k), cy: y(l.timeMs), r: 4, fill: COLORS[l.cls] });
    const tt = mk("title", {}); tt.textContent = `#${l.k + 1}: ${ms(l.timeMs)} (${l.cls})`; cc.append(tt);
    kids.push(cc);
  }
  const lab = mk("text", { x: pl, y: H - 4 }); lab.textContent = `lookup 1 … ${N}` + (med != null ? ` · dashed: median of counted lookups (${ms(med)})` : "");
  kids.push(lab);
  svg.replaceChildren(...kids);
}

function drawSummary(c, lookups) {
  const ok = lookups.filter((l) => l.cls === "ok").map((l) => l.timeMs);
  const st = stats(ok);
  const count = (k) => lookups.filter((l) => l.cls === k).length;
  const cells = st ? [st.n, `${ms(st.mean)} ± ${ms(st.sd)}`, ms(st.median), ms(st.p95), ms(st.min), ms(st.max)]
                   : [0, "–", "–", "–", "–", "–"];
  c.summary.replaceChildren(el("table", {},
    el("tr", {}, ...["n (counted)", "mean ± sd", "median", "p95", "min", "max", "cache miss", "outlier", "failed"]
      .map((h) => el("th", { textContent: h }))),
    el("tr", {}, ...[...cells, count("miss"), count("outlier"), count("failed")].map((v) => el("td", { textContent: v })))));
}

function addLogRow(c, l) {
  const xc = [...new Set(l.requests.map((q) => q.xcache).filter(Boolean))].join(", ");
  c.logBody.append(el("tr", { className: l.cls },
    ...[l.k + 1, new Date(l.startedAt).toLocaleTimeString(), ms(l.timeMs), ms(l.slowestReq), ms(l.medianReq)]
      .map((v) => el("td", { textContent: v })),
    el("td", { className: "l", textContent: xc || "–" }),
    el("td", { className: "l", textContent: l.visible ? "visible" : "hidden" }),
    el("td", { className: "l", textContent: l.cls + (l.error ? `: ${l.error}` : "") })));
}

// ---- running -------------------------------------------------------------------------------------
async function countdown(c, seconds, what) {
  for (let left = seconds; left > 0; left--) {
    if (c.stop || abortAll) return;
    setStatus(c, `${what}: next lookup in ${left} s`);
    await sleep(1000);
  }
}

async function runOne(c) {
  if (busy) return;
  busy = true; abortAll = false;
  setButtons();
  try { await measure(c); } finally { busy = false; setButtons(); }
}

async function measure(c) {
  try {
    await measureUnsafe(c);
  } catch (e) {   // unexpected (e.g. a provider configuration error): show it instead of a stuck "running" badge
    setBadge(c, "error", "failed");
    setStatus(c, `Failed: ${e?.message ?? e}`, true);
    c.stopBtn.disabled = true;
  }
}

async function measureUnsafe(c) {
  const p = c.p;
  c.stop = false;
  c.stopBtn.disabled = false;
  c.logBody.replaceChildren();
  c.bar.style.width = "0%";
  setBadge(c, "running", "running");
  const provider = p.make();
  const client = await RcPirClient.fromParams(paramsBytes, { retrieval: location.origin, compute: COMPUTE,
                                                             pinSha256: PIN_SHA256, provider });
  const out = runs[p.id] = {
    provider: p.name, startedAt: new Date().toISOString(), userAgent: navigator.userAgent,
    connection: navigator.connection ? { effectiveType: navigator.connection.effectiveType,
                                         downlinkMbps: navigator.connection.downlink, rttMs: navigator.connection.rtt } : null,
    params: { m: params.m, s: params.s, L: params.L, columns_per_shard: params.columns_per_shard, r_digest: params.r_digest },
    method: { lookups: N, pauseS: p.pauseS, outlierFactor: OUTLIER_FACTOR,
              warmup: p.sharded ? "1-byte range request to each shard" : "1-byte range request to the file" },
    warmup: null, lookups: [], stopped: false,
  };
  drawChart(c, out.lookups);
  drawSummary(c, out.lookups);

  // Warm-up: opens the connection; on GitHub Pages also brings every shard into the CDN cache.
  const shards = p.sharded ? Math.ceil(params.m / params.columns_per_shard) : 1;
  setStatus(c, `Warm-up: ${shards} request${shards > 1 ? "s" : ""}…`);
  const warm = await recorded(p.sharded, async () => {
    for (let k = 0; k < shards; k++) {
      const { url } = provider.locate(k * params.columns_per_shard, params);
      const res = await fetch(url, { headers: { Range: "bytes=0-0" }, cache: "no-store" });
      await res.arrayBuffer();
      if (res.status !== 206) throw new Error(`warm-up: HTTP ${res.status}`);
    }
  });
  out.warmup = { requests: warm.requests, error: warm.error };
  if (warm.error) {
    setBadge(c, "error", "failed");
    setStatus(c, `Warm-up failed: ${warm.error}`, true);
    c.stopBtn.disabled = true;
    return;
  }
  const xc = [...new Set(warm.requests.map((q) => q.xcache).filter(Boolean))].join(", ");
  await countdown(c, p.pauseS, `Warm-up done in ${ms(warm.requests.at(-1).end)}${xc ? ` (x-cache: ${xc})` : ""}`);

  for (let k = 0; k < N && !c.stop && !abortAll; k++) {
    setStatus(c, `Lookup ${k + 1} / ${N}: 0 / ${params.s} columns`);
    const lk = { k, startedAt: Date.now(), visible: document.visibilityState === "visible" };
    const r = await recorded(p.sharded, async () => {
      const t0 = performance.now();
      const prep = client.prepare((done, s) => setStatus(c, `Lookup ${k + 1} / ${N}: ${done} / ${s} columns`));
      await prep.ready;
      return { timeMs: performance.now() - t0, S: prep.S };
    });
    lk.timeMs = r.value?.timeMs ?? null;
    lk.S = r.value?.S ?? null;
    lk.error = r.error;
    lk.requests = r.requests;
    lk.cls = classify(lk);
    out.lookups.push(lk);
    c.bar.style.width = (100 * (k + 1) / N) + "%";
    drawChart(c, out.lookups);
    drawSummary(c, out.lookups);
    addLogRow(c, lk);
    c.dl.disabled = false;
    $("download-all").disabled = false;
    if (k + 1 < N) await countdown(c, p.pauseS, `Lookup ${k + 1}: ${ms(lk.timeMs)} (${lk.cls})`);
  }
  out.stopped = out.lookups.length < N;
  out.finishedAt = new Date().toISOString();
  out.summary = stats(out.lookups.filter((l) => l.cls === "ok").map((l) => l.timeMs));
  c.stopBtn.disabled = true;
  setBadge(c, out.stopped ? "error" : "done", out.stopped ? "stopped" : "done");
  setStatus(c, `${out.stopped ? "Stopped" : "Done"}: ${out.lookups.length} lookups` +
               (out.summary ? `, median ${ms(out.summary.median)} over ${out.summary.n} counted` : ""));
}

function download(name, data) {
  const blob = new Blob([JSON.stringify(data, null, 1)], { type: "application/json" });
  const a = el("a", { href: URL.createObjectURL(blob), download: `${name}-${new Date().toISOString().slice(0, 19).replace(/:/g, "")}.json` });
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

let cards = [];
function setButtons() {
  for (const c of cards) c.run.disabled = busy || !params || !!c.p.off;
  $("run-all").disabled = busy || !params;
  $("stop-all").disabled = !busy;
}

async function start() {
  cards = PROVIDERS.map(card);
  $("cards").replaceChildren(...cards.map((c) => c.root));
  try {
    const res = await fetch("/.well-known/rc-pir.json", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status} for /.well-known/rc-pir.json`);
    paramsBytes = new Uint8Array(await res.arrayBuffer());
    params = (await RcPirClient.fromParams(paramsBytes, { retrieval: location.origin, compute: COMPUTE, pinSha256: PIN_SHA256 })).params;
  } catch (e) {
    $("env").textContent = `Could not load params.json: ${e.message}`;
    return;
  }
  document.querySelectorAll("[data-v]").forEach((e) => (e.textContent = { s: params.s, n: N }[e.dataset.v]));
  $("env").textContent = `m = ${params.m.toLocaleString()} columns of ${params.L / 1024} KiB, s = ${params.s} per lookup` +
    `, ${Math.ceil(params.m / params.columns_per_shard)} shards on GitHub Pages · ${navigator.userAgent}`;
  $("run-all").onclick = async () => {
    if (busy) return;
    busy = true; abortAll = false; setButtons();
    try { for (const c of cards) if (!c.p.off && !abortAll) await measure(c); }
    finally { busy = false; setButtons(); }
  };
  $("stop-all").onclick = () => { abortAll = true; for (const c of cards) c.stop = true; $("stop-all").disabled = true; };
  $("download-all").onclick = () => download("rcpir-bench-all", runs);
  setButtons();
}

start();
