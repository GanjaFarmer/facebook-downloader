import "./site-config.js";

function stableTrialIntentValue(value) {
  if (value == null) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value).trim();
  }
  return '';
}

function hashTrialIntentKey(input) {
  const text = String(input || 'download');
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function collectTrialIntentParts(value, parts = []) {
  if (!value || parts.length >= 8) return parts;
  if (typeof value === 'string') {
    parts.push(value);
    return parts;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 4)) collectTrialIntentParts(item, parts);
    return parts;
  }
  if (typeof value !== 'object') return parts;
  const keys = [
    'assetKey', 'downloadIntentId', 'videoId', 'id', 'postId', 'mediaId', 'itemId',
    'url', 'downloadUrl', 'videoUrl', 'src', 'permalink', 'pageUrl', 'title', 'filename', 'fileName',
  ];
  for (const key of keys) {
    const part = stableTrialIntentValue(value[key]);
    if (part) parts.push(part);
    if (parts.length >= 8) return parts;
  }
  for (const key of ['asset', 'videoInfo', 'embedInfo', 'selectedFormat', 'format', 'playlistVideo']) {
    if (value[key]) collectTrialIntentParts(value[key], parts);
    if (parts.length >= 8) return parts;
  }
  return parts;
}

// Authorization is never cached or shared between executions: every execution builds a fresh
// context (with its own downloadIntentId) and calls the auth boundary. assetKey only describes
// the asset; it must never be used as a client-side authorization grant.
function buildTrialDownloadAccessContext(...sources) {
  const parts = [];
  for (const source of sources) collectTrialIntentParts(source, parts);
  const rawKey = parts.filter(Boolean).join('|').slice(0, 1000) || ('download|' + Date.now());
  const assetKey = 'asset:' + hashTrialIntentKey(rawKey);
  return {
    downloadIntentId: 'intent:' + assetKey + ':' + Date.now().toString(36) + ':' + Math.random().toString(36).slice(2, 8),
    assetKey,
    operationType: 'download',
    metadata: { source: 'extension-background' },
    // The detector's provider name (videoInfo / embedInfo .platform) for the download funnel's source
    // field; Auth maps it to a slug and the site's own player to "native". Never sent to /trial/*.
    downloadSource:
      sources
        .map((s) => (s && typeof s === 'object' ? s.platform || s.videoInfo?.platform || s.video?.platform || s.embedInfo?.platform : null))
        .find((value) => typeof value === 'string' && value.trim()) || null,
  };
}

async function ensureTrialDownloadAccess(...sources) {
  const context = buildTrialDownloadAccessContext(...sources);
  if (globalThis.Auth?.ensureDownloadAccess) {
    return trialReservationTracker.holdAccess(await globalThis.Auth.ensureDownloadAccess(withTrialReservation(context)));
  }
  if (globalThis.Auth?.checkActivationStatus) {
    const status = await globalThis.Auth.checkActivationStatus();
    if (!status?.isActivated) throw new Error('Please sign in to continue.');
    return { ok: true, mode: status?.mode || null, remaining: status?.remaining ?? null, ...context };
  }
  throw new Error('Auth is not available.');
}
import "./logger.js";
import "./auth.js";
import { createTrialReservationTracker, withTrialReservation } from './trial-reservation.js';
// Settles serp-auth trial reservations on Chrome's own download outcome (trial-reservation.js).
const trialReservationTracker = createTrialReservationTracker();
// trial:early-release:start
// Early-failure release (owner decision 2026-10-27). ensureTrialDownloadAccess() opens an
// access-scoped trial hold that the next Chrome file this extension creates settles. A download that
// failed before Chrome created any file used to keep that hold until the 3 h sweep.
// withTrialEarlyRelease(access, work) runs the download work for that access. When the work throws,
// the hold is released through settleApp() only if no Chrome download at all was created since the
// work started (checked again after TRIAL_EARLY_RELEASE_SETTLE_MS, because Chrome reports a new file
// a moment after it starts) and the error is not a timeout (work that timed out may still finish
// and create its file). settleApp() itself releases only while the hold has no Chrome file. Anything
// else stays with Chrome and the sweep (success-only charging, one charge per file).
const TRIAL_EARLY_RELEASE_SETTLE_MS = 3000;
const TRIAL_EARLY_RELEASE_LATE_WORK = /time[sd]?[\s-]*out|did not respond|no response/i;
let trialChromeDownloadsCreated = 0;
try {
  chrome.downloads.onCreated.addListener(() => { trialChromeDownloadsCreated += 1; });
} catch (_) {}
function releaseTrialAccessIfNoFile(access, createdBefore, error) {
  if (!access || typeof access !== 'object') return;
  const message = String((error && error.message) || error || '');
  if (TRIAL_EARLY_RELEASE_LATE_WORK.test(message)) return;
  const outcome = /cancel/i.test(message) ? 'cancelled' : 'failed';
  const release = () => {
    if (trialChromeDownloadsCreated !== createdBefore) return;
    try {
      const appId = 'trial-release:' + (access.downloadIntentId || access.reservationId || Date.now().toString(36));
      if (trialReservationTracker.linkAccess(access, appId)) void trialReservationTracker.settleApp(appId, outcome);
    } catch (_) {}
  };
  const timer = setTimeout(release, TRIAL_EARLY_RELEASE_SETTLE_MS);
  if (timer && typeof timer === 'object' && typeof timer.unref === 'function') timer.unref();
}
async function withTrialEarlyRelease(access, work) {
  const createdBefore = trialChromeDownloadsCreated;
  try {
    return await work();
  } catch (error) {
    releaseTrialAccessIfNoFile(access, createdBefore, error);
    throw error;
  }
}
// trial:early-release:end

