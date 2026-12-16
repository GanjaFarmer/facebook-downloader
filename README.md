# Facebook Downloader

A Chromium Manifest V3 extension (`v4.0.19`) that saves videos, photos, and the caption text from Facebook posts you can see in your feed, on Pages, in Groups, and on individual post or Watch pages.

## Install

- **Chrome, Edge, Brave, Opera, Vivaldi:** [Chrome Web Store](https://chromewebstore.google.com/detail/pdokjpcbeijlhbbmilcikbodplhcndjh)
- **Firefox:** [Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/facebook-downloader-serp/)
- **Manual install:** `facebook-downloader-v4.0.19.zip` from [GitHub Releases](https://github.com/GanjaFarmer/facebook-downloader/releases) — see *Loading Unpacked Locally*.

## How Facebook Media Is Captured

Facebook serves feed video from `*.fbcdn.net` as separate progressive and DASH renditions. The content script scans posts already rendered on the page and pairs each post with the media URLs Facebook loaded for it, so you pick from the post itself instead of hunting for links.

Photos are fetched at the largest size Facebook has delivered to the page, and the post's caption can be saved as a `.txt` file next to the media.

### What It Does

- **Per-post buttons:** a download control on each visible post for its video, its images, or its text.
- **Visible-media tab:** a panel that lists every video and image currently loaded on the page so you can tick several and save them in one go.
- **Download manager:** a floating queue with progress, retry, and cancel.
- **Text export:** keep the wording of a post alongside its media for notes or citations.

## Repository Layout

```text
.
├── extension/                 # Unpacked MV3 extension (load this folder directly)
│   ├── manifest.json          # v4.0.19
│   ├── background-enhanced.js    # Service worker and download queue
│   ├── popup.html             # Toolbar popup and activation
│   ├── auth/                  # SERP email one-time-code activation
│   ├── modules/               # Shared helpers
│   └── icons/
├── scripts/package-extension.mjs  # Manifest validator and ZIP release packager
├── CHANGELOG.md
└── LICENSE
```

## Loading Unpacked Locally

1. Download `facebook-downloader-v4.0.19.zip` from [GitHub Releases](https://github.com/GanjaFarmer/facebook-downloader/releases), or build it from this checkout:
   ```bash
   node scripts/package-extension.mjs
   ```
2. Extract the archive to a folder you will keep (or point the browser at `extension/`).
3. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and choose the folder.
4. Open facebook.com, sign in if needed, and use the on-page buttons or the toolbar popup.

## Permissions Explained

- Host access: `facebook.com`, `www.facebook.com`, `m.facebook.com`, `*.facebook.com`, `*.fbcdn.net`, `*.fbsbx.com`, `*.cdninstagram.com` for the site and its media hosts; `auth.serp.co` for activation; `api.github.com` for update checks.
- `downloads` — writes the saved file to your Downloads folder.
- `activeTab` — reads the tab you are on when you open the popup.
- `storage` — keeps activation state, settings, and the download queue.
- `tabs` — finds the open tab so the popup and the page stay in sync.
- `scripting` — mounts the download buttons on the page.
- `cookies` — reuses your existing signed-in session for media requests.
- `declarativeNetRequest` — sets the request headers the site's media CDN expects.

No browsing history is collected, and media is processed locally in your browser.

## Links & Help

- Product page: [Facebook Downloader](https://apps.serp.co/facebook-downloader?via=github)
- Documentation & support: [help.serp.store](https://help.serp.store/en/)

## Usage Notice & Licensing

Use it for media you posted yourself or have permission to keep. Respect Facebook's terms and the rights of the people who posted the content.

- Extension source in this repository is released under the MIT License — see [LICENSE](./LICENSE).
