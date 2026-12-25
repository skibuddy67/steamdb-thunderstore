# SteamDB Mods: Thunderstore

A userscript that adds a **Mod stats source** switcher to SteamDB's Mods page:

`Nexus Mods | Thunderstore`

- **Nexus Mods** leaves SteamDB's existing Nexus section untouched.
- **Thunderstore** renders a Thunderstore-native panel styled to match SteamDB's Nexus Mods stats layout.
- The chosen source is remembered, and `?tsource=thunderstore` / `#thunderstore` deep-links directly to the Thunderstore view.

## Install

1. Install Tampermonkey or Violentmonkey in your browser.
2. Open `steamdb-thunderstore.user.js` and install it as a userscript, or paste it into a new userscript.
3. Visit a SteamDB Mods page, e.g. `https://steamdb.info/app/2881650/mods/` for Content Warning or `https://steamdb.info/app/361420/mods/` for Astroneer.
4. Pick **Thunderstore** in the source bar above the Nexus section.

Requires `@connect thunderstore.io` (already declared in the header). Thunderstore's Cyberstorm API does not send an `Access-Control-Allow-Origin` header, so the script uses `GM_xmlhttpRequest` first and only falls back to page `fetch` when no userscript-manager request API is present.

## What the Thunderstore view shows

The layout mirrors SteamDB's Nexus Mods stats page:

- **Page heading** — `Thunderstore stats`
- **Summary card** — community thumbnail, mods / modpacks / total downloads, followed by the right-aligned `Updated <date> · View on Thunderstore ↗ · Change game` line
- **Two chart cards**, each with zoom pills (`1w 1m 3m 6m 1y max`), an SVG download button, a main plot, a mini navigator strip with selection handles, a centered legend, and a Thunderstore attribution
- **Community** heading with community icon and a 4-column stat strip
- **Popular mods** heading with community icon, period/ordering pills, `Mod` / `Downloads` table, thumbnails, owners, categories and lifetime download totals
- A small "About this data" footnote and per-section notes explaining derived metrics

### Exact live data

- Community thumbnail, icon and Thunderstore link
- Community package count (includes deprecated; excludes shared multi-community tools)
- Modpacks count (Thunderstore's `Modpacks` category — not Nexus Collections)
- All-time raw total downloads, labelled **total downloads** and **not unique**
- Last package update date
- Popular mods with icon, owner, categories, link and lifetime downloads
- **Max** (all-time most downloaded) and **Trending now** ordering for popular mods

### Derived, clearly labelled

- **Active modders by month** (`Active modders (authors)`):
  distinct package owners publishing at least one version that month, from package version release dates. Community stats (months recorded, active modders this month, peak, % of peak) come from this series.
- **Mod downloads** (`Downloads by release month (proxy)`):
  each version's lifetime downloads assigned to the month that version was released. This is a release-cohort proxy, not a record of when downloads actually happened.

### Not shown because Thunderstore does not expose it publicly

- Unique downloads / unique mod users
- Historical download time series / actual per-month download totals
- Period download deltas for popular mods (`1w` / `1m` / `3m` / `6m` / `1y`) and per-mod sparklines
- Weekly resolution for the zoom controls (`1w` is disabled; monthly data is the finest granularity available)

The disabled period pills, disabled `1w` zoom pill, and explanatory notes are intentional so the Thunderstore view does not look like Nexus data it cannot support.

## Behaviour and limits

- **History cutoff (3,000 packages):** the charts and author/community stats are built from the legacy community package dump (`/c/{identifier}/api/v1/package/`), which includes every package, version release date and per-version lifetime downloads. It is fetched only when a community has at most `BULK_HISTORY_LIMIT = 3000` packages.
  - Content Warning (~1,406 packages, ~4.3 MB dump) and PEAK fit and get charts.
  - Valheim (~16.7k), Risk of Rain 2 (~8.7k) and Lethal Company (~55k packages, ~341 MB dump) do not. For those, the two chart cards show a "history unavailable" message inside the same layout, Community shows months recorded from the community creation date and dashes for author metrics, and the summary/popular mods/trending remain live.
- **Game matching:** Thunderstore's API has no Steam AppID field, so the script matches the compacted SteamDB game title against Thunderstore community names/identifiers. Exact compact matches cover most games (Content Warning, Astroneer, Risk of Rain 2, Subnautica: Below Zero, V Rising, etc.).
- **Wrong or missing match:** use **Change game** in the updated line (or the picker shown in the empty state) to search all communities. The choice is stored per SteamDB app ID; **Use automatic match** clears it. Add known aliases to `COMMUNITY_ALIASES` near the top of the script if desired.
- **Shared tools:** mod managers and cross-community packages (`r2modman`, `GaleModManager`, `BepInExPack`, etc.) are detected via their multi-community listing count and excluded from popular mods and derived history.
- **Caching:** responses are cached in memory + `localStorage` (communities/filters 24h, listings and totals 5 min, bulk package dump 30 min, package detail 6h). Preferences and per-app community overrides use `GM_getValue`/`GM_setValue` when available.
- **Data freshness:** Thunderstore community totals are precomputed by Thunderstore on a periodic schedule, so they can lag the package listing slightly. The latest package update is derived directly from listing data.
- **Chart downloads:** the download icon exports the currently zoomed main SVG with a dark background.

## API endpoints used

All public, unauthenticated:

- `GET /api/cyberstorm/community/` — community list (paged; 406 communities at time of writing)
- `GET /api/cyberstorm/community/{identifier}/` — community detail and totals
- `GET /api/cyberstorm/community/{identifier}/filters/` — categories/sections (used for Modpacks)
- `GET /api/cyberstorm/listing/{identifier}/?ordering=most-downloaded&page=1` — popular mods
- `GET /api/cyberstorm/listing/{identifier}/?ordering=trending&page=1` — trending order
- `GET /api/cyberstorm/listing/{identifier}/?ordering=last-updated&page=1` — latest update date
- `GET /api/cyberstorm/listing/{identifier}/?included_categories={id}&deprecated=true&nsfw=true&page=1` — modpacks count
- `GET /api/experimental/package/{namespace}/{name}/` — cross-community/shared-tool check
- `GET /c/{identifier}/api/v1/package/` — version history for communities at or below the 3,000-package cutoff

Older `/api/experimental/frontend/...` endpoints return 403 and are not used.

## Testing

The script is syntax-checked and exercised in jsdom against the live Thunderstore API with SteamDB-like DOM fixtures:

- **Content Warning** (`/app/2881650/mods/`): injection, source switching, summary (`1,406` mods / `804` modpacks / `29.3M` downloads), updated line, both chart cards with zoom pills and navigators, SVG download button, Community stats, Popular mods matching the screenshot order, Trending now, Max restore, URL state, manual Subnautica pick, and reset to automatic
- **Unknown game**: empty state with manual community search
- **Lethal Company**: large-community path with both charts unavailable, history note mentioning the 3,000-package cutoff, dashed author stats, and shared tools excluded

A headless Chrome visual render of the Content Warning panel was also checked against the Nexus-style layout.

It was **not** run directly on the live SteamDB page during development because automated requests to SteamDB were blocked by Cloudflare and no desktop browser tab was attached. Injection is intentionally heuristic: it anchors on the **“Nexus Mods stats”** heading and its containing section, so it does not depend on SteamDB's hashed CSS classes. If SteamDB changes that heading or section structure, update `findNexusHeading()` / `findNexusContainer()` in the userscript.