try {
  if (!globalThis.__serpAuthListenerInstalled) {
    globalThis.__serpAuthListenerInstalled = true;
    globalThis.Auth?.registerAuthMessageListener?.();
  }
} catch (_) {}

const logger = globalThis.sLogger || console;

try {
  const map = { none: "silent", error: "error", warn: "warn", log: "info", info: "info", debug: "debug" };
  const level = map[String(globalThis.SiteConfig?.LOG_LEVEL || "").toLowerCase()];
  if (level && typeof logger.setLevel === "function") {
    logger.setLevel(level);
  }
} catch (_) {}

const objectUrlByDownloadId = new Map();
const mediaDownloadContextById = new Map();
const FACEBOOK_DNR_RULE_IDS = [42001, 42002, 42003];
const NON_BINARY_MEDIA_EXTENSIONS = new Set(["txt", "json", "xml", "vtt", "srt", "m3u8", "mpd"]);
const FB_TRACKING_QUERY_PARAM_RE = /^(?:__cft__|__tn__|__xts__|fbclid|mibextid|notif_id|notif_t|ref|refsrc|acontext)$/i;

async function ensureFacebookDnrRules() {
  if (!chrome.declarativeNetRequest?.updateDynamicRules) {
    logger.warn("DNR API unavailable; skipping Facebook header rules.");
    return;
  }

  const refererValue = "https://www.facebook.com/";
  const originValue = "https://www.facebook.com";

  const addRules = [
    {
      id: 42001,
      priority: 1,
      action: {
        type: "modifyHeaders",
        requestHeaders: [
          { header: "origin", operation: "set", value: originValue },
          { header: "referer", operation: "set", value: refererValue },
        ],
      },
      condition: {
        requestDomains: ["fbcdn.net", "fbsbx.com", "cdninstagram.com"],
        resourceTypes: ["media", "xmlhttprequest", "main_frame", "other"],
      },
    },
    {
      id: 42002,
      priority: 1,
      action: {
        type: "modifyHeaders",
        requestHeaders: [
          { header: "origin", operation: "set", value: originValue },
          { header: "referer", operation: "set", value: refererValue },
        ],
      },
      condition: {
        urlFilter: "||scontent.",
        resourceTypes: ["media", "xmlhttprequest", "main_frame", "other"],
      },
    },
    {
      id: 42003,
      priority: 1,
      action: {
        type: "modifyHeaders",
        requestHeaders: [
          { header: "origin", operation: "set", value: originValue },
          { header: "referer", operation: "set", value: refererValue },
        ],
      },
      condition: {
        requestDomains: ["facebook.com"],
        resourceTypes: ["xmlhttprequest", "media", "other"],
      },
    },
  ];

  try {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: FACEBOOK_DNR_RULE_IDS,
      addRules,
    });
    logger.info("Facebook DNR header rules installed", { ruleCount: addRules.length });
  } catch (error) {
    logger.warn("Failed to install Facebook DNR header rules", errorMessage(error));
  }
}

