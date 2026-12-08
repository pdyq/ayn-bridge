/**
 * Ayn Bridge: a tiny personal backend that talks to YouTube's private
 * InnerTube API the same way NewPipe does, and exposes an Invidious-shaped
 * JSON surface for the Ayn KaiOS app.
 *
 * Run locally:
 *   deno run --allow-net --allow-env --allow-read bridge/server.ts
 *
 * Deploy on a VPS, in a container, or at home behind a tunnel (see
 * bridge/README.md). Point the Ayn app's Settings -> Bridge at the URL.
 * Invidious stays the fallback.
 *
 * NOT affiliated with YouTube. For personal use.
 */

import { Innertube, Log, Platform, type Types } from "youtubei.js";
import { BotGuardClient } from "bgutils-js/botguard";
import { WebPoMinter } from "bgutils-js/webpo";
import { buildURL, getHeaders, parseLooseJSON, USER_AGENT } from "bgutils-js/utils";
import { JSDOM } from "jsdom";
import type { WebPoSignalOutput } from "bgutils-js/shared-types";

const BRIDGE_VERSION = "1.2.5";
const PORT = parseInt(Deno.env.get("PORT") || "8001", 10);
// Bind loopback by default: the bridge is meant to sit behind a local proxy
// (cloudflared, nginx, or a container) that supplies the client IP. Set
// HOST=0.0.0.0 only when the port is protected by a firewall or a container
// network, because clients can otherwise forge the proxy headers.
const HOST = (Deno.env.get("HOST") || "127.0.0.1").trim();
const REQUEST_KEY = "O43z0dpjhgX20SCx4KAo";

// Optional YouTube cookies (a burner account recommended). Signing requests
// in lifts the "confirm you're not a bot" gate that cloud IPs often hit.
// Paste the full cookie header value, e.g. "SID=...; HSID=...; SSID=...;
// APISID=...; SAPISID=...; __Secure-3PSID=...; __Secure-3PAPISID=...".
const YOUTUBE_COOKIE = (Deno.env.get("YOUTUBE_COOKIE") || "").trim();

// ------------------------------------------------------------ abuse controls
// This bridge is a public service: there are no shared secrets or user
// credentials anywhere. Protection comes from per-IP rate limits, a global
// concurrency cap, and short-lived signed stream-proxy URLs.

// Token buckets per client IP. Defaults are generous because mobile carriers
// put many users behind a few NAT IPs.
const RATE_LIMIT_PER_MIN = Number(Deno.env.get("RATE_LIMIT_PER_MIN") || 240);
const STREAM_RATE_LIMIT_PER_MIN = Number(
  Deno.env.get("STREAM_RATE_LIMIT_PER_MIN") || 40
);
const RATE_BUCKETS_LIMIT = 5000;

// Caps simultaneous YouTube work to protect the machine and the shared
// YouTube IP reputation.
const MAX_CONCURRENT = Number(Deno.env.get("MAX_CONCURRENT") || 8);

// Whole-bridge ceiling. Per-IP buckets stop one client from hammering;
// this keeps a crowd or a botnet from saturating the home uplink.
const GLOBAL_RATE_LIMIT_PER_MIN = Number(
  Deno.env.get("GLOBAL_RATE_LIMIT_PER_MIN") || 600
);

// Stream bodies outlive MAX_CONCURRENT, so they get their own limit.
const MAX_CONCURRENT_STREAMS = Number(
  Deno.env.get("MAX_CONCURRENT_STREAMS") || 8
);

// Signing key for stream-proxy URLs. Stable across restarts when set;
// otherwise a random per-boot key (old URLs die with the restart, which is
// fine because the app re-fetches video data on demand).
const STREAM_SIGNING_KEY =
  Deno.env.get("STREAM_SIGNING_KEY") ||
  crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
const STREAM_URL_TTL_MS = 6 * 60 * 60 * 1000;

Log.setLevel(Log.Level.NONE);

// Innertube needs a JS evaluator to decipher stream URLs. `new Function` is
// fine in Deno (the browser-only CSP concerns do not apply server-side).
Platform.shim.eval = async (data: Types.BuildScriptResult) =>
  new Function(data.output)();

// ---------------------------------------------------------------- Innertube

const innertubeCache = new Map<string, Promise<Innertube>>();
// Even with validated regions, cap the sessions we keep alive.
const INNERTUBE_SESSION_LIMIT = 32;

function getInnertube(region: string): Promise<Innertube> {
  const key = (region || "US").toUpperCase().slice(0, 8);
  let session = innertubeCache.get(key);
  if (!session) {
    const visitorData = minterState?.visitorData || "";
    const config: Record<string, unknown> = {
      retrieve_player: true,
      generate_session_locally: true,
      enable_session_cache: false,
      location: key,
      lang: "en"
    };
    // Bind the session to the visitor data the PO tokens were minted for.
    if (visitorData) config.visitor_data = visitorData;
    if (YOUTUBE_COOKIE) config.cookie = YOUTUBE_COOKIE;
    session = Innertube.create(config as any).catch((err) => {
      innertubeCache.delete(key);
      throw err;
    });
    innertubeCache.set(key, session);
    if (innertubeCache.size > INNERTUBE_SESSION_LIMIT) {
      const oldest = innertubeCache.keys().next().value;
      if (oldest !== undefined && oldest !== key) innertubeCache.delete(oldest);
    }
  }
  return session;
}

function isBotError(err: unknown): boolean {
  const message = String((err as any)?.message || err || "").toLowerCase();
  return (
    message.includes("sign in") ||
    message.includes("bot") ||
    message.includes("challenge") ||
    message.includes("token")
  );
}

// YouTube degrades to bot-checks when a session goes stale; evicting the
// cached session forces a fresh identity on the next request.
function evictSession(region: string, err: unknown) {
  if (!isBotError(err)) return;
  const key = (region || "US").toUpperCase().slice(0, 8);
  if (innertubeCache.has(key)) {
    innertubeCache.delete(key);
    console.error("[bridge] session evicted due to bot error");
  }
}

// Only ISO-shaped regions are forwarded; anything else falls back to US so
// clients cannot mint unbounded Innertube sessions with junk values.
function getRegion(url: URL): string {
  const raw = (url.searchParams.get("region") || "").trim().toUpperCase();
  return /^[A-Z]{2}$/.test(raw) ? raw : "US";
}

// ------------------------------------------------------------ response cache

const responseCache = new Map<string, { ts: number; ttl: number; payload: unknown }>();
const RESPONSE_CACHE_LIMIT = 1000;

function cacheGet(key: string): unknown | null {
  const entry = responseCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > entry.ttl) {
    responseCache.delete(key);
    return null;
  }
  return entry.payload;
}

function cacheSet(key: string, payload: unknown, ttl: number): void {
  responseCache.set(key, { ts: Date.now(), ttl, payload });
  if (responseCache.size > RESPONSE_CACHE_LIMIT) {
    const oldest = responseCache.keys().next().value;
    if (oldest !== undefined) responseCache.delete(oldest);
  }
}

// ---------------------------------------------------------------- rate limit

type RateBucket = { tokens: number; updated: number };
const rateBuckets = new Map<string, RateBucket>();

function takeToken(key: string, perMin: number): boolean {
  const now = Date.now();
  const refillPerMs = perMin / 60000;
  let bucket = rateBuckets.get(key);
  if (!bucket) {
    bucket = { tokens: perMin, updated: now };
    rateBuckets.set(key, bucket);
  }
  bucket.tokens = Math.min(perMin, bucket.tokens + (now - bucket.updated) * refillPerMs);
  bucket.updated = now;
  if (bucket.tokens < 1) return false;
  bucket.tokens -= 1;
  return true;
}

