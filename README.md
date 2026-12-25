<p align="center">
  <img src="brand/icon.svg" width="104" alt="SteamDB Mods: Thunderstore">
</p>

<h1 align="center">SteamDB Mods: Thunderstore</h1>

<p align="center">Thunderstore stats, right inside SteamDB.</p>

A tiny userscript that adds a `Nexus Mods | Thunderstore` switch to SteamDB's
Mods tab and renders a Thunderstore view in the same dark, stat-heavy style as
the Nexus panel. Nexus stays untouched; Thunderstore gets its own native data.

<p align="center">
  <a href="preview-content-warning.png"><img src="preview-content-warning.png" width="640" alt="Thunderstore stats view for Content Warning on SteamDB"></a>
</p>

## What it does

- **Source switch** - pick `Nexus Mods` or `Thunderstore` above the stats, with
  the choice remembered and a `?tsource=thunderstore` deep link.
- **Summary strip** - mods, modpacks, raw all-time downloads, last update and a
  direct link to the community.
- **Two charts** - active mod authors by month and release-cohort downloads,
  with zoom pills, a navigator strip and SVG export.
- **Community stats** - months recorded, active authors this month, peak and
  percentage of peak.
- **Popular mods** - top community-specific mods with icons, owners, categories
  and lifetime downloads; switch between `Max` and `Trending now`.
- **Wrong game?** - title matching works out of the box; `Change game` lets you
  pick the right Thunderstore community and remembers it per SteamDB app.

## Get started

1. Install [Tampermonkey](https://www.tampermonkey.net/) or Violentmonkey.
2. Install [steamdb-thunderstore.user.js](https://raw.githubusercontent.com/skibuddy67/steamdb-thunderstore/main/steamdb-thunderstore.user.js),
   or paste it into a new userscript.
3. Open any `https://steamdb.info/app/<id>/mods/` page and pick **Thunderstore**.

The userscript needs `@connect thunderstore.io` for API requests; it is already
in the header. `GM_xmlhttpRequest` is used because Thunderstore's API does not
send CORS headers.

## Status

Early days: **v0.2.1**. Tested against the live Thunderstore API and a headless
Chrome render; not yet battle-tested on every SteamDB page.