function sanitizeFilenamePart(value, fallback = "facebook-asset", maxLen = 64) {
  const cleaned = String(value || "")
    .replace(/[\\/:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return fallback;
  return cleaned.slice(0, maxLen);
}

function clampFilenameLength(path, maxLen = 180) {
  const value = String(path || "");
  if (value.length <= maxLen) return value;

  const extMatch = value.match(/(\.[a-z0-9]{2,5})$/i);
  const ext = extMatch ? extMatch[1] : "";
  const withoutExt = ext ? value.slice(0, -ext.length) : value;
  return `${withoutExt.slice(0, Math.max(24, maxLen - ext.length))}${ext}`;
}

function decodeEscapedUrl(url) {
  if (!url) return null;

  let out = String(url).trim();
  out = out.replace(/\\\//g, "/");
  out = out.replace(/&amp;/g, "&");
  out = out.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));

  try {
    out = new URL(out).toString();
  } catch {
    return null;
  }

  if (!/^https?:/i.test(out)) return null;
  return out;
}

function normalizeFacebookPermalink(url) {
  const decoded = decodeEscapedUrl(url);
  if (!decoded) return null;

  let resolved = decoded;
  try {
    const parsed = new URL(decoded);
    const host = String(parsed.hostname || "").toLowerCase();
    if ((host === "l.facebook.com" || host === "lm.facebook.com") && parsed.pathname === "/l.php") {
      const wrapped = parsed.searchParams.get("u");
      const unwrapped = decodeEscapedUrl(wrapped);
      if (unwrapped) resolved = unwrapped;
    }
  } catch (_) {}

  try {
    const parsed = new URL(resolved);
    const host = String(parsed.hostname || "").toLowerCase();
    if (/facebook\.com$/.test(host)) {
      parsed.hostname = "www.facebook.com";
    }
    parsed.hash = "";

    Array.from(parsed.searchParams.keys()).forEach((key) => {
      if (FB_TRACKING_QUERY_PARAM_RE.test(key)) parsed.searchParams.delete(key);
    });

    if (parsed.pathname === "/watch/") {
      const watchId = parsed.searchParams.get("v");
      parsed.search = "";
      if (watchId) parsed.searchParams.set("v", watchId);
    }

    if (parsed.pathname.length > 1) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, "");
    }

    return parsed.toString();
  } catch {
    return resolved;
  }
}

function canonicalFacebookPermalinkKey(url) {
  const normalized = normalizeFacebookPermalink(url);
  if (!normalized) return null;

  try {
    const parsed = new URL(normalized);
    const path = String(parsed.pathname || "").toLowerCase();

    const watchId = parsed.searchParams.get("v") || parsed.searchParams.get("video_id");
    if (watchId) return `watch:${watchId}`;

    const storyFbid = parsed.searchParams.get("story_fbid");
    if (storyFbid) return `story:${storyFbid}`;

    let match = path.match(/\/reels?\/(\d+)/i);
    if (match) return `reel:${match[1]}`;

    match = path.match(/\/videos?\/(\d+)/i);
    if (match) return `video:${match[1]}`;

    match = path.match(/\/groups\/(\d+)\/posts\/(\d+)/i);
    if (match) return `group-post:${match[1]}:${match[2]}`;

    match = path.match(/\/posts\/(\d+)/i);
    if (match) return `post:${match[1]}`;

    match = path.match(/\/share\/[vr]\/([a-z0-9_-]+)/i);
    if (match) return `share:${match[1]}`;

    return `${parsed.hostname}${path}`;
  } catch {
    return normalized;
  }
}

function extensionFromUrl(url, fallback = "bin") {
  try {
    const pathname = new URL(url).pathname;
    const match = pathname.match(/\.([a-z0-9]{2,5})$/i);
    if (match) return match[1].toLowerCase();
  } catch {}
  return fallback;
}

function normalizeMediaExtension(ext, assetType) {
  const normalized = String(ext || "").toLowerCase();
  if (!normalized) return assetType === "video" ? "mp4" : "jpg";

  if (assetType === "video") {
    if (NON_BINARY_MEDIA_EXTENSIONS.has(normalized)) {
      return "mp4";
    }
    return normalized;
  }

  if (assetType === "image") {
    if (["jpg", "jpeg", "png", "webp", "gif", "avif"].includes(normalized)) {
      return normalized;
    }
    return "jpg";
  }

  return normalized;
}