function pruneRateBuckets() {
  if (rateBuckets.size <= RATE_BUCKETS_LIMIT) return;
  const overflow = rateBuckets.size - Math.floor(RATE_BUCKETS_LIMIT / 2);
  let removed = 0;
  for (const key of rateBuckets.keys()) {
    if (removed >= overflow) break;
    rateBuckets.delete(key);
    removed++;
  }
}

// Whole-bridge ceiling, independent of client IP.
const globalBucket = { tokens: GLOBAL_RATE_LIMIT_PER_MIN, updated: Date.now() };

function takeGlobalToken(): boolean {
  const now = Date.now();
  const refillPerMs = GLOBAL_RATE_LIMIT_PER_MIN / 60000;
  globalBucket.tokens = Math.min(
    GLOBAL_RATE_LIMIT_PER_MIN,
    globalBucket.tokens + (now - globalBucket.updated) * refillPerMs
  );
  globalBucket.updated = now;
  if (globalBucket.tokens < 1) return false;
  globalBucket.tokens -= 1;
  return true;
}

// -------------------------------------------------------------- concurrency

let activeWork = 0;

async function withWorkSlot<T>(fn: () => Promise<T>): Promise<T | Response> {
  if (activeWork >= MAX_CONCURRENT) {
    return new Response(
      JSON.stringify({ error: "The bridge is busy. Try again shortly." }),
      {
        status: 503,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Retry-After": "2"
        }
      }
    );
  }
  activeWork++;
  try {
    return await fn();
  } finally {
    activeWork--;
  }
}

// A work slot is released when the upstream headers arrive, not when the
// video finishes, so concurrent transfers need their own counter.
let activeStreams = 0;

function trackedBody(
  body: ReadableStream<Uint8Array>,
  onClose: () => void
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    onClose();
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          release();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        release();
        controller.error(err);
      }
    },
    cancel(reason) {
      release();
      return reader.cancel(reason);
    }
  });
}

function streamBusy(): Response {
  const response = json(
    { error: "The bridge is at its stream limit. Try again shortly." },
    503
  );
  response.headers.set("Retry-After", "2");
  return response;
}

// ---------------------------------------------------------------- stream sig

let signingKeyPromise: Promise<CryptoKey> | null = null;

function getSigningKey(): Promise<CryptoKey> {
  if (!signingKeyPromise) {
    signingKeyPromise = crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(STREAM_SIGNING_KEY),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"]
    );
  }
  return signingKeyPromise;
}

async function signStreamUrl(videoId: string, itag: number, expSec: number): Promise<string> {
  const key = await getSigningKey();
  const data = new TextEncoder().encode(`${videoId}|${itag}|${expSec}`);
  const signature = await crypto.subtle.sign("HMAC", key, data);
  const hex = Array.from(new Uint8Array(signature))
    .slice(0, 16)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return hex;
}

async function verifyStreamSig(
  videoId: string,
  itag: number,
  expSec: number,
  provided: string
): Promise<boolean> {
  if (!provided || !expSec) return false;
  const expected = await signStreamUrl(videoId, itag, expSec);
  if (expected.length !== provided.length) return false;
  let mismatch = 0;
  for (let i = 0; i < expected.length; i++) {
    mismatch |= expected.charCodeAt(i) ^ provided.charCodeAt(i);
  }
  return mismatch === 0;
}

// ------------------------------------------------------------------ PO token

type MinterState = {
  minter: WebPoMinter;
  createdAt: number;
  ttlSecs: number;
  // The visitor data used to obtain the BotGuard attestation. PO tokens are
  // bound to it, so Innertube sessions must use the same value.
  visitorData: string;
};

let minterState: MinterState | null = null;
let minterInitPromise: Promise<void> | null = null;

async function initMinter(): Promise<void> {
  minterState = null;
  try {
    const created = await createWebPoMinter();
    minterState = created;
    // Sessions created before the minter existed (or with an older visitor
    // data) would produce invalid PO tokens; force them to be rebuilt.
    innertubeCache.clear();
    console.error(
      "[bridge] PO token minter ready (visitor data bound, length %d)",
      created.visitorData.length
    );
  } catch (err) {
    console.error("[bridge] PO token init failed:", (err as any)?.message || err);
  }
}

function minterExpired(): boolean {
  if (!minterState) return true;
  const ageSec = (Date.now() - minterState.createdAt) / 1000;
  return ageSec > Math.max(60, (minterState.ttlSecs || 21600) * 0.8);
}

// Mints a content-bound PO token, re-running the full attestation when the
// minter is missing, expired (integrity token TTL), or the mint fails.
async function mintPoToken(videoId: string): Promise<string | undefined> {
  if (!minterState && !minterInitPromise) {
    minterInitPromise = initMinter().finally(() => {
      minterInitPromise = null;
    });
  }
  if (minterInitPromise) await minterInitPromise;
  if (!minterState || minterExpired()) {
    await initMinter();
  }
  if (!minterState) return undefined;
  try {
    return await minterState.minter.mintAsWebsafeString(videoId);
  } catch (err) {
    console.error("[bridge] PO mint failed, re-attesting:", (err as any)?.message || err);
    await initMinter();
    if (!minterState) return undefined;
    try {
      return await minterState.minter.mintAsWebsafeString(videoId);
    } catch (_err) {
      return undefined;
    }
  }
}

async function createWebPoMinter(): Promise<MinterState> {
  const dom = new JSDOM(
    '<!DOCTYPE html><html lang="en"><head><title></title></head><body></body></html>',
    {
      url: "https://www.youtube.com",
      referrer: "https://www.youtube.com/",
      userAgent: USER_AGENT
    }
  );

  const pageResponse = await fetch("https://www.youtube.com", {
    headers: {
      accept: "*/*",
      "accept-language": "en-US,en;q=0.7",
      "user-agent": USER_AGENT,
      ...(YOUTUBE_COOKIE ? { cookie: YOUTUBE_COOKIE } : {})
    }
  });
  const pageHtml = await pageResponse.text();

  const ytConfigRaw = pageHtml.match(/ytcfg\.set\(({.+?})\);/s)?.[1];
  if (!ytConfigRaw) throw new Error("Could not find ytcfg in the YouTube home page");

  const ytConfig = JSON.parse(ytConfigRaw);
  const visitorData =
    String(
      ytConfig.VISITOR_DATA ||
        ytConfig.INNERTUBE_CONTEXT?.client?.visitorData ||
        ""
    ).trim();

  dom.window.yt = { config_: ytConfig };

  Object.assign(globalThis, {
    yt: dom.window.yt,
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    origin: dom.window.origin
  });
  if (!("navigator" in globalThis)) {
    Object.defineProperty(globalThis, "navigator", {
      value: dom.window.navigator,
      configurable: true
    });
  }

  const attestation = pageHtml.match(/window\.ytAtN\(\s*({[\s\S]*?})\s*\)/)?.[1];
  if (!attestation) throw new Error("Could not find challenge in page HTML");

  const challengeJson = parseLooseJSON(attestation);
  const challenge = challengeJson.R;

  const interpreterUrl =
    challenge.bgChallenge.interpreterUrl
      .privateDoNotAccessOrElseTrustedResourceUrlWrappedValue;
  const interpreterHref = `https:${interpreterUrl}`;
  const interpreterHeaders: Record<string, string> = {};
  try {
    const interpreterHost = new URL(interpreterHref).hostname;
    // Only attach the session cookie to YouTube hosts.
    if (YOUTUBE_COOKIE && /(^|\.)youtube\.com$/.test(interpreterHost)) {
      interpreterHeaders.cookie = YOUTUBE_COOKIE;
    }
  } catch (_err) {
    // Ignore malformed interpreter URLs.
  }
  const interpreterJs = await (
    await fetch(interpreterHref, { headers: interpreterHeaders })
  ).text();
  new Function(interpreterJs)();

  const client = await BotGuardClient.create({
    program: challenge.bgChallenge.program,
    globalName: challenge.bgChallenge.globalName,
    globalObject: globalThis
  });

  const webPoSignalOutput: WebPoSignalOutput = [];
  const botguardResponse = await client.snapshot({ webPoSignalOutput });

  const integrityResponse = await fetch(buildURL("GenerateIT", true), {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify([REQUEST_KEY, botguardResponse])
  });
  if (!integrityResponse.ok) {
    throw new Error("GenerateIT failed: " + integrityResponse.status);
  }
  const [integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken] =
    (await integrityResponse.json()) as [string, number, number, string];

  const minter = await WebPoMinter.create(
    { integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken },
    webPoSignalOutput
  );
  return {
    minter,
    createdAt: Date.now(),
    ttlSecs: Number(estimatedTtlSecs) || 21600,
    visitorData
  };
}

