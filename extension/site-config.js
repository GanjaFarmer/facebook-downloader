// site-config.js
// Centralized configuration for Facebook extension.

(function () {
  const SiteConfig = {
    SITE_NAME: "Facebook",
    POPUP_TITLE: "Facebook Video Downloader",
    activationHeading: "Get started in seconds",
    activationTitle: "Activate Facebook Video Downloader",
    AUTH: {
      baseUrl: "https://auth.serp.co",
      entitlement: "facebook-downloader",
      storagePrefix: "facebook-downloader",
      requiresCode: true,
    },
    WORKER_URL: "https://ghl-check-license-worker-v2.farleythecoder.workers.dev",
    GUMROAD_PRODUCT_ID: "",
    GH_LICENSE_ID: "",
    PRODUCT_URL: "https://serp.ly/facebook-downloader?utm_source=extension&utm_medium=in_app&utm_campaign=facebook-downloader",
    // Popup update notifier (GitHub releases)
    UPDATE_CHECK: {
      enabled: true,
      provider: "serp-store",
      productSlug: "facebook-video-downloader",
      repoOwner: "serpapps",
      repoName: "facebook-video-downloader",
      checkIntervalMs: 6 * 60 * 60 * 1000,
      requestTimeoutMs: 8000,
      releaseApiUrl: "https://serp.store/api/extensions/latest/facebook-video-downloader",
      releasePageUrl: "https://serp.store/account/products",
      fallbackApiUrl: "https://api.github.com/repos/serpapps/facebook-video-downloader/releases/latest",
      fallbackPageUrl: "https://github.com/serpapps/facebook-video-downloader/releases/latest"
    },
    LOG_LEVEL: "debug",
    LOG_MIRROR_TO_BG: true,
    AUTH_ENTITLEMENT_ALIASES: [],
    COLORS: {
      brandAccent: "#0A8FDC",
      brandAccentHover: "#066BA5",
      bgDark: "#0F1626",
      bgDarker: "#131D33",
      borderDark: "#2B3A5F",
      inputBorder: "#3A4E7E",
      textPrimary: "#F8FBFF",
      textMuted: "#93A7CC",
      textSubtle: "#B7C5E3",
      success: "#1FBF75",
      error: "#EB5757",
      info: "#2D9CDB",
      lightBg: "#ffffff",
      lightBorder: "#e9ecef",
      lightMutedText: "#6c757d",
      lightPanelBg: "#f8f9fa",
      lightMutedText2: "#95a5a6",
      darkTextStrong: "#17243D",
    },
  };

  function toCssVarName(colorKey = "") {
    return String(colorKey)
      .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
      .replace(/_/g, "-")
      .toLowerCase();
  }

  function applyThemeVariables(
    doc = typeof document !== "undefined" ? document : null,
    colors = SiteConfig.COLORS,
    styleId = "site-theme-vars"
  ) {
    if (!doc) return;
    try {
      if (doc.getElementById(styleId)) return;
      const styleElement = doc.createElement("style");
      styleElement.id = styleId;
      const cssVars = Object.entries(colors || {})
        .filter(([, value]) => value !== undefined && value !== null && String(value) !== "")
        .map(([key, value]) => `--${toCssVarName(key)}:${String(value)};`)
        .join("\n        ");
      styleElement.textContent = `:root{\n        ${cssVars}\n      }`;
      (doc.head || doc.documentElement).appendChild(styleElement);
    } catch {}
  }

  try {
    globalThis.SiteConfig = SiteConfig;
  } catch {}

  try {
    SiteConfig.AUTH_BASE_URL = SiteConfig.AUTH && SiteConfig.AUTH.baseUrl;
    SiteConfig.AUTH_ENTITLEMENT = SiteConfig.AUTH && SiteConfig.AUTH.entitlement;
    SiteConfig.AUTH_STORAGE_PREFIX = SiteConfig.AUTH && SiteConfig.AUTH.storagePrefix;
    SiteConfig.AUTH_ENTITLEMENT_ALIASES = Array.isArray(SiteConfig.AUTH_ENTITLEMENT_ALIASES)
      ? [...new Set(SiteConfig.AUTH_ENTITLEMENT_ALIASES.map((item) => String(item).trim()).filter(Boolean))]
      : [];
  } catch {}

  try {
    if (typeof document !== "undefined") {
      applyThemeVariables(document, SiteConfig.COLORS, "serp-auth-theme-vars");
    }
  } catch {}

  try {
    globalThis.applySiteThemeVariables = applyThemeVariables;
  } catch {}

  try {
    applyThemeVariables();
  } catch {}
})();