function inferAssetType(asset) {
  const rawType = String(asset?.type || "").toLowerCase();
  const url = decodeEscapedUrl(asset?.url);
  const hasText = typeof asset?.text === "string" && asset.text.trim().length > 0;

  if (url) {
    const lower = url.toLowerCase();
    if (/\.(?:jpe?g|png|gif|webp|avif)(?:[?#]|$)/i.test(lower)) {
      return "image";
    }
    return "video";
  }

  if (rawType === "image" || rawType === "video" || rawType === "text") {
    return rawType;
  }

  return hasText ? "text" : "video";
}

function normalizeRequestedAsset(asset) {
  const normalized = { ...(asset || {}) };
  normalized.type = inferAssetType(normalized);
  return normalized;
}

function buildFilenameForAsset(asset) {
  const sourceLabel = sanitizeFilenamePart(asset?.source || "facebook", "facebook", 42);
  const title = sanitizeFilenamePart(asset?.title || asset?.author || "facebook", "facebook", 80);

  if (asset?.type === "text") {
    return clampFilenameLength(`Facebook Downloader/${sourceLabel}/${title}.txt`);
  }

  const url = decodeEscapedUrl(asset?.url);
  const inferred = extensionFromUrl(url || "", asset?.type === "video" ? "mp4" : "jpg");
  const ext = normalizeMediaExtension(inferred, asset?.type);
  return clampFilenameLength(`Facebook Downloader/${sourceLabel}/${title}.${ext}`);
}

function buildTextDocument(asset) {
  const lines = [];
  const title = String(asset?.title || "Facebook Post Text");
  const text = String(asset?.text || "").trim();
  const permalink = String(asset?.permalink || "").trim();

  lines.push(title);
  lines.push("=".repeat(Math.max(8, Math.min(80, title.length))));
  lines.push("");

  if (permalink) {
    lines.push(`Post URL: ${permalink}`);
    lines.push("");
  }

  lines.push(text || "(No text content)");
  lines.push("");
  lines.push(`Saved from: ${asset?.pageUrl || "Facebook"}`);
  lines.push(`Saved at: ${new Date().toISOString()}`);

  return lines.join("\n");
}

function hostFromUrl(url) {
  try {
    return new URL(String(url || "")).hostname;
  } catch {
    return null;
  }
}

function summarizeAsset(asset) {
  return {
    type: String(asset?.type || "unknown"),
    title: String(asset?.title || "").slice(0, 80),
    hasUrl: Boolean(asset?.url),
    host: hostFromUrl(asset?.url),
    hasPermalink: Boolean(asset?.permalink),
    hasText: typeof asset?.text === "string" && asset.text.trim().length > 0,
  };
}

function errorMessage(error) {
  return error?.message || String(error || "Unknown error");
}

async function startObjectUrlDownload(blob, filename, reason) {
  if (typeof URL?.createObjectURL !== "function") {
    throw new Error("URL.createObjectURL is not a function");
  }

  const objectUrl = URL.createObjectURL(blob);
  try {
    const downloadId = await chrome.downloads.download({
      url: objectUrl,
      filename,
      conflictAction: "uniquify",
      saveAs: false,
    });
    objectUrlByDownloadId.set(downloadId, objectUrl);
    logger.info("Object URL download started", {
      downloadId,
      reason,
      filename,
      bytes: blob?.size || 0,
    });
    return downloadId;
  } catch (error) {
    try {
      URL.revokeObjectURL(objectUrl);
    } catch (_) {}
    throw error;
  }
}

async function blobToDataUrl(blob) {
  return await new Promise((resolve, reject) => {
    try {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(reader.error || new Error("Failed to convert blob to data URL."));
      reader.readAsDataURL(blob);
    } catch (error) {
      reject(error);
    }
  });
}

async function startBlobDownload(blob, filename, reason) {
  if (typeof URL?.createObjectURL === "function") {
    return await startObjectUrlDownload(blob, filename, reason);
  }

  const dataUrl = await blobToDataUrl(blob);
  const downloadId = await chrome.downloads.download({
    url: dataUrl,
    filename,
    conflictAction: "uniquify",
    saveAs: false,
  });
  logger.info("Blob download started via data URL", {
    downloadId,
    reason,
    filename,
    bytes: blob?.size || 0,
  });
  return downloadId;
}

function buildTextDataUrl(text) {
  return `data:text/plain;charset=utf-8,${encodeURIComponent(String(text || ""))}`;
}

function resolveTabId(sender, request) {
  if (request?.tabId && Number.isInteger(request.tabId)) {
    return request.tabId;
  }
  if (sender?.tab?.id && Number.isInteger(sender.tab.id)) {
    return sender.tab.id;
  }
  return null;
}

async function getActiveTabId() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs?.[0]?.id ?? null;
}

async function ensureActivated() {
  const auth = globalThis.Auth;
  if (!auth?.checkActivationStatus) return;

  const status = await auth.checkActivationStatus();
  if (!status?.isActivated) {
    throw new Error("Please activate Facebook Downloader before scanning pages.");
  }
}

async function ensureDownloadAccess(...sources) {
  const auth = globalThis.Auth;

  if (auth?.ensureDownloadAccess) {
    return await ensureTrialDownloadAccess(...sources);
  }

  const status = await auth?.checkActivationStatus?.();
  if (!status?.isActivated) {
    throw new Error("Please activate Facebook Downloader before downloading.");
  }

  return { ok: true, mode: status?.mode || null, remaining: status?.remaining ?? null };
}

function isNoReceiverError(error) {
  const message = error?.message || String(error || "");
  return (
    message.includes("Receiving end does not exist") ||
    message.includes("Could not establish connection")
  );
}

async function ensureFacebookContentScript(tabId) {
  const tab = await chrome.tabs.get(tabId);
  const url = String(tab?.url || "");
  const isFacebookPage = /^https:\/\/([a-z0-9-]+\.)?facebook\.com\//i.test(url);

  if (!isFacebookPage) {
    throw new Error("Open a Facebook page before scanning.");
  }

  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["content-enhanced-modular.js"],
  });
}

async function sendToTab(tabId, payload) {
  try {
    return await chrome.tabs.sendMessage(tabId, payload);
  } catch (error) {
    if (isNoReceiverError(error)) {
      // Tab may have been open before extension install/update; inject and retry once.
      await ensureFacebookContentScript(tabId);
      await new Promise((resolve) => setTimeout(resolve, 80));
      return await chrome.tabs.sendMessage(tabId, payload);
    }
    throw error;
  }
}