// ---------------------------------------------------------------- shape maps

type Thumb = { url: string; width: number; height: number; quality: string };

function standardThumbs(videoId: string): Thumb[] {
  return [
    { url: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`, width: 480, height: 360, quality: "high" },
    { url: `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`, width: 320, height: 180, quality: "medium" },
    { url: `https://i.ytimg.com/vi/${videoId}/default.jpg`, width: 120, height: 90, quality: "default" }
  ];
}

function mapThumbnails(thumbnails: unknown): Thumb[] {
  if (!Array.isArray(thumbnails)) return [];
  return thumbnails
    .map((t) => {
      const url = t?.url ? String(t.url) : "";
      const width = Number(t?.width) || 0;
      const height = Number(t?.height) || 0;
      if (!url) return null;
      let quality = "default";
      if (width >= 480) quality = "high";
      else if (width >= 300) quality = "medium";
      return { url, width, height, quality };
    })
    .filter(Boolean) as Thumb[];
}

function parseCount(text: unknown): number {
  if (text === undefined || text === null) return 0;
  let raw = String(text).replace(/,/g, "").replace(/\s+/g, " ").trim();
  const match = /^([\d.]+)\s*([KMB])?/i.exec(raw);
  if (!match) return 0;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return 0;
  const suffix = (match[2] || "").toUpperCase();
  if (suffix === "K") return Math.round(value * 1000);
  if (suffix === "M") return Math.round(value * 1000000);
  if (suffix === "B") return Math.round(value * 1000000000);
  return Math.round(value);
}

function approxEpochFromRelative(text: unknown): number {
  if (!text) return 0;
  const match = /(\d+)\s*(second|sec|minute|min|hour|hr|day|week|wk|month|mo|year|yr|y)s?\.?\s+(?:ago)?/i.exec(
    String(text)
  );
  if (!match) return 0;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const secondsPerUnit: Record<string, number> = {
    second: 1,
    sec: 1,
    minute: 60,
    min: 60,
    hour: 3600,
    hr: 3600,
    day: 86400,
    week: 604800,
    wk: 604800,
    month: 2592000,
    mo: 2592000,
    year: 31536000,
    yr: 31536000,
    y: 31536000
  };
  return Math.floor(Date.now() / 1000) - amount * (secondsPerUnit[unit] || 0);
}

function parseDurationText(text: unknown): number {
  const parts = String(text || "").split(":").map((part) => parseInt(part, 10));
  if (parts.some((part) => !Number.isFinite(part))) return 0;
  let seconds = 0;
  for (const part of parts) seconds = seconds * 60 + part;
  return seconds;
}

const VIEWS_RE = /views|\d+(\.\d+)?\s?[KMB]$/i;
const AGE_RE = /ago$/i;

function mapClassicVideo(node: any, channelNameFallback?: string): Record<string, unknown> {
  const publishedText = node.published?.text ?? "";
  return {
    type: "video",
    videoId: node.id,
    title: node.title?.text ?? "",
    author: node.author?.name ?? channelNameFallback ?? "",
    authorId: node.author?.id ?? node.channel_id ?? "",
    lengthSeconds: node.duration?.seconds ?? 0,
    viewCount: parseCount(node.view_count?.text ?? node.short_view_count_text?.text),
    viewCountText: node.view_count?.text ?? node.short_view_count_text?.text ?? "",
    publishedText,
    published: approxEpochFromRelative(publishedText),
    liveNow: Boolean(node.is_live),
    videoThumbnails: mapThumbnails(node.thumbnails)
  };
}

function deepFind(obj: unknown, key: string): unknown[] {
  const results: unknown[] = [];
  const walk = (value: unknown, depth: number) => {
    if (!value || depth > 14 || results.length >= 4) return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    if (typeof value === "object") {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (k === key) results.push(v);
        walk(v, depth + 1);
      }
    }
  };
  walk(obj, 0);
  return results;
}

function mapLockupVideo(node: any, channelNameFallback?: string): Record<string, unknown> | null {
  const videoId = node.content_id ? String(node.content_id) : "";
  if (!videoId || node.content_type !== "VIDEO") return null;

  const title = node.metadata?.title?.text ?? "";

  const thumbs = mapThumbnails(node.content_image?.image);
  if (thumbs.length === 0) thumbs.push(...standardThumbs(videoId));

  let lengthSeconds = 0;
  const overlays = node.content_image?.overlays ?? [];
  for (const overlay of overlays) {
    for (const badge of overlay.badges ?? []) {
      if (badge?.text && /^\d+:\d{2}(:\d{2})?$/.test(String(badge.text))) {
        lengthSeconds = parseDurationText(badge.text);
      }
    }
  }

  const rows = node.metadata?.metadata?.metadata_rows ?? [];
  const parts: string[] = [];
  for (const row of rows) {
    for (const part of row.metadata_parts ?? []) {
      const text = String(part?.text?.text ?? part?.text ?? part?.content?.text ?? "");
      if (text) parts.push(text);
    }
  }

  const viewPart = parts.find((part) => VIEWS_RE.test(part) && !AGE_RE.test(part)) ?? "";
  const agePart = parts.find((part) => AGE_RE.test(part)) ?? "";
  const authorPart =
    parts.find((part) => !VIEWS_RE.test(part) && !AGE_RE.test(part)) ?? "";

  const a11y = node.metadata?.image?.a11y_label ?? "";
  const a11yAuthor = /Go to channel (.+)$/.exec(String(a11y))?.[1] ?? "";

  const browseId = deepFind(node.metadata?.image?.renderer_context, "browseId")[0];

  const publishedText = agePart;
  return {
    type: "video",
    videoId,
    title,
    author: authorPart || a11yAuthor || channelNameFallback || "",
    authorId: String(browseId ?? ""),
    lengthSeconds,
    viewCount: parseCount(viewPart),
    viewCountText: viewPart,
    publishedText,
    published: approxEpochFromRelative(publishedText),
    liveNow: false,
    videoThumbnails: thumbs
  };
}

