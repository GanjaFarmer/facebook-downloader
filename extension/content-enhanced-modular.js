(function () {
  if (typeof globalThis !== "undefined" && globalThis.__FACEBOOK_CONTENT_SCRIPT_READY__) {
    return;
  }

  const logger = globalThis.sLogger || console;

  const FB_MEDIA_HOST_RE = /(fbcdn\.net|fbsbx\.com|scontent\.|cdninstagram\.com)/i;
  const ICON_PATH_RE = /\/emoji\.php|\/rsrc\.php|\/safe_image\.php/i;
  const VIDEO_MANIFEST_HINT_RE = /(?:dash_manifest|hls_playlist|\/manifest(?:[/?._-]|$)|\.m3u8(?:[?#]|$)|\.mpd(?:[?#]|$))/i;
  const VIDEO_TEXTLIKE_EXT_RE = /\.(?:txt|json|xml|vtt|srt)(?:[?#]|$)/i;
  const VIDEO_LINK_HINT_RE = /\/(?:reel|reels|videos?|watch|share\/v|share\/r)\b|[?&](?:v|video_id|story_fbid)=\d{5,}/i;
  const TRACKING_QUERY_PARAM_RE = /^(?:__cft__|__tn__|__xts__|fbclid|mibextid|notif_id|notif_t|ref|refsrc|acontext)$/i;
  const VIDEO_KEY_SCORE = Object.freeze({
    playable_url_quality_hd: 180,
    browser_native_hd_url: 170,
    playable_url: 155,
    browser_native_sd_url: 150,
    progressive_url: 140,
    playable_url_dash: 20,
    hls_playlist_url: -140,
    dash_manifest_url: -170,
    regex_media_url: 35,
    dom_video: 70,
  });
  const CACHE_KEY = "__FACEBOOK_ASSET_CACHE__";
  const expandedPostRoots = new WeakSet();

  function normalizeWhitespace(value) {
    return String(value || "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function decodeEscapedUrl(value) {
    if (!value) return null;

    let url = String(value).trim();
    if (!url) return null;

    url = url.replace(/^url\((.*)\)$/i, "$1").replace(/^['"]|['"]$/g, "");
    url = url.replace(/\\\//g, "/");
    url = url.replace(/&amp;/g, "&");
    url = url.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));

    try {
      url = new URL(url, window.location.href).toString();
    } catch {
      return null;
    }

    if (!/^https?:/i.test(url)) return null;
    return url;
  }

  function normalizeFacebookPermalink(value) {
    const decoded = decodeEscapedUrl(value);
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
      if (!/facebook\.com$/.test(host)) return parsed.toString();

      if (host !== "www.facebook.com") {
        parsed.hostname = "www.facebook.com";
      }

      parsed.hash = "";

      const keys = Array.from(parsed.searchParams.keys());
      keys.forEach((key) => {
        if (TRACKING_QUERY_PARAM_RE.test(key)) {
          parsed.searchParams.delete(key);
        }
      });

      if (parsed.pathname === "/watch/") {
        const watchId = parsed.searchParams.get("v");
        parsed.search = "";
        if (watchId) parsed.searchParams.set("v", watchId);
      }

      let pathname = parsed.pathname || "/";
      if (pathname.length > 1) pathname = pathname.replace(/\/+$/, "");
      parsed.pathname = pathname || "/";

      return parsed.toString();
    } catch (_) {
      return resolved;
    }
  }

  function toUniqueBy(items, keyFn) {
    const seen = new Set();
    const output = [];

    for (const item of items) {
      const key = keyFn(item);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      output.push(item);
    }

    return output;
  }

  function parseResolutionFromUrl(url) {
    const match = String(url || "").match(/(?:_|-)(\d{3,4})p(?:[_\-.]|$)/i);
    if (!match) return null;
    const height = Number(match[1]);
    if (!Number.isFinite(height)) return null;
    return `${height}p`;
  }

  function canonicalVideoUrlKey(url) {
    const decoded = decodeEscapedUrl(url);
    if (!decoded) return null;
    try {
      const parsed = new URL(decoded);
      const host = String(parsed.hostname || "").toLowerCase();
      const path = String(parsed.pathname || "");
      if (!host || !path) return decoded;
      if (FB_MEDIA_HOST_RE.test(host)) {
        return `${host}${path}`;
      }
      return decoded;
    } catch {
      return decoded;
    }
  }

  function numericResolution(qualityLabel) {
    const match = String(qualityLabel || "").match(/(\d{3,4})p/i);
    if (!match) return 0;
    const value = Number(match[1]);
    return Number.isFinite(value) ? value : 0;
  }

  function scoreVideoCandidate(url, key) {
    const decoded = decodeEscapedUrl(url);
    if (!decoded) return null;

    const lower = decoded.toLowerCase();
    if (VIDEO_TEXTLIKE_EXT_RE.test(lower)) return null;

    const isManifestLike = VIDEO_MANIFEST_HINT_RE.test(lower);
    const keyLower = String(key || "").toLowerCase();
    const quality = parseResolutionFromUrl(decoded);
    const qualityNum = numericResolution(quality);

    let score = 0;
    score += VIDEO_KEY_SCORE[keyLower] || 0;
    score += qualityNum / 8;
    if (/\.mp4(?:[?#]|$)/i.test(lower)) score += 90;
    if (FB_MEDIA_HOST_RE.test(lower)) score += 35;
    if (/facebook\.com/i.test(lower)) score += 10;
    if (isManifestLike) score -= 180;

    return {
      url: decoded,
      key: keyLower || null,
      quality,
      score,
      isManifestLike,
    };
  }

  function normalizeVideoCandidates(rawCandidates) {
    const scoredByUrl = new Map();

    for (const raw of rawCandidates || []) {
      if (!raw) continue;
      const scored = scoreVideoCandidate(raw.url, raw.key);
      if (!scored) continue;
      if (scored.score < -110) continue;

      const existing = scoredByUrl.get(scored.url);
      if (!existing || scored.score > existing.score) {
        scoredByUrl.set(scored.url, {
          ...scored,
          sourceKey: raw.key || scored.key || "unknown",
        });
      }
    }

    return Array.from(scoredByUrl.values()).sort((a, b) => b.score - a.score);
  }

  function collectInlineUrlsByKnownKeys(scriptText) {
    // Mirrors key families used by yt-dlp's Facebook extractor.
    const keyPattern = /"(playable_url_quality_hd|playable_url|playable_url_dash|browser_native_hd_url|browser_native_sd_url|progressive_url|hls_playlist_url|dash_manifest_url)"\s*:\s*"([^"]+)"/gi;
    const collected = [];
    const variants = [String(scriptText || ""), String(scriptText || "").replace(/\\"/g, '"')];

    variants.forEach((variant) => {
      keyPattern.lastIndex = 0;
      let match;
      while ((match = keyPattern.exec(variant)) !== null) {
        const raw = match[2];
        const decoded = decodeEscapedUrl(raw);
        if (!decoded) continue;
        collected.push({
          url: decoded,
          key: String(match[1] || ""),
        });
      }
    });

    return toUniqueBy(collected, (item) => `${item.key}:${item.url}`);
  }

  function isGenericFacebookVideoPermalink(value) {
    const url = decodeEscapedUrl(value);
    if (!url) return false;
    try {
      const parsed = new URL(url);
      const path = String(parsed.pathname || "").toLowerCase();

      if (path === "/reel" || path === "/reels") return true;
      if (path === "/videos" || path === "/video") return true;
      if (path === "/watch" && !parsed.searchParams.get("v")) return true;

      return false;
    } catch {
      return false;
    }
  }

  function readVideoIdFromElement(node) {
    if (!node || node.nodeType !== 1) return null;
    const raw =
      node.getAttribute?.("data-video-id") ||
      node.dataset?.videoId ||
      node.getAttribute?.("data-videoid") ||
      "";
    const value = String(raw || "").trim();
    return /^\d{5,}$/.test(value) ? value : null;
  }

  function elementCenterPoint(el) {
    if (!el || typeof el.getBoundingClientRect !== "function") return null;
    const rect = el.getBoundingClientRect();
    if (!Number.isFinite(rect?.left) || !Number.isFinite(rect?.top)) return null;
    return {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
    };
  }

  function pickClosestVideoIdInScope(scope, targetNode) {
    if (!scope || typeof scope.querySelectorAll !== "function") return null;
    const candidates = Array.from(scope.querySelectorAll("[data-video-id], [data-videoid]"))
      .map((el) => ({ el, id: readVideoIdFromElement(el) }))
      .filter((item) => item.id);
    if (!candidates.length) return null;
    if (candidates.length === 1) return candidates[0].id;

    const targetPoint = elementCenterPoint(targetNode);
    if (!targetPoint) return candidates[0].id;

    let bestId = candidates[0].id;
    let bestDistance = Number.POSITIVE_INFINITY;
    candidates.forEach((item) => {
      const point = elementCenterPoint(item.el);
      if (!point) return;
      const distance = Math.abs(targetPoint.x - point.x) + Math.abs(targetPoint.y - point.y);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestId = item.id;
      }
    });

    return bestId;
  }

  function findVideoIdInAncestorChain(node, maxDepth = 12) {
    let current = node && node.nodeType === 1 ? node : null;
    for (let depth = 0; depth < maxDepth && current; depth += 1) {
      const direct = readVideoIdFromElement(current);
      if (direct) return direct;

      // Reels often place data-video-id on a sibling overlay layer, not the video
      // node ancestry, so also inspect each near wrapper scope.
      if (depth <= 5) {
        const scoped = pickClosestVideoIdInScope(current, node);
        if (scoped) return scoped;
      }

      current = current.parentElement;
    }

    const root = findClosestAssetRoot(node);
    const scopedRootId = pickClosestVideoIdInScope(root, node);
    if (scopedRootId) return scopedRootId;

    return null;
  }

  function watchPermalinkFromVideoId(videoId) {
    const id = String(videoId || "").trim();
    if (!/^\d{5,}$/.test(id)) return null;
    return normalizeFacebookPermalink(`https://www.facebook.com/watch/?v=${id}`) || `https://www.facebook.com/watch/?v=${id}`;
  }

  function scoreVideoPermalink(url) {
    if (!url) return 0;

    let parsed = null;
    try {
      parsed = new URL(url);
    } catch {
      return 0;
    }

    const pathname = String(parsed.pathname || "").toLowerCase();
    const search = String(parsed.search || "").toLowerCase();

    if (pathname === "/reel" || pathname === "/reels") return 0;
    if (pathname === "/videos" || pathname === "/video") return 0;

    if (/\/reels?\/\d+/.test(pathname)) return 360;
    if (/\/reels?\//.test(pathname)) return 120;

    if (/\/videos?\/\d+/.test(pathname)) return 320;
    if (/\/videos?\//.test(pathname)) return 180;

    if (/\/share\/v\//.test(pathname)) return 250;
    if (/\/share\/r\//.test(pathname)) return 240;
    if ((pathname === "/watch" || pathname === "/watch/") && parsed.searchParams.get("v")) return 300;
    if (/story_fbid=\d{5,}/i.test(search)) return 220;
    if (/\/permalink\//.test(pathname)) return 160;
    if (/\/posts\//.test(pathname)) return 130;
    return 0;
  }

  function collectPermalinkCandidatesInRoot(root) {
    if (!root) return [];
    const anchors = Array.from(root.querySelectorAll("a[href]"));
    const candidates = [];
    const seen = new Set();

    anchors.forEach((anchor) => {
      const rawHref = anchor.getAttribute("href") || anchor.href || "";
      const normalized = normalizeFacebookPermalink(rawHref);
      if (!normalized || seen.has(normalized)) return;
      seen.add(normalized);

      const score = scoreVideoPermalink(normalized);
      candidates.push({
        url: normalized,
        score,
      });
    });

    candidates.sort((a, b) => b.score - a.score);
    return candidates;
  }

  function findNearestPermalink(root) {
    if (!root) return null;
    const candidates = collectPermalinkCandidatesInRoot(root);
    if (!candidates.length) return null;

    const scored = candidates.find((candidate) => candidate.score > 0);
    if (scored?.url) return scored.url;

    const generic = candidates.find((candidate) => {
      try {
        const parsed = new URL(candidate.url);
        const path = String(parsed.pathname || "").toLowerCase();
        const search = String(parsed.search || "").toLowerCase();
        return (
          /\/(?:posts|permalink|photos?|videos?|reels?|watch)\b/.test(path) ||
          /story_fbid=\d{5,}/.test(search)
        );
      } catch {
        return false;
      }
    });

    return generic?.url || null;
  }

  function findVideoLikeLinkInRoot(root) {
    if (!root) return null;
    const candidates = collectPermalinkCandidatesInRoot(root);
    if (!candidates.length) return null;

    const best = candidates[0];
    if (!best?.url) return null;
    if (best.score <= 0) return null;
    return best.url;
  }

  function findPermalinkInAncestorChain(node, maxDepth = 8) {
    let current = node && node.nodeType === 1 ? node : null;
    for (let depth = 0; depth < maxDepth && current; depth += 1) {
      // If the current ancestor is itself a link, prefer it. On reel rails each
      // card is often wrapped by <a href="/reel/..."> and querySelectorAll would
      // otherwise miss "self" and fall back to the first link in a larger container.
      if (typeof current.matches === "function" && current.matches("a[href]")) {
        const selfHref = current.getAttribute("href") || current.href || "";
        const selfPermalink = normalizeFacebookPermalink(selfHref);
        if (selfPermalink && !isGenericFacebookVideoPermalink(selfPermalink)) {
          return selfPermalink;
        }
      }

      const candidate = findVideoLikeLinkInRoot(current) || findNearestPermalink(current);
      if (candidate && !isGenericFacebookVideoPermalink(candidate)) return candidate;
      current = current.parentElement;
    }
    return null;
  }

  function normalizeStrongVideoPermalink(value) {
    const normalized = normalizeFacebookPermalink(value);
    if (!normalized) return null;
    if (isGenericFacebookVideoPermalink(normalized)) return null;
    return scoreVideoPermalink(normalized) > 0 ? normalized : null;
  }

  function findStrongVideoPermalinkForNode(node) {
    if (!node || node.nodeType !== 1) return null;

    const anchorFromNode = node.closest?.("a[href]");
    const fromNodeAnchor = normalizeStrongVideoPermalink(
      anchorFromNode?.getAttribute?.("href") || anchorFromNode?.href || ""
    );
    if (fromNodeAnchor) return fromNodeAnchor;

    let current = node;
    for (let depth = 0; depth < 6 && current; depth += 1) {
      const parent = current.parentElement;
      if (!parent) break;

      const siblings = Array.from(parent.children || []).filter((child) => child !== current);
      for (const sibling of siblings) {
        const siblingAnchor = sibling.matches?.("a[href]") ? sibling : sibling.querySelector?.("a[href]");
        const fromSibling = normalizeStrongVideoPermalink(
          siblingAnchor?.getAttribute?.("href") || siblingAnchor?.href || ""
        );
        if (fromSibling) return fromSibling;
      }

      current = parent;
    }

    return findPermalinkInAncestorChain(node, 10);
  }

  function fallbackVideoPermalink(root, nodeHint = null) {
    const strongHintPermalink = nodeHint ? findStrongVideoPermalinkForNode(nodeHint) : null;
    if (strongHintPermalink) return strongHintPermalink;

    const hintedVideoId = nodeHint ? findVideoIdInAncestorChain(nodeHint, 12) : null;
    if (hintedVideoId) {
      const watchPermalink = watchPermalinkFromVideoId(hintedVideoId);
      if (watchPermalink) return watchPermalink;
    }

    const current = normalizeFacebookPermalink(window.location.href);
    if (current) {
      try {
        const parsed = new URL(current);
        const path = String(parsed.pathname || "").toLowerCase();
        const watchId = parsed.searchParams.get("v") || parsed.searchParams.get("video_id");
        // On reel/watch permalink surfaces, prefer the canonical location URL over
        // broad in-root anchors to keep per-click targeting deterministic.
        if (/\/reels?\/\d+/.test(path) || (path === "/watch" && watchId) || /\/videos?\/\d+/.test(path)) {
          return current;
        }
      } catch (_) {}
    }

    const fromHint = nodeHint ? findPermalinkInAncestorChain(nodeHint, 8) : null;
    if (fromHint) return fromHint;

    const fromRoot = findVideoLikeLinkInRoot(root) || findNearestPermalink(root);
    if (fromRoot && !isGenericFacebookVideoPermalink(fromRoot)) return fromRoot;

    return null;
  }

  function rootHasVideoSignals(root) {
    if (!root) return false;
    if (root.querySelector("video")) return true;
    if (
      Array.from(root.querySelectorAll("a[href]")).some((anchor) => {
        const href = normalizeFacebookPermalink(anchor.getAttribute("href") || anchor.href || "");
        return href && VIDEO_LINK_HINT_RE.test(href);
      })
    ) {
      return true;
    }
    if (
      root.querySelector(
        "[aria-label*='video' i], [aria-label*='play' i], a[href*='/videos/'], a[href*='/reel/'], a[href*='/watch/'], a[href*='/share/v/'], a[href*='/share/r/'], a[href*='story_fbid=']"
      )
    ) {
      return true;
    }
    return false;
  }

  function getBestDirectVideoInRoot(root) {
    if (!root) return null;
    const video = root.querySelector("video");
    if (!video) return null;

    const candidates = [
      video.currentSrc,
      video.src,
      ...Array.from(video.querySelectorAll("source")).map((source) => source.src || source.getAttribute("src")),
    ];

    const normalized = normalizeVideoCandidates(
      candidates.map((value) => ({
        url: value,
        key: "dom_video",
      }))
    );
    const best = normalized.find((item) => !item.isManifestLike) || normalized[0] || null;
    if (!best?.url) return null;

    return {
      url: best.url,
      quality: best.quality || null,
      score: Number(best.score || 0),
      poster: decodeEscapedUrl(video.poster || "") || null,
    };
  }

  function collectVideosFromDom() {
    const assets = [];
    const pageTitle = document.title || "Facebook Video";

    const videos = Array.from(document.querySelectorAll("video"));
    videos.forEach((video, videoIndex) => {
      const candidates = [
        video.currentSrc,
        video.src,
        ...Array.from(video.querySelectorAll("source")).map((source) => source.src || source.getAttribute("src")),
      ];

      const root = video.closest("[role='article'], [data-pagelet*='FeedUnit'], div[aria-posinset]");
      const poster = decodeEscapedUrl(video.poster || "") || findPosterImageInRoot(root);
      const permalink = fallbackVideoPermalink(root, video);

      const normalized = normalizeVideoCandidates(
        candidates.map((value) => ({
          url: value,
          key: "dom_video",
        }))
      );

      normalized.forEach((candidate, urlIndex) => {
        assets.push({
          id: `video-dom-${videoIndex}-${urlIndex}`,
          type: "video",
          title: pageTitle,
          url: candidate.url,
          poster,
          permalink,
          quality: candidate.quality,
          score: candidate.score,
          source: "DOM video",
          pageUrl: window.location.href,
        });
      });
    });

    return assets;
  }

  function collectVideosFromInlineData() {
    const assets = [];
    const pageTitle = document.title || "Facebook Video";

    const scripts = Array.from(document.querySelectorAll("script"));
    const targetScripts = scripts.filter((script) => {
      const text = script.textContent || "";
      if (!text) return false;
      return (
        text.includes("videoDeliveryResponseResult") ||
        text.includes("dash_manifests") ||
        text.includes("playable_url") ||
        text.includes("video_sd_url") ||
        text.includes("video_hd_url")
      );
    });

    const mediaUrlPattern = /https?:\\\/\\\/[^"'\s<>]+?\.(?:mp4)[^"'\s<>]*/gi;
    const videoIdPattern = /video_id[^0-9]{0,32}(\d{5,})/gi;

    targetScripts.forEach((script, scriptIndex) => {
      const text = script.textContent || "";
      const rawCandidates = [];
      const keyMatches = collectInlineUrlsByKnownKeys(text);
      keyMatches.forEach((match) => {
        if (!match?.url) return;
        rawCandidates.push({ url: match.url, key: match.key || "inline_key", permalink: null });
      });

      const videoIdAnchors = [];
      videoIdPattern.lastIndex = 0;
      let idMatch;
      while ((idMatch = videoIdPattern.exec(text)) !== null) {
        videoIdAnchors.push({ index: idMatch.index, id: idMatch[1] });
        if (videoIdAnchors.length > 120) break;
      }

      const findNearestVideoId = (pos) => {
        if (!videoIdAnchors.length) return null;
        for (let i = videoIdAnchors.length - 1; i >= 0; i -= 1) {
          const entry = videoIdAnchors[i];
          if (entry.index <= pos) {
            return pos - entry.index <= 20000 ? entry.id : null;
          }
        }
        return null;
      };

      mediaUrlPattern.lastIndex = 0;
      let urlMatch;
      while ((urlMatch = mediaUrlPattern.exec(text)) !== null) {
        const decoded = decodeEscapedUrl(urlMatch[0]);
        if (!decoded) continue;
        if (!FB_MEDIA_HOST_RE.test(decoded)) continue;
        if (!/\.mp4(?:[?#]|$)/i.test(decoded)) continue;
        if (/baseurl/i.test(decoded)) continue;
        if (isSingleTrackDashUrl(decoded)) continue;

        const vid = findNearestVideoId(urlMatch.index);
        const permalink = vid ? watchPermalinkFromVideoId(vid) : null;
        rawCandidates.push({ url: decoded, key: "regex_media_url", permalink });

        if (rawCandidates.length > 120) break;
      }

      const scoredByUrl = new Map();
      for (const raw of rawCandidates) {
        const scored = scoreVideoCandidate(raw.url, raw.key);
        if (!scored) continue;
        if (scored.score < -110) continue;

        const existing = scoredByUrl.get(scored.url);
        if (!existing || scored.score > existing.score) {
          scoredByUrl.set(scored.url, {
            ...scored,
            sourceKey: raw.key || scored.key || "unknown",
            permalink: raw.permalink || existing?.permalink || null,
          });
        } else if (raw.permalink && !existing.permalink) {
          existing.permalink = raw.permalink;
        }
      }

      const combined = Array.from(scoredByUrl.values()).sort((a, b) => b.score - a.score).slice(0, 10);

      combined.forEach((match, matchIndex) => {
        const permalink = match.permalink ? normalizeFacebookPermalink(match.permalink) : null;
        assets.push({
          id: `video-inline-${scriptIndex}-${matchIndex}`,
          type: "video",
          title: pageTitle,
          url: match.url,
          poster: null,
          permalink,
          quality: match.quality,
          score: match.score,
          inlineKey: match.sourceKey || match.key || "manifest",
          source: `Inline ${match.sourceKey || match.key || "manifest"}`,
          pageUrl: window.location.href,
        });
      });
    });

    return assets;
  }

  // Facebook's page JSON keeps each video's muxed (video+audio) progressive files in an object
  // { dash_manifests, progressive_urls:[{progressive_url, metadata:{quality}}], ..., id:"<video id>" }.
  // Text-position heuristics (nearest "video_id") mislabel these and let single-track DASH files win,
  // so read them structurally and key each one to its own video id.
  function videoIdFromPermalink(value) {
    const url = decodeEscapedUrl(value);
    if (!url) return null;
    try {
      const parsed = new URL(url);
      const v = parsed.searchParams.get("v");
      if (v && /^\d{5,}$/.test(v)) return v;
      const m = parsed.pathname.match(/\/(?:videos|reel|reels)\/(?:[^/]*\/)?(\d{5,})(?:\/|$)/i);
      return m ? m[1] : null;
    } catch {
      return null;
    }
  }

  function isSingleTrackDashUrl(url) {
    try {
      const efg = new URL(url).searchParams.get("efg");
      if (!efg) return false;
      const json = JSON.parse(atob(efg.replace(/ /g, "+").replace(/-/g, "+").replace(/_/g, "/")));
      return /^dash_/i.test(String(json?.vencode_tag || ""));
    } catch {
      return false;
    }
  }

  function collectStructuredProgressiveVideos() {
    const byId = new Map();
    const pageTitle = document.title || "Facebook Video";
    const scripts = Array.from(document.querySelectorAll("script"));
    for (const script of scripts) {
      const text = script.textContent || "";
      if (!text.includes("progressive_urls")) continue;
      const trimmed = text.trim();
      if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) continue;
      let root;
      try {
        root = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const stack = [root];
      let visited = 0;
      while (stack.length && visited < 200000) {
        const node = stack.pop();
        visited += 1;
        if (!node || typeof node !== "object") continue;
        if (Array.isArray(node)) {
          for (const child of node) if (child && typeof child === "object") stack.push(child);
          continue;
        }
        const id = String(node.id ?? node.video_id ?? "");
        if (Array.isArray(node.progressive_urls) && /^\d{5,}$/.test(id)) {
          for (const entry of node.progressive_urls) {
            const url = decodeEscapedUrl(entry?.progressive_url);
            if (!url || entry?.failure_reason) continue;
            const hd = String(entry?.metadata?.quality || "").toUpperCase() === "HD";
            const current = byId.get(id);
            if (!current || (hd && !current.hd)) byId.set(id, { id, url, hd });
          }
        }
        for (const value of Object.values(node)) if (value && typeof value === "object") stack.push(value);
      }
    }
    const pageId = videoIdFromPermalink(window.location.href);
    return Array.from(byId.values()).map((item, index) => {
      const scored = scoreVideoCandidate(item.url, "progressive_url");
      return {
        id: `video-progressive-${item.id}`,
        type: "video",
        title: pageTitle,
        url: item.url,
        poster: null,
        permalink: watchPermalinkFromVideoId(item.id),
        videoId: item.id,
        quality: item.hd ? "HD" : "SD",
        score: Number(scored?.score || 0) + (item.hd ? 5 : 0) + (item.id === pageId ? 1000 : 0) - index,
        inlineKey: "progressive_url",
        source: "Inline progressive",
        pageUrl: window.location.href,
      };
    });
  }

  function collapseDuplicateVideos(items) {
    const byCanonical = new Map();

    for (const raw of items || []) {
      const canonicalKey =
        canonicalVideoUrlKey(raw?.url) ||
        (raw?.permalink ? `permalink:${String(raw.permalink).trim()}` : null);
      if (!canonicalKey) continue;
      const score =
        Number(raw.score || 0) +
        (raw.poster ? 60 : 0) +
        (raw.permalink ? 90 : 0) +
        (String(raw.source || "").startsWith("DOM") ? 40 : 0);

      const existing = byCanonical.get(canonicalKey);
      if (!existing || score > existing.__pickScore) {
        byCanonical.set(canonicalKey, {
          ...raw,
          __pickScore: score,
          __canonicalKey: canonicalKey,
        });
      }
    }

    return Array.from(byCanonical.values())
      .sort((a, b) => Number(b.__pickScore || 0) - Number(a.__pickScore || 0))
      .map((item) => {
        const copy = { ...item };
        delete copy.__pickScore;
        delete copy.__canonicalKey;
        return copy;
      });
  }

  function toImageEntry(img, indexHint = 0) {
    if (!img) return null;

    const rawUrl = img.currentSrc || img.src || img.getAttribute("src");
    const url = decodeEscapedUrl(rawUrl);
    if (!url) return null;
    if (!FB_MEDIA_HOST_RE.test(url)) return null;
    if (ICON_PATH_RE.test(url)) return null;

    const width = img.naturalWidth || img.width || 0;
    const height = img.naturalHeight || img.height || 0;
    if (width < 180 || height < 180) return null;

    return {
      el: img,
      url,
      width,
      height,
      area: width * height,
      alt: normalizeWhitespace(img.alt || ""),
      indexHint,
    };
  }

  function collectImageEntriesFromNodes(nodes, keyPrefix = "") {
    const output = [];
    const seen = new Set();

    (nodes || []).forEach((img, index) => {
      const entry = toImageEntry(img, index);
      if (!entry) return;
      const key = `${keyPrefix}${entry.url}`;
      if (seen.has(key)) return;
      seen.add(key);
      output.push(entry);
    });

    output.sort((a, b) => b.area - a.area);
    return output;
  }

  function collectImageEntriesInRoot(root) {
    if (!root) return [];
    return collectImageEntriesFromNodes(Array.from(root.querySelectorAll("img")), "root:");
  }

  function imageEntryToAsset(entry, root, source = "Image element") {
    if (!entry?.url) return null;
    return {
      id: `image-${entry.indexHint || 0}`,
      type: "image",
      title: document.title || "Facebook Image",
      url: entry.url,
      width: entry.width || 0,
      height: entry.height || 0,
      alt: entry.alt || "",
      permalink: findNearestPermalink(root),
      source,
      pageUrl: window.location.href,
    };
  }

  function findPosterImageInRoot(root) {
    const entries = collectImageEntriesInRoot(root);
    if (!entries.length) return null;

    let best = null;
    let bestScore = -Infinity;
    entries.forEach((entry) => {
      const ratio = entry.width > 0 ? entry.height / entry.width : 1;
      // Prefer landscape-ish post images (covers/reel posters) over profile-like crops.
      if (ratio > 2.2 || ratio < 0.35) return;

      const ratioDelta = Math.abs(ratio - 9 / 16);
      const score = entry.area - ratioDelta * 140000;
      if (score > bestScore) {
        best = entry;
        bestScore = score;
      }
    });

    return best?.url || entries[0]?.url || null;
  }

  function collectImageAssets() {
    const assets = [];
    const entries = collectImageEntriesFromNodes(Array.from(document.querySelectorAll("img")), "global:");
    entries.forEach((entry, index) => {
      entry.indexHint = index;
      const img = entry.el;
      const root = img.closest("[role='article'], [data-pagelet*='FeedUnit'], div[aria-posinset]");
      const asset = imageEntryToAsset(entry, root, "Image element");
      if (asset) assets.push(asset);
    });

    return assets;
  }

  function collectVideosFromFeedPermalinks() {
    const assets = [];
    const roots = Array.from(document.querySelectorAll("[role='article'], [data-pagelet*='FeedUnit'], div[aria-posinset]"));

    roots.forEach((root, index) => {
      const permalink = findVideoLikeLinkInRoot(root);
      if (!permalink) return;
      const permalinkScore = scoreVideoPermalink(permalink);
      if (permalinkScore <= 0) return;
      if (!rootHasVideoSignals(root) && permalinkScore < 220) return;

      const direct = getBestDirectVideoInRoot(root);
      const poster = direct?.poster || findPosterImageInRoot(root);
      const authorNode = root.querySelector("h2, h3, h4");
      const author = normalizeWhitespace(authorNode?.textContent || "");

      assets.push({
        id: `video-feed-${index}`,
        type: "video",
        title: author || document.title || "Facebook Video",
        url: direct?.url || null,
        poster,
        permalink,
        quality: direct?.quality || null,
        score: (direct ? 210 : 120) + Math.round(permalinkScore / 2) + (poster ? 50 : 0),
        source: direct ? "Feed permalink + DOM video" : "Feed permalink",
        pageUrl: window.location.href,
      });
    });

    return assets;
  }

  function isSeeMoreButtonText(text) {
    const value = normalizeWhitespace(text || "").toLowerCase();
    return value === "see more" || value === "see more...";
  }

  function expandSeeMoreInRoot(root) {
    if (!root || expandedPostRoots.has(root)) return;

    const candidates = Array.from(root.querySelectorAll("div[role='button'],span[role='button'],a[role='button'],button"));
    candidates.forEach((candidate) => {
      const text = candidate.innerText || candidate.textContent || "";
      if (!isSeeMoreButtonText(text)) return;

      try {
        candidate.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      } catch (_) {
        try {
          candidate.click();
        } catch (_) {}
      }
    });

    expandedPostRoots.add(root);
  }

  function collectPostTextFromRoot(root, options = {}) {
    if (!root) return "";
    if (options.expand !== false) {
      expandSeeMoreInRoot(root);
    }

    const nodes = Array.from(
      root.querySelectorAll(
        "[data-ad-preview='message'], [data-ad-comet-preview='message'], div[dir='auto'], span[dir='auto'], [data-ad-rendering-role='story_message']"
      )
    );

    const uniqueParts = [];
    const seen = new Set();
    for (const node of nodes) {
      const text = normalizeWhitespace(node.innerText || node.textContent || "");
      if (!text || text.length < 2) continue;
      if (isSeeMoreButtonText(text)) continue;
      if (seen.has(text)) continue;
      seen.add(text);
      uniqueParts.push(text);
    }

    const merged = uniqueParts.join("\n\n").trim();
    if (merged.length >= 20) return merged;

    const fallback = normalizeWhitespace(root.innerText || root.textContent || "");
    return fallback.length >= 20 ? fallback : "";
  }

  function collectTextAssets() {
    const assets = [];
    const roots = Array.from(document.querySelectorAll("[role='article'], [data-pagelet*='FeedUnit'], div[aria-posinset]"));

    roots.forEach((root, index) => {
      const text = collectPostTextFromRoot(root, { expand: true });
      if (text.length < 20) return;

      const permalink = findNearestPermalink(root);

      // Re-read once after expansion to capture lazy-rendered full post text.
      const settledText = collectPostTextFromRoot(root, { expand: false }) || text;
      const authorNode = root?.querySelector("h2, h3, h4");
      const author = normalizeWhitespace(authorNode?.textContent || "");

      assets.push({
        id: `text-${index}`,
        type: "text",
        title: author || "Facebook Post",
        text: settledText,
        permalink,
        source: "Post message",
        pageUrl: window.location.href,
      });
    });

    return toUniqueBy(assets, (item) => `${item.permalink || ""}:${item.text}`);
  }

  function extractFacebookAssets() {
    const domVideos = collectVideosFromDom();
    const feedPermalinkVideos = collectVideosFromFeedPermalinks();
    const inlineVideos = collectVideosFromInlineData();
    const structuredVideos = collectStructuredProgressiveVideos();
    const structuredIds = new Set(structuredVideos.map((item) => item.videoId));
    const otherVideos = [...domVideos, ...inlineVideos, ...feedPermalinkVideos].filter((item) => {
      if (item?.url && isSingleTrackDashUrl(item.url)) return false;
      const id = videoIdFromPermalink(item?.permalink);
      return !(id && structuredIds.has(id));
    });
    const collapsedVideos = collapseDuplicateVideos([...structuredVideos, ...otherVideos]);
    const contextualVideos = collapsedVideos.filter(
      (item) =>
        item?.poster ||
        item?.permalink ||
        String(item?.source || "").startsWith("DOM") ||
        String(item?.source || "").startsWith("Feed permalink")
    );
    const bareInlineVideos = collapsedVideos.filter(
      (item) =>
        !(
          item?.poster ||
          item?.permalink ||
          String(item?.source || "").startsWith("DOM") ||
          String(item?.source || "").startsWith("Feed permalink")
        )
    );
    const videos =
      contextualVideos.length >= 3
        ? [...contextualVideos, ...bareInlineVideos.slice(0, 8)]
        : collapsedVideos;
    const images = toUniqueBy(collectImageAssets(), (item) => item.url);
    const texts = collectTextAssets();

    return { videos, images, texts };
  }

  function makeEmptyCache() {
    return {
      seq: 1,
      videos: [],
      images: [],
      texts: [],
      seenVideoKeys: {},
      seenImageKeys: {},
      seenTextKeys: {},
    };
  }

  function getCache() {
    let cache = null;
    try {
      cache = globalThis[CACHE_KEY];
    } catch (_) {}

    if (!cache || typeof cache !== "object") {
      cache = makeEmptyCache();
      try {
        globalThis[CACHE_KEY] = cache;
      } catch (_) {}
    }

    return cache;
  }

  function resetCache() {
    const cache = makeEmptyCache();
    try {
      globalThis[CACHE_KEY] = cache;
    } catch (_) {}
    return cache;
  }

  function mergeVideoAssetsForCache(existing, incoming) {
    const base = { ...(existing || {}) };
    const next = { ...(incoming || {}) };

    const baseScore = Number(base.score || 0);
    const nextScore = Number(next.score || 0);
    const winner = nextScore > baseScore ? next : base;
    const loser = winner === next ? base : next;

    const merged = { ...loser, ...winner };
    if (loser.url && !winner.url) merged.url = loser.url;
    if (loser.permalink && !winner.permalink) merged.permalink = loser.permalink;
    if (loser.poster && !winner.poster) merged.poster = loser.poster;
    if (loser.quality && !winner.quality) merged.quality = loser.quality;
    if (base.title && (!next.title || next.title === document.title)) merged.title = base.title;
    if (base.source && String(base.source).startsWith("Feed permalink") && String(next.source || "").startsWith("Inline")) {
      merged.source = base.source;
    }

    merged.score = Math.max(baseScore, nextScore);
    return merged;
  }

  function findExistingVideoIndex(target, itemUrl, itemPermalink) {
    const incomingCanonicalUrl = canonicalVideoUrlKey(itemUrl);
    const incomingPermalink = normalizeFacebookPermalink(itemPermalink);

    for (let index = 0; index < target.length; index += 1) {
      const current = target[index];
      const currentCanonicalUrl = canonicalVideoUrlKey(current?.url || "");
      const currentPermalink = normalizeFacebookPermalink(current?.permalink || "");

      if (incomingPermalink && currentPermalink && incomingPermalink === currentPermalink) {
        return index;
      }
      if (incomingCanonicalUrl && currentCanonicalUrl && incomingCanonicalUrl === currentCanonicalUrl) {
        return index;
      }
    }

    return -1;
  }

  function addUniqueIntoCache(cache, keyMapName, listName, keyPrefix, items) {
    const seen = cache[keyMapName];
    const target = cache[listName];

    for (const rawItem of items || []) {
      const item = rawItem && typeof rawItem === "object" ? { ...rawItem } : null;
      if (!item) continue;

      let key = "";
      const extraSeenKeys = [];
      if (listName === "videos") {
        const url = decodeEscapedUrl(item.url || "");
        const permalink = normalizeFacebookPermalink(item.permalink || "");
        const urlKey = url ? `${keyPrefix}${url}` : "";
        const permalinkKey = permalink ? `${keyPrefix}permalink:${permalink}` : "";

        if (url) item.url = url;
        if (permalink) item.permalink = permalink;

        const existingIndex = findExistingVideoIndex(target, url, permalink);
        if (existingIndex >= 0) {
          target[existingIndex] = mergeVideoAssetsForCache(target[existingIndex], item);
          if (urlKey) seen[urlKey] = true;
          if (permalinkKey) seen[permalinkKey] = true;
          continue;
        }

        if (!urlKey && !permalinkKey) continue;
        key = permalinkKey || urlKey;
        if (seen[key]) continue;

        if (urlKey && urlKey !== key) extraSeenKeys.push(urlKey);
        if (permalinkKey && permalinkKey !== key) extraSeenKeys.push(permalinkKey);
      } else if (listName === "texts") {
        const text = normalizeWhitespace(item.text || "");
        if (!text) continue;
        key = `${keyPrefix}${item.permalink || ""}|${text}`;
      } else {
        const url = decodeEscapedUrl(item.url || "");
        if (url) {
          key = `${keyPrefix}${url}`;
          item.url = url;
        } else if (listName === "videos") {
          const permalink = decodeEscapedUrl(item.permalink || "") || String(item.permalink || "").trim();
          if (!permalink) continue;
          key = `${keyPrefix}permalink:${permalink}`;
          item.permalink = permalink;
          item.url = null;
        } else {
          continue;
        }
      }

      if (seen[key]) continue;
      seen[key] = true;
      extraSeenKeys.forEach((altKey) => {
        if (altKey) seen[altKey] = true;
      });

      item.id = item.id || `${listName}-${cache.seq++}`;
      target.push(item);
    }
  }

  function harvestIntoCache() {
    const cache = getCache();
    const extracted = extractFacebookAssets();

    addUniqueIntoCache(cache, "seenVideoKeys", "videos", "video:", extracted.videos);
    addUniqueIntoCache(cache, "seenImageKeys", "images", "image:", extracted.images);
    addUniqueIntoCache(cache, "seenTextKeys", "texts", "text:", extracted.texts);

    return cache;
  }

  function buildResponseFromCache(cache) {
    const videos = cache.videos
      .map((item) => ({ ...item }))
      .filter((item) => {
        if (!item) return false;
        if (item.permalink) return true;
        if (item.poster) return true;
        const source = String(item.source || "");
        if (source.startsWith("DOM")) return true;
        if (source.startsWith("Feed permalink")) return true;
        return false;
      });
    // The page's own video (watch/?v=, /videos/<id>, /reel/<id>) is listed first.
    const pageVideoId = videoIdFromPermalink(window.location.href);
    if (pageVideoId) {
      const own = videos.filter((item) => videoIdFromPermalink(item.permalink) === pageVideoId);
      if (own.length) videos.splice(0, videos.length, ...own, ...videos.filter((item) => !own.includes(item)));
    }
    const images = cache.images.map((item) => ({ ...item }));
    const texts = cache.texts.map((item) => ({ ...item }));

    return {
      success: true,
      assets: {
        page: {
          url: window.location.href,
          title: document.title || "Facebook",
        },
        counts: {
          videos: videos.length,
          images: images.length,
          texts: texts.length,
        },
        videos,
        images,
        texts,
      },
    };
  }

  function findClosestAssetRoot(node) {
    if (!node) return null;
    return (
      node.closest?.("[role='article'], [data-pagelet*='FeedUnit'], div[aria-posinset]") ||
      node.closest?.("main, section, article, div") ||
      node.parentElement ||
      null
    );
  }

  function findLargestImageInRoot(root) {
    return collectImageEntriesInRoot(root)[0]?.el || null;
  }

  function resolveImageAssetFromEntry(entry, root, sourceLabel = "Inline overlay button") {
    const asset = imageEntryToAsset(entry, root, sourceLabel);
    if (!asset) return null;
    asset.id = `image-inline-${String(entry.url).slice(-24)}`;
    return asset;
  }

  function resolveImageAssetsFromRoot(root) {
    const entries = collectImageEntriesInRoot(root);
    return entries
      .map((entry) => resolveImageAssetFromEntry(entry, root, "Inline per-image button"))
      .filter(Boolean);
  }

  function findBestTextInRoot(root) {
    return collectPostTextFromRoot(root);
  }

  function pickBestVideoAsset(candidates, permalink) {
    const scored = [];

    for (const raw of candidates || []) {
      if (!raw) continue;
      const meta = scoreVideoCandidate(raw.url, raw.inlineKey || raw.source || "");
      if (!meta) continue;

      let score = Number(meta.score || 0) + Number(raw.score || 0);
      if (permalink && raw.permalink && raw.permalink === permalink) score += 220;
      if (raw.pageUrl === window.location.href) score += 20;

      scored.push({
        ...raw,
        url: meta.url,
        quality: raw.quality || meta.quality,
        __score: score,
        __manifest: meta.isManifestLike,
      });
    }

    scored.sort((a, b) => b.__score - a.__score);
    return scored.find((item) => !item.__manifest) || scored[0] || null;
  }

  function posterHostPath(value) {
    const decoded = decodeEscapedUrl(value);
    if (!decoded) return null;
    try {
      const parsed = new URL(decoded);
      return `${parsed.hostname}${parsed.pathname}`;
    } catch {
      return decoded;
    }
  }

  function pickDirectVideoCandidateFromElement(video) {
    if (!video) return null;

    const candidates = [
      video.currentSrc,
      video.src,
      ...Array.from(video.querySelectorAll("source")).map((source) => source.src || source.getAttribute("src")),
    ];
    const directCandidates = normalizeVideoCandidates(
      candidates.map((value) => ({
        url: value,
        key: "dom_video",
      }))
    );
    return directCandidates.find((item) => !item.isManifestLike) || directCandidates[0] || null;
  }

  function resolveVideoAssetFromVideoElement(video, rootHint = null) {
    if (!video || !video.isConnected) return null;
    const root = rootHint || findClosestAssetRoot(video);
    if (!root) return null;

    const directBest = pickDirectVideoCandidateFromElement(video);
    const directUrl = directBest?.url || null;
    const hintedVideoId = findVideoIdInAncestorChain(video, 12) || null;
    const permalink = fallbackVideoPermalink(root, video);
    const poster = decodeEscapedUrl(video.poster || "") || findPosterImageInRoot(root);

    if (directUrl) {
      return {
        type: "video",
        title: document.title || "Facebook Video",
        url: directUrl,
        poster,
        permalink,
        quality: directBest?.quality || parseResolutionFromUrl(directUrl),
        source: "Inline per-video button",
        pageUrl: window.location.href,
      };
    }

    logger.info("Inline video resolved without direct URL", {
      videoId: hintedVideoId,
      permalink: permalink || null,
    });

    return resolveVideoAssetFromRoot(root, video);
  }

  function resolveVideoAssetFromRoot(root, preferredVideo = null) {
    if (!root) return null;
    const video =
      preferredVideo && preferredVideo.isConnected && root.contains(preferredVideo)
        ? preferredVideo
        : root.querySelector("video");
    if (!video) return null;

    const directBest = pickDirectVideoCandidateFromElement(video);
    let url = directBest?.url || null;

    const permalink = fallbackVideoPermalink(root, video);
    let poster = decodeEscapedUrl(video.poster || "") || findPosterImageInRoot(root);
    let source = "Inline overlay button";
    let quality = directBest?.quality || null;

    if (!url) {
      const cache = harvestIntoCache();
      const samePermalink = cache.videos.filter((item) => permalink && item.permalink === permalink);
      let best = pickBestVideoAsset(samePermalink, permalink);

      if (!best && !permalink) {
        const targetPosterKey = posterHostPath(poster || "");
        const samePoster = targetPosterKey
          ? cache.videos.filter((item) => posterHostPath(item?.poster || "") === targetPosterKey)
          : [];
        best = pickBestVideoAsset(samePoster, permalink);
      }

      logger.info("Inline video cache lookup", {
        permalink: permalink || null,
        samePermalinkCount: samePermalink.length,
        picked: Boolean(best?.url),
        pickedSource: best?.source || null,
      });

      url = best?.url || null;
      source = best?.source || source;
      quality = best?.quality || quality;
      poster = best?.poster || poster;
    }

    if (!url) {
      if (permalink) {
        // Return a targeted permalink asset so background can resolve it in a dedicated tab.
        return {
          type: "video",
          title: document.title || "Facebook Video",
          url: null,
          poster,
          permalink,
          quality: quality || null,
          source: "Inline overlay permalink",
          pageUrl: window.location.href,
        };
      }
      logger.warn("Inline video resolve returned no URL", { permalink: permalink || null });
      return null;
    }

    return {
      type: "video",
      title: document.title || "Facebook Video",
      url,
      poster,
      permalink,
      quality: quality || parseResolutionFromUrl(url),
      source,
      pageUrl: window.location.href,
    };
  }

  function visibleAreaOfElement(el) {
    if (!el || typeof el.getBoundingClientRect !== "function") return 0;
    const rect = el.getBoundingClientRect();
    const w = Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0));
    const h = Math.max(0, Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0));
    return w * h;
  }

  function resolvePrimaryVisibleVideoAsset() {
    const videos = Array.from(document.querySelectorAll("video")).filter((video) => video && video.isConnected);
    if (!videos.length) return null;

    const sorted = videos
      .map((video) => ({ video, area: visibleAreaOfElement(video) }))
      .sort((a, b) => b.area - a.area)
      .map((entry) => entry.video);

    for (const video of sorted) {
      const root = findClosestAssetRoot(video);
      const resolved = resolveVideoAssetFromVideoElement(video, root);
      if (resolved?.url || resolved?.permalink) {
        return resolved;
      }
    }

    return null;
  }

  function resolveVideoAssetByPermalink(permalink) {
    const target = normalizeFacebookPermalink(permalink) || String(permalink || "").trim();
    if (!target) return null;

    const targetId = videoIdFromPermalink(target);
    if (targetId) {
      const structured = collectStructuredProgressiveVideos().find((item) => item.videoId === targetId);
      if (structured?.url) return { ...structured, type: "video" };
    }

    const roots = Array.from(document.querySelectorAll("[role='article'], [data-pagelet*='FeedUnit'], div[aria-posinset]"));
    const matchingRoot =
      roots.find((root) => {
        const rootPermalink = normalizeFacebookPermalink(findVideoLikeLinkInRoot(root) || findNearestPermalink(root));
        return rootPermalink && (rootPermalink === target || rootPermalink.startsWith(target) || target.startsWith(rootPermalink));
      }) || null;

    if (matchingRoot) {
      const resolved = resolveVideoAssetFromRoot(matchingRoot);
      if (resolved?.url) {
        return resolved;
      }
    }

    const cache = harvestIntoCache();
    const matched =
      cache.videos.find((item) => normalizeFacebookPermalink(item?.permalink || "") === target && item?.url) ||
      cache.videos.find(
        (item) => {
          const itemPermalink = normalizeFacebookPermalink(item?.permalink || "");
          return itemPermalink && (itemPermalink.startsWith(target) || target.startsWith(itemPermalink)) && item?.url;
        }
      );
    if (matched?.url) {
      return { ...matched, type: "video" };
    }

    return null;
  }

  function resolveImageAssetFromRoot(root) {
    const entry = collectImageEntriesInRoot(root)[0];
    return resolveImageAssetFromEntry(entry, root, "Inline overlay button");
  }

  function resolveTextAssetFromRoot(root) {
    const text = findBestTextInRoot(root);
    if (!text) return null;

    const authorNode = root?.querySelector("h2, h3, h4");
    const author = normalizeWhitespace(authorNode?.textContent || "");

    return {
      type: "text",
      title: author || "Facebook Post",
      text,
      permalink: findNearestPermalink(root),
      source: "Inline overlay button",
      pageUrl: window.location.href,
    };
  }

  async function sendInlineDownload(asset, button, label) {
    const originalText = label;
    button.disabled = true;
    button.textContent = "Starting...";

    try {
      logger.info("Inline download request", {
        type: asset?.type,
        hasUrl: Boolean(asset?.url),
        permalink: asset?.permalink || null,
        source: asset?.source || null,
      });
      const response = await chrome.runtime.sendMessage({
        action: "downloadVideo",
        asset,
      });

      if (!response?.success) {
        throw new Error(response?.error || "Download failed.");
      }

      button.textContent = "Started";
      logger.info("Inline download started", {
        type: asset?.type,
        hasUrl: Boolean(asset?.url),
      });
    } catch (error) {
      button.textContent = "Failed";
      logger.error("Inline download failed", {
        type: asset?.type,
        hasUrl: Boolean(asset?.url),
        error: error?.message || String(error),
      });
    } finally {
      setTimeout(() => {
        button.disabled = false;
        button.textContent = originalText;
      }, 1200);
    }
  }

  async function sendInlineDownloads(assets, button, label) {
    const list = Array.isArray(assets) ? assets.filter(Boolean) : [];
    if (!list.length) {
      button.textContent = "Unavailable";
      setTimeout(() => {
        button.textContent = label;
      }, 900);
      return;
    }

    const originalText = label;
    button.disabled = true;
    button.textContent = "Starting...";

    let started = 0;
    let firstError = null;

    for (let index = 0; index < list.length; index += 1) {
      const asset = list[index];
      button.textContent = `Starting ${index + 1}/${list.length}...`;
      try {
        const response = await chrome.runtime.sendMessage({
          action: "downloadVideo",
          asset,
        });
        if (!response?.success) {
          throw new Error(response?.error || "Download failed.");
        }
        started += 1;
      } catch (error) {
        firstError = firstError || error;
      }
    }

    if (started > 0) {
      button.textContent = started === list.length ? "Started" : `Started ${started}/${list.length}`;
      logger.info("Inline multi-download started", {
        count: list.length,
        started,
      });
    } else {
      button.textContent = "Failed";
      logger.error("Inline multi-download failed", {
        count: list.length,
        error: firstError?.message || String(firstError || "Download failed"),
      });
    }

    setTimeout(() => {
      button.disabled = false;
      button.textContent = originalText;
    }, 1400);
  }

  function buildInlineButton(label, resolveAsset) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.title = label;
    button.style.pointerEvents = "auto";
    button.style.whiteSpace = "nowrap";

    button.addEventListener("click", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();

      logger.info("Inline button clicked", { label });

      let resolved = null;
      try {
        resolved = await resolveAsset(button, event);
      } catch (error) {
        logger.warn("Inline button resolve failed", {
          label,
          error: error?.message || String(error || "resolve failed"),
        });
        button.textContent = "Failed";
        setTimeout(() => {
          button.textContent = label;
        }, 900);
        return;
      }
      const assets = Array.isArray(resolved) ? resolved.filter(Boolean) : resolved ? [resolved] : [];
      if (!assets.length) {
        logger.warn("Inline button asset unavailable", { label });
        button.textContent = "Unavailable";
        setTimeout(() => {
          button.textContent = label;
        }, 900);
        return;
      }

      if (assets.length > 1) {
        await sendInlineDownloads(assets, button, label);
      } else {
        await sendInlineDownload(assets[0], button, label);
      }
    });

    return button;
  }

  function buildInlineImageIconButton(resolveAsset) {
    const button = buildInlineButton("⬇", resolveAsset);
    button.classList.add("facebook-inline-image-btn");
    button.title = "Download this image";
    button.style.padding = "4px 6px";
    button.style.minWidth = "28px";
    button.style.lineHeight = "1";
    return button;
  }

  function ensurePerImageButtons(root, imageEntries) {
    if (!root) return;

    const validUrls = new Set((imageEntries || []).map((entry) => entry.url).filter(Boolean));

    Array.from(root.querySelectorAll("button[data-skool-dl-btn='facebook-inline-image']")).forEach((button) => {
      const url = String(button.dataset.assetUrl || "");
      if (!url || !validUrls.has(url)) {
        button.remove();
      }
    });

    (imageEntries || []).forEach((entry) => {
      const img = entry?.el;
      if (!img || !img.isConnected) return;

      const wrapper = img.parentElement;
      if (!wrapper) return;

      const currentPosition = window.getComputedStyle(wrapper).position;
      if (currentPosition === "static" || !currentPosition) {
        wrapper.style.setProperty("position", "relative", "important");
      }

      let button = Array.from(
        wrapper.querySelectorAll("button[data-skool-dl-btn='facebook-inline-image']")
      ).find((candidate) => String(candidate.dataset.assetUrl || "") === entry.url);

      if (!button) {
        button = buildInlineImageIconButton(() => resolveImageAssetFromEntry(entry, root, "Inline per-image button"));
        button.setAttribute("data-skool-dl-btn", "facebook-inline-image");
        button.dataset.assetUrl = entry.url;
        button.style.setProperty("position", "absolute", "important");
        button.style.setProperty("right", "8px", "important");
        button.style.setProperty("bottom", "8px", "important");
        button.style.setProperty("z-index", "2147483647", "important");
        wrapper.appendChild(button);
      }
    });
  }

  function ensurePerVideoButtons(root, videoNodes) {
    if (!root) return;

    const videos = Array.isArray(videoNodes)
      ? videoNodes.filter((video) => video && video.isConnected)
      : Array.from(root.querySelectorAll("video")).filter((video) => video && video.isConnected);

    Array.from(root.querySelectorAll("button[data-skool-dl-btn='facebook-inline-video']")).forEach((button) => {
      button.remove();
    });

    const wrapped = new WeakSet();
    videos.forEach((video) => {
      const wrapper = video.parentElement;
      if (!wrapper) return;
      if (wrapped.has(wrapper)) return;
      wrapped.add(wrapper);

      const currentPosition = window.getComputedStyle(wrapper).position;
      if (currentPosition === "static" || !currentPosition) {
        wrapper.style.setProperty("position", "relative", "important");
      }

      const button = buildInlineButton("Download video", (clickedButton) => {
        const liveWrapper = clickedButton?.parentElement || wrapper;
        const liveVideo = liveWrapper?.querySelector("video") || video;
        if (!liveVideo || !liveVideo.isConnected) return null;
        const liveRoot = findClosestAssetRoot(liveVideo) || root;
        const strongPermalink =
          findStrongVideoPermalinkForNode(clickedButton) ||
          findStrongVideoPermalinkForNode(liveVideo) ||
          null;

        const resolved = resolveVideoAssetFromVideoElement(liveVideo, liveRoot);
        if (resolved) {
          if (strongPermalink) resolved.permalink = strongPermalink;
          return resolved;
        }

        if (!strongPermalink) return null;
        return {
          type: "video",
          title: document.title || "Facebook Video",
          url: null,
          poster: decodeEscapedUrl(liveVideo.poster || "") || findPosterImageInRoot(liveRoot),
          permalink: strongPermalink,
          quality: null,
          source: "Inline per-video button permalink",
          pageUrl: window.location.href,
        };
      });
      button.setAttribute("data-skool-dl-btn", "facebook-inline-video");
      button.style.setProperty("position", "absolute", "important");
      button.style.setProperty("right", "8px", "important");
      button.style.setProperty("top", "8px", "important");
      button.style.setProperty("z-index", "2147483647", "important");
      wrapper.appendChild(button);
      keepVideoButtonClearOfPostButtons(button, root);
    });
  }

  // The post-level buttons sit at the post's top-right corner. On watch pages the video starts at that
  // corner too, so they covered "Download video" and a click saved the post text instead of the video.
  // When they overlap, move the video button down to just below the post buttons.
  function keepVideoButtonClearOfPostButtons(button, root) {
    const container = root?.querySelector?.("div[data-skool-dl-btn='facebook-inline']");
    if (!container || !button?.isConnected) return;
    const a = container.getBoundingClientRect();
    const b = button.getBoundingClientRect();
    if (!a.width || !a.height || !b.width || !b.height) return;
    const overlaps = b.left < a.right && b.right > a.left && b.top < a.bottom && b.bottom > a.top;
    if (!overlaps) return;
    const top = Number.parseFloat(button.style.getPropertyValue("top")) || 8;
    button.style.setProperty("top", `${Math.ceil(top + (a.bottom - b.top) + 6)}px`, "important");
  }

  function ensureOverlayForRoot(root) {
    if (!root || !root.isConnected) return;

    const videoNodes = Array.from(root.querySelectorAll("video")).filter((video) => video && video.isConnected);
    const hasVideo = videoNodes.length > 0;
    const imageEntries = collectImageEntriesInRoot(root);
    const hasImage = imageEntries.length > 0;
    const hasText = Boolean(findBestTextInRoot(root));

    let container = root.querySelector("div[data-skool-dl-btn='facebook-inline']");
    if (!hasVideo && !hasImage && !hasText) {
      container?.remove();
      ensurePerImageButtons(root, []);
      ensurePerVideoButtons(root, []);
      return;
    }

    const imageKey = imageEntries
      .slice(0, 4)
      .map((entry) => String(entry.url || "").slice(-32))
      .join("~");
    const signature = `v${videoNodes.length}-i${imageEntries.length}-${imageKey}-${hasText ? "t1" : "t0"}`;
    if (container && container.dataset.sig === signature) {
      ensurePerImageButtons(root, imageEntries);
      ensurePerVideoButtons(root, videoNodes);
      return;
    }

    if (!container) {
      container = document.createElement("div");
      container.setAttribute("data-skool-dl-btn", "facebook-inline");
      container.style.setProperty("position", "absolute", "important");
      container.style.setProperty("top", "8px", "important");
      container.style.setProperty("right", "8px", "important");
      container.style.setProperty("z-index", "2147483647", "important");
      container.style.setProperty("pointer-events", "auto", "important");
      container.style.setProperty("display", "flex", "important");
      container.style.setProperty("gap", "6px", "important");
      container.style.setProperty("flex-wrap", "wrap", "important");
      container.style.setProperty("max-width", "80%", "important");
      root.appendChild(container);
    } else {
      container.innerHTML = "";
    }

    const currentPosition = window.getComputedStyle(root).position;
    if (currentPosition === "static" || !currentPosition) {
      root.style.setProperty("position", "relative", "important");
    }
    container.dataset.sig = signature;

    if (hasImage) {
      if (imageEntries.length > 1) {
        container.appendChild(
          buildInlineButton(`Download images (${imageEntries.length})`, () => resolveImageAssetsFromRoot(root))
        );
      } else {
        container.appendChild(buildInlineButton("Download image", () => resolveImageAssetFromRoot(root)));
      }
    }
    if (hasText) {
      container.appendChild(buildInlineButton("Save text", () => resolveTextAssetFromRoot(root)));
    }

    ensurePerImageButtons(root, imageEntries);
    ensurePerVideoButtons(root, videoNodes);
  }

  function refreshInlineButtons() {
    const roots = new Set();

    Array.from(document.querySelectorAll("[role='article'], [data-pagelet*='FeedUnit'], div[aria-posinset]")).forEach((root) =>
      roots.add(root)
    );
    Array.from(document.querySelectorAll("video, img")).forEach((el) => {
      const root = findClosestAssetRoot(el);
      if (root) roots.add(root);
    });

    roots.forEach((root) => ensureOverlayForRoot(root));
  }

  function setupInlineButtons() {
    if (globalThis.__FACEBOOK_INLINE_BUTTONS_READY__) return;
    globalThis.__FACEBOOK_INLINE_BUTTONS_READY__ = true;

    let timer = null;
    const scheduleRefresh = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        try {
          refreshInlineButtons();
        } catch (error) {
          logger.warn("refreshInlineButtons failed", error?.message || String(error));
        }
      }, 150);
    };

    scheduleRefresh();

    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type !== "childList" || mutation.addedNodes.length === 0) continue;
        const hasMeaningfulNode = Array.from(mutation.addedNodes).some((node) => {
          if (!(node instanceof Element)) return true;
          if (node.matches?.("div[data-skool-dl-btn='facebook-inline']")) return false;
          if (node.closest?.("div[data-skool-dl-btn='facebook-inline']")) return false;
          if (node.matches?.("button[data-skool-dl-btn='facebook-inline-image']")) return false;
          if (node.closest?.("button[data-skool-dl-btn='facebook-inline-image']")) return false;
          if (node.matches?.("button[data-skool-dl-btn='facebook-inline-video']")) return false;
          if (node.closest?.("button[data-skool-dl-btn='facebook-inline-video']")) return false;
          return true;
        });
        if (!hasMeaningfulNode) continue;
        scheduleRefresh();
        break;
      }
    });

    const observeNow = () => {
      try {
        observer.observe(document.body, { childList: true, subtree: true });
      } catch (_) {}
    };

    if (document.body) {
      observeNow();
    } else {
      document.addEventListener("DOMContentLoaded", observeNow, { once: true });
    }
  }

  async function triggerPageDownload(url, filename) {
    const decoded = decodeEscapedUrl(url);
    if (!decoded) {
      throw new Error("Invalid URL for page-side download.");
    }

    let href = decoded;
    let objectUrl = null;
    try {
      const response = await fetch(decoded, {
        method: "GET",
        credentials: "include",
        cache: "no-store",
        redirect: "follow",
      });
      if (response.ok) {
        const blob = await response.blob();
        if (blob && blob.size > 0 && typeof URL?.createObjectURL === "function") {
          objectUrl = URL.createObjectURL(blob);
          href = objectUrl;
        }
      }
    } catch (error) {
      logger.warn("Page-side fetch fallback failed; using direct URL", {
        host: (() => {
          try {
            return new URL(decoded).hostname;
          } catch {
            return null;
          }
        })(),
        error: error?.message || String(error),
      });
    }

    const anchor = document.createElement("a");
    anchor.href = href;
    anchor.target = "_blank";
    anchor.rel = "noopener noreferrer";
    anchor.download = String(filename || "").split("/").pop() || "";
    anchor.style.display = "none";

    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();

    if (objectUrl) {
      setTimeout(() => {
        try {
          URL.revokeObjectURL(objectUrl);
        } catch (_) {}
      }, 30000);
    }
    return true;
  }

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    try {
      const action = request?.action;
      if (action === "resetFacebookAssetCache") {
        const cache = resetCache();
        sendResponse(buildResponseFromCache(cache));
        return true;
      }

      if (action === "downloadAssetInPage") {
        void triggerPageDownload(request?.url, request?.filename)
          .then(() => sendResponse({ success: true }))
          .catch((error) => sendResponse({ success: false, error: error?.message || String(error) }));
        return true;
      }

      if (action === "resolveVideoAssetByPermalink") {
        const asset = resolveVideoAssetByPermalink(request?.permalink);
        sendResponse({ success: Boolean(asset), asset: asset || null });
        return true;
      }

      if (action === "resolvePrimaryVisibleVideoAsset") {
        const asset = resolvePrimaryVisibleVideoAsset();
        sendResponse({ success: Boolean(asset), asset: asset || null });
        return true;
      }

      if (action !== "extractFacebookAssets") {
        return false;
      }

      const cache = harvestIntoCache();
      sendResponse(buildResponseFromCache(cache));
    } catch (error) {
      logger.error("extractFacebookAssets failed", error);
      sendResponse({ success: false, error: error?.message || String(error) });
    }

    return true;
  });

  try {
    globalThis.__FACEBOOK_CONTENT_SCRIPT_READY__ = true;
  } catch (_) {}

  try {
    harvestIntoCache();
  } catch (_) {}
  try {
    setupInlineButtons();
  } catch (_) {}

  logger.info("Facebook content script ready");
})();