function pickBestResolvedVideo(assets, targetPermalink, assetHint = {}, options = {}) {
  const list = Array.isArray(assets) ? assets : [];
  const target = normalizeFacebookPermalink(targetPermalink || "");
  const targetKey = canonicalFacebookPermalinkKey(target);
  const strictMatch = options?.strictMatch !== false;
  const titleHint = String(assetHint?.title || "").toLowerCase().trim();
  const posterHint = decodeEscapedUrl(assetHint?.poster || "");
  const posterHintHostPath = posterHint
    ? (() => {
        try {
          const p = new URL(posterHint);
          return `${p.hostname}${p.pathname}`;
        } catch {
          return posterHint;
        }
      })()
    : null;

  const scored = [];
  for (const raw of list) {
    const url = decodeEscapedUrl(raw?.url || "");
    if (!url) continue;

    const permalink = normalizeFacebookPermalink(raw?.permalink || "");
    const permalinkKey = canonicalFacebookPermalinkKey(permalink);
    const source = String(raw?.source || "");
    const title = String(raw?.title || "").toLowerCase();
    const quality = String(raw?.quality || "");
    const poster = decodeEscapedUrl(raw?.poster || "");
    const posterHostPath = poster
      ? (() => {
          try {
            const p = new URL(poster);
            return `${p.hostname}${p.pathname}`;
          } catch {
            return poster;
          }
        })()
      : null;

    let score = Number(raw?.score || 0);
    if (targetKey && permalinkKey && targetKey === permalinkKey) score += 540;
    if (target && permalink === target) score += 420;
    if (target && permalink && (permalink.startsWith(target) || target.startsWith(permalink))) score += 300;
    if (posterHintHostPath && posterHostPath && posterHintHostPath === posterHostPath) score += 260;
    if (source.startsWith("DOM")) score += 120;
    if (source.startsWith("Feed permalink")) score += 90;
    if (quality) score += 20;
    if (titleHint && title.includes(titleHint)) score += 40;

    scored.push({ score, asset: { ...raw, url, permalink: permalink || raw?.permalink || null } });
  }

  scored.sort((a, b) => b.score - a.score);
  const best = scored[0]?.asset || null;
  if (!best) return null;

  // Avoid returning an unrelated video when we had a target permalink and no meaningful match.
  if (strictMatch && (targetKey || target || posterHintHostPath)) {
    const bestPermalink = normalizeFacebookPermalink(best.permalink || "");
    const bestPermalinkKey = canonicalFacebookPermalinkKey(bestPermalink);
    const bestPoster = decodeEscapedUrl(best.poster || "");
    const bestPosterHostPath = bestPoster
      ? (() => {
          try {
            const p = new URL(bestPoster);
            return `${p.hostname}${p.pathname}`;
          } catch {
            return bestPoster;
          }
        })()
      : null;

    const keyMatch = Boolean(targetKey && bestPermalinkKey && targetKey === bestPermalinkKey);
    const permalinkMatch = Boolean(
      target && bestPermalink && (bestPermalink === target || bestPermalink.startsWith(target) || target.startsWith(bestPermalink))
    );
    const posterMatch = Boolean(posterHintHostPath && bestPosterHostPath && posterHintHostPath === bestPosterHostPath);

    if (!keyMatch && !permalinkMatch && !posterMatch) {
      return null;
    }
  }

  return best;
}

async function waitForTabComplete(tabId, timeoutMs = 18000) {
  const existing = await chrome.tabs.get(tabId);
  if (existing?.status === "complete") return;

  await new Promise((resolve, reject) => {
    let done = false;
    let timer = null;

    const finish = (error) => {
      if (done) return;
      done = true;
      try {
        chrome.tabs.onUpdated.removeListener(onUpdated);
        chrome.tabs.onRemoved.removeListener(onRemoved);
      } catch (_) {}
      if (timer) clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };

    const onUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId !== tabId) return;
      if (changeInfo?.status === "complete") finish();
    };

    const onRemoved = (removedTabId) => {
      if (removedTabId !== tabId) return;
      finish(new Error("Temporary permalink tab closed before load completed."));
    };

    timer = setTimeout(() => finish(new Error("Timed out while loading permalink tab.")), timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
  });
}