function mapVideo(node: any, channelNameFallback?: string): Record<string, unknown> | null {
  if (!node) return null;
  if (node.content_id) return mapLockupVideo(node, channelNameFallback);
  if (node.id && node.title) return mapClassicVideo(node, channelNameFallback);
  return null;
}

function mapChannel(node: any): Record<string, unknown> {
  return {
    type: "channel",
    authorId: node.id,
    author: node.author?.name ?? node.title?.text ?? "",
    authorThumbnails: mapThumbnails(node.author?.thumbnails),
    subCount: parseCount(node.subscribers?.text),
    subCountText: node.subscribers?.text ?? "",
    description: node.description_snippet?.text ?? ""
  };
}

function containerFromMime(mimeType: string): string {
  const mime = String(mimeType || "").toLowerCase();
  if (mime.includes("3gpp")) return "3gp";
  if (mime.includes("webm")) return "webm";
  if (mime.includes("mpeg")) return "mp4";
  return "mp4";
}

// ---------------------------------------------------------------- endpoints

async function handleSearch(url: URL): Promise<Record<string, unknown>> {
  const q = (url.searchParams.get("q") || "").trim();
  if (!q) return [] as unknown as Record<string, unknown>;
  const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1);
  const region = getRegion(url);
  const typeRaw = (url.searchParams.get("type") || "all").toLowerCase();
  const type = typeRaw === "video" || typeRaw === "channel" ? typeRaw : "all";

  const cacheKey = `search:${q}:${page}:${region.toUpperCase()}:${type}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached as Record<string, unknown>;

  const innertube = await getInnertube(region);
  let search: any;
  try {
    search = await innertube.search(q, type === "all" ? undefined : { type });
  } catch (err: any) {
    evictSession(region, err);
    throw new BridgeError(statusForError(err), String(err?.message || "Search failed"));
  }
  for (let i = 1; i < page; i++) {
    if (!search.has_continuation) break;
    search = await search.getContinuation();
  }

  const items: Record<string, unknown>[] = [];
  for (const node of search.results) {
    if (node.type === "Channel") {
      items.push(mapChannel(node));
      continue;
    }
    const video = mapVideo(node);
    if (video) items.push(video);
  }
  const result = items as unknown as Record<string, unknown>;
  cacheSet(cacheKey, result, 3 * 60 * 1000);
  return result;
}

// ---------------------------------------------------------------- comments

// youtubei.js continuations live on the Comments object (the raw token is
// private), so keep a bounded map of short-lived, opaque continuation tokens.
type CommentSession = { comments: any; ts: number };
const commentSessions = new Map<string, CommentSession>();
const COMMENT_SESSION_TTL_MS = 30 * 60 * 1000;
const COMMENT_SESSIONS_LIMIT = 200;

function pruneCommentSessions(): void {
  const now = Date.now();
  for (const [token, entry] of commentSessions) {
    if (now - entry.ts > COMMENT_SESSION_TTL_MS) commentSessions.delete(token);
  }
  while (commentSessions.size > COMMENT_SESSIONS_LIMIT) {
    const oldest = commentSessions.keys().next().value;
    if (oldest === undefined) break;
    commentSessions.delete(oldest);
  }
}

function mapCommentThread(thread: any): Record<string, unknown> | null {
  const comment = thread?.comment;
  if (!comment) return null;
  const author = comment.author || {};
  return {
    author: String(author.name || ""),
    authorId: String(author.id || ""),
    content: comment.content ? String(comment.content) : "",
    publishedText: String(comment.published_time || ""),
    likeCount: parseCount(comment.like_count),
    commentId: String(comment.comment_id || ""),
    isPinned: Boolean(comment.is_pinned),
    authorIsChannelOwner: Boolean(comment.author_is_channel_owner),
    replyCount: parseCount(comment.reply_count)
  };
}

function commentsPayload(
  videoId: string,
  comments: any,
  continuation: string
): Record<string, unknown> {
  const threads = Array.isArray(comments?.contents) ? comments.contents : [];
  const items: Record<string, unknown>[] = [];
  for (const thread of threads) {
    const item = mapCommentThread(thread);
    if (item) items.push(item);
  }
  const countText = comments?.header?.comments_count;
  const payload: Record<string, unknown> = {
    videoId,
    commentCount: countText ? parseCount(String(countText)) : 0,
    comments: items
  };
  if (continuation) payload.continuation = continuation;
  return payload;
}

function commentsUnavailable(err: any): boolean {
  const message = String(err?.message || "").toLowerCase();
  return (
    message.includes("comments page did not have any content") ||
    message.includes("comments are disabled") ||
    message.includes("comments disabled")
  );
}

async function handleComments(
  videoId: string,
  url: URL
): Promise<Record<string, unknown>> {
  const region = getRegion(url);
  const sortRaw = (
    url.searchParams.get("sort_by") ||
    url.searchParams.get("sort") ||
    "top"
  ).toLowerCase();
  const sort: "TOP_COMMENTS" | "NEWEST_FIRST" =
    sortRaw === "new" || sortRaw === "newest" ? "NEWEST_FIRST" : "TOP_COMMENTS";
  const continuation = url.searchParams.get("continuation") || "";

  const innertube = await getInnertube(region);
  let page: any;

  if (continuation) {
    const entry = commentSessions.get(continuation);
    if (!entry || Date.now() - entry.ts > COMMENT_SESSION_TTL_MS) {
      commentSessions.delete(continuation);
      throw new BridgeError(410, "Comments continuation expired. Reopen comments.");
    }
    try {
      page = await entry.comments.getContinuation();
    } catch (err: any) {
      evictSession(region, err);
      throw new BridgeError(
        statusForError(err),
        String(err?.message || "Comments failed")
      );
    }
    // Only retire the cursor after the request succeeded; a transient failure
    // can then be retried with the same token.
    commentSessions.delete(continuation);
  } else {
    try {
      page = await innertube.getComments(videoId, sort);
    } catch (err: any) {
      // Some videos have no comments panel at all (disabled, live, or
      // unavailable). That is an empty list, not a server failure.
      if (commentsUnavailable(err)) {
        return commentsPayload(videoId, null, "");
      }
      evictSession(region, err);
      throw new BridgeError(
        statusForError(err),
        String(err?.message || "Comments failed")
      );
    }
  }

  let nextContinuation = "";
  if (page?.has_continuation) {
    pruneCommentSessions();
    nextContinuation = crypto.randomUUID();
    commentSessions.set(nextContinuation, { comments: page, ts: Date.now() });
  }
  return commentsPayload(videoId, page, nextContinuation);
}

async function getVideoPayload(videoId: string, region: string): Promise<Record<string, unknown>> {
  const cacheKey = `video:${videoId}:${(region || "US").toUpperCase()}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached as Record<string, unknown>;

  const payload = await buildVideoPayload(videoId, region);
  cacheSet(cacheKey, payload, 15 * 60 * 1000);
  return payload;
}

// Drop the cached payload and the current session, then rebuild. Used when
// googlevideo rejects an otherwise-valid stream URL while a session/PO token
// is being refreshed.
async function refreshVideoPayload(
  videoId: string,
  region: string
): Promise<Record<string, unknown>> {
  const cacheKey = `video:${videoId}:${(region || "US").toUpperCase()}`;
  responseCache.delete(cacheKey);
  evictSession(region, new Error("bot challenge on stream fetch"));
  const payload = await buildVideoPayload(videoId, region);
  cacheSet(cacheKey, payload, 15 * 60 * 1000);
  return payload;
}

