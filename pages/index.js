import { useState, useRef, useEffect } from "react";
import Head from "next/head";



// ---- Search settings -------------------------------------------------------
// Search settings.
// The model used for everything except reading the wine list. It must be in ALLOWED_MODELS in pages/api/claude.js.
const MODEL = "claude-haiku-4-5-20251001";
// Reading the list is the step where a misread price does the most damage, so it uses the stronger model.
// Also must be in ALLOWED_MODELS in pages/api/claude.js.
const EXTRACT_MODEL = "claude-sonnet-4-6";
// A long list is read in rounds: each round adds the wines the previous one ran out of room for.
const EXTRACT_ROUNDS = 4;
// Per round. Keeps each call inside the function time limit (maxDuration in pages/api/claude.js).
const EXTRACT_MAX_TOKENS = 3000;
// Searches allowed per chunk. Must equal WEB_SEARCH_MAX_USES in pages/api/claude.js.
const SEARCH_BUDGET = 4;
// The wine list is split into chunks that are searched in parallel.
// Set CHUNK_SIZE very high (e.g. 999) to go back to a single call.
const FALLBACK_MIN_MISSING = 3; // run the Vivino/Wine-Searcher second pass only if at least this many wines lack a found price
const CHUNK_SIZE = 14;
const MAX_CHUNKS = 4;
// ---------------------------------------------------------------------------