async function resolveVideoViaPermalinkTab(permalink, assetHint = {}) {
  const normalizedPermalink = normalizeFacebookPermalink(permalink);
  if (!normalizedPermalink) return null;

  let tempTabId = null;
  try {
    const tempTab = await chrome.tabs.create({
      url: normalizedPermalink,
      active: false,
    });
    tempTabId = tempTab?.id ?? null;
    if (!tempTabId) return null;

    await waitForTabComplete(tempTabId);

    // Some Facebook "share" URLs redirect to canonical reel/watch URLs; prefer the final URL for matching.
    const loadedTab = await chrome.tabs.get(tempTabId);
    const targetPermalink =
      normalizeFacebookPermalink(loadedTab?.url || "") || normalizedPermalink;

    await ensureFacebookContentScript(tempTabId);
    await sendToTab(tempTabId, { action: "resetFacebookAssetCache" });

    const primary = await sendToTab(tempTabId, { action: "resolvePrimaryVisibleVideoAsset" });
    if (primary?.success && primary?.asset?.url) {
      logger.info("resolveVideoViaPermalinkTab result", {
        permalink: targetPermalink,
        candidateCount: 1,
        matched: true,
        source: primary?.asset?.source || "Primary visible video",
      });
      return { ...primary.asset, type: "video" };
    }

    let extracted = await sendToTab(tempTabId, { action: "extractFacebookAssets" });
    let list = extracted?.assets?.videos || [];
    let best = pickBestResolvedVideo(list, targetPermalink, assetHint, { strictMatch: true });

    if (!best?.url) {
      await new Promise((resolve) => setTimeout(resolve, 900));
      const primaryRetry = await sendToTab(tempTabId, { action: "resolvePrimaryVisibleVideoAsset" });
      if (primaryRetry?.success && primaryRetry?.asset?.url) {
        logger.info("resolveVideoViaPermalinkTab result", {
          permalink: targetPermalink,
          candidateCount: 1,
          matched: true,
          source: primaryRetry?.asset?.source || "Primary visible video (retry)",
        });
        return { ...primaryRetry.asset, type: "video" };
      }
      extracted = await sendToTab(tempTabId, { action: "extractFacebookAssets" });
      list = extracted?.assets?.videos || [];
      best = pickBestResolvedVideo(list, targetPermalink, assetHint, { strictMatch: true });
    }

    logger.info("resolveVideoViaPermalinkTab result", {
      permalink: targetPermalink,
      candidateCount: Array.isArray(list) ? list.length : 0,
      matched: Boolean(best?.url),
      source: best?.source || null,
    });

    return best || null;
  } catch (error) {
    logger.warn("resolveVideoViaPermalinkTab failed", {
      permalink: normalizedPermalink,
      error: errorMessage(error),
    });
    return null;
  } finally {
    if (tempTabId) {
      try {
        await chrome.tabs.remove(tempTabId);
      } catch (_) {}
    }
  }
}

async function tryPageSideDownload(tabId, mediaUrl, filename) {
  if (!tabId) return null;
  try {
    return await sendToTab(tabId, {
      action: "downloadAssetInPage",
      url: mediaUrl,
      filename,
    });
  } catch (error) {
    logger.warn("Page-side download fallback failed", {
      tabId,
      host: hostFromUrl(mediaUrl),
      error: errorMessage(error),
    });
    return null;
  }
}

function resolveReferrer(asset, context) {
  return String(
    asset?.permalink ||
      asset?.pageUrl ||
      context?.pageUrl ||
      "https://www.facebook.com/"
  );
}