async function buildVideoPayload(videoId: string, region: string): Promise<Record<string, unknown>> {
  let innertube = await getInnertube(region);

  const poToken = await mintPoToken(videoId);

  // The minter may have finished (re)attesting after this session was built,
  // which changes the visitor data the PO token is bound to. Rebuild the
  // session when that happened so the token is accepted.
  const boundVisitor = minterState?.visitorData || "";
  const sessionVisitor = String(
    (innertube.session as any)?.context?.client?.visitorData || ""
  );
  if (boundVisitor && sessionVisitor !== boundVisitor) {
    innertubeCache.delete((region || "US").toUpperCase().slice(0, 8));
    innertube = await getInnertube(region);
  }

  if (poToken) {
    // Embed the PO token into every deciphered URL (Player.decipher appends it).
    try {
      (innertube.session.player as any).po_token = poToken;
    } catch (_err) {
      // Ignore
    }
  }

  // Metadata/playability attempts, most preferred first. Cloud IPs are often
  // bot-gated for the WEB client; other client identities sometimes pass.
  const attempts: Record<string, unknown>[] = [{}];
  if (poToken) attempts.push({ po_token: poToken });
  attempts.push({ client: "ANDROID" }, { client: "TV" });

  let info: any = null;
  let lastError: unknown = null;
  for (const attempt of attempts) {
    try {
      const candidate = await innertube.getInfo(videoId, attempt as any);
      if (
        candidate &&
        candidate.playability_status &&
        candidate.playability_status.status === "OK"
      ) {
        info = candidate;
        break;
      }
      info = info || candidate;
      lastError = candidate?.playability_status?.reason || lastError;
    } catch (err) {
      lastError = err;
    }
    if (info && info.playability_status?.status === "OK") break;
    if (isBotError(lastError)) {
      // Fresh identity for the next attempt.
      innertubeCache.delete((region || "US").toUpperCase().slice(0, 8));
      innertube = await getInnertube(region);
      if (poToken) {
        try {
          (innertube.session.player as any).po_token = poToken;
        } catch (_err) {
          // Ignore
        }
      }
    }
  }
  if (!info) {
    evictSession(region, lastError);
    throw new BridgeError(
      statusForError(lastError),
      String((lastError as any)?.message || "Video unavailable")
    );
  }

  if (info.playability_status && info.playability_status.status !== "OK") {
    evictSession(region, info.playability_status.reason);
    throw new BridgeError(
      403,
      String(info.playability_status.reason || "This video is unavailable")
    );
  }

  // The parsed Format objects are parser-churned (no URL fields) for most
  // clients, so streams are harvested from RAW player responses. WEB stream
  // URLs are PO-token gated and intermittently 403 even when the metadata
  // request succeeds, so prefer clients whose streams work without a token:
  // ANDROID for progressive muxed, VISIONOS for adaptive audio. Each is
  // deciphered manually.
  const player = innertube.session.player;

  const rawAndroid = await tryRawPlayer(innertube, videoId, "ANDROID");
  const progressiveSources: any[] = [rawAndroid];
  if (!hasProgressiveFormats(rawAndroid)) {
    for (const clientName of ["IOS", "MWEB", "WEB"]) {
      const raw =
        clientName === "WEB"
          ? await tryRawPlayer(innertube, videoId, "WEB", poToken)
          : await tryRawPlayer(innertube, videoId, clientName);
      if (!raw) continue;
      progressiveSources.push(raw);
      if (hasProgressiveFormats(raw)) break;
    }
  }
  const rawVision = await tryRawPlayer(innertube, videoId, "VISIONOS");
  const rawYtm = await tryRawPlayer(innertube, videoId, "YTMUSIC");
  const rawIos = await tryRawPlayer(innertube, videoId, "IOS");

  const parsedProgressive = (info.streaming_data?.formats ?? []).filter(
    (format: any) => String(format.mime_type ?? "").startsWith("video/")
  );

  const formatStreams = await buildStreams(
    [...progressiveSources, rawIos].filter(Boolean),
    player,
    "video"
  );
  for (const format of parsedProgressive) {
    if (formatStreams.some((entry) => entry.itag === format.itag)) continue;
    try {
      const urlValue = await format.decipher(player);
      formatStreams.push({
        itag: format.itag,
        url: urlValue,
        type: format.mime_type ?? "",
        container: containerFromMime(format.mime_type ?? ""),
        qualityLabel: format.quality_label ?? ""
      });
    } catch (_err) {
      // Skip formats that fail to decipher.
    }
  }

  const adaptiveFormats = await buildStreams(
    [rawVision, rawYtm, rawIos, rawAndroid].filter(Boolean),
    player,
    "audio"
  );

  // Attach a short-lived signed proxy URL to every stream. The signature is a
  // per-video capability token (videoId|itag|exp, HMAC), not a shared secret:
  // it expires, is scoped to one format, and nothing like it ships in the app.
  const streamExpSec = Math.floor((Date.now() + STREAM_URL_TTL_MS) / 1000);
  for (const stream of [...formatStreams, ...adaptiveFormats]) {
    const itag = Number(stream.itag) || 0;
    stream.proxyUrl =
      `/api/v1/latest_version?id=${encodeURIComponent(videoId)}` +
      `&itag=${itag}&exp=${streamExpSec}&sig=${await signStreamUrl(videoId, itag, streamExpSec)}`;
  }

  const recommended: Record<string, unknown>[] = [];
  for (const node of info.watch_next_feed ?? []) {
    const video = mapVideo(node);
    if (video) {
      recommended.push(video);
      if (recommended.length >= 30) break;
    }
  }

  const author = info.basic_info.author;
  const authorName = typeof author === "string" ? author : author?.name ?? "";
  const authorThumbsRaw =
    typeof author === "object" && author !== null ? author.thumbnails : undefined;
  let authorThumbnails = mapThumbnails(authorThumbsRaw);
  let subCountText =
    (typeof author === "object" && author !== null ? author.subscriber_count : "") ?? "";
  const channelId = info.basic_info.channel_id ?? "";

  // The parsed author is often just a name string, so the avatar and
  // subscriber label are resolved from the channel profile (cached).
  if (channelId && (authorThumbnails.length === 0 || !subCountText)) {
    const profile = await getChannelProfile(innertube, channelId);
    if (authorThumbnails.length === 0 && profile.avatars.length > 0) {
      authorThumbnails = profile.avatars;
    }
    if (!subCountText && profile.subCountText) {
      subCountText = profile.subCountText;
    }
  }

  const thumbs = mapThumbnails(info.basic_info.thumbnails);
  if (thumbs.length === 0) thumbs.push(...standardThumbs(videoId));

  return {
    videoId: info.basic_info.id ?? videoId,
    title: info.basic_info.title ?? "",
    author: authorName,
    authorId: channelId,
    authorThumbnails,
    subCountText,
    viewCount: info.basic_info.view_count ?? 0,
    likeCount: info.basic_info.like_count ?? 0,
    publishedText: info.primary_info?.date_text?.text ?? "",
    lengthSeconds: info.basic_info.duration ?? 0,
    liveNow: Boolean(info.basic_info.is_live),
    videoThumbnails: thumbs,
    recommendedVideos: recommended,
    formatStreams,
    adaptiveFormats
  };
}

async function handleVideo(videoId: string, url: URL): Promise<Record<string, unknown>> {
  const region = getRegion(url);
  return await getVideoPayload(videoId, region);
}