async function callClaude(body) {
  const res = await fetch("/api/claude", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch(e) {
    throw new Error("Server error " + res.status + ": " + text.substring(0, 150));
  }
  if (data.error === "rate_limited") {
    // Our own daily limit (from /api/claude)
    throw new Error("RATE_LIMITED:" + (data.message || "Daily limit reached. Please come back tomorrow."));
  }
  if (res.status === 429) {
    // Anthropic is throttling us (too many tokens per minute), not a daily limit
    const err = new Error("Trevor is busy at the moment. Please try again in a minute.");
    err.upstream429 = true;
    err.retryAfter = parseInt(res.headers.get("retry-after"), 10) || 0;
    throw err;
  }
  if (data.error) throw new Error("API error: " + JSON.stringify(data.error));
  if (!data.content) throw new Error("No content: " + JSON.stringify(data).substring(0, 200));
  return data;
}

// Retry once if Anthropic throttles us (parallel chunks make this possible).
async function callWithRetry(body) {
  try {
    return await callClaude(body);
  } catch (e) {
    if (!e.upstream429) throw e;
    const wait = Math.min(Math.max(e.retryAfter || 0, 5), 20) * 1000;
    await new Promise(r => setTimeout(r, wait));
    return await callClaude(body);
  }
}

// Split an array into at most MAX_CHUNKS balanced chunks of about CHUNK_SIZE.
function splitIntoChunks(items) {
  const n = items.length;
  if (n === 0) return [];
  const count = Math.min(MAX_CHUNKS, Math.max(1, Math.ceil(n / CHUNK_SIZE)));
  const size = Math.ceil(n / count);
  const chunks = [];
  for (let i = 0; i < n; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

function parseWineArray(raw) {
  const t = raw.replace(/```json/gi, "").replace(/```/g, "").replace(/`/g, "").replace(/^[^\[]*/, "").replace(/[^\]]*$/, "").trim();
  const s = t.indexOf("[");
  const e = t.lastIndexOf("]");
  if (s === -1) throw new Error("Analysis failed. Please try again.");
  let data;
  try {
    data = JSON.parse(t.substring(s, e + 1));
  } catch(err) {
    const cleaned = t.substring(s, e + 1)
      .replace(/[\u0000-\u001F\u007F-\u009F]/g, "")
      .replace(/([{,]\s*)([A-Za-z_]\w*)\s*:/g, '$1"$2":')
      .replace(/,\s*]/g, "]")
      .replace(/,\s*}/g, "}")
      .replace(/"retail_price":\s*([\d,]+)/g, (m, n) => '"retail_price":' + n.replace(/,/g, ""))
      .replace(/"markup_pct":\s*([\d,]+)/g, (m, n) => '"markup_pct":' + n.replace(/,/g, ""))
      .replace(/:\s*N\/A/gi, ": null")
      .replace(/:\s*"N\/A"/gi, ": null")
      .replace(/:\s*undefined/gi, ": null");
    data = JSON.parse(cleaned);
  }
  if (!Array.isArray(data)) throw new Error("Analysis failed. Please try again.");
  return data;
}

function buildSearchPrompt(wineLines, hasPrices, currencyNote) {
  return hasPrices
    ? "For each wine below: (1) search for the average UK retail bottle price across mainstream retailers such as Waitrose, Majestic, Berry Bros and Naked Wines, (2) search for critic scores from Decanter, Wine Spectator, Vivino or Robert Parker and use these to rate quality 1-5 stars, (3) assess the vintage year if shown and use ONLY these exact words for vintage_note: Legendary, Outstanding, Exceptional, Superb, Good, Average, Poor, or n/a if too recent to assess, (4) give a drinking window e.g. drink now, peak 2025-2028, needs time, or past best. These wines are one batch from a longer list, so keep the index numbers exactly as given. You have a strict budget of " + SEARCH_BUDGET + " web searches for this batch, so do not search wine by wine: search by producer, region or retailer page where one query covers several wines, and use your own knowledge for any wine you could not search." + currencyNote + " Return a raw JSON array only. No markdown, no backticks. Start with [ and end with ]. Format: [{\"index\":1,\"retail_price\":25,\"quality_stars\":4,\"quality_note\":\"short phrase based on critic consensus\",\"price_basis\":\"found\",\"vintage_note\":\"Exceptional\",\"drinking_window\":\"drink now\"}]\n\nWines:\n" + wineLines
    : "For each wine below, rate the quality 1-5 and estimate the typical retail price. These wines are one batch from a longer list, so keep the index numbers exactly as given." + currencyNote + " Return a raw JSON array only. No markdown, no backticks. Start with [ and end with ]. Format: [{\"index\":1,\"retail_price\":25,\"quality_stars\":4,\"quality_note\":\"short phrase\"}]\n\nWines:\n" + wineLines;
}

// One search call (continuing if the API pauses the turn). Returns the parsed array.
async function searchChunk(prompt, fallback) {
  const messages = [{ role: "user", content: prompt }];
  let text = "";
  for (let si = 0; si < 4; si++) {
    const sd = await callWithRetry({
      model: MODEL,
      max_tokens: 4000,
      tools: [{ type: "web_search_20250305", name: "web_search", tier: fallback ? "fallback" : "primary" }],
      messages,
    });
    messages.push({ role: "assistant", content: sd.content });
    try {
      const hosts = new Set();
      sd.content.forEach(b => { if (b.type === "web_search_tool_result" && Array.isArray(b.content)) b.content.forEach(r => { try { hosts.add(new URL(r.url).hostname.replace(/^www\./, "")); } catch (e) {} }); });
      if (hosts.size) console.log("Search sources:", Array.from(hosts).join(", "));
    } catch (e) {}
    if (sd.stop_reason === "pause_turn") continue;
    text = sd.content.filter(b => b.type === "text").map(b => b.text).join("");
    break;
  }
  try {
    return parseWineArray(text);
  } catch (firstErr) {
    // The model replied in prose, or ran out of turns before answering. Log it, then ask once for just the JSON.
    console.log("Search reply had no usable JSON, asking again. Start of reply:", String(text).slice(0, 300));
    messages.push({ role: "user", content: "Now return the JSON array for ALL wines in this batch, with no other text. Where you could not find a UK retail price, give your best estimate in GBP. Start with [ and end with ]." });
    const fd = await callWithRetry({ model: MODEL, max_tokens: 4000, messages });
    return parseWineArray(fd.content.filter(b => b.type === "text").map(b => b.text).join(""));
  }
}

// Menu price for a whole bottle (glass prices are converted the same way as everywhere else in the app).
function bottleEquivalent(w) {
  if (!w) return null;
  if (w.price_bottle) return w.price_bottle;
  if (w.price_glass) return w.glass_size === 125 ? Math.round(w.price_glass * 6) : w.glass_size === 250 ? Math.round(w.price_glass * 3) : Math.round(w.price_glass * 4.3);
  return null;
}

// A retail price within 5% of the menu price is almost certainly the model copying the menu. Drop it.
function sanitisePrices(data, wList) {
  return data.map(a => {
    const p = bottleEquivalent(wList[a.index - 1]);
    if (p && a.retail_price > 0 && Math.abs(a.retail_price - p) / p < 0.05) {
      console.log("Discarded retail price " + a.retail_price + " for wine " + a.index + ": matches menu price");
      return { ...a, retail_price: null, price_basis: "estimate" };
    }
    return a;
  });
}

// Markup is calculated here, not by the model: (menu price - retail price) / retail price.
function applyMarkup(data, wList) {
  return data.map(a => {
    const p = bottleEquivalent(wList[a.index - 1]);
    return { ...a, markup_pct: p && a.retail_price > 0 ? Math.round(((p - a.retail_price) / a.retail_price) * 100) : null };
  });
}

// Second pass: only for wines the first pass had to estimate. Looks on Vivino and Wine-Searcher.
function buildFallbackPrompt(wineLines, currency) {
  return "For each wine below, find a current retail bottle price on Vivino or Wine-Searcher. These sites may show prices in USD, EUR or another currency, or excluding tax. Convert to pounds sterling (GBP) at the current exchange rate and add 20% UK VAT if the price is stated as excluding tax, so retail_price is a UK shelf price for a 75cl bottle." + (currency !== "GBP" ? " Then convert that GBP price to " + currency + " using the current exchange rate and return retail_price in " + currency + "." : "") + " Only return a price you actually found on those sites. If you could not find one, set retail_price to null and price_basis to \"estimate\". You have a strict budget of " + SEARCH_BUDGET + " web searches, so search by producer or region where one query covers several wines. Keep the index numbers exactly as given. Return a raw JSON array only. No markdown, no backticks. Start with [ and end with ]. Format: [{\"index\":1,\"retail_price\":25,\"price_basis\":\"found\"}]\n\nWines:\n" + wineLines;
}

// Apply fallback prices only: nothing else about a wine changes.
function mergePricesInto(prev, found) {
  if (!prev) return prev;
  return prev.map(q => {
    const a = found.find(x => x.index === q.index);
    return a ? { ...q, retail_price: a.retail_price, markup_pct: a.markup_pct, price_basis: "found" } : q;
  });
}

// Number a chunk's lines 1..n locally, so the model never has to keep global numbers.
function numberLocally(lines) {
  return lines.map((l, i) => (i + 1) + ". " + l.replace(/^\d+\.\s*/, ""));
}

// Convert a chunk's returned indices to positions in the full list.
// Accepts local numbering (1..count), global numbering (offset+1..offset+count),
// and falls back to the order of the entries if the model used neither.
function toGlobalIndex(data, offset, count) {
  return data.map((a, pos) => {
    const idx = parseInt(a.index, 10);
    let g;
    if (idx >= 1 && idx <= count) g = offset + idx;
    else if (idx > offset && idx <= offset + count) g = idx;
    else g = offset + pos + 1;
    return { ...a, index: g };
  });
}

// Merge search results into the existing analysis (keeps the quick quality ratings).
function mergeInto(prev, data) {
  if (!prev) return data;
  const seen = new Set(prev.map(q => q.index));
  const merged = prev.map(q => {
    const a = data.find(x => x.index === q.index);
    return a ? { ...q, retail_price: a.retail_price, markup_pct: a.markup_pct, vintage_note: a.vintage_note, drinking_window: a.drinking_window, price_basis: a.price_basis } : q;
  });
  data.forEach(a => { if (!seen.has(a.index)) merged.push(a); });
  return merged;
}

// Quick ratings may arrive after the search has already filled in prices. Keep the prices, take the ratings.
function mergeQuick(prev, quick) {
  if (!prev) return quick;
  const merged = prev.map(p => {
    const q = quick.find(x => x.index === p.index);
    return q ? { ...p, quality_stars: q.quality_stars, quality_note: q.quality_note } : p;
  });
  const seen = new Set(prev.map(p => p.index));
  quick.forEach(q => { if (!seen.has(q.index)) merged.push(q); });
  return merged;
}

// ---- Wine list extraction --------------------------------------------------
const EXTRACT_PROMPT = "Extract all wines from this wine list image. Some lists may not have prices — that is fine, just set price_glass and price_bottle to null. Return ONLY a raw JSON array. No markdown, no backticks, no code blocks, no explanation. Start with [ and end with ]. IMPORTANT: create exactly ONE entry per wine. Each item must have: name, origin, price_glass (number or null), price_bottle (number or null), glass_size (125, 175 or 250 or null), category (red/white/rose/sparkling), currency_printed (the exact currency symbol or code printed on the list, such as £, $, €, kr or DKK, or null if no currency symbol or code is printed anywhere on the list), currency (the ISO code for that printed symbol or code, e.g. GBP, DKK, EUR, USD. Use GBP whenever currency_printed is null or unclear, because most lists are British). If no prices are shown set all price fields to null. Do not create duplicate entries for the same wine. Ignore magnum and large format prices.";

// Pull every complete {...} object out of a model reply, even one that was cut off mid-array.
// Returns null if the reply has no array at all.
function salvageWineObjects(raw) {
  const text = String(raw || "").replace(/```json/gi, "").replace(/```/g, "");
  const start = text.indexOf("[");
  if (start === -1) return null;
  const out = [];
  let depth = 0, inStr = false, esc = false, objStart = -1;
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === "{") { if (depth === 0) objStart = i; depth++; }
    else if (ch === "}") {
      depth--;
      if (depth === 0 && objStart !== -1) {
        const piece = text.substring(objStart, i + 1);
        try {
          out.push(JSON.parse(piece));
        } catch (e) {
          try { out.push(JSON.parse(piece.replace(/[\u0000-\u001F\u007F-\u009F]/g, "").replace(/,\s*}/g, "}"))); } catch (e2) {}
        }
        objStart = -1;
      }
      if (depth < 0) depth = 0;
    }
  }
  return out;
}

function wineKey(w) {
  return String((w && w.name) || "").toLowerCase().replace(/\s+/g, " ").trim() + "|" + ((w && w.price_bottle) || "") + "|" + ((w && w.price_glass) || "");
}

// Reads the whole list. If a round is cut off, the next round is told which wines are done and asked for the rest.
async function extractWines(img64, imgType) {
  let wines = [];
  let incomplete = false;
  for (let round = 0; round < EXTRACT_ROUNDS; round++) {
    const already = wines.length
      ? " You have already extracted the wines listed below. Do NOT repeat them. Return ONLY the wines that are still missing, in the same format. If none are missing, return []. Already extracted:\n" + wines.map((w, i) => (i + 1) + ". " + String(w.name || "").replace(/[^\x20-\x7E]/g, "")).join("\n")
      : "";
    const d = await callClaude({
      model: EXTRACT_MODEL,
      max_tokens: EXTRACT_MAX_TOKENS,
      isScanStart: round === 0,
      messages: [{
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: imgType, data: img64 } },
          { type: "text", text: EXTRACT_PROMPT + already },
        ],
      }],
    });
    const raw = d.content.filter(b => b.type === "text").map(b => b.text).join("");
    const got = salvageWineObjects(raw);
    if (got === null) {
      if (round === 0) throw new Error("Trevor could not read this wine list. Please try again with a clearer photo \u2014 make sure the list is well lit, in focus, and the text is visible. Avoid photographing screens.");
      break;
    }
    const known = new Set(wines.map(wineKey));
    const fresh = got.filter(w => w && !known.has(wineKey(w)));
    wines = wines.concat(fresh);
    const cutOff = d.stop_reason === "max_tokens";
    console.log("Extraction round " + (round + 1) + ": " + fresh.length + " new wines, " + wines.length + " total" + (cutOff ? ", cut off" : ", complete"));
    incomplete = cutOff;
    if (!cutOff || fresh.length === 0) break;
  }
  return { wines, incomplete };
}

function getGreeting() {
  const h = new Date().getHours();
  if (h < 12) return "Good morning";
  if (h < 17) return "Good afternoon";
  return "Good evening";
}

function Stars({ count, max = 5 }) {
  return (
    <span style={{ display: "inline-flex", gap: 1, flexShrink: 0 }}>
      {Array.from({ length: max }).map((_, i) => (
        <svg key={i} width={9} height={9} viewBox="0 0 24 24"
          fill={i < count ? "#C9A84C" : "none"} stroke="#C9A84C" strokeWidth="1.5">
          <polygon points="12,2 15.09,8.26 22,9.27 17,14.14 18.18,21.02 12,17.77 5.82,21.02 7,14.14 2,9.27 8.91,8.26" />
        </svg>
      ))}
    </span>
  );
}

// Value bands, as markup % over UK retail. Sparkling is marked up far less than still wine in restaurants
// (about 109% median against 189% in the AskTrevorLog scans), so it gets its own bands. They are set so each
// label covers a similar share of wines as it does for still wine: Good is the lowest ~18%, High the top ~50%.
function valueBands(category, price) {
  if (category === "sparkling") return price && price >= 70 ? { good: 30, high: 70 } : { good: 55, high: 120 };
  return { good: 100, high: price && price < 60 ? 200 : 180 };
}

function MarkupBadge({ pct, searching, price, category }) {
  if (searching && pct == null) return <span style={{ color: "#3a3020", fontFamily: "monospace", fontSize: 10, letterSpacing: "0.05em" }}>searching...</span>;
  if (pct == null) return <span style={{ color: "#3a3020", fontSize: 12 }}>—</span>;
  const bands = valueBands(category, price);
  const color = pct > bands.high ? "#E05C5C" : pct > bands.good ? "#C9A84C" : "#6BAE75";
  const label = pct > bands.high ? "High" : pct > bands.good ? "Typical" : "Good";
  return <span style={{ color, fontFamily: "monospace", fontSize: 11, fontWeight: 700, letterSpacing: "0.05em" }}>{label}</span>;
}

export default function AskTrevor() {
  const [phase, setPhase] = useState("upload");
  const [img64, setImg64] = useState(null);
  const [imgType, setImgType] = useState("image/jpeg");
  const [preview, setPreview] = useState(null);
  const [analysing, setAnalysing] = useState(false);
  const [analyseStatus, setAnalyseStatus] = useState(null);
  const [wines, setWines] = useState(null);
  const [analysis, setAnalysis] = useState(null);
  const [activeTab, setActiveTab] = useState("list");
  const [filter, setFilter] = useState("All");
  const [sortBy, setSortBy] = useState("value");
  const [selectedWine, setSelectedWine] = useState(null);
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState("");
  const [chatLoading, setChatLoading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [showChoicePrompt, setShowChoicePrompt] = useState(false);
  const [chosenWine, setChosenWine] = useState(null);
  const [searchingPrices, setSearchingPrices] = useState(false);
  const [priceNotice, setPriceNotice] = useState(null);
  const [listNotice, setListNotice] = useState(null);
  const [trevorVerdict, setTrevorVerdict] = useState(null);
  const [verdictExpanded, setVerdictExpanded] = useState(true);
  const [choiceComment, setChoiceComment] = useState(null);
  const choiceTimerRef = useRef(null);
  const restaurantTimerRef = useRef(null);
  const [restaurantName, setRestaurantName] = useState("");
  const [showRestaurantModal, setShowRestaurantModal] = useState(false);
  const restaurantResolveRef = useRef(null);
  const [foodInput, setFoodInput] = useState("");
  const [pairingResult, setPairingResult] = useState(null);
  const [pairingLoading, setPairingLoading] = useState(false);
  const fileRef = useRef();
  const chatEndRef = useRef();
  const wineContextRef = useRef("");
  const swWaitingRef = useRef(null);
  const analysisDataRef = useRef(null);
  const wListRef = useRef([]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  useEffect(() => {
    fetch("/version.json?t=" + Date.now())
      .then(r => r.json())
      .then(data => {
        if (data.version) {
          const stored = localStorage.getItem("trevor_version");
          if (stored && stored !== data.version) {
            setUpdateAvailable(true);
          }
          localStorage.setItem("trevor_version", data.version);
        }
      })
      .catch(() => {});

    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.ready.then(reg => {
        if (reg.waiting) {
          swWaitingRef.current = reg.waiting;
          setUpdateAvailable(true);
        }
        reg.addEventListener("updatefound", () => {
          const newWorker = reg.installing;
          if (!newWorker) return;
          newWorker.addEventListener("statechange", () => {
            if (newWorker.state === "installed" && navigator.serviceWorker.controller) {
              swWaitingRef.current = newWorker;
              setUpdateAvailable(true);
            }
          });
        });
      });

      let refreshing = false;
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (!refreshing) {
          refreshing = true;
          setTimeout(() => window.location.reload(), 300);
        }
      });
    }
  }, []);

  function doUpdate() {
    setUpdateAvailable(false);
    localStorage.removeItem("trevor_version");
    if (swWaitingRef.current) {
      swWaitingRef.current.postMessage({ type: "SKIP_WAITING" });
    } else {
      setTimeout(() => {
        window.location.href = window.location.origin + "/?v=" + Date.now();
      }, 300);
    }
  }

  // Resolves the pending log write with the restaurant name (or "Unknown"). The price search never waits for this.
  function submitRestaurant(skip) {
    const name = skip ? "" : restaurantName.trim();
    setShowRestaurantModal(false);
    if (restaurantResolveRef.current) {
      restaurantResolveRef.current(name || "Unknown");
      restaurantResolveRef.current = null;
    }
  }

  function loadFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = ev => {
      const img = new window.Image();
      img.onload = () => {
        const canvas = document.createElement("canvas");
        const MAX = 1600;
        let w = img.width, h = img.height;
        if (w > MAX || h > MAX) {
          if (w > h) { h = Math.round(h * MAX / w); w = MAX; }
          else { w = Math.round(w * MAX / h); h = MAX; }
        }
        canvas.width = w;
        canvas.height = h;
        canvas.getContext("2d").drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL("image/jpeg", 0.80);
        setImg64(dataUrl.split(",")[1]);
        setImgType("image/jpeg");
        setPreview(dataUrl);
      };
      img.src = ev.target.result;
    };
    reader.readAsDataURL(file);
  }

  async function analyse() {
    if (!img64) return;
    setAnalysing(true);
    setPriceNotice(null);
    setListNotice(null);
    setRestaurantName("");
    const restaurantPromise = new Promise(resolve => { restaurantResolveRef.current = resolve; });
    setAnalyseStatus("Reading wine list...");
    try {
      const extracted = await extractWines(img64, imgType);
      const wList = extracted.wines;
      if (extracted.incomplete) setListNotice("This list is very long, so some wines at the end may be missing.");
      if (!wList.length) throw new Error("No wines found in this image. Please make sure you are photographing a wine list — ideally in portrait orientation with good lighting and the full list visible.");
      // Lists with no printed currency are British pounds. Only trust another currency if the list actually shows it.
      wList.forEach(w => { if (!w.currency_printed || !/^[A-Z]{3}$/.test(String(w.currency || ""))) w.currency = "GBP"; });
      setWines(wList);
      wListRef.current = wList;
      setShowRestaurantModal(true); // asked while the ratings and prices load, so it costs no extra time
      const detectedCurrency = wList.find(w => w.currency)?.currency || "GBP";
      const hasPrices = wList.some(w => w.price_bottle || w.price_glass);

      // Start the price search now, in parallel with the quick ratings and the verdict below.
      if (hasPrices) setSearchingPrices(true);
      // The search sees names and origins only. Showing it menu prices makes it copy them as retail prices.
      const wineList = wList.map((w, i) => (i + 1) + ". " + (w.name || "").replace(/[^\x20-\x7E]/g, "") + " (" + (w.origin || "").replace(/[^\x20-\x7E]/g, "") + ")").join("\n");

      const runSearch = async () => {
      const ukPriceRule = " Take retail prices from UK retailers only, as the shelf price in pounds sterling (GBP) for a 75cl bottle including VAT. Ignore prices shown in USD ($), EUR or any other currency and ignore US or EU retailers. If the only price you can find is in another currency, convert it to GBP at the current exchange rate. Never return a dollar or euro figure as if it were pounds. If you cannot find a UK price for a wine, give your best estimate in GBP rather than leaving it out. Set price_basis to \"found\" if retail_price comes from a UK retailer page you read, or \"estimate\" if it is your own estimate. Always finish by returning the JSON array, never an explanation.";
      const currencyNote = ukPriceRule + (detectedCurrency !== "GBP" ? " The wine list prices are in " + detectedCurrency + ". Only after finding the GBP retail price, convert it to " + detectedCurrency + " using current exchange rates, and return retail_price in " + detectedCurrency + "." : "");
      // Search the list in parallel chunks; prices appear as each chunk finishes.
      const chunks = splitIntoChunks(wineList.split("\n"));
      let chunkOffset = 0;
      const jobs = chunks.map(chunk => { const job = { chunk, offset: chunkOffset }; chunkOffset += chunk.length; return job; });
      const results = await Promise.allSettled(jobs.map(async ({ chunk, offset }) => {
        const prompt = buildSearchPrompt(numberLocally(chunk).join("\n"), hasPrices, currencyNote);
        let data;
        try {
          data = await searchChunk(prompt);
        } catch (e) {
          if (String(e.message).startsWith("RATE_LIMITED")) throw e;
          console.error("Search chunk failed, retrying once:", e.message);
          data = await searchChunk(prompt);
        }
        console.log("Search chunk: asked for " + chunk.length + " wines, got " + data.length);
        data = applyMarkup(sanitisePrices(toGlobalIndex(data, offset, chunk.length), wList), wList);
        setAnalysis(prev => mergeInto(prev, data));
        return data;
      }));
      results.forEach(r => { if (r.status === "rejected") console.error("Search chunk failed:", r.reason && r.reason.message); });
      const succeeded = results.filter(r => r.status === "fulfilled").map(r => r.value);
      if (succeeded.length === 0) {
        throw new Error((results[0].reason && results[0].reason.message) || "Analysis failed. Please try again.");
      }
      let analysisData = succeeded.flat();
      setAnalysis(prev => mergeInto(prev, analysisData));

      // Second chance: wines the first pass had to estimate get a look on Vivino and Wine-Searcher.
      try {
        const allLines = wineList.split("\n");
        const missing = [];
        for (let g = 1; g <= allLines.length; g++) {
          const a = analysisData.find(x => x.index === g);
          if (!a || a.retail_price == null || a.price_basis === "estimate") missing.push(g);
        }
        if (missing.length >= FALLBACK_MIN_MISSING) {
          console.log("Fallback price search for " + missing.length + " wines");
          const fbResults = await Promise.allSettled(splitIntoChunks(missing).map(async idxs => {
            const prompt = buildFallbackPrompt(numberLocally(idxs.map(g => allLines[g - 1])).join("\n"), detectedCurrency);
            const d = await searchChunk(prompt, true);
            return d.map((a, pos) => {
              const li = parseInt(a.index, 10);
              const g = (li >= 1 && li <= idxs.length) ? idxs[li - 1] : idxs[pos];
              return { ...a, index: g };
            });
          }));
          const found = applyMarkup(sanitisePrices(fbResults.filter(r => r.status === "fulfilled").map(r => r.value).flat().filter(a => a.index && a.retail_price != null && a.price_basis !== "estimate"), wList), wList).filter(a => a.retail_price != null);
          fbResults.forEach(r => { if (r.status === "rejected") console.warn("Fallback search failed:", r.reason && r.reason.message); });
          console.log("Fallback found prices for " + found.length + " of " + missing.length + " wines");
          if (found.length > 0) {
            analysisData = mergePricesInto(analysisData, found);
            setAnalysis(prev => mergePricesInto(prev, found));
          }
        }
      } catch (fbErr) {
        console.warn("Fallback price search skipped:", fbErr.message);
      }
      const pricedCount = new Set(analysisData.filter(x => x.retail_price != null).map(x => x.index)).size;
      if (pricedCount < wList.length) setPriceNotice("Retail prices found for " + pricedCount + " of " + wList.length + " wines.");
      return analysisData;
      };
      const searchPromise = runSearch();
      searchPromise.catch(() => {}); // handled where it is awaited below


      setAnalyseStatus("Found " + wList.length + " wines - rating quality...");
      const quickList = wList.map((w, i) => (i + 1) + ". " + (w.name || "").replace(/[^\x20-\x7E]/g, "") + " (" + (w.origin || "").replace(/[^\x20-\x7E]/g, "") + ")").join("\n");
      const dQuick = await callClaude({
        model: MODEL,
        max_tokens: 3000,
        messages: [{ role: "user", content: "You must respond with ONLY a JSON array. No words before or after. No markdown. No backticks. Just start with [ and end with ]. For each wine rate quality 1-5. Format: [{\"index\":1,\"quality_stars\":4,\"quality_note\":\"short phrase\",\"retail_price\":null,\"markup_pct\":null}]. Wines: " + quickList }]
      });
      const tQuick = (dQuick.content.find(b => b.type === "text")?.text || "").replace(/```json/gi, "").replace(/```/g, "").replace(/`/g, "").trim();
      const iQs = tQuick.indexOf("["); const iQe = tQuick.lastIndexOf("]");
      if (iQs !== -1) {
        try {
          let quickData = parseWineArray(tQuick);
          setAnalysis(prev => mergeQuick(prev, quickData));
        } catch(e) {
          console.error("Phase 1 parse error:", e.message, "Raw:", tQuick.substring(0, 200));
        }
      } else {
        console.error("Phase 1 no JSON found. Raw response:", tQuick.substring(0, 300));
      }

      try {
        // The verdict sees menu prices as well as names, so it can judge the list on evidence rather than guess.
        const verdictList = wList.map((w, i) => (i + 1) + ". " + (w.name || "").replace(/[^\x20-\x7E]/g, "") + " (" + (w.origin || "").replace(/[^\x20-\x7E]/g, "") + ")" + (w.price_bottle ? " - " + detectedCurrency + " " + w.price_bottle + " bottle" : w.price_glass ? " - " + detectedCurrency + " " + w.price_glass + " glass" : "")).join("\n");
        const dVerdict = await callClaude({
          model: MODEL,
          max_tokens: 200,
          system: "You are Trevor, a warm and knowledgeable sommelier with 25 years of experience, advising a guest at the table. Write exactly 2 sentences, no more than 45 words in total. Sentence one: describe what this list offers, meaning the styles, regions and price range that are actually on it, in a friendly, neutral way. Sentence two: name the one wine you would start with and say why. Talk only about what is on the list. Never mention what is missing, what the restaurant could add or improve, or what the list says about the restaurant's choices, effort or intentions, however short the list is. Do not comment on markup or value, because you only see menu prices. Never mock the guest's choices or budget, and do not speak as if the guest owns or wrote the list. At most one light, dry remark, never at anyone's expense.",
          messages: [{ role: "user", content: "Give your overall verdict on this wine list. Wines with menu prices:\n" + verdictList }]
        });
        const verdict = dVerdict.content.find(b => b.type === "text")?.text || "";
        if (verdict) setTrevorVerdict(verdict);
      } catch(e) {
        console.error("Verdict error:", e.message);
      }

      setPhase("main");
      setAnalyseStatus(null);
      if (choiceTimerRef.current) clearTimeout(choiceTimerRef.current);
      choiceTimerRef.current = setTimeout(() => setShowChoicePrompt(true), 5 * 60 * 1000);
      const currencySymbol = detectedCurrency === "DKK" ? "kr" : detectedCurrency === "EUR" ? "€" : detectedCurrency === "USD" ? "$" : detectedCurrency === "NOK" ? "kr" : detectedCurrency === "SEK" ? "kr" : detectedCurrency === "SGD" ? "S$" : detectedCurrency === "AUD" ? "A$" : detectedCurrency === "CHF" ? "Fr" : detectedCurrency === "JPY" ? "¥" : detectedCurrency === "AED" ? "AED" : "£";
      const basicCtx = wList.map((w, i) => {
        const price = w.price_bottle ? detectedCurrency + w.price_bottle : w.price_glass ? detectedCurrency + w.price_glass + "/glass" : "unknown";
        return w.name + " (" + w.origin + "): Menu " + price;
      }).join("\n");
      wineContextRef.current = basicCtx;
      setMessages([{ role: "assistant", content: getGreeting() + ". I have full sight of today's wine list — " + wList.length + " wines. Quality ratings are ready. Retail prices are loading. Ask me anything." }]);

      setAnalysing(false);

      let analysisData;
      try {
        analysisData = await searchPromise;
        setSearchingPrices(false);
        setVerdictExpanded(false);
        analysisDataRef.current = analysisData;
        // The log row waits for the restaurant name. Prices are already on screen.
        if (analysisData) restaurantPromise.then(name => saveToSheets(wList, analysisData, name));
      } catch(phase2Err) {
        console.error('Phase 2 error:', phase2Err.message);
        setSearchingPrices(false);
        setAnalyseStatus('Could not load retail prices: ' + phase2Err.message);
        setTimeout(() => setAnalyseStatus(null), 4000);
      }

      if (analysisData) {
        const ctx = wList.map((w, i) => {
          const a = analysisData.find(x => x.index === i + 1) || {};
          const price = w.price_bottle ? "GBP" + w.price_bottle : w.price_glass ? "GBP" + w.price_glass + "/glass" : "unknown";
          return w.name + " (" + w.origin + "): Menu " + price + ", Est retail ~GBP" + (a.retail_price || "unknown") + ", Value ~" + (a.markup_pct || "?") + "%, Quality " + (a.quality_stars || "?") + "/5. " + (a.quality_note || "");
        }).join("\n");
        wineContextRef.current = ctx;
      }
      setMessages(prev => {
        if (!prev || prev.length === 0) return prev;
        const updated = [...prev];
        updated[0] = { ...updated[0], content: getGreeting() + ". I have full sight of today's wine list — " + wList.length + " wines with quality ratings and retail price analysis. Ask me anything." };
        return updated;
      });

      let hgIdx = null, hgScore = -Infinity;
      if (analysisData) {
        wList.forEach((w, i) => {
          const a = analysisData.find(x => x.index === i + 1) || {};
          const bottleEquiv = w.price_bottle || (w.price_glass ? (w.glass_size === 125 ? Math.round(w.price_glass * 6) : w.glass_size === 250 ? Math.round(w.price_glass * 3) : Math.round(w.price_glass * 4.3)) : null);
          const price = bottleEquiv;
          const markup = a.markup_pct || (a.retail_price && price ? Math.round(((price - a.retail_price) / a.retail_price) * 100) : null);
          if (!price || !a.quality_stars || !markup || markup <= 0) return;
          const score = (Math.pow(a.quality_stars, 2) * 10) / (markup / 100) / Math.pow(price, 0.4);
          if (score > hgScore) { hgScore = score; hgIdx = i; }
        });
      }
      const hgWine = hgIdx !== null ? wList[hgIdx] : null;
      const hgGreeting = hgWine ? " Today's hidden gem is the " + hgWine.name + " — I'd start there." : "";

      setMessages([{
        role: "assistant",
        content: getGreeting() + ". I have full sight of today's wine list — " + wList.length + " bottles, quality assessments. Ask me anything: best value picks, food pairings, what to avoid, or recommendations on any budget." + hgGreeting,
      }]);

    } catch (err) {
      if (err.message.startsWith("RATE_LIMITED:")) {
        setAnalyseStatus("RATE_LIMITED:" + err.message.replace("RATE_LIMITED:", ""));
      } else {
        setAnalyseStatus("Error: " + (err.message || "Something went wrong."));
      }
      setSearchingPrices(false);
      setShowRestaurantModal(false);
      if (restaurantResolveRef.current) { restaurantResolveRef.current("Unknown"); restaurantResolveRef.current = null; }
    } finally {
      setAnalysing(false);
    }
  }

  async function sendMessage(overrideText) {
    const text = overrideText || input.trim();
    if (!text || chatLoading) return;
    const userMsg = { role: "user", content: text };
    const updated = [...messages, userMsg];
    setMessages(updated);
    setInput("");
    setChatLoading(true);

    const systemPrompt = "You are Trevor, a warm and knowledgeable sommelier with 25 years of experience, advising a guest across the table. You speak with genuine expertise and a light touch. You have full sight of today's wine list:\n\n" + wineContextRef.current + "\n\nBe honest about poor value, framed as a fact about the wine or its price on this list, never as a comment on the restaurant's motives, effort or competence, and never on the guest's taste or budget. Celebrate genuine quality. Keep responses concise — 2-4 sentences unless detail is needed. Never be sycophantic. Use at most one light, dry remark per reply, never at anyone's expense. IMPORTANT: if you are unenthusiastic about a wine — poor value, mediocre quality, or overpriced — always suggest a better alternative from the list by name. Never leave someone stranded with a bad recommendation.";

    try {
      const d = await callClaude({
        model: MODEL,
        max_tokens: 500,
        system: systemPrompt,
        messages: updated.map(m => ({ role: m.role, content: m.content }))
      });
      const reply = d.content.find(b => b.type === "text")?.text || "My apologies — I seem to have lost my tongue momentarily.";
      setMessages(prev => [...prev, { role: "assistant", content: reply }]);
    } catch {
      setMessages(prev => [...prev, { role: "assistant", content: "The kitchen appears to have severed my connection. Please try again." }]);
    }
    setChatLoading(false);
  }

  async function askFoodPairing() {
    if (!foodInput.trim() || pairingLoading) return;
    setPairingLoading(true);
    setPairingResult(null);
    const systemPrompt = "You are Trevor, a warm and knowledgeable sommelier. You have full sight of today's wine list:\n\n" + wineContextRef.current + "\n\nBe concise and specific. Recommend one wine from the list only. If your recommendation is not ideal, briefly note why and suggest it anyway as the best option available. Keep the tone friendly and confident, and never critical of the restaurant or the guest.";
    try {
      const d = await callClaude({
        model: MODEL,
        max_tokens: 200,
        system: systemPrompt,
        messages: [{ role: "user", content: "I am eating " + foodInput.trim() + ". Which wine on this list should I order?" }]
      });
      const reply = d.content.find(b => b.type === "text")?.text || "I seem to have lost my tongue momentarily.";
      setPairingResult(reply);
    } catch(e) {
      setPairingResult("My apologies — something went wrong.");
    }
    setPairingLoading(false);
  }

  async function handleChoice(wine) {
    setChosenWine(wine);
    setShowChoicePrompt(false);
    setChatLoading(true);
    setActiveTab("chat");

    const systemPrompt = "You are Trevor, a warm and knowledgeable sommelier. Be brief — one honest, friendly sentence on the guest's choice: say what is good about it, or if it is weak value, say so kindly in a single clause. Never tease the guest or their budget. Never be sycophantic.";
    try {
      const d = await callClaude({
        model: MODEL,
        max_tokens: 100,
        system: systemPrompt,
        messages: [{ role: "user", content: "I chose the " + wine.name + " (" + wine.origin + ") at £" + (wine.price_bottle || wine.price_glass) + "." }]
      });
      const reply = d.content.find(b => b.type === "text")?.text || "An excellent choice.";
      setChoiceComment(reply);
      setMessages(prev => [...prev, { role: "assistant", content: reply }]);
    } catch(e) {
      setMessages(prev => [...prev, { role: "assistant", content: "An excellent choice." }]);
    }
    setChatLoading(false);

    const date = new Date().toLocaleDateString("en-GB");
    try {
      await fetch("/api/sheets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rows: [[date, "CHOSEN", wine.name, wine.origin, wine.category || "", wine.price_bottle || wine.price_glass || "", "", "", "", "", "", ""]] }),
      });
    } catch(e) { console.error("Sheet log failed", e); }
  }

  async function saveToSheets(wList, analysisData, restaurant) {
    const date = new Date().toLocaleDateString("en-GB");
    const rows = [];

    let hgIdx = null, hgScore = -Infinity;
    let bstValueIdx = null, loMarkup = Infinity;
    let bstQualityIdx = null, hiQuality = 0;

    const sheetPrices = wList.map(w => w.price_bottle || w.price_glass).filter(p => p > 0).sort((a, b) => a - b);
    const sheetCutoff = sheetPrices[Math.floor(sheetPrices.length * 0.75)] || Infinity;

    wList.forEach((w2, j) => {
      const a2 = analysisData.find(x => x.index === j + 1) || {};
      const p2bottleEquiv = w2.price_bottle || (w2.price_glass ? (w2.glass_size === 125 ? Math.round(w2.price_glass * 6) : w2.glass_size === 250 ? Math.round(w2.price_glass * 3) : Math.round(w2.price_glass * 4.3)) : null);
      const p2 = p2bottleEquiv;
      const m2 = a2.markup_pct || (a2.retail_price && p2 ? Math.round(((p2 - a2.retail_price) / a2.retail_price) * 100) : null);
      if (p2 && p2 > 0 && p2 <= sheetCutoff && a2.quality_stars && a2.quality_stars > 0 && m2 && m2 > 0 && isFinite(m2)) {
        const score = (Math.pow(a2.quality_stars, 2) * 10) / (m2 / 100) / Math.pow(p2, 0.4);
        if (isFinite(score) && score > hgScore) { hgScore = score; hgIdx = j + 1; }
      }
      if (m2 != null && m2 > 0 && isFinite(m2) && m2 < loMarkup) { loMarkup = m2; bstValueIdx = j + 1; }
      if (a2.quality_stars != null && a2.quality_stars > hiQuality && (j + 1) !== hgIdx) { hiQuality = a2.quality_stars; bstQualityIdx = j + 1; }
    });
    wList.forEach((w, i) => {
      const a = analysisData.find(x => x.index === i + 1) || {};
      const price = w.price_bottle || w.price_glass;
      const markup = a.markup_pct || (a.retail_price && price ? Math.round(((price - a.retail_price) / a.retail_price) * 100) : null);
      rows.push([
        date,
        restaurant || "Unknown",
        w.name || "",
        w.origin || "",
        w.category || "",
        price || "",
        a.retail_price || "",
        markup != null ? markup + "%" : "",
        a.quality_stars || "",
        (a.quality_note || "").replace(/,/g, ";").trim().slice(0, 150),
        (i + 1) === hgIdx ? "Yes" : "",
        (i + 1) === bstValueIdx ? "Yes" : "",
        (i + 1) === bstQualityIdx ? "Yes" : ""
      ]);
    });
    try {
      const sheetsRes = await fetch("/api/sheets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rows }),
      });
      const sheetsData = await sheetsRes.json();
      if (!sheetsData.success) {
        console.error("Sheets error:", JSON.stringify(sheetsData));
      }
    } catch (e) {
      console.error("Sheets fetch failed:", e.message);
    }
  }

  const mergedWines = wines ? wines.map((w, i) => {
    const a = (analysis || []).find(x => x.index === i + 1) || {};
    return { ...w, ...a, index: i + 1 };
  }) : [];

  const filtered = mergedWines
    .filter(w => filter === "All" || w.category === filter.toLowerCase())
    .sort((a, b) => {
      if (sortBy === "value") return (a.markup_pct || 999) - (b.markup_pct || 999);
      if (sortBy === "quality") return (b.quality_stars || 0) - (a.quality_stars || 0);
      return (a.price_bottle || 0) - (b.price_bottle || 0);
    });

  let bestIdx = null;
  if (analysis) {
    let lo = Infinity;
    analysis.forEach(a => { if (a.markup_pct != null && a.markup_pct < lo) { lo = a.markup_pct; bestIdx = a.index; } });
  }

  let hiddenGemIdx = null;
  let hiddenGemScore = -Infinity;
  let hiddenGemNote = "";
  if (wines && analysis) {
    const prices = wines.map(w => w.price_bottle || w.price_glass).filter(p => p > 0).sort((a, b) => a - b);
    const cutoff = prices[Math.floor(prices.length * 0.75)] || Infinity;
    wines.forEach((w, i) => {
      const a = analysis.find(x => x.index === i + 1) || {};
      const price = w.price_bottle || w.price_glass;
      const markup = a.markup_pct || (a.retail_price && price ? Math.round(((price - a.retail_price) / a.retail_price) * 100) : null);
      if (!price) return;
      if (price > cutoff) return;
      if (!a.quality_stars || a.quality_stars < 1) return;
      if (!markup || markup <= 0) return;
      const score = (Math.pow(a.quality_stars, 2) * 10) / (markup / 100) / Math.pow(price, 0.4);
      if (score > hiddenGemScore) {
        hiddenGemScore = score;
        hiddenGemIdx = i + 1;
        hiddenGemNote = a.quality_note || "";
      }
    });
  }

  let bestQualityIdx = null;
  if (analysis) {
    let hi = 0;
    analysis.forEach(a => { if (a.quality_stars != null && a.quality_stars > hi && a.index !== hiddenGemIdx) { hi = a.quality_stars; bestQualityIdx = a.index; } });
  }

  async function shareAnalysis() {
    if (!wines || !analysis) return;
    try {
      const scale = 2;
      const width = 1200;
      const rowHeight = 44;
      const headerHeight = 100;
      const footerHeight = 50;
      const height = headerHeight + (wines.length + 1) * rowHeight + footerHeight;
      const canvas = document.createElement("canvas");
      canvas.width = width * scale;
      canvas.height = height * scale;
      const ctx = canvas.getContext("2d");
      ctx.scale(scale, scale);

      ctx.fillStyle = "#0f0d09";
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = "#c9a84c";
      ctx.fillRect(0, 0, width, 3);

      ctx.font = "italic 28px Georgia, serif";
      ctx.fillStyle = "#c9a84c";
      ctx.fillText("Ask Trevor", 24, 40);
      ctx.font = "11px monospace";
      ctx.fillStyle = "#9a8a6a";
      ctx.fillText("QUALITY & VALUE ANALYSIS", 24, 60);
      ctx.fillText(new Date().toLocaleDateString("en-GB"), width - 110, 60);

      const cols = ["Wine", "Menu", "Value", "Quality", "Vintage", "Drink"];
      const colX = [24, 480, 580, 680, 820, 1000];
      ctx.font = "bold 10px monospace";
      ctx.fillStyle = "#9a8a6a";
      cols.forEach((c, i) => ctx.fillText(c.toUpperCase(), colX[i], headerHeight - 8));

      ctx.fillStyle = "#2a2318";
      ctx.fillRect(0, headerHeight, width, 1);

      wines.forEach((w, i) => {
        const a = (analysis || []).find(x => x.index === i + 1) || {};
        const y = headerHeight + (i + 1) * rowHeight - 8;
        const isSweet = (i + 1) === hiddenGemIdx;
        const isBest = (i + 1) === bestIdx;
        const isBQ = (i + 1) === bestQualityIdx;

        if (isSweet) {
          ctx.fillStyle = "rgba(107,174,117,0.1)";
          ctx.fillRect(0, y - 26, width, rowHeight);
        } else if (isBQ) {
          ctx.fillStyle = "rgba(100,149,237,0.1)";
          ctx.fillRect(0, y - 26, width, rowHeight);
        } else if (isBest) {
          ctx.fillStyle = "rgba(201,168,76,0.1)";
          ctx.fillRect(0, y - 26, width, rowHeight);
        }

        ctx.font = "13px Georgia, serif";
        ctx.fillStyle = isSweet ? "#6BAE75" : isBQ ? "#6495ED" : isBest ? "#c9a84c" : "#f0e6c8";
        ctx.fillText((w.name || "").substring(0, 50), colX[0], y);

        const menuPrice = w.price_bottle ? "£" + w.price_bottle : w.price_glass ? "£" + w.price_glass : "-";
        ctx.font = "12px monospace";
        ctx.fillStyle = "#c8b48a";
        ctx.fillText(menuPrice, colX[1], y);

        const pct = a.markup_pct;
        const wPrice = w.price_bottle || w.price_glass;
        const shareBands = valueBands(w.category, wPrice);
        const vLabel = pct == null ? "-" : pct > shareBands.high ? "High" : pct > shareBands.good ? "Typical" : "Good";
        ctx.font = "bold 11px monospace";
        ctx.fillStyle = pct == null ? "#9a8a6a" : pct > shareBands.high ? "#E05C5C" : pct > shareBands.good ? "#C9A84C" : "#6BAE75";
        ctx.fillText(vLabel, colX[2], y);

        ctx.font = "12px Arial";
        ctx.fillStyle = "#c9a84c";
        ctx.fillText("★".repeat(a.quality_stars || 0) + "☆".repeat(5 - (a.quality_stars || 0)), colX[3], y);

        ctx.font = "11px monospace";
        ctx.fillStyle = "#c8b48a";
        if (a.vintage_note) {
          const vn = a.vintage_note.toLowerCase();
          const vnt = vn.includes("legendary") ? "Legendary" : vn.includes("outstanding") ? "Outstanding" : vn.includes("exceptional") ? "Exceptional" : vn.includes("superb") || vn.includes("excellent") ? "Superb" : vn.includes("good") ? "Good" : vn.includes("poor") ? "Poor" : "n/a";
          ctx.fillText(vnt, colX[4], y);
        } else { ctx.fillText("-", colX[4], y); }

        if (a.drinking_window) {
          const dw = a.drinking_window.toLowerCase();
          const cy = new Date().getFullYear();
          const yrs = dw.match(/20[2-9][0-9]/g);
          let dl = dw.includes("now") ? "Drink now" : dw.includes("past") ? "Past best" : dw.includes("young") || dw.includes("needs") ? "A bit young" : a.drinking_window;
          if (yrs) { const mn = Math.min(...yrs.map(Number)), mx = Math.max(...yrs.map(Number)); dl = mx < cy ? "Past best" : mn <= cy ? "Drink now" : "A bit young"; }
          ctx.fillText(dl.substring(0, 9), colX[5], y);
        } else { ctx.fillText("-", colX[5], y); }

        ctx.fillStyle = "#1a1610";
        ctx.fillRect(0, y + 8, width, 1);
      });

      ctx.font = "10px monospace";
      ctx.fillStyle = "#5a4f3a";
      ctx.fillText("asktrevor.app", 24, height - 16);
      ctx.fillText(new Date().toLocaleDateString("en-GB"), width - 120, height - 16);
      ctx.fillStyle = "#c9a84c";
      ctx.fillRect(0, height - 3, width, 3);

      canvas.toBlob(async (blob) => {
        const file = new File([blob], "asktrevor.png", { type: "image/png" });
        if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({ title: "Ask Trevor", text: "Wine list analysis", files: [file] });
        } else {
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url; a.download = "asktrevor.png"; a.click();
          URL.revokeObjectURL(url);
        }
      }, "image/png");
    } catch(e) { console.error("Share failed:", e.message); }
  }

  const S = {
    bg: "#0f0d09", surface: "#151208", surface2: "#1a1610",
    border: "#2a2318", gold: "#C9A84C", text: "#f0e6c8", dim: "#c8b48a",
  };

  const restaurantModal = showRestaurantModal ? (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.75)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
      <div style={{ width: "100%", maxWidth: 380, background: S.bg, border: "1px solid " + S.gold, padding: "24px 22px" }}>
        <div style={{ fontFamily: "Georgia, serif", fontSize: "1.1rem", color: S.text, marginBottom: 6 }}>Which restaurant are you in?</div>
        <div style={{ fontFamily: "monospace", fontSize: 11, color: S.dim, marginBottom: 14, letterSpacing: "0.05em" }}>Your scan carries on in the background.</div>
        <input
          type="text"
          autoFocus
          value={restaurantName}
          onChange={e => setRestaurantName(e.target.value)}
          onKeyDown={e => { if (e.key === "Enter") submitRestaurant(false); }}
          maxLength={60}
          placeholder="Restaurant name"
          style={{ width: "100%", boxSizing: "border-box", padding: "10px 12px", background: "transparent", border: "1px solid " + S.border, color: S.text, fontFamily: "monospace", fontSize: 14, outline: "none", marginBottom: 14 }}
        />
        <div style={{ display: "flex", gap: 10 }}>
          <button onClick={() => submitRestaurant(false)} style={{ flex: 1, background: S.gold, color: S.bg, border: "1px solid " + S.gold, padding: "10px 0", cursor: "pointer", fontFamily: "monospace", fontSize: 11, fontWeight: 700, letterSpacing: "0.15em", textTransform: "uppercase" }}>Save</button>
          <button onClick={() => submitRestaurant(true)} style={{ flex: 1, background: "transparent", color: S.dim, border: "1px solid " + S.border, padding: "10px 0", cursor: "pointer", fontFamily: "monospace", fontSize: 11, letterSpacing: "0.15em", textTransform: "uppercase" }}>Skip</button>
        </div>
      </div>
    </div>
  ) : null;

  if (phase === "upload") return (
    <>
      {restaurantModal}
      <Head>
        <title>Ask Trevor</title>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-title" content="Ask Trevor" />
        <meta name="theme-color" content="#0f0d09" />
        <link rel="manifest" href="/manifest.json" />
        <link rel="apple-touch-icon" href="/icon-512.png" />
      </Head>
      <div style={{ background: S.bg, minHeight: "100vh", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: "40px 20px", fontFamily: "Georgia, serif" }}>
        {updateAvailable && (
          <div style={{ position: "fixed", top: 0, left: 0, right: 0, background: S.gold, padding: "10px 20px", display: "flex", justifyContent: "space-between", alignItems: "center", zIndex: 200 }}>
            <span style={{ fontFamily: "monospace", fontSize: 11, color: S.bg, fontWeight: 700, letterSpacing: "0.1em" }}>A NEW VERSION OF TREVOR IS AVAILABLE</span>
            <button onClick={doUpdate} style={{ background: S.bg, color: S.gold, border: "none", padding: "5px 14px", cursor: "pointer", fontFamily: "monospace", fontSize: 11, fontWeight: 700, letterSpacing: "0.1em" }}>UPDATE NOW</button>
          </div>
        )}
        <div style={{ borderTop: "2px solid " + S.gold, paddingTop: 24, textAlign: "center", marginBottom: 48, width: "100%", maxWidth: 560 }}>
          <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 16 }}>
            <span style={{ fontSize: "0.55rem", letterSpacing: "0.22em", textTransform: "uppercase", color: "#8a6e2e", fontFamily: "monospace" }}>Est. 2025</span>
            <span style={{ fontSize: "0.55rem", letterSpacing: "0.22em", textTransform: "uppercase", color: "#8a6e2e", fontFamily: "monospace" }}>London</span>
          </div>
          <div style={{ borderBottom: "1px solid #2a2010", marginBottom: 16 }} />
          <h1 style={{ fontFamily: "Georgia, serif", fontSize: "clamp(2.6rem, 7vw, 4rem)", fontWeight: 400, fontStyle: "italic", color: S.text, letterSpacing: "0.02em", lineHeight: 1 }}>
            Ask Trevor
          </h1>
          <div style={{ borderTop: "1px solid #2a2010", marginTop: 16, paddingTop: 12 }}>
            <p style={{ fontSize: "0.58rem", letterSpacing: "0.22em", textTransform: "uppercase", color: "#7a6440", fontFamily: "monospace" }}>
              Sommelier Intelligence
            </p>
          </div>
          <p style={{ fontSize: "0.85rem", color: "#d4b87a", marginTop: 20, lineHeight: 1.8 }}>
            Photograph any wine list.<br/>Trevor analyses quality and value,<br/>then answers your questions.
          </p>
        </div>

        <div
          onClick={() => !analysing && fileRef.current.click()}
          onDragOver={e => { e.preventDefault(); setDragOver(true); }}
          onDragLeave={() => setDragOver(false)}
          onDrop={e => { e.preventDefault(); setDragOver(false); loadFile(e.dataTransfer.files[0]); }}
          style={{
            maxWidth: 560, width: "100%", border: "1px dashed " + (dragOver ? S.gold : S.border),
            background: dragOver ? "#1a1610" : S.surface,
            padding: preview ? "16px" : "48px 32px",
            textAlign: "center", cursor: analysing ? "wait" : "pointer", transition: "all 0.2s",
          }}
        >
          <input ref={fileRef} type="file" accept="image/*" style={{ display: "none" }} onChange={e => loadFile(e.target.files[0])} />
          {preview ? (
            <div>
              <img src={preview} alt="wine list" style={{ maxWidth: "100%", maxHeight: 220, objectFit: "contain", display: "block", margin: "0 auto 12px" }} />
              {!analysing && <span style={{ fontSize: "0.6rem", letterSpacing: "0.15em", textTransform: "uppercase", color: S.dim, fontFamily: "monospace" }}>Tap to change photo</span>}
            </div>
          ) : (
            <div>
              <div style={{ fontSize: "2.4rem", marginBottom: 14, opacity: 0.4 }}>🍷</div>
              <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: "1.3rem", color: "#d4b87a", marginBottom: 6 }}>Drop a wine list photo here</div>
              <div style={{ fontSize: "0.62rem", letterSpacing: "0.16em", textTransform: "uppercase", color: S.dim, fontFamily: "monospace" }}>or tap to browse</div>
            </div>
          )}
        </div>

        {img64 && !analysing && (
          <button onClick={analyse} style={{
            marginTop: 16, width: "100%", maxWidth: 560, background: "none",
            border: "1px solid #8a6e2e", color: S.gold, fontFamily: "monospace",
            fontSize: "0.68rem", letterSpacing: "0.22em", textTransform: "uppercase",
            padding: 16, cursor: "pointer",
          }}>Ask Trevor</button>
        )}

        {analyseStatus && (
          <div style={{ marginTop: 20, textAlign: "center", fontSize: "0.75rem", color: S.dim, fontFamily: "monospace" }}>
            {(analyseStatus.startsWith("Error") || analyseStatus.startsWith("RATE_LIMITED")) ? (
              <div style={{ textAlign: "center" }}>
                <div style={{ fontSize: "2rem", marginBottom: 8 }}>{analyseStatus.startsWith("RATE_LIMITED") ? "🍷" : "📷"}</div>
                <div style={{ color: analyseStatus.startsWith("RATE_LIMITED") ? S.gold : "#E05C5C", marginBottom: 6 }}>
                  {analyseStatus.startsWith("RATE_LIMITED")
                    ? analyseStatus.replace("RATE_LIMITED:", "")
                    : analyseStatus.replace("Error: ", "")}
                </div>
                {(analyseStatus.includes("could not read") || analyseStatus.includes("No wines")) && (
                  <div style={{ fontSize: "0.7rem", color: S.dim, marginTop: 8 }}>
                    Tips: good lighting, hold steady, avoid glare
                  </div>
                )}
              </div>
            ) : (
              <span>Analysing... {analyseStatus}</span>
            )}
          </div>
        )}
      </div>
    </>
  );

  return (
    <>
      {restaurantModal}
      <Head>
        <title>Ask Trevor</title>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="theme-color" content="#0f0d09" />
        <link rel="manifest" href="/manifest.json" />
        <link rel="apple-touch-icon" href="/icon-512.png" />
      </Head>
      <div style={{ background: S.bg, minHeight: "100vh", color: S.text, fontFamily: "Georgia, serif" }}>
        <style jsx global>{`@media (orientation: portrait) and (max-width: 767px) { .col-landscape { display: none !important; } .wine-name { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 140px; display: block; } .wine-cell { min-width: 0 !important; max-width: 140px; } th { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 60px; } table td, table th { padding: 8px 6px !important; } }`}</style>
        {updateAvailable && (
          <div style={{ background: S.gold, padding: "10px 20px", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span style={{ fontFamily: "monospace", fontSize: 11, color: S.bg, fontWeight: 700, letterSpacing: "0.1em" }}>A NEW VERSION OF TREVOR IS AVAILABLE</span>
            <button onClick={doUpdate} style={{ background: S.bg, color: S.gold, border: "none", padding: "5px 14px", cursor: "pointer", fontFamily: "monospace", fontSize: 11, fontWeight: 700, letterSpacing: "0.1em" }}>UPDATE NOW</button>
          </div>
        )}

        <div style={{ borderBottom: "1px solid " + S.border, padding: "16px 24px", display: "flex", alignItems: "center", justifyContent: "space-between", background: S.surface }}>
          <div>
            <div style={{ fontFamily: "Georgia, serif", fontSize: 22, fontWeight: 700, fontStyle: "italic", color: S.gold }}>Ask Trevor</div>
            <div style={{ fontSize: 11, letterSpacing: "0.18em", color: S.dim, marginTop: 2, fontFamily: "monospace", textTransform: "uppercase" }}>
              {wines ? wines.length + " bottles analysed" : "Wine Intelligence"}
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            {["list", "chat"].map(tab => (
              <button key={tab} onClick={() => setActiveTab(tab)} style={{
                background: activeTab === tab ? S.gold : "transparent",
                color: activeTab === tab ? S.bg : S.dim,
                border: "1px solid " + (activeTab === tab ? S.gold : S.border),
                padding: "7px 16px", cursor: "pointer", fontFamily: "monospace",
                fontSize: 11, fontWeight: 700, letterSpacing: "0.15em", textTransform: "uppercase", transition: "all 0.2s"
              }}>{tab === "list" ? "Wine List" : "Ask Trevor"}</button>
            ))}
            <button onClick={() => { setPhase("upload"); setWines(null); setAnalysis(null); setMessages([]); setPreview(null); setImg64(null); wineContextRef.current = ""; analysisDataRef.current = null; wListRef.current = []; if (choiceTimerRef.current) clearTimeout(choiceTimerRef.current); if (restaurantTimerRef.current) clearTimeout(restaurantTimerRef.current); setShowChoicePrompt(false); setChosenWine(null); setFoodInput(""); setPairingResult(null); setSearchingPrices(false); setPriceNotice(null); setListNotice(null); setTrevorVerdict(null); setVerdictExpanded(true); setRestaurantName(""); setShowRestaurantModal(false); if (restaurantResolveRef.current) { restaurantResolveRef.current("Unknown"); restaurantResolveRef.current = null; } }} style={{
              background: "transparent", color: S.dim, border: "1px solid " + S.border,
              padding: "7px 12px", cursor: "pointer", fontFamily: "monospace", fontSize: 11, letterSpacing: "0.1em"
            }}>New List</button>
          </div>
        </div>

        {activeTab === "list" && (
          <div style={{ padding: "20px 24px" }}>
            {searchingPrices && (
              <div style={{ marginBottom: 12, padding: "8px 14px", background: "#1a1408", border: "0.5px solid #2a2010", fontSize: 11, fontFamily: "monospace", color: "#5a4f3a", letterSpacing: "0.1em", display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ display: "inline-block", width: 8, height: 8, borderRadius: "50%", background: "#c9a84c", opacity: 0.6, animation: "trevorPulse 1.2s ease infinite" }} />
                SEARCHING RETAIL PRICES...
              </div>
            )}
            {listNotice && (
              <div style={{ marginBottom: 12, padding: "8px 14px", background: "#1a1408", border: "0.5px solid #2a2010", fontSize: 11, fontFamily: "monospace", color: "#E05C5C", letterSpacing: "0.05em" }}>
                {listNotice}
              </div>
            )}
            {priceNotice && !searchingPrices && (
              <div style={{ marginBottom: 12, padding: "8px 14px", background: "#1a1408", border: "0.5px solid #2a2010", fontSize: 11, fontFamily: "monospace", color: "#c8b48a", letterSpacing: "0.05em" }}>
                {priceNotice}
              </div>
            )}
            {hiddenGemIdx && wines && (
              <div style={{ marginBottom: 24, border: "1px solid " + S.gold, background: "rgba(201,168,76,0.06)", padding: "16px 20px", display: "flex", alignItems: "center", gap: 16 }}>
                <div style={{ fontSize: "1.6rem" }}>🎯</div>
                <div style={{ flex: 1 }}>
                  <div style={{ fontSize: 10, letterSpacing: "0.22em", textTransform: "uppercase", color: S.gold, fontFamily: "monospace", marginBottom: 4 }}>Trevor's Hidden Gem</div>
                  <div style={{ fontFamily: "Georgia, serif", fontSize: "1.05rem", color: S.text, fontWeight: 600 }}>
                    {wines[hiddenGemIdx - 1]?.name}
                  </div>
                  <div style={{ fontSize: "0.72rem", color: S.dim, marginTop: 2 }}>
                    {wines[hiddenGemIdx - 1]?.origin} · £{wines[hiddenGemIdx - 1]?.price_bottle || wines[hiddenGemIdx - 1]?.price_glass} · {hiddenGemNote}
                  </div>
                </div>
              </div>
            )}

            {trevorVerdict && (
              <div onClick={() => setVerdictExpanded(v => !v)} style={{ marginBottom: 16, border: "1px solid #2a2318", background: "#0d0b07", padding: "14px 20px", display: "flex", alignItems: verdictExpanded ? "flex-start" : "center", gap: 14, cursor: "pointer" }}>
                <div style={{ fontSize: "1.2rem", flexShrink: 0 }}>🍷</div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 9, letterSpacing: "0.22em", textTransform: "uppercase", color: S.gold, fontFamily: "monospace", marginBottom: verdictExpanded ? 6 : 0 }}>Trevor's Verdict</div>
                  {verdictExpanded ? (
                    <div style={{ fontFamily: "Georgia, serif", fontSize: "0.85rem", color: S.text, lineHeight: 1.7, fontStyle: "italic" }}>
                      {trevorVerdict.split("**").map((part, j) =>
                        j % 2 === 1 ? <strong key={j} style={{ color: S.gold, fontStyle: "normal" }}>{part}</strong> : part
                      )}
                    </div>
                  ) : (
                    <div style={{ fontFamily: "Georgia, serif", fontSize: "0.82rem", color: S.dim, fontStyle: "italic", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                      {trevorVerdict.substring(0, 60)}...
                    </div>
                  )}
                </div>
                <div style={{ fontSize: 10, color: S.dim, flexShrink: 0 }}>{verdictExpanded ? "▲" : "▼"}</div>
              </div>
            )}

            <div style={{ marginBottom: 24, display: "flex", gap: 12, alignItems: "stretch" }}>
            <div style={{ flex: 1, border: "1px solid " + S.border, background: S.surface, padding: "16px 20px" }}>
              <div style={{ fontSize: 10, letterSpacing: "0.22em", textTransform: "uppercase", color: S.dim, fontFamily: "monospace", marginBottom: 12 }}>Trevor's Food Pairing</div>
              <div style={{ display: "flex", gap: 10 }}>
                <input
                  value={foodInput}
                  onChange={e => setFoodInput(e.target.value)}
                  onKeyDown={e => e.key === "Enter" && askFoodPairing()}
                  placeholder="What are you eating?"
                  style={{ flex: 1, background: S.surface2, border: "1px solid " + S.border, color: S.text, padding: "9px 12px", fontFamily: "Georgia, serif", fontSize: 13, outline: "none" }}
                />
                <button onClick={askFoodPairing} disabled={pairingLoading || !foodInput.trim()} style={{
                  background: pairingLoading || !foodInput.trim() ? S.surface2 : S.gold,
                  color: pairingLoading || !foodInput.trim() ? S.dim : S.bg,
                  border: "none", padding: "9px 16px", cursor: pairingLoading || !foodInput.trim() ? "not-allowed" : "pointer",
                  fontFamily: "monospace", fontSize: 11, fontWeight: 700, letterSpacing: "0.15em", textTransform: "uppercase", transition: "all 0.2s"
                }}>{pairingLoading ? "..." : "Ask"}</button>
              </div>
              {pairingResult && (
                <div style={{ marginTop: 12, borderTop: "1px solid " + S.border, paddingTop: 12, maxHeight: 80, overflowY: "auto" }}>
                  <div style={{ fontSize: "0.82rem", color: S.text, fontFamily: "Georgia, serif", lineHeight: 1.7, fontStyle: "italic" }}>
                    {pairingResult.split("**").map((part, j) =>
                      j % 2 === 1 ? <strong key={j} style={{ color: S.gold, fontStyle: "normal" }}>{part}</strong> : part
                    )}
                  </div>
                </div>
              )}
            </div>
            {wines && analysis && (
              <button onClick={shareAnalysis} style={{
                background: "#25D366", border: "none", borderRadius: 4,
                padding: "0 20px", cursor: "pointer", display: "flex",
                flexDirection: "column", alignItems: "center", justifyContent: "center",
                gap: 6, color: "white", fontFamily: "monospace",
                fontSize: 11, fontWeight: 700, letterSpacing: "0.1em",
                minWidth: 90
              }}>
                <span style={{ fontSize: 20 }}>💬</span>
                <span>SHARE</span>
              </button>
            )}
            </div>

            <div style={{ display: "flex", gap: 8, marginBottom: 20, flexWrap: "wrap", alignItems: "center" }}>
              <span style={{ fontSize: 10, letterSpacing: "0.2em", color: S.dim, fontFamily: "monospace" }}>FILTER</span>
              {["All", "Red", "White", "Rose", "Sparkling"].map(f => (
                <button key={f} onClick={() => setFilter(f)} style={{
                  background: filter === f ? "rgba(201,168,76,0.15)" : "transparent",
                  color: filter === f ? S.gold : S.dim,
                  border: "1px solid " + (filter === f ? S.gold : S.border),
                  padding: "4px 12px", cursor: "pointer", fontFamily: "monospace",
                  fontSize: 10, letterSpacing: "0.1em", textTransform: "uppercase", transition: "all 0.15s"
                }}>{f}</button>
              ))}
              <div style={{ marginLeft: "auto", display: "flex", gap: 8, alignItems: "center" }}>
                <span style={{ fontSize: 10, letterSpacing: "0.2em", color: S.dim, fontFamily: "monospace" }}>SORT</span>
                {[["value", "Value"], ["quality", "Quality"], ["price_bottle", "Price"]].map(([val, label]) => (
                  <button key={val} onClick={() => setSortBy(val)} style={{
                    background: sortBy === val ? "rgba(201,168,76,0.1)" : "transparent",
                    color: sortBy === val ? S.gold : S.dim,
                    border: "1px solid " + (sortBy === val ? S.gold : S.border),
                    padding: "4px 10px", cursor: "pointer", fontFamily: "monospace",
                    fontSize: 10, letterSpacing: "0.08em", textTransform: "uppercase", transition: "all 0.15s"
                  }}>{label}</button>
                ))}
              </div>
            </div>

            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "0.78rem" }}>
                <thead>
                  <tr style={{ background: S.surface }}>
                    {[["Wine", false], ["Menu", false], ["£££", false], ["★★★", false], ["Vintage", true], ["Drink", true], ["Note", true], ["", true]].map(([h, landscape]) => (
                      <th key={h} className={landscape ? "col-landscape" : ""} style={{ padding: "10px 12px", textAlign: "left", fontSize: h === "★★★" ? "0.75rem" : "0.56rem", letterSpacing: "0.18em", textTransform: "uppercase", color: S.dim, borderBottom: "1px solid " + S.border, fontWeight: 600, whiteSpace: "nowrap", fontFamily: "monospace" }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((w, i) => {
                    const isBest = w.index === bestIdx;
                    const isSweet = w.index === hiddenGemIdx;
                    const isBestQuality = w.index === bestQualityIdx;
                    const wCurrency = w.currency || "GBP";
                    const wSymbol = wCurrency === "DKK" ? "kr" : wCurrency === "EUR" ? "€" : wCurrency === "USD" ? "$" : wCurrency === "NOK" ? "kr" : wCurrency === "SEK" ? "kr" : wCurrency === "SGD" ? "S$" : wCurrency === "AUD" ? "A$" : wCurrency === "CHF" ? "Fr" : wCurrency === "JPY" ? "¥" : wCurrency === "AED" ? "AED" : "£";
                    const menuPrice = w.price_bottle ? wSymbol + w.price_bottle : w.price_glass ? wSymbol + w.price_glass + "/gl" : "-";
                    return (
                      <tr key={i} onClick={() => setSelectedWine(selectedWine?.name === w.name ? null : w)}
                        style={{ background: isSweet ? "rgba(107,174,117,0.04)" : isBestQuality ? "rgba(100,149,237,0.05)" : isBest ? "rgba(201,168,76,0.05)" : "transparent", borderBottom: "1px solid " + S.surface2, cursor: "pointer" }}>
                        <td className="wine-cell" style={{ padding: "12px 12px", minWidth: 180 }}>
                          <div className="wine-name" style={{ fontFamily: "Georgia, serif", fontSize: "0.95rem", color: isSweet ? "#6BAE75" : isBest ? S.gold : S.text, fontWeight: 600 }}>
                            {w.name}
                            {isBest && <span style={{ fontSize: "0.5rem", letterSpacing: "0.1em", textTransform: "uppercase", background: "rgba(201,168,76,0.15)", color: S.gold, border: "1px solid rgba(201,168,76,0.3)", padding: "2px 5px", marginLeft: 8, verticalAlign: "middle", fontFamily: "monospace" }}>Best Value</span>}
                            {isSweet && <span style={{ fontSize: "0.5rem", letterSpacing: "0.1em", textTransform: "uppercase", background: "rgba(107,174,117,0.15)", color: "#6BAE75", border: "1px solid rgba(107,174,117,0.3)", padding: "2px 5px", marginLeft: 8, verticalAlign: "middle", fontFamily: "monospace" }}>Hidden Gem</span>}
                            {isBestQuality && <span style={{ fontSize: "0.5rem", letterSpacing: "0.1em", textTransform: "uppercase", background: "rgba(100,149,237,0.15)", color: "#6495ED", border: "1px solid rgba(100,149,237,0.3)", padding: "2px 5px", marginLeft: 8, verticalAlign: "middle", fontFamily: "monospace" }}>Best Quality</span>}
                          </div>
                          <div style={{ fontSize: "0.67rem", color: S.dim }}>{w.origin}</div>
                          {selectedWine?.name === w.name && w.quality_note && (
                            <div style={{ marginTop: 8, fontSize: "0.75rem", color: "#c8aa6e", fontStyle: "italic", background: "rgba(201,168,76,0.06)", padding: "8px 12px", borderLeft: "2px solid " + S.gold }}>
                              {w.quality_note}
                            </div>
                          )}
                        </td>
                        <td style={{ padding: "12px 12px", color: S.text, whiteSpace: "nowrap", fontFamily: "monospace" }}>{menuPrice}</td>
                        <td style={{ padding: "12px 12px", whiteSpace: "nowrap" }}><MarkupBadge pct={w.markup_pct} searching={searchingPrices} price={w.price_bottle || w.price_glass} category={w.category} /></td>
                        <td style={{ padding: "12px 12px", whiteSpace: "nowrap" }}>{w.quality_stars ? <Stars count={w.quality_stars} /> : "-"}</td>
                        <td className="col-landscape" style={{ padding: "12px 12px", fontSize: "0.68rem", color: S.dim, whiteSpace: "nowrap" }}>{w.vintage_note ? (() => {
                            const vn = w.vintage_note.toLowerCase();
                            if (vn.includes("recent") || vn.includes("n/a") || vn.includes("too young") || vn.includes("assess")) return "n/a";
                            if (vn.includes("legendary") || vn.includes("historic") || vn.includes("greatest")) return "Legendary";
                            if (vn.includes("outstanding")) return "Outstanding";
                            if (vn.includes("exceptional")) return "Exceptional";
                            if (vn.includes("superb") || vn.includes("excellent")) return "Superb";
                            if (vn.includes("good") || vn.includes("solid") || vn.includes("reliable")) return "Good";
                            if (vn.includes("average") || vn.includes("ordinary") || vn.includes("mixed")) return "Average";
                            if (vn.includes("poor") || vn.includes("difficult") || vn.includes("challenging") || vn.includes("weak")) return "Poor";
                            return w.vintage_note;
                          })() : (searchingPrices ? "..." : "-")}</td>
                        <td className="col-landscape" style={{ padding: "12px 12px", fontSize: "0.68rem", color: (() => {
                            if (!w.drinking_window) return S.dim;
                            const dw = w.drinking_window.toLowerCase();
                            const currentYear = new Date().getFullYear();
                            const years = dw.match(/20[2-9][0-9]/g);
                            if (years) {
                              const minYear = Math.min(...years.map(Number));
                              const maxYear = Math.max(...years.map(Number));
                              if (maxYear < currentYear) return "#E05C5C";
                              if (minYear <= currentYear) return "#6BAE75";
                              return "#C9A84C";
                            }
                            if (dw.includes("past")) return "#E05C5C";
                            if (dw.includes("now")) return "#6BAE75";
                            if (dw.includes("young") || dw.includes("needs")) return "#C9A84C";
                            return S.dim;
                          })(), whiteSpace: "nowrap" }}>
                          {w.drinking_window ? (() => {
                            const dw = w.drinking_window.toLowerCase();
                            const currentYear = new Date().getFullYear();
                            if (dw.includes("past")) return "Past best";
                            const years = dw.match(/20[2-9][0-9]/g);
                            if (years) {
                              const minYear = Math.min(...years.map(Number));
                              const maxYear = Math.max(...years.map(Number));
                              if (maxYear < currentYear) return "Past best";
                              if (minYear <= currentYear && maxYear >= currentYear) return "Drink now";
                              if (minYear > currentYear) return "A bit young";
                            }
                            if (dw.includes("young") || dw.includes("needs")) return "A bit young";
                            if (dw.includes("now")) return "Drink now";
                            return w.drinking_window;
                          })() : (searchingPrices ? "..." : "-")}
                        </td>
                        <td className="col-landscape" style={{ padding: "12px 12px", fontSize: "0.7rem", color: S.dim, minWidth: 140 }}>{w.quality_note || ""}</td>
                        <td className="col-landscape" style={{ padding: "12px 12px" }}>
                          <button onClick={e => { e.stopPropagation(); setActiveTab("chat"); setTimeout(() => sendMessage("Tell me about " + w.name), 100); }}
                            style={{ background: "transparent", border: "1px solid " + S.border, color: S.dim, padding: "3px 10px", cursor: "pointer", fontFamily: "monospace", fontSize: 10, letterSpacing: "0.1em", textTransform: "uppercase", transition: "all 0.15s" }}>
                            Ask
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {activeTab === "chat" && (
          <div style={{ display: "flex", flexDirection: "column", height: "calc(100vh - 73px)" }}>
            <div style={{ padding: "12px 24px", borderBottom: "1px solid " + S.border, display: "flex", alignItems: "center", gap: 12, background: "#0d0b07" }}>
              <div style={{ width: 38, height: 38, borderRadius: "50%", background: "#2a2210", border: "1px solid " + S.gold, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 18 }}>🍷</div>
              <div>
                <div style={{ fontFamily: "Georgia, serif", fontSize: 15, color: S.gold, fontWeight: 600 }}>Trevor</div>
                <div style={{ fontSize: 10, color: S.dim, letterSpacing: "0.1em", fontFamily: "monospace" }}>Head Sommelier</div>
              </div>
              <div style={{ marginLeft: "auto", display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                {["Best value?", "Under £60?", "Best quality?", "Impress me"].map(q => (
                  <button key={q} onClick={() => sendMessage(q)} style={{
                    background: "transparent", border: "1px solid " + S.border, color: S.dim,
                    padding: "4px 10px", cursor: "pointer", fontFamily: "monospace", fontSize: 10, letterSpacing: "0.08em", transition: "all 0.15s"
                  }}>{q}</button>
                ))}
              </div>
            </div>

            <div style={{ flex: 1, overflowY: "auto", padding: "20px 24px", display: "flex", flexDirection: "column", gap: 16 }}>
              {messages.length === 1 && (
                <div style={{ textAlign: "center", opacity: 0.2, marginTop: 20 }}>
                  <div style={{ fontSize: "3rem" }}>🍷</div>
                  <div style={{ fontSize: "0.7rem", letterSpacing: "0.15em", textTransform: "uppercase", fontFamily: "monospace", marginTop: 8 }}>Try asking: what should I order with steak?</div>
                </div>
              )}
              {messages.map((msg, i) => (
                <div key={i} style={{ display: "flex", justifyContent: msg.role === "user" ? "flex-end" : "flex-start" }}>
                  {msg.role === "assistant" && (
                    <div style={{ width: 26, height: 26, borderRadius: "50%", background: "#2a2210", border: "1px solid " + S.gold, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 13, marginRight: 10, flexShrink: 0, marginTop: 4 }}>🍷</div>
                  )}
                  <div style={{
                    maxWidth: "75%", padding: "12px 16px",
                    background: msg.role === "user" ? "rgba(201,168,76,0.1)" : S.surface,
                    border: "1px solid " + (msg.role === "user" ? "rgba(201,168,76,0.25)" : S.border),
                    fontFamily: "Georgia, serif", fontSize: 14, lineHeight: 1.7, color: S.text
                  }}>
                    {msg.content.split("**").map((part, j) =>
                      j % 2 === 1 ? <strong key={j} style={{ color: S.gold }}>{part}</strong> : part
                    )}
                  </div>
                </div>
              ))}
              {chatLoading && (
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <div style={{ width: 26, height: 26, borderRadius: "50%", background: "#2a2210", border: "1px solid " + S.gold, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 13 }}>🍷</div>
                  <div style={{ display: "flex", gap: 5, padding: "12px 16px", background: S.surface, border: "1px solid " + S.border }}>
                    <style>{`@keyframes trevorPulse { 0%,100%{opacity:0.2;transform:scale(0.8)} 50%{opacity:1;transform:scale(1.2)} }`}</style>
                    {[0, 1, 2].map(j => <div key={j} style={{ width: 6, height: 6, borderRadius: "50%", background: S.gold, animation: "trevorPulse 1.2s ease infinite", animationDelay: j * 0.2 + "s" }} />)}
                  </div>
                </div>
              )}
              <div ref={chatEndRef} />
            </div>

            <div style={{ padding: "12px 24px", borderTop: "1px solid " + S.border, background: "#0d0b07", display: "flex", gap: 10 }}>
              <input value={input} onChange={e => setInput(e.target.value)}
                onKeyDown={e => e.key === "Enter" && sendMessage()}
                placeholder="Ask Trevor about today's list..."
                style={{ flex: 1, background: S.surface, border: "1px solid " + S.border, color: S.text, padding: "11px 14px", fontFamily: "Georgia, serif", fontSize: 14, outline: "none" }}
              />
              <button onClick={() => sendMessage()} disabled={chatLoading || !input.trim()} style={{
                background: chatLoading || !input.trim() ? S.surface2 : S.gold,
                color: chatLoading || !input.trim() ? S.dim : S.bg,
                border: "none", padding: "11px 20px", cursor: chatLoading || !input.trim() ? "not-allowed" : "pointer",
                fontFamily: "monospace", fontSize: 11, fontWeight: 700, letterSpacing: "0.15em", textTransform: "uppercase", transition: "all 0.2s"
              }}>{chatLoading ? "..." : "Send"}</button>
            </div>
          </div>
        )}
      </div>

      {showChoicePrompt && wines && (
        <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.8)", display: "flex", alignItems: "flex-end", justifyContent: "center", zIndex: 100, padding: "0 0 24px" }}>
          <div style={{ background: "#151208", border: "1px solid #c9a84c", borderRadius: 4, padding: "20px 20px", width: "100%", maxWidth: 560, margin: "0 16px" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 16 }}>
              <div style={{ width: 32, height: 32, borderRadius: "50%", background: "#2a2210", border: "1px solid #c9a84c", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 16 }}>🍷</div>
              <div>
                <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 15, color: "#c9a84c" }}>Trevor</div>
                <div style={{ fontFamily: "monospace", fontSize: 9, color: "#5a4f3a", letterSpacing: "0.1em" }}>What did you order?</div>
              </div>
              <button onClick={() => setShowChoicePrompt(false)} style={{ marginLeft: "auto", background: "transparent", border: "none", color: "#5a4f3a", fontSize: 18, cursor: "pointer" }}>×</button>
            </div>
            <div style={{ maxHeight: 260, overflowY: "auto", display: "flex", flexDirection: "column", gap: 6 }}>
              {wines.map((w, i) => (
                <button key={i} onClick={() => handleChoice(w)} style={{
                  background: "transparent", border: "0.5px solid #2a2318", color: "#d4b87a",
                  padding: "10px 12px", cursor: "pointer", textAlign: "left", borderRadius: 2,
                  fontFamily: "Georgia, serif", fontSize: 13, transition: "all 0.15s"
                }}>
                  <div style={{ color: "#e2cfa0", fontSize: 13 }}>{w.name}</div>
                  <div style={{ fontSize: 11, color: "#5a4f3a", marginTop: 2 }}>{w.origin} · £{w.price_bottle || w.price_glass}</div>
                </button>
              ))}
            </div>
            <button onClick={() => setShowChoicePrompt(false)} style={{
              marginTop: 12, width: "100%", background: "transparent", border: "0.5px solid #2a2318",
              color: "#5a4f3a", fontFamily: "monospace", fontSize: 10, letterSpacing: "0.15em",
              textTransform: "uppercase", padding: 10, cursor: "pointer"
            }}>Skip</button>
          </div>
        </div>
      )}
    </>
  );
}