async function fetchMediaBlob(mediaUrl, referrer) {
  const response = await fetch(mediaUrl, {
    method: "GET",
    credentials: "include",
    cache: "no-store",
    redirect: "follow",
    referrer,
    referrerPolicy: "strict-origin-when-cross-origin",
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText || ""}`.trim());
  }

  const blob = await response.blob();
  if (!blob || blob.size <= 0) {
    throw new Error("Fetched media response was empty.");
  }

  return blob;
}

async function handleExtractFacebookAssets(request, sender) {
  await ensureActivated();

  let tabId = resolveTabId(sender, request);
  if (!tabId) {
    tabId = await getActiveTabId();
  }

  if (!tabId) {
    throw new Error("No active tab found.");
  }

  if (request?.resetCache) {
    await sendToTab(tabId, { action: "resetFacebookAssetCache" });
  }

  const response = await sendToTab(tabId, { action: "extractFacebookAssets" });
  if (!response?.success) {
    throw new Error(response?.error || "Could not extract Facebook assets from this page.");
  }

  return response;
}

async function startDownload(asset, context = {}) {
  const filename = buildFilenameForAsset(asset);
  const summary = summarizeAsset(asset);
  const referrer = resolveReferrer(asset, context);
  logger.info("Starting download", {
    ...summary,
    filename,
  });

  if (asset?.type === "text") {
    const textPayload = buildTextDocument(asset);
    const downloadId = await chrome.downloads.download({
      url: buildTextDataUrl(textPayload),
      filename,
      conflictAction: "uniquify",
      saveAs: false,
    });
    logger.info("Text download started via data URL", {
      downloadId,
      filename,
      chars: textPayload.length,
    });
    return downloadId;
  }

  let mediaUrl = decodeEscapedUrl(asset?.url);
  let resolvedAsset = asset;
  if (!mediaUrl && asset?.type === "video" && asset?.permalink && context?.tabId) {
    try {
      const resolved = await sendToTab(context.tabId, {
        action: "resolveVideoAssetByPermalink",
        permalink: asset.permalink,
      });
      if (resolved?.success && resolved?.asset?.url) {
        resolvedAsset = { ...asset, ...resolved.asset, type: "video" };
        mediaUrl = decodeEscapedUrl(resolvedAsset.url);
        logger.info("Resolved video URL from permalink", {
          tabId: context.tabId,
          hasUrl: Boolean(mediaUrl),
          permalink: resolvedAsset.permalink || asset.permalink || null,
          source: resolvedAsset.source || null,
        });
      } else {
        logger.warn("Could not resolve video URL from permalink on page", {
          tabId: context.tabId,
          permalink: asset.permalink || null,
        });
      }
    } catch (resolveError) {
      logger.warn("resolveVideoAssetByPermalink failed", {
        tabId: context.tabId,
        permalink: asset.permalink || null,
        error: errorMessage(resolveError),
      });
    }
  }
  if (!mediaUrl && asset?.type === "video" && context?.tabId && !asset?.permalink) {
    try {
      const primary = await sendToTab(context.tabId, { action: "resolvePrimaryVisibleVideoAsset" });
      if (primary?.success && primary?.asset?.url) {
        resolvedAsset = { ...asset, ...primary.asset, type: "video" };
        mediaUrl = decodeEscapedUrl(resolvedAsset.url);
        logger.info("Resolved video URL from primary visible video", {
          tabId: context.tabId,
          hasUrl: Boolean(mediaUrl),
          permalink: resolvedAsset.permalink || asset.permalink || null,
          source: resolvedAsset.source || null,
        });
      }
    } catch (error) {
      logger.warn("resolvePrimaryVisibleVideoAsset failed", {
        tabId: context.tabId,
        error: errorMessage(error),
      });
    }
  }
  if (!mediaUrl && asset?.type === "video" && asset?.permalink) {
    const fromPermalinkTab = await resolveVideoViaPermalinkTab(asset.permalink, asset);
    if (fromPermalinkTab?.url) {
      resolvedAsset = { ...asset, ...fromPermalinkTab, type: "video" };
      mediaUrl = decodeEscapedUrl(resolvedAsset.url);
      logger.info("Resolved video URL via permalink tab", {
        hasUrl: Boolean(mediaUrl),
        permalink: resolvedAsset.permalink || asset.permalink || null,
        source: resolvedAsset.source || null,
      });
    }
  }
  if (!mediaUrl) {
    logger.error("No media URL after all resolution attempts", {
      type: asset?.type || null,
      permalink: asset?.permalink || null,
      title: String(asset?.title || "").slice(0, 120),
      tabId: context?.tabId ?? null,
    });
    throw new Error("Invalid media URL.");
  }

  logger.info("Final media URL selected", {
    type: resolvedAsset?.type || asset?.type || null,
    host: hostFromUrl(mediaUrl),
    pathTail: (() => {
      try {
        const parsed = new URL(mediaUrl);
        const segments = String(parsed.pathname || "").split("/").filter(Boolean);
        return segments.slice(-2).join("/");
      } catch {
        return null;
      }
    })(),
    permalinkKey: canonicalFacebookPermalinkKey(resolvedAsset?.permalink || asset?.permalink || ""),
    source: resolvedAsset?.source || asset?.source || null,
  });

  try {
    const downloadId = await chrome.downloads.download({
      url: mediaUrl,
      filename,
      conflictAction: "uniquify",
      saveAs: false,
    });
    mediaDownloadContextById.set(downloadId, {
      tabId: context?.tabId ?? null,
      mediaUrl,
      filename,
      referrer,
      pageUrl: context?.pageUrl ?? asset?.pageUrl ?? null,
      retriedAuthFetch: false,
      retriedInPage: false,
    });
    logger.info("Direct media download started", {
      downloadId,
      host: hostFromUrl(mediaUrl),
      filename,
    });
    return downloadId;
  } catch (directError) {
    logger.warn("Direct media download failed, attempting authenticated blob fallback", {
      host: hostFromUrl(mediaUrl),
      filename,
      error: errorMessage(directError),
    });

    try {
      const blob = await fetchMediaBlob(mediaUrl, referrer);
      return await startBlobDownload(blob, filename, "auth-fetch-fallback");
    } catch (fallbackError) {
      const pageResult = await tryPageSideDownload(context?.tabId ?? null, mediaUrl, filename);
      if (pageResult?.success) {
        logger.info("Download delegated to page-side fallback", {
          tabId: context?.tabId ?? null,
          host: hostFromUrl(mediaUrl),
        });
        return null;
      }
      throw new Error(
        `Download failed (direct: ${errorMessage(directError)}; fallback: ${errorMessage(fallbackError)})`
      );
    }
  }
}

async function handleDownloadVideo(request, sender) {
  const originalAsset = request?.asset || request?.videoInfo || request?.embedInfo;
  if (!originalAsset || typeof originalAsset !== "object") {
    throw new Error("No downloadable asset provided.");
  }
  const asset = normalizeRequestedAsset(originalAsset);
  const tabId = resolveTabId(sender, request);
  logger.info("downloadVideo request received", { ...summarizeAsset(asset), tabId });

  const access = await ensureDownloadAccess(asset, originalAsset, request);
  logger.info("downloadVideo access granted", {
    mode: access?.mode || null,
    remaining: access?.remaining ?? null,
  });
  const downloadId = await withTrialEarlyRelease(access, () => startDownload(asset, { tabId, pageUrl: sender?.tab?.url || null }));

  return {
    success: true,
    downloadId,
    access,
    message: "Download started.",
  };
}

chrome.downloads.onChanged.addListener((delta) => {
  if (!delta?.id || !delta?.state?.current) return;
  if (delta.state.current !== "complete" && delta.state.current !== "interrupted") return;

  if (delta.state.current === "interrupted") {
    try {
      chrome.downloads.search({ id: delta.id }, (results) => {
        const info = results?.[0] || {};
        logger.error("Chrome download interrupted", {
          id: delta.id,
          urlHost: hostFromUrl(info.url || ""),
          filename: info.filename || null,
          error: info.error || null,
          canResume: info.canResume ?? null,
          bytesReceived: info.bytesReceived ?? null,
          totalBytes: info.totalBytes ?? null,
        });

        const context = mediaDownloadContextById.get(delta.id);
        if (!context) return;
        if (String(info.error || "") !== "SERVER_FORBIDDEN") {
          mediaDownloadContextById.delete(delta.id);
          return;
        }

        const runPageRetry = () => {
          if (context.retriedInPage) return;
          context.retriedInPage = true;
          mediaDownloadContextById.set(delta.id, context);
          void tryPageSideDownload(context.tabId, context.mediaUrl, context.filename).then((pageResult) => {
            if (pageResult?.success) {
              logger.info("Recovered download via page-side retry after interruption", {
                id: delta.id,
                tabId: context.tabId,
                host: hostFromUrl(context.mediaUrl),
              });
            } else {
              logger.warn("Page-side retry after interruption did not succeed", {
                id: delta.id,
                tabId: context.tabId,
                host: hostFromUrl(context.mediaUrl),
              });
            }
          });
        };

        if (!context.retriedAuthFetch) {
          context.retriedAuthFetch = true;
          mediaDownloadContextById.set(delta.id, context);
          void (async () => {
            try {
              const blob = await fetchMediaBlob(context.mediaUrl, context.referrer || "https://www.facebook.com/");
              const retriedId = await startBlobDownload(blob, context.filename, "auth-fetch-retry-after-interrupt");
              logger.info("Recovered download via auth-fetch retry after interruption", {
                id: delta.id,
                retriedId,
                host: hostFromUrl(context.mediaUrl),
              });
            } catch (retryError) {
              logger.warn("Auth-fetch retry after interruption failed", {
                id: delta.id,
                host: hostFromUrl(context.mediaUrl),
                error: errorMessage(retryError),
              });
              runPageRetry();
            } finally {
              mediaDownloadContextById.delete(delta.id);
            }
          })();
          return;
        }

        runPageRetry();
        mediaDownloadContextById.delete(delta.id);
      });
    } catch (_) {}
  }

  const objectUrl = objectUrlByDownloadId.get(delta.id);
  if (objectUrl) {
    objectUrlByDownloadId.delete(delta.id);
    try {
      URL.revokeObjectURL(objectUrl);
    } catch (_) {}
  }

  if (delta.state.current === "complete") {
    mediaDownloadContextById.delete(delta.id);
  }
});

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  const action = request?.action;

  if (action === "extractFacebookAssets") {
    handleExtractFacebookAssets(request, sender)
      .then((result) => sendResponse(result))
      .catch((error) => {
        logger.error("extractFacebookAssets failed", error);
        sendResponse({ success: false, error: error?.message || String(error) });
      });
    return true;
  }

  if (action === "downloadVideo") {
    handleDownloadVideo(request, sender)
      .then((result) => sendResponse(result))
      .catch((error) => {
        logger.error("downloadVideo failed", {
          error: errorMessage(error),
          stack: error?.stack || null,
        });
        sendResponse({ success: false, error: errorMessage(error) });
      });
    return true;
  }

  if (action === "checkDownloadStatus") {
    sendResponse({ success: true, inProgress: false });
    return false;
  }

  return false;
});

logger.info("Facebook Downloader background worker initialized");
void ensureFacebookDnrRules();