// ------------------------------------------------------------- stream proxy

async function handleStreamProxy(url: URL, request: Request): Promise<Response> {
  if (activeStreams >= MAX_CONCURRENT_STREAMS) return streamBusy();

  const videoId = (url.searchParams.get("id") || "").trim();
  const itag = parseInt(url.searchParams.get("itag") || "0", 10);
  if (!videoId || !itag) {
    return json({ error: "Missing id or itag" }, 400);
  }

  const expSec = parseInt(url.searchParams.get("exp") || "0", 10);
  const sig = (url.searchParams.get("sig") || "").trim();
  if (!(await verifyStreamSig(videoId, itag, expSec, sig))) {
    console.error(
      `[stream] 403 id=${videoId} itag=${itag} exp=${expSec} ` +
        `now=${Math.floor(Date.now() / 1000)} sigLen=${sig.length} ` +
        `query=${url.search.slice(0, 220)} ` +
        `ua=${(request.headers.get("user-agent") || "").slice(0, 60)}`
    );
    return json({ error: "Invalid or expired stream URL" }, 403);
  }
  if (Date.now() / 1000 > expSec) {
    console.error(`[stream] 403 expired id=${videoId} itag=${itag} exp=${expSec}`);
    return json({ error: "Stream URL expired" }, 403);
  }

  const region = getRegion(url);

  const streamHeaders = new Headers();
  streamHeaders.set("user-agent", USER_AGENT);
  streamHeaders.set("accept", "*/*");
  const range = request.headers.get("range");
  if (range) streamHeaders.set("range", range);

  // googlevideo occasionally rejects an otherwise-valid URL (403) while a
  // session/PO token is refreshing. Rebuild once with a fresh session and retry
  // before surfacing the failure to the client.
  let upstream: Response | null = null;
  let stream: Record<string, unknown> | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    let payload: Record<string, unknown>;
    try {
      payload =
        attempt === 0
          ? await getVideoPayload(videoId, region)
          : await refreshVideoPayload(videoId, region);
    } catch (err: any) {
      const status = err instanceof BridgeError ? err.status : 500;
      console.error(
        `[stream] payload-error ${status} id=${videoId} itag=${itag} ` +
          `msg=${String(err?.message || err).slice(0, 120)}`
      );
      return json({ error: String(err?.message || "Video unavailable") }, status);
    }

    const streams = [
      ...((payload.formatStreams as Record<string, unknown>[]) || []),
      ...((payload.adaptiveFormats as Record<string, unknown>[]) || [])
    ];
    const found = streams.find((entry) => Number(entry.itag) === itag);
    stream = (found as Record<string, unknown> | undefined) || null;
    if (!stream) {
      return json({ error: "Format not found" }, 404);
    }

    try {
      upstream = await fetch(String(stream.url), { headers: streamHeaders });
    } catch (_err) {
      return json({ error: "Upstream stream fetch failed" }, 502);
    }
    if (upstream.ok) break;

    console.error(
      `[stream] upstream ${upstream.status} id=${videoId} itag=${itag} ` +
        `range=${request.headers.get("range") || "none"} ` +
        `type=${String(stream.type || "").slice(0, 30)} attempt=${attempt + 1}`
    );
    if (attempt === 0 && (upstream.status === 403 || upstream.status === 410)) {
      continue;
    }
    return json({ error: `Upstream stream failed (${upstream.status})` }, upstream.status);
  }
  if (!upstream || !upstream.ok) {
    return json({ error: "Upstream stream failed" }, 502);
  }

  const headers = new Headers();
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");
  const contentType = upstream.headers.get("content-type");
  if (contentType) headers.set("Content-Type", contentType);
  const contentLength = upstream.headers.get("content-length");
  if (contentLength) headers.set("Content-Length", contentLength);
  const contentRange = upstream.headers.get("content-range");
  if (contentRange) headers.set("Content-Range", contentRange);
  const acceptRanges = upstream.headers.get("accept-ranges");
  if (acceptRanges) headers.set("Accept-Ranges", acceptRanges);
  headers.set("Cache-Control", "private, max-age=3600");

  // Re-check after the awaits, then hold the slot until the body ends or
  // the client disconnects.
  if (activeStreams >= MAX_CONCURRENT_STREAMS) {
    if (upstream.body) await upstream.body.cancel().catch(() => {});
    return streamBusy();
  }
  activeStreams++;
  const body = upstream.body
    ? trackedBody(upstream.body, () => {
        activeStreams--;
      })
    : null;

  return new Response(body, { status: upstream.status, headers });
}

// ----------------------------------------------------------------- trending

async function handleTrending(url: URL): Promise<Response> {
  const region = getRegion(url);
  const innertube = await getInnertube(region);

  // Anonymous FEtrending browse is rejected by YouTube for most clients as of
  // 2026; this is the best-known mobile-web request and may keep working
  // intermittently. Report 501 when YouTube refuses so clients can fall back.
  try {
    const response = await innertube.actions.execute("/browse", {
      browseId: "FEtrending",
      params: "4gINGgt5dG1vYmlsZQ%3D%3D",
      client: "MWEB",
      parse: true
    });
    const videos = (response as any)?.videos ?? [];
    const items: Record<string, unknown>[] = [];
    for (const node of videos) {
      const video = mapVideo(node);
      if (video) items.push(video);
    }
    if (items.length === 0) {
      return json({ error: "Trending is not available from this bridge." }, 501);
    }
    return json({ items, source: "trending" });
  } catch (err) {
    evictSession(region, err);
    return json(
      { error: "Trending is not available from this bridge: YouTube rejected the request." },
      501
    );
  }
}

// ----------------------------------------------------------------- playlists

async function handlePlaylist(playlistId: string, url: URL): Promise<Record<string, unknown>> {
  const region = getRegion(url);
  const cacheKey = `playlist:${playlistId}:${region.toUpperCase()}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached as Record<string, unknown>;

  const innertube = await getInnertube(region);

  let playlist: any;
  try {
    playlist = await innertube.getPlaylist(playlistId);
  } catch (err: any) {
    evictSession(region, err);
    throw new BridgeError(
      statusForError(err),
      String(err?.message || "Playlist unavailable")
    );
  }

  const items: Record<string, unknown>[] = [];
  for (const node of playlist.items ?? []) {
    const video = mapVideo(node);
    if (video) items.push(video);
  }

  const result = {
    title: playlist.info?.title ?? "",
    author: playlist.info?.author?.name ?? "",
    authorId: playlist.info?.author?.id ?? "",
    videoCount: playlist.info?.total_items ?? items.length,
    videos: items
  };
  cacheSet(cacheKey, result, 15 * 60 * 1000);
  return result;
}

// ------------------------------------------------------------- channel info

// ------------------------------------------------------------ channel profile

function channelHeaderTexts(channel: any): string[] {
  const texts: string[] = [];
  const rows = channel?.header?.content?.metadata?.metadata_rows ?? [];
  for (const row of rows) {
    for (const part of row.metadata_parts ?? []) {
      const text = String(part?.text?.text ?? part?.text?.content ?? "");
      if (text) texts.push(text);
    }
  }
  return texts;
}

// Resolves a channel's avatar and subscriber label. The parsed video response
// often exposes only the author name (a plain string), so this backfills the
// fields the app renders. Cached per channel because it is shared by videos.
async function getChannelProfile(
  innertube: Innertube,
  ucid: string
): Promise<{ avatars: Thumb[]; subCountText: string }> {
  if (!ucid) return { avatars: [], subCountText: "" };
  const cacheKey = `profile:${ucid}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached as { avatars: Thumb[]; subCountText: string };

  try {
    const channel = await innertube.getChannel(ucid);
    const headerTexts = channelHeaderTexts(channel);
    const profile = {
      avatars: mapThumbnails(channel?.metadata?.avatar),
      subCountText: headerTexts.find((text) => /subscriber/i.test(text)) ?? ""
    };
    if (profile.avatars.length > 0 || profile.subCountText) {
      cacheSet(cacheKey, profile, 6 * 60 * 60 * 1000);
    }
    return profile;
  } catch (_err) {
    return { avatars: [], subCountText: "" };
  }
}

