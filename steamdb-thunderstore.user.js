// ==UserScript==
// @name         SteamDB Mods: Thunderstore
// @namespace    https://steamdb.info/
// @version      0.2.3
// @description  Adds a source switcher to SteamDB's Mods tab with a Thunderstore-native view styled like SteamDB's Nexus stats.
// @author       local
// @match        https://steamdb.info/app/*/mods**
// @match        https://steamdb.info/app/*/mods/**
// @run-at       document-idle
// @noframes
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_addStyle
// @connect      thunderstore.io
// ==/UserScript==

(function () {
  'use strict';

  const TS_BASE = 'https://thunderstore.io';
  const SOURCE_KEY = 'tsdb_mods_source_v1';
  const OVERRIDE_PREFIX = 'tsdb_override_v1_';
  const CACHE_PREFIX = 'tsdb_cache_v1_';

  const TTL = {
    communities: 24 * 60 * 60 * 1000,
    filters: 24 * 60 * 60 * 1000,
    data: 5 * 60 * 1000,
    bulk: 30 * 60 * 1000,
    pkg: 6 * 60 * 60 * 1000,
  };

  // Content Warning (1,406 packages) and PEAK stay below this; Valheim / Risk of Rain 2 / Lethal Company do not.
  const BULK_HISTORY_LIMIT = 3000;
  const TOP_MODS_LIMIT = 6;
  const TOP_CANDIDATE_LIMIT = 20;
  const CACHE_STORAGE_MAX = 800000;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const LIME = '#b7e600';

  // Optional per-game aliases, keyed by compacted Steam game name -> Thunderstore community identifier.
  // Exact compact-name matching covers most games; the manual picker handles the rest.
  const COMMUNITY_ALIASES = {
    // e.g. 'somegamename': 'some-community-identifier',
  };

  const state = {
    injected: false,
    appId: null,
    source: 'nexus',
    sourcebar: null,
    sourceButtons: [],
    panel: null,
    nexusContainer: null,
    nexusDisplay: '',
    communities: null,
    gameName: '',
    contentKey: null,
    contentReady: false,
    contentLoading: false,
    loadingPromise: null,
    renderId: 0,
  };

  const memCache = new Map();
  const sharedPkgCache = new Map();

  // ---------------------------------------------------------------------------
  // Storage, cache, fetch
  // ---------------------------------------------------------------------------

  function storageGet(key) {
    try {
      if (typeof GM_getValue === 'function') return GM_getValue(key, null);
      return localStorage.getItem(key);
    } catch (_) {
      return null;
    }
  }

  function storageSet(key, value) {
    try {
      if (typeof GM_setValue === 'function') {
        GM_setValue(key, value);
        return;
      }
      if (value === null || value === '') localStorage.removeItem(key);
      else localStorage.setItem(key, String(value));
    } catch (_) {
      // Preferences are best-effort.
    }
  }

  function getSourcePref() {
    return storageGet(SOURCE_KEY) === 'thunderstore' ? 'thunderstore' : 'nexus';
  }

  function getOverride(appId) {
    const value = storageGet(`${OVERRIDE_PREFIX}${appId}`);
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }

  function setOverride(appId, identifier) {
    storageSet(`${OVERRIDE_PREFIX}${appId}`, identifier || '');
  }

  function readCache(key) {
    const now = Date.now();
    const mem = memCache.get(key);
    if (mem) {
      if (mem.exp > now) return mem.data;
      memCache.delete(key);
    }
    try {
      const raw = localStorage.getItem(CACHE_PREFIX + key);
      if (!raw) return undefined;
      const entry = JSON.parse(raw);
      if (!entry || !(entry.exp > now) || !('data' in entry)) {
        localStorage.removeItem(CACHE_PREFIX + key);
        return undefined;
      }
      memCache.set(key, entry);
      return entry.data;
    } catch (_) {
      return undefined;
    }
  }

  function writeCache(key, data, ttl) {
    const entry = { exp: Date.now() + ttl, data };
    memCache.set(key, entry);
    try {
      const raw = JSON.stringify(entry);
      if (raw.length <= CACHE_STORAGE_MAX) localStorage.setItem(CACHE_PREFIX + key, raw);
    } catch (_) {
      // Memory cache still works if localStorage is full or unavailable.
    }
  }

  async function cachedJson(key, url, ttl, timeout = 20000, force = false) {
    if (!force) {
      const hit = readCache(key);
      if (hit !== undefined) return hit;
    }
    const data = await fetchJson(url, timeout);
    writeCache(key, data, ttl);
    return data;
  }

  function gmJson(url, timeout) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest !== 'function') {
        reject(new Error('Request blocked: browser fetch and GM_xmlhttpRequest are unavailable.'));
        return;
      }
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        timeout,
        headers: { Accept: 'application/json' },
        onload(res) {
          if (res.status < 200 || res.status >= 300) {
            const err = new Error(`Thunderstore returned HTTP ${res.status}`);
            err.httpStatus = res.status;
            reject(err);
            return;
          }
          try {
            resolve(JSON.parse(res.responseText));
          } catch (_) {
            reject(new Error('Thunderstore returned invalid JSON.'));
          }
        },
        onerror() {
          reject(new Error('Network error while contacting Thunderstore.'));
        },
        ontimeout() {
          reject(new Error('Thunderstore request timed out.'));
        },
      });
    });
  }

  async function fetchJson(url, timeout = 20000) {
    // Thunderstore's Cyberstorm API does not send an Access-Control-Allow-Origin header,
    // so a userscript-manager request is preferred over page fetch (which CORS blocks).
    if (typeof GM_xmlhttpRequest === 'function') return gmJson(url, timeout);
    let fetchErr = null;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      try {
        const res = await fetch(url, {
          method: 'GET',
          credentials: 'omit',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
        if (!res.ok) {
          const err = new Error(`Thunderstore returned HTTP ${res.status}`);
          err.httpStatus = res.status;
          throw err;
        }
        const text = await res.text();
        return JSON.parse(text);
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      fetchErr = err;
      if (err && err.httpStatus) throw err;
    }
    throw fetchErr || new Error('Network error while contacting Thunderstore.');
  }

  // ---------------------------------------------------------------------------
  // Text / formatting helpers
  // ---------------------------------------------------------------------------

  function compact(value) {
    return String(value || '')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/&/g, ' and ')
      .replace(/[^a-z0-9]+/g, '')
      .replace(/^the/, '');
  }

  function fmtInt(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    return Math.round(n).toLocaleString('en-US');
  }

  function fmtCompact(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    if (n >= 1e9) return `${(n / 1e9).toFixed(2).replace(/\.?0+$/, '')}B`;
    if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
    if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}k`;
    return fmtInt(n);
  }

  function parseDate(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  function fmtDateLong(iso) {
    const date = parseDate(iso);
    if (!date) return '—';
    try {
      return new Intl.DateTimeFormat('en-GB', {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
        timeZone: 'UTC',
      }).format(date);
    } catch (_) {
      return date.toISOString().slice(0, 10);
    }
  }

  const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  function formatMonthKey(key, short = false) {
    const [y, m] = String(key).split('-').map(Number);
    if (!y || !m || m < 1 || m > 12) return String(key);
    return short ? `${MONTH_NAMES[m - 1]} '${String(y).slice(-2)}` : `${MONTH_NAMES[m - 1]} ${y}`;
  }

  function monthsRecordedSince(iso) {
    const date = parseDate(iso);
    if (!date) return null;
    const now = new Date();
    const months = (now.getUTCFullYear() - date.getUTCFullYear()) * 12 + (now.getUTCMonth() - date.getUTCMonth()) + 1;
    return Math.max(1, months);
  }

  function friendlyError(err) {
    if (!err) return 'Unknown error.';
    const msg = String(err.message || err);
    return msg.length > 160 ? `${msg.slice(0, 157)}…` : msg;
  }

  function safeUrl(value, allowedHosts = ['thunderstore.io', 'ccdn.thunderstore.io']) {
    if (!value) return null;
    try {
      const url = new URL(String(value));
      if (url.protocol !== 'https:') return null;
      if (!allowedHosts.includes(url.hostname)) return null;
      return url.href;
    } catch (_) {
      return null;
    }
  }

  function communityUrl(identifier) {
    return `${TS_BASE}/c/${encodeURIComponent(identifier)}/`;
  }

  function packageUrl(identifier, namespace, name) {
    return `${TS_BASE}/c/${encodeURIComponent(identifier)}/p/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}/`;
  }

  // ---------------------------------------------------------------------------
  // DOM helpers
  // ---------------------------------------------------------------------------

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
      else if (key.startsWith('on') && typeof value === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (value === true) node.setAttribute(key, '');
      else node.setAttribute(key, String(value));
    }
    for (const child of [].concat(children)) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child && child.nodeType ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  function svgEl(tag, attrs = {}, children = []) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === null || value === undefined || value === false) continue;
      node.setAttribute(key, String(value));
    }
    for (const child of [].concat(children)) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child && child.nodeType ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  function makeImage(url, imgClass, fallbackClass, fallbackText, alt = '') {
    const src = safeUrl(url);
    const initial = String(fallbackText || '?').trim().charAt(0).toUpperCase() || '?';
    if (!src) return el('div', { class: `${imgClass} ${fallbackClass}`, 'aria-hidden': 'true', text: initial });
    return el('img', {
      class: imgClass,
      src,
      alt,
      loading: 'lazy',
      decoding: 'async',
      referrerpolicy: 'no-referrer',
      onerror(event) {
        const fallback = el('div', { class: `${imgClass} ${fallbackClass}`, 'aria-hidden': 'true', text: initial });
        event.currentTarget.replaceWith(fallback);
      },
    });
  }

  function makeThumb(item, imgClass, fallbackClass) {
    return makeImage(item && item.icon_url, imgClass, fallbackClass, (item && item.name) || '?');
  }

  // ---------------------------------------------------------------------------
  // Page discovery / game matching
  // ---------------------------------------------------------------------------

  function isModsPage() {
    return /^\/app\/\d+\/mods(?:\/.*)?$/.test(location.pathname);
  }

  function getAppId() {
    const match = location.pathname.match(/^\/app\/(\d+)\/mods(?:\/.*)?$/);
    return match ? match[1] : null;
  }

  function normText(value) {
    return String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function findNexusHeading() {
    const headingSelectors = 'h1, h2, h3, h4, h5, h6, [class*="title"], [class*="header"], [class*="heading"]';
    const nodes = document.querySelectorAll(headingSelectors);
    for (const node of nodes) {
      if (normText(node.textContent) === 'nexus mods stats') return node;
    }
    // Fallback: locate the phrase inside text nodes (e.g. a span inside a heading).
    try {
      const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT, null);
      let current;
      while ((current = walker.nextNode())) {
        if (normText(current.nodeValue) === 'nexus mods stats') return current.parentElement;
      }
      const looseWalker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT, null);
      while ((current = looseWalker.nextNode())) {
        const text = normText(current.nodeValue);
        if (text.includes('nexus mods stats') && text.length < 60) return current.parentElement;
      }
    } catch (_) {
      // Ignore and fall through.
    }
    return null;
  }

  function findNexusContainer(heading) {
    if (!heading || !heading.parentElement) return null;
    const hasWidgets = (text) => /monthly modders|mod downloads|popular mods|nexus mods stats/i.test(text);
    const hasNexus = (text) => /nexus mods/i.test(text);
    let node = heading.parentElement;
    let fallback = node;
    for (let depth = 0; node && depth < 9 && node !== document.body && node !== document.documentElement; depth += 1) {
      const text = node.textContent || '';
      if (hasWidgets(text) && hasNexus(text)) {
        if (!node.querySelector('nav, aside, #sidebar')) return node;
      }
      fallback = node;
      node = node.parentElement;
    }
    if (fallback && fallback !== document.body && fallback !== document.documentElement) return fallback;
    return null;
  }

  function cleanGameName(raw) {
    let text = String(raw || '').replace(/\s+/g, ' ').trim();
    text = text.replace(/\s*[·•]\s*.*$/, '');
    text = text.replace(/\s*\|\s*SteamDB.*$/i, '');
    text = text.replace(/\s*[-–—]\s*SteamDB.*$/i, '');
    text = text.replace(/^SteamDB\s*[-–—:|]\s*/i, '');
    text = text.replace(/\s+Mods$/i, '').trim();
    return text;
  }

  function getGameName() {
    const candidates = [];
    const push = (raw) => {
      const cleaned = cleanGameName(raw);
      if (cleaned && !/^steamdb$/i.test(cleaned) && !candidates.includes(cleaned)) candidates.push(cleaned);
    };
    const og = document.querySelector('meta[property="og:title"], meta[name="twitter:title"]');
    if (og) push(og.getAttribute('content'));
    document.querySelectorAll('.app-name, h1, [itemprop="name"]').forEach((node) => {
      const text = (node.textContent || '').trim();
      if (!/^nexus mods stats$/i.test(text)) push(text);
    });
    push(document.title);
    return candidates[0] || '';
  }

  function matchCommunity(gameName, communities) {
    const wanted = compact(gameName);
    if (!wanted) return null;
    const alias = COMMUNITY_ALIASES[wanted];
    if (alias) {
      const aliased = communities.find((c) => c.identifier === alias);
      if (aliased) return aliased;
    }
    let best = null;
    let bestScore = 0;
    for (const community of communities) {
      const id = compact(community.identifier);
      const name = compact(community.name);
      let score = 0;
      if (wanted === id || wanted === name) score = 100;
      if (score > bestScore || (score === bestScore && score > 0 && (community.total_package_count || 0) > (best?.total_package_count || 0))) {
        best = community;
        bestScore = score;
      }
    }
    return best;
  }

  // ---------------------------------------------------------------------------
  // Thunderstore data
  // ---------------------------------------------------------------------------

  async function getCommunities(force = false) {
    const key = 'communities:v1';
    if (!force) {
      const hit = readCache(key);
      if (Array.isArray(hit) && hit.length) return hit;
    }
    const all = [];
    let url = `${TS_BASE}/api/cyberstorm/community/`;
    let guard = 0;
    while (url && guard < 20) {
      guard += 1;
      const page = await fetchJson(url, 25000);
      if (page && Array.isArray(page.results)) all.push(...page.results);
      url = page && page.next ? page.next : null;
    }
    const listed = all.filter((c) => c && c.identifier && c.is_listed !== false);
    if (!listed.length) throw new Error('Thunderstore returned an empty community list.');
    writeCache(key, listed, TTL.communities);
    return listed;
  }

  function pkgCacheKey(namespace, name) {
    return `pkg:${namespace}/${name}`;
  }

  async function isSharedPackage(item) {
    const key = pkgCacheKey(item.namespace, item.name).toLowerCase();
    const cached = sharedPkgCache.get(key);
    if (cached !== undefined) return cached;
    try {
      const detail = await cachedJson(
        pkgCacheKey(item.namespace, item.name),
        `${TS_BASE}/api/experimental/package/${encodeURIComponent(item.namespace)}/${encodeURIComponent(item.name)}/`,
        TTL.pkg,
      );
      const listings = Array.isArray(detail?.community_listings) ? detail.community_listings.length : 1;
      const shared = listings > 1;
      sharedPkgCache.set(key, shared);
      return shared;
    } catch (_) {
      // Conservative fallback: pinned packages, category-less tools, or Tools-tagged packages are treated as shared.
      const cats = Array.isArray(item.categories) ? item.categories : [];
      const onlyTools = cats.length === 0 || cats.every((cat) => cat.slug === 'tools');
      return Boolean(item.is_pinned) || onlyTools;
    }
  }

  async function filterTopMods(candidates, limit = TOP_MODS_LIMIT) {
    const mods = [];
    const sharedKeys = new Set();
    const list = (Array.isArray(candidates) ? candidates : []).slice(0, TOP_CANDIDATE_LIMIT);
    for (const item of list) {
      if (!item || !item.namespace || !item.name) continue;
      const key = `${item.namespace}/${item.name}`.toLowerCase();
      // Sequential check keeps request volume low and preserves order.
      const shared = await isSharedPackage(item);
      if (shared) {
        sharedKeys.add(key);
        continue;
      }
      mods.push(item);
      if (mods.length >= limit) break;
    }
    return { mods, sharedKeys };
  }

  function computeHistory(bulk, sharedKeys) {
    if (!Array.isArray(bulk) || !bulk.length) return null;
    const authorsByMonth = new Map();
    const downloadsByMonth = new Map();
    let earliest = null;
    for (const pkg of bulk) {
      if (!pkg) continue;
      const key = `${pkg.owner || pkg.namespace || ''}/${pkg.name || ''}`.toLowerCase();
      if (sharedKeys && sharedKeys.has(key)) continue;
      const owner = pkg.owner || pkg.namespace || 'Unknown';
      const versions = Array.isArray(pkg.versions) ? pkg.versions : [];
      for (const version of versions) {
        if (!version || !version.date_created) continue;
        const date = parseDate(version.date_created);
        if (!date) continue;
        const monthKey = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
        if (!authorsByMonth.has(monthKey)) authorsByMonth.set(monthKey, new Set());
        authorsByMonth.get(monthKey).add(owner);
        downloadsByMonth.set(monthKey, (downloadsByMonth.get(monthKey) || 0) + (Number(version.downloads) || 0));
        if (!earliest || date < earliest) earliest = date;
      }
    }
    if (!earliest) return null;

    const now = new Date();
    const startY = earliest.getUTCFullYear();
    const startM = earliest.getUTCMonth() + 1;
    const endY = now.getUTCFullYear();
    const endM = now.getUTCMonth() + 1;
    const series = [];
    let y = startY;
    let m = startM;
    for (let guard = 0; guard < 1500; guard += 1) {
      const key = `${y}-${String(m).padStart(2, '0')}`;
      series.push({ key, count: authorsByMonth.has(key) ? authorsByMonth.get(key).size : 0 });
      if (y === endY && m === endM) break;
      if (y > endY || (y === endY && m > endM)) break;
      m += 1;
      if (m > 12) {
        m = 1;
        y += 1;
      }
    }
    if (!series.length) return null;

    const downloadsSeries = series.map((point) => ({ key: point.key, count: downloadsByMonth.get(point.key) || 0 }));
    const counts = series.map((point) => point.count);
    const peak = Math.max(...counts);
    const current = counts[counts.length - 1] || 0;
    let peakKey = series[0].key;
    for (const point of series) {
      if (point.count === peak) {
        peakKey = point.key;
        break;
      }
    }
    return {
      series,
      downloadsSeries,
      stats: {
        monthsRecorded: series.length,
        current,
        peak,
        percentOfPeak: peak > 0 ? Math.round((current / peak) * 100) : 0,
        peakKey,
        currentKey: series[series.length - 1].key,
        firstKey: series[0].key,
      },
    };
  }

  function latestUpdatedFromListings(listings) {
    let latest = null;
    for (const listing of listings) {
      if (!listing || !Array.isArray(listing.results)) continue;
      for (const item of listing.results) {
        if (!item || !item.last_updated) continue;
        const date = parseDate(item.last_updated);
        if (date && (!latest || date > latest)) latest = date;
      }
    }
    return latest ? latest.toISOString() : null;
  }

  async function loadCommunityData(community, renderId) {
    const id = community.identifier;
    const encoded = encodeURIComponent(id);

    const [communityRes, filtersRes, topRes, recentRes] = await Promise.allSettled([
      cachedJson(`community:${id}`, `${TS_BASE}/api/cyberstorm/community/${encoded}/`, TTL.data).catch(() => null),
      cachedJson(`filters:${id}`, `${TS_BASE}/api/cyberstorm/community/${encoded}/filters/`, TTL.filters).catch(() => null),
      cachedJson(
        `listing:${id}:most-downloaded:1`,
        `${TS_BASE}/api/cyberstorm/listing/${encoded}/?ordering=most-downloaded&page=1`,
        TTL.data,
      ),
      cachedJson(
        `listing:${id}:last-updated:1`,
        `${TS_BASE}/api/cyberstorm/listing/${encoded}/?ordering=last-updated&page=1`,
        TTL.data,
      ).catch(() => null),
    ]);

    if (renderId !== state.renderId) return null;

    const comm = communityRes.status === 'fulfilled' && communityRes.value ? communityRes.value : community;
    const filters = filtersRes.status === 'fulfilled' ? filtersRes.value : null;
    const topListing = topRes.status === 'fulfilled' ? topRes.value : null;
    const recentListing = recentRes.status === 'fulfilled' ? recentRes.value : null;
    if (!topListing || !Array.isArray(topListing.results)) {
      throw new Error('Could not load the community package list.');
    }

    const modpacksCat = Array.isArray(filters?.package_categories)
      ? filters.package_categories.find((cat) => cat.slug === 'modpacks')
      : null;

    const modpacksPromise = modpacksCat
      ? cachedJson(
          `modpacks:${id}:${modpacksCat.id}`,
          `${TS_BASE}/api/cyberstorm/listing/${encoded}/?included_categories=${encodeURIComponent(modpacksCat.id)}&deprecated=true&nsfw=true&page=1`,
          TTL.data,
        )
      : Promise.resolve(null);

    const topModsPromise = filterTopMods(topListing.results, TOP_MODS_LIMIT);

    const totalPackages = Number(comm.total_package_count);
    const historyAllowed = Number.isFinite(totalPackages) && totalPackages > 0 && totalPackages <= BULK_HISTORY_LIMIT;
    const historyPromise = historyAllowed
      ? cachedJson(`bulk:${id}`, `${TS_BASE}/c/${encoded}/api/v1/package/`, TTL.bulk, 45000).catch(() => null)
      : Promise.resolve(null);

    const [modpacksRes, topModsRes, historyRes] = await Promise.allSettled([
      modpacksPromise,
      topModsPromise,
      historyPromise,
    ]);

    if (renderId !== state.renderId) return null;

    const topMods = topModsRes.status === 'fulfilled' && topModsRes.value ? topModsRes.value : { mods: [], sharedKeys: new Set() };
    let modpacksCount = null;
    if (!filters) modpacksCount = null;
    else if (!modpacksCat) modpacksCount = 0;
    else if (modpacksRes.status === 'fulfilled' && modpacksRes.value && Number.isFinite(Number(modpacksRes.value.count))) {
      modpacksCount = Number(modpacksRes.value.count);
    }

    let history = null;
    if (historyRes.status === 'fulfilled' && Array.isArray(historyRes.value)) {
      history = computeHistory(historyRes.value, topMods.sharedKeys);
    }

    return {
      community: comm,
      filters,
      modsCount: Number.isFinite(totalPackages) ? totalPackages : (Number.isFinite(Number(topListing.count)) ? Number(topListing.count) : null),
      totalDownloads: Number.isFinite(Number(comm.total_download_count)) ? Number(comm.total_download_count) : null,
      modpacksCount,
      latestUpdated: latestUpdatedFromListings([recentListing, topListing]),
      topMods: topMods.mods || [],
      history,
      historySkipped: !historyAllowed,
    };
  }

  // ---------------------------------------------------------------------------
  // Styles
  // ---------------------------------------------------------------------------

  const STYLES = `
    .tsdb-sourcebar,
    .tsdb-sourcebar *,
    .tsdb-panel,
    .tsdb-panel * {
      box-sizing: border-box;
    }
    .tsdb-sourcebar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      margin: 0 0 14px;
      padding: 10px 14px;
      background: #1b2430;
      border: 1px solid #2a3644;
      border-radius: 8px;
      color: #d7dee7;
      font-family: Inter, "Segoe UI", Roboto, Arial, sans-serif;
      font-size: 13px;
      line-height: 1.4;
    }
    .tsdb-sourcebar__label {
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: #8f9baa;
    }
    .tsdb-seg {
      display: inline-flex;
      background: #131a23;
      border: 1px solid #2a3644;
      border-radius: 7px;
      padding: 3px;
      gap: 2px;
    }
    .tsdb-seg__btn {
      appearance: none;
      border: 0;
      background: transparent;
      color: #97a4b3;
      font: 600 13px/1 Inter, "Segoe UI", Roboto, Arial, sans-serif;
      padding: 8px 14px;
      border-radius: 5px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      transition: background 0.12s ease, color 0.12s ease;
    }
    .tsdb-seg__btn:hover {
      color: #e3eaf2;
      background: rgba(255, 255, 255, 0.05);
    }
    .tsdb-seg__btn:focus-visible {
      outline: 2px solid #4db8ff;
      outline-offset: 1px;
    }
    .tsdb-seg__btn[aria-selected="true"] {
      color: #fff;
      background: #2c3b4e;
      box-shadow: inset 0 0 0 1px #3b4d63;
    }
    .tsdb-seg__btn[data-source="thunderstore"][aria-selected="true"] {
      background: #1e3c56;
      box-shadow: inset 0 0 0 1px #3e79a6;
    }
    .tsdb-seg__dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: #596675;
      flex: 0 0 auto;
    }
    .tsdb-seg__btn[data-source="nexus"][aria-selected="true"] .tsdb-seg__dot {
      background: #e0a458;
    }
    .tsdb-seg__btn[data-source="thunderstore"][aria-selected="true"] .tsdb-seg__dot {
      background: #59d8ff;
    }

    .tsdb-panel {
      display: none;
      color: #d7dee7;
      font-family: Inter, "Segoe UI", Roboto, Arial, sans-serif;
      font-size: 14px;
      line-height: 1.45;
    }
    .tsdb-panel--active {
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .tsdb-card {
      background: #1c2430;
      border: 1px solid #2a3644;
      border-radius: 8px;
    }
    .tsdb-top {
      display: flex;
      flex-direction: column;
    }
    .tsdb-page-title {
      margin: 0 0 14px;
      font-size: 28px;
      font-weight: 500;
      color: #eef3f8;
      line-height: 1.2;
      letter-spacing: -0.01em;
    }

    /* Summary strip (Nexus stats card) */
    .tsdb-summary-card {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 18px 20px;
    }
    .tsdb-summary-thumb {
      width: 124px;
      height: 68px;
      border-radius: 5px;
      object-fit: cover;
      background: #111820;
      border: 1px solid #2f3b4a;
      flex: 0 0 auto;
      margin-right: 18px;
    }
    .tsdb-summary-thumb--fallback {
      display: flex;
      align-items: center;
      justify-content: center;
      color: #aab7c6;
      font-size: 26px;
      font-weight: 700;
    }
    .tsdb-summary-stats {
      flex: 1 1 auto;
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 8px;
      align-items: center;
      min-width: 0;
    }
    .tsdb-summary-stat {
      text-align: center;
      padding: 0 8px;
      min-width: 0;
    }
    .tsdb-summary-value {
      font-size: 34px;
      font-weight: 700;
      line-height: 1.15;
      color: #fff;
      letter-spacing: -0.02em;
      overflow-wrap: anywhere;
    }
    .tsdb-summary-label {
      margin-top: 2px;
      font-size: 13px;
      font-weight: 500;
      color: #e3eaf2;
    }
    .tsdb-updated {
      display: flex;
      justify-content: flex-end;
      align-items: center;
      flex-wrap: wrap;
      gap: 2px 6px;
      margin: 8px 4px 0;
      font-size: 12px;
      color: #8491a0;
      text-align: right;
    }
    .tsdb-link {
      color: #58bfff;
      text-decoration: none;
    }
    .tsdb-link:hover {
      text-decoration: underline;
    }
    .tsdb-inline-btn {
      appearance: none;
      background: transparent;
      border: 0;
      padding: 0;
      margin: 0;
      color: #58bfff;
      font: inherit;
      cursor: pointer;
      text-decoration: none;
    }
    .tsdb-inline-btn:hover {
      text-decoration: underline;
      color: #8fd4ff;
    }
    .tsdb-inline-btn:focus-visible,
    .tsdb-link:focus-visible,
    .tsdb-pill:focus-visible,
    .tsdb-icon-btn:focus-visible,
    .tsdb-picker__item:focus-visible,
    .tsdb-btn:focus-visible,
    .tsdb-seg__btn:focus-visible {
      outline: 2px solid #4db8ff;
      outline-offset: 1px;
    }

    /* Picker */
    .tsdb-picker-host {
      margin-top: 10px;
    }
    .tsdb-picker-host:empty {
      display: none;
    }
    .tsdb-picker {
      padding: 12px 14px 14px;
      background: #18212c;
      border: 1px solid #2a3644;
      border-radius: 8px;
    }
    .tsdb-picker__head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 8px;
    }
    .tsdb-picker__hint {
      font-size: 12px;
      color: #8f9baa;
    }
    .tsdb-btn-ghost {
      appearance: none;
      background: rgba(255, 255, 255, 0.06);
      color: #c8d2de;
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-radius: 5px;
      padding: 3px 8px;
      font: 600 11px/1.4 Inter, "Segoe UI", Roboto, Arial, sans-serif;
      cursor: pointer;
    }
    .tsdb-btn-ghost:hover {
      background: rgba(255, 255, 255, 0.12);
      color: #fff;
    }
    .tsdb-picker__input {
      width: 100%;
      background: #111821;
      border: 1px solid #304052;
      border-radius: 6px;
      color: #e7edf4;
      padding: 9px 11px;
      font: 400 14px/1.3 Inter, "Segoe UI", Roboto, Arial, sans-serif;
      outline: none;
    }
    .tsdb-picker__input:focus {
      border-color: #4b7fa8;
      box-shadow: 0 0 0 2px rgba(77, 184, 255, 0.14);
    }
    .tsdb-picker__results {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
      gap: 6px;
      margin-top: 8px;
      max-height: 232px;
      overflow: auto;
    }
    .tsdb-picker__item {
      appearance: none;
      text-align: left;
      background: #18212c;
      border: 1px solid #2b394a;
      border-radius: 6px;
      padding: 8px 10px;
      color: #d9e2ec;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font: 500 13px/1.3 Inter, "Segoe UI", Roboto, Arial, sans-serif;
    }
    .tsdb-picker__item:hover {
      background: #223040;
      border-color: #3e5871;
    }
    .tsdb-picker__name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .tsdb-picker__count {
      color: #8fa0b2;
      font-size: 11px;
      white-space: nowrap;
      flex: 0 0 auto;
    }
    .tsdb-picker__empty {
      grid-column: 1 / -1;
      color: #8f9baa;
      font-size: 12px;
      padding: 6px 2px;
    }

    /* Chart cards (Highcharts-like frame) */
    .tsdb-chart-card {
      padding: 12px 14px 8px;
    }
    .tsdb-chart-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 6px;
    }
    .tsdb-pills {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
      align-items: center;
    }
    .tsdb-pill {
      appearance: none;
      background: transparent;
      border: 1px solid #2a5474;
      color: #34b3ff;
      border-radius: 4px;
      padding: 5px 11px;
      font: 600 12px/1.2 Inter, "Segoe UI", Roboto, Arial, sans-serif;
      cursor: pointer;
      min-width: 34px;
      transition: background 0.1s ease, border-color 0.1s ease, color 0.1s ease;
    }
    .tsdb-pill:hover:not(:disabled) {
      border-color: #3d7ba8;
      color: #70cbff;
    }
    .tsdb-pill.is-active {
      background: #394755;
      border-color: #4a5a6d;
      color: #fff;
    }
    .tsdb-pill:disabled {
      opacity: 0.42;
      cursor: not-allowed;
      color: #34b3ff;
      border-color: #24445e;
    }
    .tsdb-icon-btn {
      appearance: none;
      background: transparent;
      border: 0;
      color: #8fa2b5;
      width: 28px;
      height: 28px;
      border-radius: 4px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: 0 0 auto;
    }
    .tsdb-icon-btn:hover:not(:disabled) {
      background: rgba(255, 255, 255, 0.07);
      color: #d8e3ef;
    }
    .tsdb-icon-btn:disabled {
      opacity: 0.3;
      cursor: not-allowed;
    }
    .tsdb-chart-main svg,
    .tsdb-chart-nav svg {
      display: block;
      width: 100%;
      height: auto;
    }
    .tsdb-chart-nav {
      margin-top: 2px;
    }
    .tsdb-chart-legend {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      margin: 8px 0 4px;
      font-size: 13px;
      font-weight: 500;
      color: #dfe6ee;
    }
    .tsdb-legend-line {
      display: inline-block;
      width: 15px;
      height: 2px;
      background: ${LIME};
      border-radius: 1px;
      flex: 0 0 auto;
    }
    .tsdb-chart-bottom {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      margin-top: 6px;
      padding: 0 2px 4px;
    }
    .tsdb-chart-note {
      font-size: 11px;
      line-height: 1.4;
      color: #7f8c9b;
      max-width: 62%;
    }
    .tsdb-chart-attr {
      margin-left: auto;
      font-size: 11px;
      line-height: 1.4;
      color: #7f8c9b;
      text-align: right;
    }
    .tsdb-chart-unavailable {
      min-height: 238px;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      text-align: center;
      padding: 22px 16px;
      border-top: 1px solid rgba(255, 255, 255, 0.04);
      border-bottom: 1px solid rgba(255, 255, 255, 0.04);
    }
    .tsdb-chart-unavailable__title {
      margin: 0 0 6px;
      font-size: 15px;
      font-weight: 600;
      color: #b8c6d5;
    }
    .tsdb-chart-unavailable__text {
      margin: 0;
      max-width: 620px;
      font-size: 12px;
      line-height: 1.5;
      color: #8491a0;
    }

    /* Section headings with icon */
    .tsdb-block {
      display: flex;
      flex-direction: column;
    }
    .tsdb-big-heading {
      display: flex;
      align-items: center;
      gap: 10px;
      margin: 0 0 12px;
      min-width: 0;
    }
    .tsdb-big-heading__icon {
      width: 34px;
      height: 34px;
      border-radius: 5px;
      object-fit: cover;
      background: #111820;
      border: 1px solid #2f3b4a;
      flex: 0 0 auto;
    }
    .tsdb-big-heading__icon--fallback {
      display: flex;
      align-items: center;
      justify-content: center;
      color: #9fb0c2;
      font-weight: 700;
      font-size: 16px;
    }
    .tsdb-big-heading__title {
      margin: 0;
      font-size: 28px;
      font-weight: 500;
      line-height: 1.2;
      letter-spacing: -0.01em;
      color: #eef3f8;
    }
    .tsdb-under-note {
      margin: 8px 4px 0;
      font-size: 11px;
      line-height: 1.45;
      color: #7f8c9b;
    }

    /* Community stat strip */
    .tsdb-community-card {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 6px;
      padding: 20px 12px 18px;
    }
    .tsdb-community-stat {
      text-align: center;
      padding: 0 8px;
      min-width: 0;
    }
    .tsdb-community-value {
      font-size: 31px;
      font-weight: 700;
      line-height: 1.15;
      color: #fff;
      letter-spacing: -0.02em;
      overflow-wrap: anywhere;
    }
    .tsdb-community-label {
      margin-top: 3px;
      font-size: 13px;
      color: #e3eaf2;
      font-weight: 400;
    }

    /* Popular mods list */
    .tsdb-popular-card {
      padding: 12px 14px 10px;
    }
    .tsdb-popular-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 10px;
    }
    .tsdb-pop-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 2px 2px 8px 106px;
      font-size: 13px;
      font-weight: 700;
      color: #e3eaf2;
    }
    .tsdb-pop-list {
      display: flex;
      flex-direction: column;
    }
    .tsdb-pop-row {
      display: flex;
      align-items: center;
      gap: 14px;
      padding: 10px 2px;
      border-top: 1px solid rgba(255, 255, 255, 0.055);
      min-width: 0;
    }
    .tsdb-pop-row:first-child {
      border-top: 0;
    }
    .tsdb-pop-thumb {
      width: 92px;
      height: 54px;
      border-radius: 4px;
      object-fit: cover;
      background: #111820;
      border: 1px solid #2f3b4a;
      flex: 0 0 auto;
    }
    .tsdb-pop-thumb--fallback {
      display: flex;
      align-items: center;
      justify-content: center;
      color: #8a99aa;
      font-weight: 700;
      font-size: 20px;
    }
    .tsdb-pop-body {
      flex: 1 1 auto;
      min-width: 0;
    }
    .tsdb-pop-name {
      display: block;
      color: #edf3f8;
      font-weight: 700;
      font-size: 14px;
      line-height: 1.3;
      text-decoration: none;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .tsdb-pop-name:hover {
      color: #8ed3ff;
      text-decoration: underline;
    }
    .tsdb-pop-meta {
      margin-top: 2px;
      font-size: 12px;
      color: #8794a3;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .tsdb-pop-dl {
      flex: 0 0 auto;
      padding-left: 10px;
      text-align: right;
      font-size: 16px;
      font-weight: 700;
      color: #fff;
      line-height: 1.2;
    }
    .tsdb-pop-loading {
      padding: 28px 8px;
      text-align: center;
      color: #94a2b1;
      font-size: 13px;
    }

    /* Generic states */
    .tsdb-loading {
      padding: 38px 20px;
      text-align: center;
      color: #9aa8b7;
      font-size: 14px;
    }
    .tsdb-spinner {
      display: inline-block;
      width: 17px;
      height: 17px;
      border: 2px solid #314255;
      border-top-color: #4db8ff;
      border-radius: 50%;
      animation: tsdb-spin 0.8s linear infinite;
      vertical-align: -4px;
      margin-right: 8px;
    }
    @keyframes tsdb-spin {
      to { transform: rotate(360deg); }
    }
    .tsdb-error {
      padding: 28px 20px;
      text-align: center;
    }
    .tsdb-empty {
      padding: 30px 22px;
      text-align: center;
      color: #b6c2cf;
    }
    .tsdb-empty__title {
      margin: 0 0 6px;
      font-size: 19px;
      font-weight: 700;
      color: #eef3f8;
      line-height: 1.3;
      overflow-wrap: anywhere;
    }
    .tsdb-empty__text {
      margin: 0 auto 14px;
      max-width: 620px;
      font-size: 13px;
      color: #93a0ae;
    }
    .tsdb-empty .tsdb-picker {
      text-align: left;
      max-width: 680px;
      margin: 0 auto 14px;
    }
    .tsdb-btn {
      appearance: none;
      background: #285072;
      border: 1px solid #3f719c;
      color: #fff;
      border-radius: 6px;
      padding: 7px 13px;
      font: 600 13px/1.2 Inter, "Segoe UI", Roboto, Arial, sans-serif;
      cursor: pointer;
    }
    .tsdb-btn:hover {
      background: #31628c;
    }
    .tsdb-footnote {
      padding: 2px 4px 0;
      font-size: 11px;
      line-height: 1.5;
      color: #7f8c9b;
    }
    .tsdb-footnote strong {
      color: #a9b6c4;
      font-weight: 600;
    }
    @media (max-width: 760px) {
      .tsdb-page-title,
      .tsdb-big-heading__title {
        font-size: 23px;
      }
      .tsdb-big-heading__icon {
        width: 28px;
        height: 28px;
      }
      .tsdb-summary-card {
        padding: 14px 12px;
        gap: 4px;
      }
      .tsdb-summary-thumb {
        width: 84px;
        height: 48px;
        margin-right: 8px;
      }
      .tsdb-summary-stats {
        gap: 2px;
      }
      .tsdb-summary-value {
        font-size: 23px;
      }
      .tsdb-summary-label {
        font-size: 11px;
      }
      .tsdb-updated {
        justify-content: flex-start;
        text-align: left;
      }
      .tsdb-community-card {
        grid-template-columns: repeat(2, minmax(0, 1fr));
        row-gap: 16px;
      }
      .tsdb-community-value {
        font-size: 25px;
      }
      .tsdb-pop-head {
        padding-left: 78px;
      }
      .tsdb-pop-row {
        gap: 10px;
      }
      .tsdb-pop-thumb {
        width: 64px;
        height: 40px;
      }
      .tsdb-pill {
        padding: 4px 8px;
        min-width: 28px;
      }
      .tsdb-chart-note {
        max-width: 100%;
      }
      .tsdb-chart-bottom {
        flex-direction: column;
        gap: 2px;
      }
      .tsdb-chart-attr {
        margin-left: 0;
        text-align: left;
      }
    }
    @media (prefers-reduced-motion: reduce) {
      .tsdb-spinner {
        animation-duration: 2.4s;
      }
      .tsdb-seg__btn,
      .tsdb-pill {
        transition: none;
      }
    }
  `;

  function injectStyles() {
    if (document.getElementById('tsdb-styles')) return;
    if (typeof GM_addStyle === 'function') {
      try {
        const style = GM_addStyle(STYLES);
        if (style && style.setAttribute) style.setAttribute('id', 'tsdb-styles');
        return;
      } catch (_) {
        // Fall back to a normal style element.
      }
    }
    const style = document.createElement('style');
    style.id = 'tsdb-styles';
    style.textContent = STYLES;
    (document.head || document.documentElement).append(style);
  }

  // ---------------------------------------------------------------------------
  // Source bar / panel shell
  // ---------------------------------------------------------------------------

  function buildSourcebar() {
    const bar = el('div', {
      class: 'tsdb-sourcebar',
      role: 'tablist',
      'aria-label': 'Mod statistics source',
    });
    const label = el('span', { class: 'tsdb-sourcebar__label', text: 'Mod stats source' });
    const seg = el('div', { class: 'tsdb-seg' });
    const buttons = [];
    for (const [id, text] of [['nexus', 'Nexus Mods'], ['thunderstore', 'Thunderstore']]) {
      const button = el('button', {
        type: 'button',
        class: 'tsdb-seg__btn',
        role: 'tab',
        'data-source': id,
        'aria-selected': 'false',
        'aria-controls': id === 'thunderstore' ? 'tsdb-thunderstore-panel' : null,
        onclick: () => activateSource(id),
      });
      button.append(el('span', { class: 'tsdb-seg__dot', 'aria-hidden': 'true' }), document.createTextNode(text));
      buttons.push(button);
      seg.append(button);
    }
    seg.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const next = state.source === 'nexus' ? 'thunderstore' : 'nexus';
      activateSource(next);
      const btn = state.sourceButtons.find((b) => b.dataset.source === next);
      if (btn) btn.focus();
    });
    bar.append(label, seg);
    state.sourceButtons = buttons;
    return bar;
  }

  function buildPanelShell() {
    return el('section', {
      class: 'tsdb-panel',
      id: 'tsdb-thunderstore-panel',
      role: 'tabpanel',
      'aria-label': 'Thunderstore mod stats',
      'aria-hidden': 'true',
    });
  }

  function readSourceFromUrl() {
    try {
      const url = new URL(location.href);
      const param = url.searchParams.get('tsource');
      if (param === 'thunderstore' || param === 'nexus') return param;
      if (url.hash === '#thunderstore' || url.hash === '#nexus') return url.hash.slice(1);
    } catch (_) {
      // Ignore malformed URLs.
    }
    return null;
  }

  function writeSourceToUrl(source) {
    try {
      const url = new URL(location.href);
      if (source === 'thunderstore') url.searchParams.set('tsource', 'thunderstore');
      else url.searchParams.delete('tsource');
      if (url.hash === '#thunderstore' || url.hash === '#nexus') url.hash = '';
      const next = `${url.pathname}${url.search}${url.hash}`;
      if (next !== `${location.pathname}${location.search}${location.hash}`) {
        history.replaceState(history.state, '', next);
      }
    } catch (_) {
      // URL sync is optional.
    }
  }

  function updateSourceUI() {
    const isTs = state.source === 'thunderstore';
    for (const button of state.sourceButtons) {
      const selected = button.dataset.source === state.source;
      button.setAttribute('aria-selected', String(selected));
      button.tabIndex = selected ? 0 : -1;
    }
    if (state.panel) {
      state.panel.classList.toggle('tsdb-panel--active', isTs);
      state.panel.setAttribute('aria-hidden', String(!isTs));
    }
    if (state.nexusContainer) {
      state.nexusContainer.style.display = isTs ? 'none' : state.nexusDisplay;
    }
  }

  function activateSource(source, options = {}) {
    if (source !== 'nexus' && source !== 'thunderstore') return;
    const { persist = true, updateUrl = true } = options;
    state.source = source;
    if (persist) storageSet(SOURCE_KEY, source);
    if (updateUrl) writeSourceToUrl(source);
    updateSourceUI();
    if (source === 'thunderstore') ensureThunderstoreContent();
  }

  // ---------------------------------------------------------------------------
  // Community picker
  // ---------------------------------------------------------------------------

  function chooseCommunity(identifier) {
    if (!state.injected) return;
    setOverride(state.appId, identifier || '');
    state.contentKey = null;
    state.contentReady = false;
    state.contentLoading = false;
    ensureThunderstoreContent(true);
  }

  function buildPickerInto(host, communities, override, gameName, focusInput) {
    host.replaceChildren();
    const wrap = el('div', { class: 'tsdb-picker' });
    const head = el('div', { class: 'tsdb-picker__head' });
    head.append(
      el('span', {
        class: 'tsdb-picker__hint',
        text: override
          ? `Manually selected community${gameName ? ` for “${gameName}”` : ''}.`
          : 'Pick the matching Thunderstore community. Your choice is remembered for this SteamDB app.',
      }),
    );
    if (override) {
      head.append(
        el('button', {
          type: 'button',
          class: 'tsdb-btn-ghost',
          text: 'Use automatic match',
          onclick: () => chooseCommunity(null),
        }),
      );
    }
    const input = el('input', {
      type: 'search',
      class: 'tsdb-picker__input',
      placeholder: 'Search Thunderstore communities…',
      'aria-label': 'Search Thunderstore communities',
      autocomplete: 'off',
      spellcheck: 'false',
    });
    const results = el('div', { class: 'tsdb-picker__results', role: 'listbox', 'aria-label': 'Thunderstore communities' });

    const update = () => {
      const query = compact(input.value);
      const matches = communities
        .filter((c) => !query || compact(c.name).includes(query) || compact(c.identifier).includes(query))
        .sort((a, b) => (b.total_package_count || 0) - (a.total_package_count || 0))
        .slice(0, 12);
      results.replaceChildren();
      if (!matches.length) {
        results.append(el('div', { class: 'tsdb-picker__empty', text: 'No communities match that search.' }));
        return;
      }
      for (const community of matches) {
        const selected = override === community.identifier;
        const button = el('button', {
          type: 'button',
          class: 'tsdb-picker__item',
          role: 'option',
          'aria-selected': String(selected),
          'data-identifier': community.identifier,
          onclick: () => chooseCommunity(community.identifier),
        });
        button.append(
          el('span', { class: 'tsdb-picker__name', text: community.name || community.identifier }),
          el('span', { class: 'tsdb-picker__count', text: `${fmtInt(community.total_package_count)} mods` }),
        );
        results.append(button);
      }
    };

    input.addEventListener('input', update);
    wrap.append(head, input, results);
    host.append(wrap);
    update();
    if (focusInput) {
      setTimeout(() => {
        try {
          input.focus();
        } catch (_) {
          // Ignore focus failures.
        }
      }, 0);
    }
  }

  // ---------------------------------------------------------------------------
  // Charts
  // ---------------------------------------------------------------------------

  function niceStep(raw) {
    if (!(raw > 0)) return 1;
    const pow = Math.pow(10, Math.floor(Math.log10(raw)));
    const norm = raw / pow;
    let n;
    if (norm <= 1) n = 1;
    else if (norm <= 2) n = 2;
    else if (norm <= 5) n = 5;
    else n = 10;
    return Math.max(1, n * pow);
  }

  function chartGeometry(series, compactY) {
    const maxVal = Math.max(0, ...series.map((p) => p.count));
    const step = niceStep(Math.max(1, maxVal) / 4);
    const yTop = Math.max(step, Math.ceil(Math.max(1, maxVal) / step) * step);
    const ticks = [];
    for (let v = 0; v <= yTop + 1e-9; v += step) ticks.push(v);
    return { yTop, ticks, format: compactY ? fmtCompact : fmtInt };
  }

  function pickTickIndexes(n, maxTicks) {
    const indexes = [];
    const count = Math.min(maxTicks, n);
    if (count === 1) return [0];
    for (let j = 0; j < count; j += 1) {
      const idx = Math.round((j * (n - 1)) / (count - 1));
      if (!indexes.includes(idx)) indexes.push(idx);
    }
    return indexes;
  }

  function buildLineChartSvg({ series, gradientId, height = 312, compactY = false, ariaLabel, tooltipUnit }) {
    const W = 960;
    const H = height;
    const left = 6;
    const right = 48;
    const top = 14;
    const bottom = 30;
    const plotW = W - left - right;
    const plotH = H - top - bottom;
    const geo = chartGeometry(series, compactY);
    const xFor = (i) => (series.length <= 1 ? left + plotW / 2 : left + (i / (series.length - 1)) * plotW);
    const yFor = (v) => top + plotH * (1 - v / geo.yTop);
    const baseline = yFor(0);

    const svg = svgEl('svg', {
      class: 'tsdb-chart',
      viewBox: `0 0 ${W} ${H}`,
      preserveAspectRatio: 'xMidYMid meet',
      role: 'img',
      'aria-label': ariaLabel,
    });
    svg.append(svgEl('title', {}, [ariaLabel]));
    svg.append(
      svgEl('defs', {}, [
        svgEl('linearGradient', { id: gradientId, x1: '0', y1: '0', x2: '0', y2: '1' }, [
          svgEl('stop', { offset: '0%', 'stop-color': LIME, 'stop-opacity': '0.18' }),
          svgEl('stop', { offset: '100%', 'stop-color': LIME, 'stop-opacity': '0.01' }),
        ]),
      ]),
    );

    for (const v of geo.ticks) {
      const y = yFor(v);
      svg.append(
        svgEl('line', {
          x1: left,
          x2: W - right,
          y1: y,
          y2: y,
          stroke: v === 0 ? '#334151' : '#27323f',
          'stroke-width': 1,
        }),
      );
      svg.append(
        svgEl(
          'text',
          {
            x: W - 6,
            y: y + 4,
            'text-anchor': 'end',
            fill: '#8b98a7',
            'font-size': 11,
            'font-family': 'Inter, "Segoe UI", Roboto, Arial, sans-serif',
          },
          [geo.format(v)],
        ),
      );
    }

    const points = series.map((point, i) => ({ x: xFor(i), y: yFor(point.count), point }));
    if (points.length > 1) {
      const lineD = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(' ');
      const areaD = `${lineD} L${points[points.length - 1].x.toFixed(2)},${baseline.toFixed(2)} L${points[0].x.toFixed(2)},${baseline.toFixed(2)} Z`;
      svg.append(svgEl('path', { d: areaD, fill: `url(#${gradientId})`, stroke: 'none' }));
      svg.append(
        svgEl('path', {
          d: lineD,
          fill: 'none',
          stroke: LIME,
          'stroke-width': 2.2,
          'stroke-linejoin': 'round',
          'stroke-linecap': 'round',
        }),
      );
    }

    if (points.length <= 12) {
      for (const p of points) {
        svg.append(
          svgEl('circle', {
            cx: p.x.toFixed(2),
            cy: p.y.toFixed(2),
            r: 3,
            fill: LIME,
            stroke: '#1c2430',
            'stroke-width': 1.4,
          }),
        );
      }
    }

    for (const p of points) {
      const hit = svgEl('circle', {
        cx: p.x.toFixed(2),
        cy: p.y.toFixed(2),
        r: 9,
        fill: 'transparent',
        'pointer-events': 'all',
      });
      const countText = compactY ? fmtCompact(p.point.count) : fmtInt(p.point.count);
      hit.append(svgEl('title', {}, [`${formatMonthKey(p.point.key)}: ${countText}${tooltipUnit ? ` ${tooltipUnit}` : ''}`]));
      svg.append(hit);
    }

    // X-axis labels below the plot.
    const indexes = pickTickIndexes(series.length, 7);
    for (const idx of indexes) {
      const p = points[idx];
      let anchor = 'middle';
      if (idx === 0 && indexes.length > 1) anchor = 'start';
      if (idx === series.length - 1 && indexes.length > 1) anchor = 'end';
      let x = p.x;
      if (anchor === 'start') x = Math.max(left, p.x - 1);
      if (anchor === 'end') x = Math.min(W - right, p.x + 1);
      svg.append(
        svgEl(
          'text',
          {
            x,
            y: H - 8,
            'text-anchor': anchor,
            fill: '#8b98a7',
            'font-size': 11,
            'font-family': 'Inter, "Segoe UI", Roboto, Arial, sans-serif',
          },
          [formatMonthKey(series[idx].key)],
        ),
      );
    }
    return svg;
  }

  function buildNavigatorSvg(fullSeries, startIdx, endIdx, compactY) {
    if (!Array.isArray(fullSeries) || !fullSeries.length) return null;
    const W = 960;
    const H = 68;
    const left = 6;
    const right = 6;
    const top = 4;
    const bottom = 20;
    const plotW = W - left - right;
    const plotH = H - top - bottom;
    const maxVal = Math.max(0, ...fullSeries.map((p) => p.count));
    const yMax = Math.max(1, maxVal);
    const xFor = (i) => (fullSeries.length <= 1 ? left + plotW / 2 : left + (i / (fullSeries.length - 1)) * plotW);
    const yFor = (v) => top + plotH * (1 - v / yMax);
    const baseline = top + plotH;

    const svg = svgEl('svg', {
      class: 'tsdb-nav',
      viewBox: `0 0 ${W} ${H}`,
      preserveAspectRatio: 'xMidYMid meet',
      'aria-hidden': 'true',
    });

    svg.append(svgEl('line', { x1: left, x2: W - right, y1: baseline, y2: baseline, stroke: '#2c3948', 'stroke-width': 1 }));
    svg.append(svgEl('line', { x1: left, x2: W - right, y1: top + plotH / 2, y2: top + plotH / 2, stroke: '#222d3a', 'stroke-width': 1 }));

    const points = fullSeries.map((point, i) => ({ x: xFor(i), y: yFor(point.count), point }));
    if (points.length > 1) {
      const lineD = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(' ');
      const areaD = `${lineD} L${points[points.length - 1].x.toFixed(2)},${baseline.toFixed(2)} L${points[0].x.toFixed(2)},${baseline.toFixed(2)} Z`;
      svg.append(svgEl('path', { d: areaD, fill: 'rgba(183,230,0,0.14)', stroke: 'none' }));
      svg.append(svgEl('path', { d: lineD, fill: 'none', stroke: '#9fc72b', 'stroke-width': 1.2, opacity: '0.8' }));
    } else if (points.length === 1) {
      const p = points[0];
      svg.append(svgEl('circle', { cx: p.x.toFixed(2), cy: p.y.toFixed(2), r: 2.5, fill: '#9fc72b' }));
    }

    // Tiny x labels inside the navigator.
    const labelIndexes = pickTickIndexes(fullSeries.length, 5);
    for (const idx of labelIndexes) {
      const x = xFor(idx);
      svg.append(svgEl('line', { x1: x, x2: x, y1: baseline, y2: baseline + 4, stroke: '#3a4858', 'stroke-width': 1 }));
      const anchor = idx === 0 && labelIndexes.length > 1 ? 'start' : idx === fullSeries.length - 1 && labelIndexes.length > 1 ? 'end' : 'middle';
      svg.append(
        svgEl(
          'text',
          {
            x: idx === 0 ? x + 1 : idx === fullSeries.length - 1 ? x - 1 : x,
            y: H - 4,
            'text-anchor': anchor,
            fill: '#7f8c9b',
            'font-size': 10,
            'font-family': 'Inter, "Segoe UI", Roboto, Arial, sans-serif',
          },
          [formatMonthKey(fullSeries[idx].key)],
        ),
      );
    }

    // Selection window + draggable-looking handles (visual mirror of the Highcharts navigator).
    let x1 = xFor(Math.max(0, Math.min(startIdx, fullSeries.length - 1)));
    let x2 = xFor(Math.max(0, Math.min(endIdx, fullSeries.length - 1)));
    if (x2 - x1 < 4) x2 = x1 + 4;
    const clampX = (x) => Math.max(left, Math.min(W - right, x));
    x1 = clampX(x1);
    x2 = clampX(x2);
    svg.append(
      svgEl('rect', {
        x: x1.toFixed(2),
        y: top,
        width: Math.max(2, x2 - x1).toFixed(2),
        height: plotH,
        fill: 'rgba(255,255,255,0.045)',
        stroke: 'none',
      }),
    );
    const handleH = Math.min(30, plotH + 2);
    const handleY = top + (plotH - handleH) / 2;
    for (const hx of [x1, x2]) {
      const handle = svgEl('rect', {
        x: clampX(hx - 4).toFixed(2),
        y: handleY.toFixed(2),
        width: 8,
        height: handleH,
        rx: 2,
        fill: '#1c3a54',
        stroke: '#3e82b5',
        'stroke-width': 1.2,
      });
      svg.append(handle);
    }
    return svg;
  }

  function downloadIconSvg() {
    const svg = svgEl('svg', {
      width: 18,
      height: 18,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 1.8,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    });
    svg.append(
      svgEl('path', { d: 'M12 3v11' }),
      svgEl('path', { d: 'M7 10l5 5 5-5' }),
      svgEl('path', { d: 'M4 19h16' }),
    );
    return svg;
  }

  function downloadSvg(svg, filename) {
    try {
      const viewBox = (svg.getAttribute('viewBox') || '0 0 960 312').split(/\s+/).map(Number);
      const width = viewBox[2] || 960;
      const height = viewBox[3] || 312;
      const clone = svg.cloneNode(true);
      clone.setAttribute('xmlns', SVG_NS);
      clone.setAttribute('width', String(width));
      clone.setAttribute('height', String(height));
      const background = svgEl('rect', { x: 0, y: 0, width, height, fill: '#1c2430' });
      clone.insertBefore(background, clone.firstChild);
      const xml = `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(clone)}`;
      const blob = new Blob([xml], { type: 'image/svg+xml;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = el('a', { href: url, download: filename, style: { display: 'none' } });
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (_) {
      // Download unavailable in this environment.
    }
  }

  function buildChartCard({ id, title, legend, note, attribution, series, compactY = false, tooltipUnit, unavailableMessage }) {
    const card = el('div', { class: 'tsdb-card tsdb-chart-card' });
    const available = Array.isArray(series) && series.length > 0;
    const zoomLimits = { '1m': 1, '3m': 3, '6m': 6, '1y': 12, max: Infinity };
    let zoom = 'max';
    let currentSvg = null;

    const pills = el('div', { class: 'tsdb-pills', role: 'group', 'aria-label': `${title} time range` });
    const pillButtons = [];
    for (const key of ['1w', '1m', '3m', '6m', '1y', 'max']) {
      const disabled = key === '1w' || !available;
      const titleText = disabled
        ? key === '1w'
          ? 'Weekly history is not available: Thunderstore only exposes release dates and lifetime totals'
          : 'History is unavailable for this community'
        : `Show the last ${key === 'max' ? 'full history' : key}`;
      const button = el('button', {
        type: 'button',
        class: 'tsdb-pill',
        'data-zoom': key,
        text: key,
        title: titleText,
      });
      if (disabled) {
        button.disabled = true;
        button.setAttribute('aria-disabled', 'true');
      }
      button.addEventListener('click', () => {
        if (disabled) return;
        zoom = key;
        update();
      });
      pillButtons.push(button);
      pills.append(button);
    }

    const downloadBtn = el('button', {
      type: 'button',
      class: 'tsdb-icon-btn',
      'aria-label': `Download ${title} chart as SVG`,
      title: available ? 'Download chart as SVG' : 'Chart unavailable',
    });
    downloadBtn.append(downloadIconSvg());
    if (!available) downloadBtn.disabled = true;

    const top = el('div', { class: 'tsdb-chart-top' }, [pills, downloadBtn]);
    card.append(top);

    const mainHost = el('div', { class: 'tsdb-chart-main' });
    const navHost = el('div', { class: 'tsdb-chart-nav' });

    const update = () => {
      for (const button of pillButtons) {
        const active = button.dataset.zoom === zoom;
        button.classList.toggle('is-active', active);
        button.setAttribute('aria-pressed', String(active));
      }
      if (!available) return;
      const limit = zoomLimits[zoom] ?? Infinity;
      const start = Number.isFinite(limit) ? Math.max(0, series.length - limit) : 0;
      const visible = series.slice(start);
      const first = visible[0];
      const last = visible[visible.length - 1];
      const peak = Math.max(...visible.map((p) => p.count));
      const aria = `${title} from ${formatMonthKey(first.key)} to ${formatMonthKey(last.key)}. Peak ${fmtInt(peak)}.`;
      currentSvg = buildLineChartSvg({
        series: visible,
        gradientId: `tsdb-grad-${id}`,
        height: 312,
        compactY,
        tooltipUnit,
        ariaLabel: aria,
      });
      mainHost.replaceChildren(currentSvg);
      const nav = buildNavigatorSvg(series, start, series.length - 1, compactY);
      if (nav) navHost.replaceChildren(nav);
    };

    downloadBtn.addEventListener('click', () => {
      if (currentSvg) downloadSvg(currentSvg, `thunderstore-${id}.svg`);
    });

    if (!available) {
      const box = el('div', { class: 'tsdb-chart-unavailable' });
      box.append(
        el('div', { class: 'tsdb-chart-unavailable__title', text: `${title} history unavailable` }),
        el('p', {
          class: 'tsdb-chart-unavailable__text',
          text: unavailableMessage || 'No historical data is available for this community.',
        }),
      );
      card.append(box);
      for (const button of pillButtons) {
        button.classList.remove('is-active');
        button.setAttribute('aria-pressed', 'false');
      }
    } else {
      card.append(mainHost, navHost);
      update();
    }

    const legendRow = el('div', { class: 'tsdb-chart-legend' }, [
      el('span', { class: 'tsdb-legend-line', 'aria-hidden': 'true' }),
      el('span', { text: legend }),
    ]);
    const bottom = el('div', { class: 'tsdb-chart-bottom' }, [
      el('span', { class: 'tsdb-chart-note', text: note || '' }),
      el('span', { class: 'tsdb-chart-attr', text: attribution }),
    ]);
    card.append(legendRow, bottom);
    return card;
  }

  // ---------------------------------------------------------------------------
  // Panel rendering
  // ---------------------------------------------------------------------------

  function showLoading(panel, message) {
    const card = el('div', { class: 'tsdb-card tsdb-loading', role: 'status', 'aria-live': 'polite' });
    card.append(el('span', { class: 'tsdb-spinner', 'aria-hidden': 'true' }), document.createTextNode(message));
    panel.replaceChildren(card);
  }

  function showError(panel, title, message, retry) {
    const card = el('div', { class: 'tsdb-card tsdb-error', role: 'alert' });
    card.append(
      el('div', { class: 'tsdb-empty__title', text: title }),
      el('p', { class: 'tsdb-empty__text', text: message }),
    );
    if (retry) card.append(el('button', { type: 'button', class: 'tsdb-btn', text: 'Retry', onclick: retry }));
    panel.replaceChildren(card);
  }

  function renderEmpty(panel, gameName, communities) {
    const card = el('div', { class: 'tsdb-card tsdb-empty' });
    const title = gameName ? `No Thunderstore community found for “${gameName}”` : 'No Thunderstore community matched this game';
    const text =
      'Thunderstore may not host mods for this game, or its community uses a different name. ' +
      'Search and pick the right community below — your choice is saved for this SteamDB app.';
    const pickerHost = el('div', {});
    card.append(
      el('div', { class: 'tsdb-empty__title', text: title }),
      el('p', { class: 'tsdb-empty__text', text }),
      pickerHost,
      el('p', { class: 'tsdb-empty__text', text: 'You can also browse all communities on Thunderstore.' }),
      el('a', {
        class: 'tsdb-link',
        href: `${TS_BASE}/`,
        target: '_blank',
        rel: 'noopener noreferrer',
        text: 'Open Thunderstore ↗',
      }),
    );
    panel.replaceChildren(card);
    buildPickerInto(pickerHost, communities, null, gameName, false);
  }

  function buildSummaryCard(payload, community) {
    const card = el('div', { class: 'tsdb-card tsdb-summary-card' });
    const thumbUrl =
      safeUrl(community.hero_image_url) ||
      safeUrl(community.cover_image_url) ||
      safeUrl(community.community_icon_url) ||
      safeUrl(community.icon_url);
    const thumb = makeImage(
      thumbUrl,
      'tsdb-summary-thumb',
      'tsdb-summary-thumb--fallback',
      community.name || community.identifier || '?',
    );
    const stats = el('div', { class: 'tsdb-summary-stats' });
    const add = (value, label, title) => {
      const stat = el('div', { class: 'tsdb-summary-stat', title: title || null });
      stat.append(el('div', { class: 'tsdb-summary-value', text: value }), el('div', { class: 'tsdb-summary-label', text: label }));
      stats.append(stat);
    };
    const mods = payload.modsCount;
    const downloads = payload.totalDownloads;
    add(
      mods != null ? fmtInt(mods) : '—',
      'mods',
      mods != null ? `${fmtInt(mods)} Thunderstore community packages (includes deprecated; excludes shared multi-community tools)` : '',
    );
    add(
      payload.modpacksCount != null ? fmtInt(payload.modpacksCount) : '—',
      'modpacks',
      'Packages tagged with the Modpacks category (not Nexus Collections)',
    );
    add(
      downloads != null ? fmtCompact(downloads) : '—',
      'total downloads',
      downloads != null ? `${fmtInt(downloads)} all-time downloads; not unique` : 'Unavailable',
    );
    card.append(thumb, stats);
    return card;
  }

  function buildSectionHeading(text, community) {
    const wrap = el('div', { class: 'tsdb-big-heading' });
    const icon = makeImage(
      community.community_icon_url || community.icon_url || community.cover_image_url,
      'tsdb-big-heading__icon',
      'tsdb-big-heading__icon--fallback',
      community.name || community.identifier || '?',
    );
    wrap.append(icon, el('h3', { class: 'tsdb-big-heading__title', text }));
    return wrap;
  }

  function buildCommunitySection(payload, community) {
    const section = el('section', { class: 'tsdb-block' });
    section.append(buildSectionHeading('Community', community));

    const card = el('div', { class: 'tsdb-card tsdb-community-card' });
    const history = payload.history;
    const months = history ? history.stats.monthsRecorded : monthsRecordedSince(community.datetime_created);
    const stats = [
      [months != null ? fmtInt(months) : '—', 'months recorded'],
      [history ? fmtInt(history.stats.current) : '—', 'active modders this month'],
      [history ? fmtInt(history.stats.peak) : '—', 'peak active modders'],
      [history ? `${fmtInt(history.stats.percentOfPeak)}%` : '—', 'of peak this month'],
    ];
    for (const [value, label] of stats) {
      const box = el('div', { class: 'tsdb-community-stat' });
      box.append(el('div', { class: 'tsdb-community-value', text: value }), el('div', { class: 'tsdb-community-label', text: label }));
      card.append(box);
    }
    section.append(card);
    section.append(
      el('p', {
        class: 'tsdb-under-note',
        text: history
          ? 'Derived from package version release dates and counted by distinct package owners — authors, not unique mod users. Shared multi-community tools are excluded.'
          : `Author-activity history needs package version data and is not fetched for communities with more than ${fmtInt(BULK_HISTORY_LIMIT)} packages. Thunderstore exposes no unique mod-user metric.`,
      }),
    );
    return section;
  }

  function renderPopularList(host, community, items) {
    host.replaceChildren();
    if (!items || !items.length) {
      host.append(el('div', { class: 'tsdb-pop-loading', text: 'No community-specific mods found.' }));
      return;
    }
    for (const item of items) {
      const row = el('div', { class: 'tsdb-pop-row' });
      const thumb = makeThumb(item, 'tsdb-pop-thumb', 'tsdb-pop-thumb--fallback');
      const body = el('div', { class: 'tsdb-pop-body' });
      const link = el('a', {
        class: 'tsdb-pop-name',
        href: packageUrl(community.identifier, item.namespace, item.name),
        target: '_blank',
        rel: 'noopener noreferrer',
        title: item.description || `${item.namespace}/${item.name}`,
        text: item.name,
      });
      const metaParts = [`by ${item.namespace}`];
      const cats = Array.isArray(item.categories) ? item.categories.slice(0, 2).map((cat) => cat.name).filter(Boolean) : [];
      if (cats.length) metaParts.push(cats.join(', '));
      body.append(link, el('div', { class: 'tsdb-pop-meta', text: metaParts.join(' · ') }));
      const downloads = el('div', { class: 'tsdb-pop-dl', text: fmtInt(item.download_count) });
      row.append(thumb, body, downloads);
      host.append(row);
    }
  }

  function buildPopularSection(payload, community) {
    const section = el('section', { class: 'tsdb-block' });
    section.append(buildSectionHeading('Popular mods', community));

    const card = el('div', { class: 'tsdb-card tsdb-popular-card' });
    const top = el('div', { class: 'tsdb-popular-top' });
    const pills = el('div', { class: 'tsdb-pills', role: 'group', 'aria-label': 'Popular mods period and ordering' });
    let mode = 'downloads';
    let maxBtn = null;
    let trendingBtn = null;

    for (const key of ['1w', '1m', '3m', '6m', '1y', 'max']) {
      const button = el('button', {
        type: 'button',
        class: 'tsdb-pill',
        'data-period': key,
        'data-mode': 'downloads',
        text: key,
        title:
          key === 'max'
            ? 'Show all-time most downloaded mods'
            : 'Period download counts need historical snapshots, which Thunderstore does not expose publicly.',
      });
      if (key === 'max') {
        maxBtn = button;
        button.addEventListener('click', () => setMode('downloads'));
      } else {
        button.disabled = true;
        button.setAttribute('aria-disabled', 'true');
      }
      pills.append(button);
    }
    trendingBtn = el('button', {
      type: 'button',
      class: 'tsdb-pill',
      'data-mode': 'trending',
      text: 'Trending now',
      title: 'Order by Thunderstore’s current trending score',
    });
    trendingBtn.addEventListener('click', () => setMode('trending'));
    pills.append(trendingBtn);
    top.append(pills);

    const head = el('div', { class: 'tsdb-pop-head' }, [el('span', { text: 'Mod' }), el('span', { text: 'Downloads' })]);
    const listHost = el('div', { class: 'tsdb-pop-list', 'aria-live': 'polite' });

    const updatePills = () => {
      for (const button of [maxBtn, trendingBtn]) {
        if (!button) continue;
        const active = button.dataset.mode === mode;
        button.classList.toggle('is-active', active);
        button.setAttribute('aria-pressed', String(active));
      }
    };

    async function setMode(nextMode) {
      if (nextMode === mode) return;
      mode = nextMode;
      updatePills();
      if (mode === 'downloads') {
        renderPopularList(listHost, community, payload.topMods);
        return;
      }
      if (Array.isArray(payload.topTrending)) {
        renderPopularList(listHost, community, payload.topTrending);
        return;
      }
      listHost.replaceChildren(
        el('div', { class: 'tsdb-pop-loading' }, [
          el('span', { class: 'tsdb-spinner', 'aria-hidden': 'true' }),
          document.createTextNode('Loading trending mods…'),
        ]),
      );
      try {
        const encoded = encodeURIComponent(community.identifier);
        const listing = await cachedJson(
          `listing:${community.identifier}:trending:1`,
          `${TS_BASE}/api/cyberstorm/listing/${encoded}/?ordering=trending&page=1`,
          TTL.data,
        );
        const result = await filterTopMods(listing?.results || [], TOP_MODS_LIMIT);
        payload.topTrending = result.mods || [];
        if (mode === 'trending') renderPopularList(listHost, community, payload.topTrending);
      } catch (_) {
        if (mode === 'trending') {
          listHost.replaceChildren(el('div', { class: 'tsdb-pop-loading', text: 'Could not load trending mods right now.' }));
        }
      }
    }

    updatePills();
    renderPopularList(listHost, community, payload.topMods);
    card.append(top, head, listHost);
    section.append(
      card,
      el('p', {
        class: 'tsdb-under-note',
        text:
          'Download counts are lifetime totals. Period pills (1w–1y) and sparklines need historical download data that Thunderstore does not expose publicly; “Trending now” uses Thunderstore’s current trending order.',
      }),
    );
    return section;
  }

  function renderPanel(panel, community, payload) {
    if (!payload) return;
    const top = el('div', { class: 'tsdb-top' });
    const heading = el('h2', { class: 'tsdb-page-title', text: 'Thunderstore stats' });
    const summary = buildSummaryCard(payload, community);

    const pickerId = `tsdb-picker-${state.appId || 'game'}`;
    const pickerHost = el('div', { class: 'tsdb-picker-host', id: pickerId });
    const changeBtn = el('button', {
      type: 'button',
      class: 'tsdb-inline-btn',
      'aria-expanded': 'false',
      'aria-controls': pickerId,
      text: 'Change game',
    });
    changeBtn.addEventListener('click', () => {
      const open = !pickerHost.childElementCount;
      pickerHost.replaceChildren();
      changeBtn.setAttribute('aria-expanded', String(open));
      if (open) buildPickerInto(pickerHost, state.communities || [], getOverride(state.appId), state.gameName, true);
    });

    const updated = el('div', { class: 'tsdb-updated' });
    updated.append(
      el('span', { text: payload.latestUpdated ? `Updated ${fmtDateLong(payload.latestUpdated)}` : 'Data from Thunderstore' }),
      el('span', { text: '·' }),
      el('a', {
        class: 'tsdb-link',
        href: communityUrl(community.identifier),
        target: '_blank',
        rel: 'noopener noreferrer',
        text: 'View on Thunderstore ↗',
      }),
      el('span', { text: '·' }),
      changeBtn,
    );
    top.append(heading, summary, updated, pickerHost);

    const history = payload.history;
    const unavailableMessage = payload.historySkipped
      ? `Author-activity and release-cohort charts are not fetched for communities with more than ${fmtInt(BULK_HISTORY_LIMIT)} packages, because building them would require browser-side version data for every mod. Thunderstore also has no public API for monthly downloads, unique mod users, or historical download charts.`
      : 'No package version release history was returned for this community. Thunderstore has no public API for monthly downloads, unique mod users, or historical download charts.';

    const authorCard = buildChartCard({
      id: 'active-modders',
      title: 'Active modders',
      legend: 'Active modders (authors)',
      note: 'Distinct package owners who published a version that month. This is not Nexus’s unique mod-user metric.',
      attribution: 'data by Thunderstore (derived from release dates)',
      series: history?.series,
      compactY: false,
      tooltipUnit: 'active modder(s)',
      unavailableMessage,
    });
    const downloadsCard = buildChartCard({
      id: 'mod-downloads',
      title: 'Mod downloads',
      legend: 'Downloads by release month (proxy)',
      note: 'Release-cohort proxy: each version’s lifetime downloads are assigned to its release month, not when downloads actually happened.',
      attribution: 'data by Thunderstore (release-cohort proxy, not download history)',
      series: history?.downloadsSeries,
      compactY: true,
      tooltipUnit: 'downloads on versions released that month',
      unavailableMessage,
    });

    const communitySection = buildCommunitySection(payload, community);
    const popularSection = buildPopularSection(payload, community);
    const footnote = el('div', { class: 'tsdb-footnote' }, [
      el('strong', { text: 'About this data: ' }),
      document.createTextNode(
        'Live from Thunderstore’s public API. Thunderstore does not expose unique downloads, unique mod users, or historical download time series; totals here are raw all-time counters. ',
      ),
      el('a', {
        class: 'tsdb-link',
        href: `${TS_BASE}/api/docs/`,
        target: '_blank',
        rel: 'noopener noreferrer',
        text: 'Thunderstore API docs ↗',
      }),
    ]);

    panel.replaceChildren(top, authorCard, downloadsCard, communitySection, popularSection, footnote);
  }

  // ---------------------------------------------------------------------------
  // Loading flow
  // ---------------------------------------------------------------------------

  async function loadAndRender(appId, override, renderId) {
    const panel = state.panel;
    if (!panel) return;
    showLoading(panel, 'Finding the Thunderstore community…');
    let communities;
    try {
      communities = await getCommunities();
    } catch (err) {
      if (renderId === state.renderId) {
        showError(panel, 'Could not load Thunderstore communities', friendlyError(err), () => ensureThunderstoreContent(true));
      }
      return;
    }
    if (renderId !== state.renderId) return;
    state.communities = communities;

    let resolvedOverride = override;
    let community = null;
    if (resolvedOverride) {
      community = communities.find((c) => c.identifier === resolvedOverride) || null;
      if (!community) {
        setOverride(appId, '');
        resolvedOverride = null;
      }
    }
    const gameName = getGameName();
    state.gameName = gameName;
    if (!community) community = matchCommunity(gameName, communities);

    if (!community) {
      renderEmpty(panel, gameName, communities);
      state.contentReady = true;
      return;
    }

    showLoading(panel, `Loading Thunderstore stats for ${community.name || community.identifier}…`);
    let payload;
    try {
      payload = await loadCommunityData(community, renderId);
    } catch (err) {
      if (renderId === state.renderId) {
        showError(panel, 'Could not load Thunderstore data', friendlyError(err), () => ensureThunderstoreContent(true));
      }
      return;
    }
    if (renderId !== state.renderId || !payload) return;
    renderPanel(panel, payload.community || community, payload);
    state.contentReady = true;
  }

  async function ensureThunderstoreContent(force = false) {
    if (!state.injected || state.source !== 'thunderstore' || !state.panel) return;
    const appId = state.appId;
    const override = getOverride(appId);
    const key = `${appId}|${override || 'auto'}`;
    if (!force && state.contentKey === key && (state.contentLoading || state.contentReady)) {
      return state.loadingPromise || undefined;
    }
    state.contentKey = key;
    state.contentReady = false;
    state.contentLoading = true;
    const renderId = ++state.renderId;
    const promise = loadAndRender(appId, override, renderId)
      .catch((err) => {
        if (renderId === state.renderId && state.panel) {
          showError(state.panel, 'Something went wrong', friendlyError(err), () => ensureThunderstoreContent(true));
        }
      })
      .finally(() => {
        if (state.contentKey === key) state.contentLoading = false;
      });
    state.loadingPromise = promise;
    return promise;
  }

  // ---------------------------------------------------------------------------
  // Injection lifecycle
  // ---------------------------------------------------------------------------

  function teardown() {
    if (state.nexusContainer && state.nexusContainer.isConnected) {
      state.nexusContainer.style.display = state.nexusDisplay || '';
    }
    if (state.sourcebar) state.sourcebar.remove();
    if (state.panel) state.panel.remove();
    state.injected = false;
    state.appId = null;
    state.sourcebar = null;
    state.sourceButtons = [];
    state.panel = null;
    state.nexusContainer = null;
    state.nexusDisplay = '';
    state.communities = null;
    state.gameName = '';
    state.contentKey = null;
    state.contentReady = false;
    state.contentLoading = false;
    state.loadingPromise = null;
    state.renderId += 1;
  }

  function inject(heading, appId) {
    const container = findNexusContainer(heading);
    if (!container || !container.parentElement) return;
    const parent = container.parentElement;
    if (parent === document.documentElement) return;

    const sourcebar = buildSourcebar();
    const panel = buildPanelShell();
    // Keep the source bar always visible; panel and Nexus section occupy the same slot.
    parent.insertBefore(sourcebar, container);
    parent.insertBefore(panel, container);

    state.injected = true;
    state.appId = appId;
    state.sourcebar = sourcebar;
    state.panel = panel;
    state.nexusContainer = container;
    state.nexusDisplay = container.style.display || '';
    state.communities = null;
    state.gameName = '';
    state.contentKey = null;
    state.contentReady = false;
    state.contentLoading = false;
    state.loadingPromise = null;

    const urlSource = readSourceFromUrl();
    state.source = urlSource || getSourcePref();
    updateSourceUI();
    if (state.source === 'thunderstore') ensureThunderstoreContent();
  }

  function ensureInjected() {
    if (!isModsPage()) {
      if (state.injected) teardown();
      return;
    }
    const appId = getAppId();
    if (state.injected) {
      const ok =
        state.sourcebar &&
        state.sourcebar.isConnected &&
        state.panel &&
        state.panel.isConnected &&
        state.nexusContainer &&
        state.nexusContainer.isConnected &&
        state.appId === appId;
      if (ok) return;
      teardown();
    }
    const heading = findNexusHeading();
    if (!heading) return;
    inject(heading, appId);
  }

  let scheduled = false;

  function scheduleEnsure() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      ensureInjected();
    }, 120);
  }

  function boot() {
    injectStyles();
    ensureInjected();
    try {
      const observer = new MutationObserver(scheduleEnsure);
      if (document.body) observer.observe(document.body, { childList: true, subtree: true });
    } catch (_) {
      // The interval below still ensures injection.
    }
    setInterval(ensureInjected, 1000);
    window.addEventListener('popstate', scheduleEnsure);
    window.addEventListener('hashchange', scheduleEnsure);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