async function handleChannelInfo(ucid: string, url: URL): Promise<Record<string, unknown>> {
  const region = getRegion(url);
  const cacheKey = `channel-info:${ucid}:${region.toUpperCase()}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached as Record<string, unknown>;

  const innertube = await getInnertube(region);

  let channel: any;
  try {
    channel = await innertube.getChannel(ucid);
  } catch (err: any) {
    evictSession(region, err);
    throw new BridgeError(
      statusForError(err),
      String(err?.message || "Channel unavailable")
    );
  }

  const headerTexts = channelHeaderTexts(channel);

  const result = {
    authorId: ucid,
    author:
      channel.metadata?.title ??
      channel.header?.page_title ??
      channel.header?.content?.title?.text?.text ??
      "",
    authorThumbnails: mapThumbnails(channel.metadata?.avatar),
    subCountText: headerTexts.find((text) => /subscriber/i.test(text)) ?? "",
    videoCountText: headerTexts.find((text) => /video/i.test(text)) ?? "",
    description:
      channel.metadata?.description ??
      channel.header?.content?.description?.description?.text ??
      "",
    // The new channel UI no longer ships banner art in this response.
    banner: []
  };
  cacheSet(cacheKey, result, 30 * 60 * 1000);
  return result;
}

// ---------------------------------------------------------------- captions

async function handleCaptions(videoId: string, url: URL): Promise<Record<string, unknown>> {
  const region = getRegion(url);
  const lang = (url.searchParams.get("lang") || "").trim();
  const cacheKey = `captions:${videoId}:${lang || "tracks"}:${region.toUpperCase()}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached as Record<string, unknown>;

  const innertube = await getInnertube(region);

  let info: any;
  try {
    // getTranscript() needs the watch-next page (engagement panels), so the
    // full getInfo is required here rather than getBasicInfo.
    info = await innertube.getInfo(videoId);
  } catch (err: any) {
    evictSession(region, err);
    throw new BridgeError(
      statusForError(err),
      String(err?.message || "Video unavailable")
    );
  }

  const tracks = (info.captions?.caption_tracks ?? []).map((track: any) => ({
    language_code: track.language_code ?? "",
    name: String(track.name ?? "").replace(/\s*\(auto-generated\)\s*$/i, ""),
    kind: track.kind ?? "",
    is_auto: track.kind === "asr"
  }));

  if (!lang) {
    const result = { videoId, caption_tracks: tracks };
    cacheSet(cacheKey, result, 30 * 60 * 1000);
    return result;
  }

  const track = (info.captions?.caption_tracks ?? []).find(
    (candidate: any) => candidate.language_code === lang
  );
  if (!track) {
    throw new BridgeError(404, "Caption track not found");
  }

  const baseUrl = track.base_url;
  if (!baseUrl) {
    throw new BridgeError(404, "Caption track has no source URL");
  }

  const cues = await fetchCaptionCues(baseUrl, lang);
  const result = { videoId, language: lang, cues };
  cacheSet(cacheKey, result, 24 * 60 * 60 * 1000);
  return result;
}

// The get_transcript InnerTube endpoint is blocked for anonymous sessions,
// so cues are pulled straight from the timedtext source: prefer the json3
// flavor and fall back to parsing the classic XML.
async function fetchCaptionCues(baseUrl: string, lang: string): Promise<Record<string, unknown>[]> {
  const jsonUrl = `${baseUrl}&fmt=json3&xorb=2&xobt=3&xovt=3`;
  try {
    const response = await fetch(jsonUrl);
    if (response.ok) {
      const data = await response.json();
      const cues: Record<string, unknown>[] = [];
      for (const event of data.events ?? []) {
        if (!event.segs) continue;
        const text = event.segs
          .map((seg: any) => String(seg.utf8 ?? "").replace(/\n/g, " "))
          .join("")
          .trim();
        if (!text) continue;
        cues.push({
          start_ms: Math.floor(Number(event.tStartMs) || 0),
          end_ms: Math.floor((Number(event.tStartMs) || 0) + (Number(event.dDurationMs) || 0)),
          text
        });
      }
      if (cues.length > 0) return cues;
    }
  } catch (_err) {
    // Fall through to the XML parser.
  }

  const xmlResponse = await fetch(baseUrl);
  if (!xmlResponse.ok) {
    throw new BridgeError(502, "Caption source fetch failed");
  }
  const xml = await xmlResponse.text();
  const cues: Record<string, unknown>[] = [];
  const pattern = /<text\s+start="([\d.]+)"\s+dur="([\d.]+)"[^>]*>([\s\S]*?)<\/text>/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(xml)) !== null) {
    const text = decodeXml(match[3]);
    if (!text) continue;
    cues.push({
      start_ms: Math.floor(Number(match[1]) * 1000),
      end_ms: Math.floor((Number(match[1]) + Number(match[2])) * 1000),
      text
    });
  }
  if (cues.length === 0) {
    throw new BridgeError(502, "Caption source could not be parsed");
  }
  return cues;
}

function decodeXml(text: string): string {
  return text
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .trim();
}

// ------------------------------------------------------------ raw item maps

async function handleChannel(ucid: string, url: URL): Promise<Record<string, unknown>[]> {
  const region = getRegion(url);
  const cacheKey = `channel-latest:${ucid}:${region.toUpperCase()}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached as Record<string, unknown>[];

  const innertube = await getInnertube(region);

  let channel;
  try {
    channel = await innertube.getChannel(ucid);
  } catch (err: any) {
    evictSession(region, err);
    throw new BridgeError(statusForError(err), String(err?.message || "Channel unavailable"));
  }

  const channelName = channel.metadata?.title ?? "";
  const items: Record<string, unknown>[] = [];
  for (const node of channel.videos ?? []) {
    const video = mapVideo(node, channelName);
    if (video) items.push(video);
  }
  cacheSet(cacheKey, items, 5 * 60 * 1000);
  return items;
}

async function tryRawPlayer(
  innertube: Innertube,
  videoId: string,
  clientName: string,
  poToken?: string
): Promise<any | null> {
  try {
    const payload: Record<string, unknown> = {
      videoId,
      racyCheckOk: true,
      contentCheckOk: true,
      playbackContext: {
        contentPlaybackContext: {
          vis: 0,
          splay: false,
          lactMilliseconds: "-1",
          signatureTimestamp: innertube.session.player?.signature_timestamp
        }
      },
      client: clientName,
      parse: false
    };
    if (poToken) {
      payload.serviceIntegrityDimensions = { poToken };
    }
    const response = await innertube.actions.execute("/player", payload);
    return (response as any)?.data ?? null;
  } catch (_err) {
    return null;
  }
}

function hasProgressiveFormats(raw: any): boolean {
  const formats = raw?.streamingData?.formats ?? [];
  return formats.some((format: any) =>
    String(format.mimeType ?? "").startsWith("video/")
  );
}

async function buildStreams(
  rawList: any[],
  player: any,
  kind: "video" | "audio"
): Promise<Record<string, unknown>[]> {
  const streams: Record<string, unknown>[] = [];
  const seen = new Set<number>();
  for (const raw of rawList) {
    const streamingData = raw?.streamingData;
    if (!streamingData) continue;
    const list =
      kind === "video" ? streamingData.formats ?? [] : streamingData.adaptiveFormats ?? [];
    for (const format of list) {
      const mime = String(format.mimeType ?? "");
      const wanted = kind === "video" ? mime.startsWith("video/") : mime.startsWith("audio/");
      if (!wanted) continue;
      if (!format.url && !format.signatureCipher && !format.cipher) continue;
      if (seen.has(format.itag)) continue;
      seen.add(format.itag);
      try {
        const urlValue = await player.decipher(
          format.url,
          format.signatureCipher,
          format.cipher
        );
        const entry: Record<string, unknown> = {
          itag: Number(format.itag) || 0,
          url: urlValue,
          type: mime,
          container: containerFromMime(mime),
          qualityLabel: String(format.qualityLabel ?? format.quality ?? "")
        };
        if (kind === "audio") entry.bitrate = Number(format.bitrate) || 0;
        streams.push(entry);
      } catch (_err) {
        // Skip formats that fail to decipher.
      }
    }
  }
  return streams;
}

function statusForError(err: unknown): number {
  const message = String((err as any)?.message || err || "").toLowerCase();
  if (
    message.includes("not available") ||
    message.includes("not found") ||
    message.includes("unavailable") ||
    message.includes("invalid id")
  ) {
    return 404;
  }
  if (
    message.includes("sign in") ||
    message.includes("bot") ||
    message.includes("token") ||
    message.includes("challenge")
  ) {
    return 403;
  }
  return 500;
}

class BridgeError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// ------------------------------------------------------------------ HTTP

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" }
  });
}

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Allow-Methods", "GET, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "*");
  return new Response(response.body, { status: response.status, headers });
}

// Trust only headers that our own edge writes. Cloudflare always overwrites
// cf-connecting-ip on proxied requests; Fly only sets fly-client-ip when
// FLY_APP_NAME is present. A public client can otherwise forge fly-client-ip
// through the tunnel and get a fresh rate-limit bucket on every request.
const TRUST_FLY_HEADERS = Boolean(Deno.env.get("FLY_APP_NAME"));

function clientIp(request: Request, info: Deno.ServeHandlerInfo): string {
  const cf = request.headers.get("cf-connecting-ip");
  if (cf) {
    const first = cf.split(",")[0].trim();
    if (first) return first.slice(0, 64);
  }
  if (TRUST_FLY_HEADERS) {
    const fly = request.headers.get("fly-client-ip");
    if (fly) {
      const first = fly.split(",")[0].trim();
      if (first) return first.slice(0, 64);
    }
  }
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0].trim();
    if (first) return first.slice(0, 64);
  }
  const remote = info.remoteAddr as Deno.NetAddr | undefined;
  return remote?.hostname || "unknown";
}

Deno.serve({ port: PORT, hostname: HOST }, async (request: Request, info: Deno.ServeHandlerInfo) => {
  const startedAt = Date.now();
  let response: Response;

  if (request.method === "OPTIONS") {
    response = withCors(new Response(null, { status: 204 }));
  } else {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const ip = clientIp(request, info);

    const isStreamProxy = pathname === "/api/v1/latest_version";
    const isHealth =
      pathname === "/" || pathname === "/health" || pathname === "/api/v1/stats";

    if (!isHealth && !takeGlobalToken()) {
      response = withCors(
        json({ error: "The bridge is busy. Try again shortly." }, 429)
      );
      response.headers.set("Retry-After", "30");
      console.error(`[req] ${request.method} ${pathname} ${response.status} ${Date.now() - startedAt}ms ip=${ip}`);
      return response;
    }

    if (!isHealth) {
      const bucketKey = `${ip}:${isStreamProxy ? "stream" : "api"}`;
      const perMin = isStreamProxy ? STREAM_RATE_LIMIT_PER_MIN : RATE_LIMIT_PER_MIN;
      if (!takeToken(bucketKey, perMin)) {
        response = withCors(
          json({ error: "Too many requests. Try again shortly." }, 429)
        );
        response.headers.set("Retry-After", "30");
        pruneRateBuckets();
        console.error(`[req] ${request.method} ${pathname} ${response.status} ${Date.now() - startedAt}ms ip=${ip}`);
        return response;
      }
      pruneRateBuckets();
    }

    if (isHealth) {
      response = withCors(
        json({ ok: true, software: { name: "ayn-bridge", version: BRIDGE_VERSION } })
      );
    } else {
      try {
        const workResult = await withWorkSlot(async () => {
          if (pathname === "/api/v1/search") {
            return json(await handleSearch(url));
          }
          const commentsMatch = /^\/api\/v1\/comments\/([A-Za-z0-9_-]+)$/.exec(pathname);
          if (commentsMatch) {
            return json(await handleComments(commentsMatch[1], url));
          }
          if (pathname === "/api/v1/trending") {
            return await handleTrending(url);
          }
          if (pathname === "/api/v1/latest_version") {
            return await handleStreamProxy(url, request);
          }
          const videoMatch = /^\/api\/v1\/videos\/([A-Za-z0-9_-]+)$/.exec(pathname);
          if (videoMatch) {
            return json(await handleVideo(videoMatch[1], url));
          }
          const playlistMatch = /^\/api\/v1\/playlists\/([A-Za-z0-9_-]+)$/.exec(pathname);
          if (playlistMatch) {
            return json(await handlePlaylist(playlistMatch[1], url));
          }
          const captionsMatch = /^\/api\/v1\/captions\/([A-Za-z0-9_-]+)$/.exec(pathname);
          if (captionsMatch) {
            return json(await handleCaptions(captionsMatch[1], url));
          }
          const channelLatestMatch = /^\/api\/v1\/channels\/([A-Za-z0-9_-]+)\/latest$/.exec(pathname);
          if (channelLatestMatch) {
            return json(await handleChannel(channelLatestMatch[1], url));
          }
          const channelMatch = /^\/api\/v1\/channels\/([A-Za-z0-9_-]+)$/.exec(pathname);
          if (channelMatch) {
            return json(await handleChannelInfo(channelMatch[1], url));
          }
          return json({ error: "Not found" }, 404);
        });
        response = withCors(workResult instanceof Response ? workResult : workResult);
      } catch (err: any) {
        const status = err instanceof BridgeError ? err.status : 500;
        console.error("[bridge]", status, err?.message || err);
        response = withCors(json({ error: String(err?.message || "Internal error") }, status));
      }
    }
  }

  const elapsedMs = Date.now() - startedAt;
  console.error(`[req] ${request.method} ${new URL(request.url).pathname} ${response.status} ${elapsedMs}ms ip=${clientIp(request, info)}`);
  return response;
});

if (Deno.env.get("WARM_MINTER") === "1") {
  initMinter().then(() => {
    console.error("[bridge] warm start complete");
  });
}

console.error(`[bridge] Ayn bridge v${BRIDGE_VERSION} listening on ${HOST}:${PORT}`);
console.error(
  `[bridge] cookie auth: ${YOUTUBE_COOKIE ? "enabled" : "disabled"}`
);
