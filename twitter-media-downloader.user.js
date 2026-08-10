// ==UserScript==
// @name        Twitter Media Downloader
// @description Save Video/Photo by One-Click.
// @version     2.08
// @author      AMANE, ne0lith
// @namespace   none
// @match       https://x.com/*
// @match       https://mobile.x.com/*
// @grant       GM_registerMenuCommand
// @grant       GM_setValue
// @grant       GM_getValue
// @grant       GM_addValueChangeListener
// @grant       GM_removeValueChangeListener
// @grant       GM_download
// @grant       GM_xmlhttpRequest
// @connect     cdn.syndication.twimg.com
// @connect     video.twimg.com
// @connect     pbs.twimg.com
// @connect     twimg.com
// @compatible  Chrome
// @compatible  Firefox
// @compatible  Helium
// @license     MIT
// @downloadURL https://github.com/ne0lith/random-userscripts/raw/main/twitter-media-downloader.user.js
// @updateURL https://github.com/ne0lith/random-userscripts/raw/main/twitter-media-downloader.user.js
// ==/UserScript==

const filename = 'twitter_{user-name}(@{user-id})_{date-time}_{status-id}_{file-type}';

const TMD = (function () {
  let lang, host, history, historySet, show_sensitive, is_tweetdeck;
  let detectPending = [];
  let detectScheduled = false;
  const INVALID_CHARS = {
    '\\': '\uFF3C', '\/': '\uFF0F', '\|': '\uFF5C', '<': '\uFF1C', '>': '\uFF1E',
    ':': '\uFF1A', '*': '\uFF0A', '?': '\uFF1F', '"': '\uFF02',
    '\u200b': '', '\u200c': '', '\u200d': '', '\u2060': '', '\ufeff': '', '\uD83D\uDD1E': ''
  };

  function statusIdFromHref(href) {
    if (!href) return null;
    let part = href.split('/status/').pop();
    return part ? part.split(/[/?#]/).shift() : null;
  }

  // Prefer the tweet's own permalink, never a nested quote / analytics link.
  function statusIdFromArticle(article) {
    if (!article) return null;
    let time = article.querySelector('a[href*="/status/"] time') || article.querySelector('time');
    if (time) {
      let timeLink = time.closest('a[href*="/status/"]');
      let id = statusIdFromHref(timeLink && timeLink.href);
      if (id) return id;
    }
    let anchors = article.querySelectorAll('a[href*="/status/"]');
    for (let i = 0; i < anchors.length; i++) {
      let a = anchors[i];
      if (a.closest('[data-testid="quoteTweet"]')) continue;
      let href = a.getAttribute('href') || '';
      if (/\/status\/\d+\/(analytics|likes|retweets|quotes|photo|video)/.test(href)) {
        let id = statusIdFromHref(href);
        if (id) return id;
        continue;
      }
      if (!/\/status\/\d+\/?$/.test(href.split('?')[0])) continue;
      let id = statusIdFromHref(a.href);
      if (id) return id;
    }
    return null;
  }

  function sanitize(text) {
    return String(text || '').replace(/([\\/|<>*?:"]|[\u200b-\u200d\u2060\ufeff]|\uD83D\uDD1E)/g, v => INVALID_CHARS[v] || '');
  }

  function syncHistorySet() {
    historySet = new Set(Array.isArray(history) ? history : []);
  }

  function historyHas(status_id) {
    return historySet && historySet.has(status_id);
  }

  function historyAdd(status_id) {
    if (!historyHas(status_id)) {
      history.push(status_id);
      historySet.add(status_id);
    }
  }

  function overlayButtonHtml(svg) {
    return '<div><div><svg viewBox="0 0 24 24" style="width: 18px; height: 18px;">' + svg + '</svg></div></div>';
  }

  // Background tabs throttle page setTimeout heavily. Worker timers keep bulk waits/pumps moving.
  let sleepWorker = null;
  let sleepSeq = 0;
  const sleepWaiters = new Map();

  function ensureSleepWorker() {
    if (sleepWorker === false) return null;
    if (sleepWorker) return sleepWorker;
    try {
      let url = URL.createObjectURL(new Blob([
        'onmessage=function(e){var id=e.data[0],ms=e.data[1];setTimeout(function(){postMessage(id)},ms);}'
      ], {type: 'text/javascript'}));
      sleepWorker = new Worker(url);
      sleepWorker.onmessage = (e) => {
        let resolve = sleepWaiters.get(e.data);
        if (!resolve) return;
        sleepWaiters.delete(e.data);
        resolve();
      };
      sleepWorker.onerror = () => {
        sleepWaiters.forEach(r => r());
        sleepWaiters.clear();
        sleepWorker = false;
      };
    } catch (e) {
      sleepWorker = false;
    }
    return sleepWorker || null;
  }

  function sleep(ms) {
    ms = Math.max(0, Number(ms) || 0);
    return new Promise(resolve => {
      let w = ensureSleepWorker();
      if (!w) {
        setTimeout(resolve, ms);
        return;
      }
      let id = ++sleepSeq;
      sleepWaiters.set(id, resolve);
      w.postMessage([id, ms]);
    });
  }

  function randInt(min, max) {
    min = Math.ceil(min);
    max = Math.floor(max);
    if (max <= min) return min;
    return min + Math.floor(Math.random() * (max - min + 1));
  }

  // Spread fixed delays so retries/cooldowns don't land on the same tick.
  function jitter(ms, spread) {
    ms = Math.max(0, Number(ms) || 0);
    spread = spread == null ? 0.35 : spread;
    let lo = Math.max(0, 1 - spread);
    let hi = 1 + spread;
    return Math.round(ms * (lo + Math.random() * (hi - lo)));
  }

  function humanPause(minMs, maxMs) {
    return sleep(randInt(minMs, maxMs));
  }

  // Light pacing for bulk GraphQL/media traffic - breaks metronomic request cadence.
  let bulkPaceCount = 0;
  async function bulkHumanPace(opts) {
    opts = opts || {};
    if (opts.reset) bulkPaceCount = 0;
    bulkPaceCount += 1;
    await humanPause(opts.min != null ? opts.min : 45, opts.max != null ? opts.max : 190);
    // Occasional longer pause so runs don't look like a fixed-interval scraper.
    if (bulkPaceCount % randInt(7, 14) === 0) await humanPause(320, 1100);
  }

  // Cancellable delay that still fires on schedule in background tabs.
  function bgTimeout(fn, ms) {
    let alive = true;
    sleep(ms).then(() => {
      if (alive) fn();
    });
    return () => { alive = false; };
  }

  // Chrome deprioritizes hidden tabs; nearly-silent audio keeps the event loop alive for GM callbacks.
  let bgKeepAliveRefs = 0;
  let bgAudio = null;
  let bgAudioCtx = null;
  let bgOsc = null;
  let bgKeepAliveVisHandler = null;

  function startBgAudioFallback() {
    try {
      let AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!bgAudioCtx) {
        bgAudioCtx = new AC();
        bgOsc = bgAudioCtx.createOscillator();
        let gain = bgAudioCtx.createGain();
        gain.gain.value = 0.00001;
        bgOsc.frequency.value = 20;
        bgOsc.connect(gain);
        gain.connect(bgAudioCtx.destination);
        bgOsc.start();
      }
      if (bgAudioCtx.state === 'suspended') bgAudioCtx.resume().catch(() => {});
    } catch (e) { /* ignore */ }
  }

  function startBgKeepAliveMedia() {
    try {
      if (!bgAudio) {
        // Minimal silent WAV; looped so the tab is treated as media-active.
        bgAudio = new Audio('data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA');
        bgAudio.loop = true;
        bgAudio.volume = 0.01;
      }
      let play = bgAudio.play();
      if (play && play.catch) play.catch(() => startBgAudioFallback());
    } catch (e) {
      startBgAudioFallback();
    }
  }

  function stopBgKeepAliveMedia() {
    try {
      if (bgAudio) {
        bgAudio.pause();
        bgAudio.currentTime = 0;
      }
    } catch (e) { /* ignore */ }
    try {
      if (bgOsc) {
        bgOsc.stop();
        bgOsc.disconnect();
      }
      if (bgAudioCtx) bgAudioCtx.close();
    } catch (e) { /* ignore */ }
    bgOsc = null;
    bgAudioCtx = null;
  }

  function acquireBgKeepAlive() {
    bgKeepAliveRefs += 1;
    if (bgKeepAliveRefs !== 1) return;
    startBgKeepAliveMedia();
    if (!bgKeepAliveVisHandler) {
      bgKeepAliveVisHandler = () => {
        if (bgKeepAliveRefs <= 0) return;
        if (document.visibilityState === 'visible') return;
        // Re-assert media activity after hide; some browsers suspend AudioContext.
        startBgKeepAliveMedia();
        startBgAudioFallback();
      };
      document.addEventListener('visibilitychange', bgKeepAliveVisHandler);
    }
  }

  function releaseBgKeepAlive() {
    bgKeepAliveRefs = Math.max(0, bgKeepAliveRefs - 1);
    if (bgKeepAliveRefs > 0) return;
    stopBgKeepAliveMedia();
    if (bgKeepAliveVisHandler) {
      document.removeEventListener('visibilitychange', bgKeepAliveVisHandler);
      bgKeepAliveVisHandler = null;
    }
  }

  const LIMIT_DEFAULTS = {
    download_max_threads: 2,
    download_max_retries: 2,
    download_throttle_after: 3,
    download_recover_after: 5,
    download_timeout_sec: 120,
    bulk_hard_cap: 5000,
    bulk_zip_max_files: 80,
    bulk_zip_max_mb: 400,
    bulk_scrape_limit: 50,
    zip_fetch_concurrency: 4
  };

  // STORE-only ZIP: one preallocated buffer, no deflate, no per-file realloc copies.
  const CRC_TABLE = (() => {
    let table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      table[i] = c >>> 0;
    }
    return table;
  })();

  function crc32Bytes(u8) {
    let c = 0xFFFFFFFF;
    let table = CRC_TABLE;
    for (let i = 0; i < u8.length; i++) c = table[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  async function buildStoreZip(entries, onProgress) {
    let encoder = new TextEncoder();
    let n = entries.length;
    let meta = new Array(n);
    let total = 22;

    for (let i = 0; i < n; i++) {
      let data = entries[i].data instanceof Uint8Array
        ? entries[i].data
        : new Uint8Array(entries[i].data);
      let nameBytes = encoder.encode(entries[i].name);
      let crc = typeof entries[i].crc === 'number' ? entries[i].crc : crc32Bytes(data);
      meta[i] = {nameBytes: nameBytes, data: data, crc: crc, size: data.length};
      total += 30 + nameBytes.length + data.length + 46 + nameBytes.length;
    }

    let out = new Uint8Array(total);
    let dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
    let now = new Date();
    let dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xFFFF;
    let dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xFFFF;
    let offset = 0;
    let localOffsets = new Uint32Array(n);

    for (let i = 0; i < n; i++) {
      let m = meta[i];
      localOffsets[i] = offset;
      dv.setUint32(offset, 0x04034b50, true); offset += 4;
      dv.setUint16(offset, 20, true); offset += 2;
      dv.setUint16(offset, 0, true); offset += 2;
      dv.setUint16(offset, 0, true); offset += 2; // STORE
      dv.setUint16(offset, dosTime, true); offset += 2;
      dv.setUint16(offset, dosDate, true); offset += 2;
      dv.setUint32(offset, m.crc, true); offset += 4;
      dv.setUint32(offset, m.size, true); offset += 4;
      dv.setUint32(offset, m.size, true); offset += 4;
      dv.setUint16(offset, m.nameBytes.length, true); offset += 2;
      dv.setUint16(offset, 0, true); offset += 2;
      out.set(m.nameBytes, offset); offset += m.nameBytes.length;
      out.set(m.data, offset); offset += m.size;
      if (onProgress && ((i & 31) === 0 || i === n - 1)) {
        onProgress(Math.floor(((i + 1) / n) * 90));
        await sleep(0);
      }
    }

    let centralStart = offset;
    for (let i = 0; i < n; i++) {
      let m = meta[i];
      dv.setUint32(offset, 0x02014b50, true); offset += 4;
      dv.setUint16(offset, 20, true); offset += 2;
      dv.setUint16(offset, 20, true); offset += 2;
      dv.setUint16(offset, 0, true); offset += 2;
      dv.setUint16(offset, 0, true); offset += 2;
      dv.setUint16(offset, dosTime, true); offset += 2;
      dv.setUint16(offset, dosDate, true); offset += 2;
      dv.setUint32(offset, m.crc, true); offset += 4;
      dv.setUint32(offset, m.size, true); offset += 4;
      dv.setUint32(offset, m.size, true); offset += 4;
      dv.setUint16(offset, m.nameBytes.length, true); offset += 2;
      dv.setUint16(offset, 0, true); offset += 2;
      dv.setUint16(offset, 0, true); offset += 2;
      dv.setUint16(offset, 0, true); offset += 2;
      dv.setUint16(offset, 0, true); offset += 2;
      dv.setUint32(offset, 0, true); offset += 4;
      dv.setUint32(offset, localOffsets[i], true); offset += 4;
      out.set(m.nameBytes, offset); offset += m.nameBytes.length;
    }

    let centralSize = offset - centralStart;
    dv.setUint32(offset, 0x06054b50, true); offset += 4;
    dv.setUint16(offset, 0, true); offset += 2;
    dv.setUint16(offset, 0, true); offset += 2;
    dv.setUint16(offset, n, true); offset += 2;
    dv.setUint16(offset, n, true); offset += 2;
    dv.setUint32(offset, centralSize, true); offset += 4;
    dv.setUint32(offset, centralStart, true); offset += 4;
    dv.setUint16(offset, 0, true);
    if (onProgress) onProgress(100);
    return out;
  }

  function isRetryableError(err, attempt) {
    let m = String(err && err.message || err || '');
    if (/TIMEOUT|NETWORK|HTTP_429|HTTP_408|HTTP_5\d\d/i.test(m)) return true;
    // GraphQL rate-limits often look like unavailable - retry once only.
    if (m === 'TWEET_UNAVAILABLE') return (attempt || 0) < 1;
    return false;
  }

  // Soft/rate-limit failures to re-queue forever in persist mode (not deleted/missing).
  function isPersistRequeueError(err) {
    let m = String(err && err.message || err || '');
    return /TIMEOUT|NETWORK|HTTP_429|HTTP_408|HTTP_5\d\d/i.test(m);
  }

  async function getPositiveInt(key, fallback) {
    let v = parseInt(await GM_getValue(key, fallback), 10);
    return !isNaN(v) && v > 0 ? v : fallback;
  }

  async function getTimeoutMs() {
    return (await getPositiveInt('download_timeout_sec', LIMIT_DEFAULTS.download_timeout_sec)) * 1000;
  }

  // Coordinate download/fetch concurrency across open X tabs running this script.
  const TabSync = (function () {
    const CHANNEL = 'tmd-tab-sync-v1';
    const GM_KEY = 'tmd_tab_sync_pulse';
    const STALE_MS = 25000;
    let tabId = 't' + Math.random().toString(36).slice(2, 9) + Date.now().toString(36);
    let enabled = true;
    let channel = null;
    let peers = new Map();
    let local = { downloads: 0, fetches: 0, bulk: false, path: '', user: '', ts: 0 };
    let limits = {
      downloads: LIMIT_DEFAULTS.download_max_threads,
      fetches: LIMIT_DEFAULTS.zip_fetch_concurrency
    };
    let waiters = [];
    let started = false;

    function wake() {
      let list = waiters.splice(0);
      for (let i = 0; i < list.length; i++) list[i]();
    }

    function prune() {
      let now = Date.now();
      peers.forEach((p, id) => {
        if (!p || now - (p.ts || 0) > STALE_MS) peers.delete(id);
      });
    }

    function remoteSum(field) {
      prune();
      let n = 0;
      peers.forEach(p => { n += p[field] || 0; });
      return n;
    }

    function globalSum(field) {
      return (local[field] || 0) + remoteSum(field);
    }

    function publish() {
      local.ts = Date.now();
      local.path = location.pathname || '';
      let msg = {
        type: 'state',
        id: tabId,
        downloads: local.downloads,
        fetches: local.fetches,
        bulk: local.bulk,
        path: local.path,
        user: local.user,
        ts: local.ts
      };
      try { if (channel) channel.postMessage(msg); } catch (e) { /* ignore */ }
      try { GM_setValue(GM_KEY, JSON.stringify(msg)); } catch (e) { /* ignore */ }
    }

    function onRemote(msg) {
      if (!msg || !msg.id || msg.id === tabId) return;
      if (msg.type === 'bye') {
        peers.delete(msg.id);
        wake();
        return;
      }
      if (msg.type === 'state') {
        peers.set(msg.id, msg);
        wake();
      }
    }

    async function refresh() {
      enabled = await GM_getValue('cross_tab_sync', true);
      limits.downloads = await getPositiveInt('download_max_threads', LIMIT_DEFAULTS.download_max_threads);
      limits.fetches = await getPositiveInt('zip_fetch_concurrency', LIMIT_DEFAULTS.zip_fetch_concurrency);
      return enabled;
    }

    async function acquire(kind) {
      await refresh();
      let field = kind === 'download' ? 'downloads' : 'fetches';
      let max = kind === 'download' ? limits.downloads : limits.fetches;
      if (!enabled) {
        local[field] += 1;
        return;
      }
      for (;;) {
        prune();
        if (globalSum(field) < max) {
          local[field] += 1;
          publish();
          await sleep(randInt(20, 70));
          if (globalSum(field) <= max) return;
          local[field] = Math.max(0, local[field] - 1);
          publish();
        }
        await Promise.race([
          new Promise(r => { waiters.push(r); }),
          sleep(randInt(140, 320))
        ]);
      }
    }

    function release(kind) {
      let field = kind === 'download' ? 'downloads' : 'fetches';
      local[field] = Math.max(0, local[field] - 1);
      publish();
      wake();
    }

    function setBulk(isBulk, user) {
      local.bulk = !!isBulk;
      local.user = isBulk ? (user || mediaPageUser()) : '';
      publish();
    }

    function summary() {
      prune();
      let peerBulk = 0;
      peers.forEach(p => { if (p.bulk) peerBulk += 1; });
      return {
        enabled: enabled,
        peers: peers.size,
        peerBulk: peerBulk,
        remoteDownloads: remoteSum('downloads'),
        remoteFetches: remoteSum('fetches'),
        localDownloads: local.downloads,
        localFetches: local.fetches
      };
    }

    async function sharedZipConcurrency(configured) {
      await refresh();
      if (!enabled) return configured;
      let peerBulk = 0;
      peers.forEach(p => { if (p.bulk) peerBulk += 1; });
      if (peerBulk <= 0) return configured;
      return Math.max(1, Math.ceil(configured / (peerBulk + 1)));
    }

    function init() {
      if (started) return;
      started = true;
      try {
        channel = new BroadcastChannel(CHANNEL);
        channel.onmessage = e => onRemote(e && e.data);
      } catch (e) {
        channel = null;
      }
      if (typeof GM_addValueChangeListener === 'function') {
        GM_addValueChangeListener(GM_KEY, (name, oldVal, newVal, remote) => {
          if (!remote || newVal == null) return;
          try {
            onRemote(typeof newVal === 'string' ? JSON.parse(newVal) : newVal);
          } catch (e) { /* ignore */ }
        });
      }
      refresh();
      publish();
      (async function heartbeat() {
        while (started) {
          await sleep(2000);
          publish();
          wake();
        }
      })();
      window.addEventListener('pagehide', () => {
        try {
          let bye = { type: 'bye', id: tabId, ts: Date.now() };
          if (channel) channel.postMessage(bye);
          GM_setValue(GM_KEY, JSON.stringify(bye));
        } catch (e) { /* ignore */ }
      });
    }

    return {
      init: init,
      acquire: acquire,
      release: release,
      setBulk: setBulk,
      summary: summary,
      refresh: refresh,
      sharedZipConcurrency: sharedZipConcurrency,
      isEnabled: () => enabled
    };
  })();

  function syndicationToken(id) {
    return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
  }

  function isMediaPage() {
    return /^\/[^/]+\/media\/?$/.test(location.pathname);
  }

  function mediaPageUser() {
    let m = location.pathname.match(/^\/([^/]+)\/media\/?$/);
    return m ? m[1] : 'user';
  }

  return {
    init: async function () {
      await this.downloader.refreshLimits();
      lang = this.language.en;
      TabSync.init();
      GM_registerMenuCommand(lang.settings, this.settings);
      host = location.hostname;
      is_tweetdeck = host.indexOf('tweetdeck') >= 0;
      let obsolete = this.storage_obsolete();
      if (obsolete.length) {
        await this.storage(obsolete);
        this.storage_obsolete(true);
      }
      history = await this.storage();
      syncHistorySet();
      show_sensitive = GM_getValue('show_sensitive', false);
      document.head.insertAdjacentHTML('beforeend', '<style>' + this.css + (show_sensitive ? this.css_ss : '') + '</style>');
      let self = this;
      let observer = new MutationObserver(ms => {
        ms.forEach(m => m.addedNodes.forEach(node => {
          if (!node || node.nodeType !== 1) return;
          detectPending.push(node);
        }));
        if (!detectScheduled) {
          detectScheduled = true;
          requestAnimationFrame(() => {
            detectScheduled = false;
            let nodes = detectPending;
            detectPending = [];
            nodes.forEach(node => self.detect(node));
            self.bulk.ensureBar();
          });
        }
      });
      observer.observe(document.body, {childList: true, subtree: true});
      this.bulk.ensureBar();
      GM_registerMenuCommand(lang.bulk.menu, () => this.bulk.toggleFromMenu());
    },
    detect: function(node) {
      if (!node || node.nodeType !== 1) return;
      let article = node.tagName === 'ARTICLE' && node || node.tagName === 'DIV' && (node.querySelector('article') || node.closest('article'));
      if (article) this.addButtonTo(article);
      let listitems = [];
      if (node.tagName === 'LI' && node.getAttribute('role') === 'listitem') {
        listitems.push(node);
      } else {
        let closest = node.closest('li[role="listitem"]');
        if (closest) listitems.push(closest);
      }
      node.querySelectorAll('li[role="listitem"]').forEach(li => {
        if (listitems.indexOf(li) < 0) listitems.push(li);
      });
      if (listitems.length) this.addButtonToMedia(listitems);
    },
    addButtonTo: function (article) {
      if (article.dataset.detected) return;
      let lightbox = location.pathname.match(/\/status\/(\d+)\/(photo|video)\/(\d+)/);
      let pathStatus = location.pathname.match(/\/status\/(\d+)/);
      let inLightboxDialog = !!(lightbox && article.closest('[role="dialog"], [aria-modal="true"]'));
      let media_selector = [
        'a[href*="/photo/1"]',
        'div[role="progressbar"]',
        'button[data-testid="playButton"]',
        'a[href="/settings/content_you_see"]', //hidden content
        'div.media-image-container', // for tweetdeck
        'div.media-preview-container', // for tweetdeck
        'div[aria-labelledby]>div:first-child>div[role="button"][tabindex="0"]', //for audio (experimental)
        '[data-testid="tweetPhoto"]',
        '[data-testid="videoPlayer"]',
        '[data-testid="videoComponent"]'
      ];
      // Ignore media that only lives inside a quoted tweet (deleted quote, etc.).
      let mediaNodes = article.querySelectorAll(media_selector.join(','));
      let media = null;
      for (let i = 0; i < mediaNodes.length; i++) {
        if (!mediaNodes[i].closest('[data-testid="quoteTweet"]')) {
          media = mediaNodes[i];
          break;
        }
      }
      let status_id = statusIdFromArticle(article);
      // On /status/{id} (and lightbox), never use a nested quote's id for the focused tweet.
      if (pathStatus) {
        if (inLightboxDialog) {
          if (status_id && status_id !== pathStatus[1]) {
            article.dataset.detected = 'true';
            return;
          }
          status_id = pathStatus[1];
        } else if (status_id === pathStatus[1] || !status_id) {
          status_id = pathStatus[1];
        }
      }
      let btn_group = article.querySelector('div[role="group"]:last-of-type, ul.tweet-actions, ul.tweet-detail-actions');
      // Photo/video lightbox: player is often outside the article; actions/share still live here.
      if (!media && lightbox && status_id === lightbox[1]) {
        media = btn_group || article.querySelector('div[role="group"]');
      }
      if (!media) {
        // Lightbox side panel may mount before actions exist; retry on later mutations.
        if (inLightboxDialog) return;
        article.dataset.detected = 'true';
        return;
      }
      if (!status_id) status_id = pathStatus && pathStatus[1];
      if (!status_id) {
        if (inLightboxDialog) return;
        article.dataset.detected = 'true';
        return;
      }
      if (!btn_group) {
        if (inLightboxDialog) return;
        return;
      }
      let btn_share = Array.from(btn_group.querySelectorAll(':scope>div>div, li.tweet-action-item>a, li.tweet-detail-action-item>a')).pop();
      if (!btn_share) {
        if (inLightboxDialog) return;
        return;
      }
      btn_share = btn_share.parentNode;
      let btn_down = btn_share.cloneNode(true);
      let btn_el = btn_down.querySelector('button');
      if (btn_el) btn_el.removeAttribute('disabled');
      if (is_tweetdeck) {
        btn_down.firstElementChild.innerHTML = '<svg viewBox="0 0 24 24" style="width: 18px; height: 18px;">' + this.svg + '</svg>';
        btn_down.firstElementChild.removeAttribute('rel');
        btn_down.classList.replace('pull-left', 'pull-right');
      } else {
        let svg = btn_down.querySelector('svg');
        if (svg) svg.innerHTML = this.svg;
      }
      let is_exist = historyHas(status_id);
      this.status(btn_down, 'tmd-down');
      this.status(btn_down, is_exist ? 'completed' : 'download', is_exist ? lang.completed : lang.download);
      btn_down.dataset.statusId = status_id;
      btn_group.insertBefore(btn_down, btn_share.nextSibling);
      btn_down.onclick = () => this.click(btn_down, status_id, is_exist);
      article.dataset.detected = 'true';
      if (show_sensitive) {
        let btn_show = article.querySelector('div[aria-labelledby] div[role="button"][tabindex="0"]:not([data-testid]) > div[dir] > span > span');
        if (btn_show) btn_show.click();
      }
      let imgs = article.querySelectorAll('a[href*="/photo/"]');
      if (imgs.length > 1) {
        imgs.forEach(img => {
          let index = img.href.split('/status/').pop().split('/').pop();
          let btn_img = document.createElement('div');
          btn_img.innerHTML = overlayButtonHtml(this.svg);
          btn_img.classList.add('tmd-down', 'tmd-img');
          btn_img.dataset.statusId = status_id;
          this.status(btn_img, 'download');
          img.parentNode.appendChild(btn_img);
          btn_img.onclick = e => {
            e.preventDefault();
            this.click(btn_img, status_id, is_exist, index);
          };
        });
      }
    },
    addButtonToMedia: function(listitems) {
      listitems.forEach(li => {
        try {
          if (li.dataset.detected) return;
          let status_link = li.querySelector('a[href*="/status/"]');
          if (!status_link) return;
          let status_id = statusIdFromHref(status_link.href);
          if (!status_id) return;
          let is_exist = historyHas(status_id);
          let btn_down = document.createElement('div');
          btn_down.innerHTML = overlayButtonHtml(this.svg);
          btn_down.classList.add('tmd-down', 'tmd-media');
          btn_down.dataset.statusId = status_id;
          this.status(btn_down, is_exist ? 'completed' : 'download', is_exist ? lang.completed : lang.download);
          if (getComputedStyle(li).position === 'static') li.style.position = 'relative';
          li.appendChild(btn_down);
          btn_down.onclick = e => {
            e.preventDefault();
            e.stopPropagation();
            this.click(btn_down, status_id, is_exist);
          };
          li.dataset.detected = 'true';
        } catch (e) {
          console.warn('[TMD] addButtonToMedia', e);
        }
      });
    },
    refreshStatusButtons: function (status_id) {
      if (!status_id) return;
      let title = lang.completed;
      document.querySelectorAll('.tmd-down[data-status-id="' + status_id + '"]').forEach(btn => {
        this.status(btn, 'completed', title);
      });
      // Fallback for buttons created before data-status-id existed / edge cases.
      document.querySelectorAll('li[role="listitem"] a[href*="/status/' + status_id + '"]').forEach(a => {
        let li = a.closest('li[role="listitem"]');
        let btn = li && li.querySelector('.tmd-down');
        if (btn) {
          btn.dataset.statusId = status_id;
          this.status(btn, 'completed', title);
        }
      });
    },
    markDownloaded: async function (status_id) {
      let save_history = await GM_getValue('save_history', true);
      if (save_history && !historyHas(status_id)) {
        historyAdd(status_id);
        await this.storage(status_id);
      }
      this.refreshStatusButtons(status_id);
    },
    buildMediaFiles: function (medias, info, out, index) {
      if (index) medias = [medias[index - 1]].filter(Boolean);
      if (!medias.length) throw new Error('MEDIA_NOT_FOUND');
      let files = [];
      medias.forEach((media, i) => {
        let variants = media.video_info && media.video_info.variants;
        let video = variants && variants.filter(n => n.content_type === 'video/mp4').sort((a, b) => b.bitrate - a.bitrate)[0];
        let url = media.type === 'photo' ? media.media_url_https + ':orig' : video && video.url;
        if (!url) return;
        let file = url.split('/').pop().split(/[:?]/).shift();
        let fileInfo = Object.assign({}, info, {
          url: url,
          file: file,
          'file-name': file.split('.').shift(),
          'file-ext': file.split('.').pop(),
          'file-type': String(media.type || 'video').replace('animated_', '')
        });
        let name = (out.replace(/\.?{file-ext}/, '') + ((medias.length > 1 || index) && !out.match('{file-name}') ? '-' + (index ? index - 1 : i) : '') + '.{file-ext}').replace(/{([^{}:]+)(:[^{}]+)?}/g, (match, key) => fileInfo[key]);
        files.push({url: url, name: name});
      });
      if (!files.length) throw new Error('MEDIA_NOT_FOUND');
      return files;
    },
    resolveFromGraphql: async function (status_id, index, out) {
      let json = await this.fetchJson(status_id);
      if (!json || !json.legacy || !json.core || !json.core.user_results || !json.core.user_results.result || !json.core.user_results.result.legacy) {
        throw new Error('TWEET_UNAVAILABLE');
      }
      let tweet = json.legacy;
      let user = json.core.user_results.result.legacy;
      let datetime = out.match(/{date-time(-local)?:[^{}]+}/) ? out.match(/{date-time(?:-local)?:([^{}]+)}/)[1].replace(/[\\/|<>*?:"]/g, v => INVALID_CHARS[v] || '') : 'YYYYMMDD-hhmmss';
      let info = {};
      info['status-id'] = status_id;
      info['user-name'] = sanitize(user.name);
      info['user-id'] = user.screen_name;
      info['date-time'] = this.formatDate(tweet.created_at, datetime);
      info['date-time-local'] = this.formatDate(tweet.created_at, datetime, true);
      info['full-text'] = sanitize((tweet.full_text || '').split('\n').join(' ').replace(/\s*https:\/\/t\.co\/\w+/g, ''));
      let medias = tweet.extended_entities && tweet.extended_entities.media;
      if (!medias) {
        try {
          let binding = json.card && json.card.legacy && json.card.legacy.binding_values && json.card.legacy.binding_values[0];
          if (binding && binding.value && binding.value.string_value) {
            medias = Object.values(JSON.parse(binding.value.string_value).media_entities);
          }
        } catch (e) {
          medias = null;
        }
      }
      if (!Array.isArray(medias) || medias.length === 0) throw new Error('MEDIA_NOT_FOUND');
      let files = this.buildMediaFiles(medias, info, out, index);
      return {status_id: status_id, user_id: user.screen_name, files: files};
    },
    fetchSyndication: async function (status_id) {
      let token = syndicationToken(status_id);
      let url = 'https://cdn.syndication.twimg.com/tweet-result?id=' + encodeURIComponent(status_id) +
        '&lang=en&token=' + encodeURIComponent(token);
      let timeoutMs = await getTimeoutMs();
      return new Promise((resolve, reject) => {
        let settled = false;
        let cancelTimer = bgTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new Error('TWEET_UNAVAILABLE'));
        }, timeoutMs);
        const done = (fn, arg) => {
          if (settled) return;
          settled = true;
          cancelTimer();
          fn(arg);
        };
        GM_xmlhttpRequest({
          method: 'GET',
          url: url,
          // text + manual parse is more reliable than responseType:json across TM/Violentmonkey
          responseType: 'text',
          anonymous: true,
          timeout: timeoutMs,
          onload: r => {
            if (r.status < 200 || r.status >= 300) {
              done(reject, new Error('TWEET_UNAVAILABLE'));
              return;
            }
            let raw = r.responseText != null ? r.responseText : r.response;
            let data = null;
            try { data = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (e) { data = null; }
            if (!data || typeof data !== 'object' || !Object.keys(data).length) {
              done(reject, new Error('TWEET_UNAVAILABLE'));
              return;
            }
            if (data.__typename === 'TweetTombstone' || data.__typename === 'TweetUnavailable') {
              done(reject, new Error('TWEET_UNAVAILABLE'));
              return;
            }
            done(resolve, data);
          },
          onerror: () => done(reject, new Error('TWEET_UNAVAILABLE')),
          ontimeout: () => done(reject, new Error('TWEET_UNAVAILABLE'))
        });
      });
    },
    resolveFromSyndication: async function (status_id, index, out) {
      let data = await this.fetchSyndication(status_id);
      let user = data.user || {};
      let datetime = out.match(/{date-time(-local)?:[^{}]+}/) ? out.match(/{date-time(?:-local)?:([^{}]+)}/)[1].replace(/[\\/|<>*?:"]/g, v => INVALID_CHARS[v] || '') : 'YYYYMMDD-hhmmss';
      let created = data.created_at || new Date().toISOString();
      let info = {};
      info['status-id'] = status_id;
      info['user-name'] = sanitize(user.name || 'unknown');
      info['user-id'] = user.screen_name || 'unknown';
      info['date-time'] = this.formatDate(created, datetime);
      info['date-time-local'] = this.formatDate(created, datetime, true);
      info['full-text'] = sanitize(String(data.text || '').split('\n').join(' ').replace(/\s*https:\/\/t\.co\/\w+/g, ''));
      let medias = Array.isArray(data.mediaDetails) ? data.mediaDetails.slice() : [];
      if (!medias.length && data.video && Array.isArray(data.video.variants)) {
        let variants = data.video.variants.map(v => ({
          content_type: v.type || v.content_type,
          url: v.src || v.url,
          bitrate: v.bitrate
        }));
        medias = [{type: 'video', video_info: {variants: variants}}];
      }
      if (!medias.length && Array.isArray(data.photos) && data.photos.length) {
        medias = data.photos.map(p => ({
          type: 'photo',
          media_url_https: p.url || p.media_url_https
        }));
      }
      if (!medias.length) throw new Error('MEDIA_NOT_FOUND');
      let files = this.buildMediaFiles(medias, info, out, index);
      return {status_id: status_id, user_id: info['user-id'], files: files};
    },
    collectPageMediaUrls: function (status_id) {
      let found = new Set();
      let re = /https?:\/\/video\.twimg\.com\/[^"'\\\s>]+\.mp4[^"'\\\s>]*/gi;
      let push = (u) => {
        if (!u || u.indexOf('blob:') === 0) return;
        let m = String(u).match(re);
        if (m) m.forEach(x => found.add(x.replace(/&amp;/g, '&')));
        else if (/video\.twimg\.com\/.+\.mp4/i.test(u)) found.add(String(u).replace(/&amp;/g, '&'));
      };
      try {
        performance.getEntriesByType('resource').forEach(e => push(e.name));
      } catch (e) {}
      document.querySelectorAll('video source[src], video[src], a[href*="video.twimg.com"]').forEach(el => {
        push(el.src || el.href || el.getAttribute('src') || el.getAttribute('href'));
      });
      // X often leaves media metadata in script/JSON blobs even when GraphQL tombstones the tweet.
      document.querySelectorAll('script').forEach(s => {
        let t = s.textContent || '';
        if (t.indexOf('video.twimg.com') < 0) return;
        let m;
        re.lastIndex = 0;
        while ((m = re.exec(t))) found.add(m[0].replace(/&amp;/g, '&'));
      });
      return Array.from(found);
    },
    resolveFromPage: async function (status_id, index, out) {
      let urls = this.collectPageMediaUrls(status_id);
      if (!urls.length) throw new Error('TWEET_UNAVAILABLE');
      // Prefer higher-res variants when path includes size hints (…/avc1/WxH/…).
      urls.sort((a, b) => {
        let sa = (a.match(/\/(\d+)x(\d+)\//) || [0, 0, 0]).slice(1).reduce((n, v) => n * Number(v), 1);
        let sb = (b.match(/\/(\d+)x(\d+)\//) || [0, 0, 0]).slice(1).reduce((n, v) => n * Number(v), 1);
        return sb - sa;
      });
      let best = urls[0];
      let pathUser = (location.pathname.match(/^\/([^/]+)\//) || [])[1] || 'unknown';
      let datetime = out.match(/{date-time(-local)?:[^{}]+}/) ? out.match(/{date-time(?:-local)?:([^{}]+)}/)[1].replace(/[\\/|<>*?:"]/g, v => INVALID_CHARS[v] || '') : 'YYYYMMDD-hhmmss';
      let now = new Date().toISOString();
      let info = {
        'status-id': status_id,
        'user-name': sanitize(pathUser),
        'user-id': pathUser,
        'date-time': this.formatDate(now, datetime),
        'date-time-local': this.formatDate(now, datetime, true),
        'full-text': ''
      };
      let medias = [{type: 'video', video_info: {variants: [{content_type: 'video/mp4', url: best, bitrate: 1}]}}];
      let files = this.buildMediaFiles(medias, info, out, index);
      return {status_id: status_id, user_id: pathUser, files: files};
    },
    resolveTweetMedia: async function (status_id, index) {
      let out = (await GM_getValue('filename', filename)).split('\n').join('');
      try {
        return await this.resolveFromGraphql(status_id, index, out);
      } catch (e1) {
        console.warn('[TMD] graphql resolve failed, trying syndication', status_id, e1 && e1.message);
        try {
          return await this.resolveFromSyndication(status_id, index, out);
        } catch (e2) {
          console.warn('[TMD] syndication resolve failed, trying page media', status_id, e2 && e2.message);
          return await this.resolveFromPage(status_id, index, out);
        }
      }
    },
    click: async function (btn, status_id, is_exist, index) {
      if (btn.classList.contains('loading')) return;
      this.status(btn, 'loading');
      try {
        let resolved = await this.resolveTweetMedia(status_id, index);
        let tasks = resolved.files.length;
        let tasks_result = [];
        resolved.files.forEach((file, i) => {
          this.downloader.add({
            url: file.url,
            name: file.name,
            onload: () => {
              tasks -= 1;
              tasks_result.push(((resolved.files.length > 1 || index) ? (index ? index : i + 1) + ': ' : '') + lang.completed);
              this.status(btn, null, tasks_result.sort().join('\n'));
              if (tasks === 0) {
                this.status(btn, 'completed', lang.completed);
                if (!is_exist) this.markDownloaded(status_id);
              }
            },
            onerror: result => {
              tasks = -1;
              tasks_result.push((resolved.files.length > 1 ? i + 1 + ': ' : '') + (result && result.details && result.details.current || 'ERROR'));
              this.status(btn, 'failed', tasks_result.sort().join('\n'));
            }
          });
        });
      } catch (e) {
        console.warn('[TMD] click', e);
        this.status(btn, 'failed', e && e.message ? e.message : 'ERROR');
      }
    },
    status: function (btn, css, title, style) {
      if (css) {
        btn.classList.remove('download', 'completed', 'loading', 'failed');
        btn.classList.add(css);
      }
      if (title) btn.title = title;
      if (style) btn.style.cssText = style;
    },
    settings: async function () {
      const $element = (parent, tag, style, content, css) => {
        let el = document.createElement(tag);
        if (style) el.style.cssText = style;
        if (typeof content !== 'undefined') {
          if (tag === 'input') {
            if (content === 'checkbox') el.type = content;
            else el.value = content;
          } else if (tag === 'textarea') {
            el.value = content;
          } else el.innerHTML = content;
        }
        if (css) css.split(' ').forEach(c => el.classList.add(c));
        parent.appendChild(el);
        return el;
      };
      let wapper = $element(document.body, 'div', null, null, 'tmd-settings-backdrop');
      let wapper_close;
      wapper.onmousedown = e => {
        wapper_close = e.target === wapper;
      };
      wapper.onmouseup = e => {
        if (wapper_close && e.target === wapper) wapper.remove();
      };
      let dialog = $element(wapper, 'div', null, null, 'tmd-settings');
      let header = $element(dialog, 'div', null, null, 'tmd-settings-header');
      let title = $element(header, 'h3', null, lang.dialog.title, 'tmd-settings-title');
      let btn_save = $element(header, 'button', null, lang.dialog.save, 'tmd-btn');
      btn_save.type = 'button';

      let options = $element(dialog, 'div', null, null, 'tmd-settings-section');
      let save_history_row = $element(options, 'label', null, null, 'tmd-settings-row');
      let save_history_text = $element(save_history_row, 'span', null, lang.dialog.save_history, 'tmd-settings-label');
      let save_history_actions = $element(save_history_row, 'span', null, null, 'tmd-settings-actions');
      let clear_history = $element(save_history_actions, 'button', null, lang.dialog.clear_history.replace(/^\(|\)$/g, '') || lang.dialog.clear_history, 'tmd-btn-ghost');
      clear_history.type = 'button';
      let save_history_input = $element(save_history_actions, 'input', null, 'checkbox', 'tmd-switch');
      save_history_input.checked = await GM_getValue('save_history', true);
      save_history_input.onchange = () => {
        GM_setValue('save_history', save_history_input.checked);
      };
      clear_history.onclick = e => {
        e.preventDefault();
        e.stopPropagation();
        if (confirm(lang.dialog.clear_confirm)) {
          history = [];
          syncHistorySet();
          GM_setValue('download_history', []);
        }
      };

      let show_sensitive_row = $element(options, 'label', null, null, 'tmd-settings-row');
      $element(show_sensitive_row, 'span', null, lang.dialog.show_sensitive, 'tmd-settings-label');
      let show_sensitive_input = $element(show_sensitive_row, 'input', null, 'checkbox', 'tmd-switch');
      show_sensitive_input.checked = await GM_getValue('show_sensitive', false);
      show_sensitive_input.onchange = () => {
        show_sensitive = show_sensitive_input.checked;
        GM_setValue('show_sensitive', show_sensitive);
      };

      let limits = $element(dialog, 'div', null, null, 'tmd-settings-section');
      $element(limits, 'div', null, lang.dialog.limits_section, 'tmd-settings-field-label');

      let threads_row = $element(limits, 'label', null, null, 'tmd-settings-row');
      $element(threads_row, 'span', null, lang.dialog.download_max_threads, 'tmd-settings-label');
      let threads_input = $element(threads_row, 'input', null, await getPositiveInt('download_max_threads', LIMIT_DEFAULTS.download_max_threads), 'tmd-settings-number');
      threads_input.type = 'number';
      threads_input.min = '1';

      let retries_row = $element(limits, 'label', null, null, 'tmd-settings-row');
      $element(retries_row, 'span', null, lang.dialog.download_max_retries, 'tmd-settings-label');
      let retries_input = $element(retries_row, 'input', null, await getPositiveInt('download_max_retries', LIMIT_DEFAULTS.download_max_retries), 'tmd-settings-number');
      retries_input.type = 'number';
      retries_input.min = '1';

      let throttle_row = $element(limits, 'label', null, null, 'tmd-settings-row');
      $element(throttle_row, 'span', null, lang.dialog.download_throttle_after, 'tmd-settings-label');
      let throttle_input = $element(throttle_row, 'input', null, await getPositiveInt('download_throttle_after', LIMIT_DEFAULTS.download_throttle_after), 'tmd-settings-number');
      throttle_input.type = 'number';
      throttle_input.min = '1';
      throttle_input.title = lang.dialog.download_throttle_after_hint || '';

      let recover_row = $element(limits, 'label', null, null, 'tmd-settings-row');
      $element(recover_row, 'span', null, lang.dialog.download_recover_after, 'tmd-settings-label');
      let recover_input = $element(recover_row, 'input', null, await getPositiveInt('download_recover_after', LIMIT_DEFAULTS.download_recover_after), 'tmd-settings-number');
      recover_input.type = 'number';
      recover_input.min = '1';
      recover_input.title = lang.dialog.download_recover_after_hint || '';

      let timeout_row = $element(limits, 'label', null, null, 'tmd-settings-row');
      $element(timeout_row, 'span', null, lang.dialog.download_timeout_sec, 'tmd-settings-label');
      let timeout_input = $element(timeout_row, 'input', null, await getPositiveInt('download_timeout_sec', LIMIT_DEFAULTS.download_timeout_sec), 'tmd-settings-number');
      timeout_input.type = 'number';
      timeout_input.min = '10';
      timeout_input.title = lang.dialog.download_timeout_sec_hint || '';

      let hard_cap_row = $element(limits, 'label', null, null, 'tmd-settings-row');
      $element(hard_cap_row, 'span', null, lang.dialog.bulk_hard_cap, 'tmd-settings-label');
      let hard_cap_input = $element(hard_cap_row, 'input', null, await getPositiveInt('bulk_hard_cap', LIMIT_DEFAULTS.bulk_hard_cap), 'tmd-settings-number');
      hard_cap_input.type = 'number';
      hard_cap_input.min = '1';

      let zip_conc_row = $element(limits, 'label', null, null, 'tmd-settings-row');
      $element(zip_conc_row, 'span', null, lang.dialog.zip_fetch_concurrency, 'tmd-settings-label');
      let zip_conc_input = $element(zip_conc_row, 'input', null, await getPositiveInt('zip_fetch_concurrency', LIMIT_DEFAULTS.zip_fetch_concurrency), 'tmd-settings-number');
      zip_conc_input.type = 'number';
      zip_conc_input.min = '1';
      zip_conc_input.title = lang.dialog.zip_fetch_concurrency_hint || '';

      let persist_row = $element(limits, 'label', null, null, 'tmd-settings-row');
      $element(persist_row, 'span', null, lang.dialog.bulk_persist_retry, 'tmd-settings-label');
      let persist_input = $element(persist_row, 'input', null, 'checkbox', 'tmd-switch');
      persist_input.checked = await GM_getValue('bulk_persist_retry', true);
      persist_input.title = lang.dialog.bulk_persist_retry_hint || '';
      persist_input.onchange = () => {
        GM_setValue('bulk_persist_retry', persist_input.checked);
      };

      let cross_tab_row = $element(limits, 'label', null, null, 'tmd-settings-row');
      $element(cross_tab_row, 'span', null, lang.dialog.cross_tab_sync, 'tmd-settings-label');
      let cross_tab_input = $element(cross_tab_row, 'input', null, 'checkbox', 'tmd-switch');
      cross_tab_input.checked = await GM_getValue('cross_tab_sync', true);
      cross_tab_input.title = lang.dialog.cross_tab_sync_hint || '';
      cross_tab_input.onchange = () => {
        GM_setValue('cross_tab_sync', cross_tab_input.checked);
        TabSync.refresh();
      };

      let bulk = $element(dialog, 'div', null, null, 'tmd-settings-section');
      $element(bulk, 'div', null, lang.dialog.bulk_section, 'tmd-settings-field-label');

      let bulk_zip_row = $element(bulk, 'label', null, null, 'tmd-settings-row');
      $element(bulk_zip_row, 'span', null, lang.dialog.bulk_zip, 'tmd-settings-label');
      let bulk_zip_input = $element(bulk_zip_row, 'input', null, 'checkbox', 'tmd-switch');
      bulk_zip_input.checked = await GM_getValue('bulk_zip', true);

      let bulk_chunk_row = $element(bulk, 'label', null, null, 'tmd-settings-row');
      $element(bulk_chunk_row, 'span', null, lang.dialog.bulk_zip_chunk, 'tmd-settings-label');
      let bulk_chunk_input = $element(bulk_chunk_row, 'input', null, 'checkbox', 'tmd-switch');
      bulk_chunk_input.checked = await GM_getValue('bulk_zip_chunk', true);

      let bulk_warn = $element(bulk, 'div', null, lang.dialog.bulk_zip_unchunked_warn, 'tmd-settings-warn');

      let bulk_files_row = $element(bulk, 'label', null, null, 'tmd-settings-row');
      $element(bulk_files_row, 'span', null, lang.dialog.bulk_zip_max_files, 'tmd-settings-label');
      let bulk_files_input = $element(bulk_files_row, 'input', null, await getPositiveInt('bulk_zip_max_files', LIMIT_DEFAULTS.bulk_zip_max_files), 'tmd-settings-number');
      bulk_files_input.type = 'number';
      bulk_files_input.min = '1';

      let bulk_mb_row = $element(bulk, 'label', null, null, 'tmd-settings-row');
      $element(bulk_mb_row, 'span', null, lang.dialog.bulk_zip_max_mb, 'tmd-settings-label');
      let bulk_mb_input = $element(bulk_mb_row, 'input', null, await getPositiveInt('bulk_zip_max_mb', LIMIT_DEFAULTS.bulk_zip_max_mb), 'tmd-settings-number');
      bulk_mb_input.type = 'number';
      bulk_mb_input.min = '1';

      let bulk_limit_enable_row = $element(bulk, 'label', null, null, 'tmd-settings-row');
      $element(bulk_limit_enable_row, 'span', null, lang.dialog.bulk_scrape_limit_enabled, 'tmd-settings-label');
      let bulk_limit_enable_input = $element(bulk_limit_enable_row, 'input', null, 'checkbox', 'tmd-switch');
      bulk_limit_enable_input.checked = await GM_getValue('bulk_scrape_limit_enabled', false);

      let bulk_limit_row = $element(bulk, 'label', null, null, 'tmd-settings-row');
      $element(bulk_limit_row, 'span', null, lang.dialog.bulk_scrape_limit, 'tmd-settings-label');
      let bulk_limit_input = $element(bulk_limit_row, 'input', null, await getPositiveInt('bulk_scrape_limit', LIMIT_DEFAULTS.bulk_scrape_limit), 'tmd-settings-number');
      bulk_limit_input.type = 'number';
      bulk_limit_input.min = '1';

      let bulk_redownload_row = $element(bulk, 'label', null, null, 'tmd-settings-row');
      $element(bulk_redownload_row, 'span', null, lang.dialog.bulk_redownload, 'tmd-settings-label');
      let bulk_redownload_input = $element(bulk_redownload_row, 'input', null, 'checkbox', 'tmd-switch');
      bulk_redownload_input.checked = await GM_getValue('bulk_redownload', false);

      let bulk_manual_row = $element(bulk, 'label', null, null, 'tmd-settings-row');
      $element(bulk_manual_row, 'span', null, lang.dialog.bulk_manual_scroll, 'tmd-settings-label');
      let bulk_manual_input = $element(bulk_manual_row, 'input', null, 'checkbox', 'tmd-switch');
      bulk_manual_input.checked = await GM_getValue('bulk_manual_scroll', false);

      let bulk_stream_row = $element(bulk, 'label', null, null, 'tmd-settings-row');
      $element(bulk_stream_row, 'span', null, lang.dialog.bulk_stream_download, 'tmd-settings-label');
      let bulk_stream_input = $element(bulk_stream_row, 'input', null, 'checkbox', 'tmd-switch');
      bulk_stream_input.checked = await GM_getValue('bulk_stream_download', true);
      bulk_stream_input.title = lang.dialog.bulk_stream_download_hint || '';

      const syncBulkUi = () => {
        let zipOn = bulk_zip_input.checked;
        bulk_chunk_row.style.display = zipOn ? '' : 'none';
        bulk_files_row.style.display = zipOn && bulk_chunk_input.checked ? '' : 'none';
        bulk_mb_row.style.display = zipOn && bulk_chunk_input.checked ? '' : 'none';
        bulk_warn.style.display = zipOn && !bulk_chunk_input.checked ? '' : 'none';
        bulk_limit_row.style.display = bulk_limit_enable_input.checked ? '' : 'none';
        bulk_stream_row.style.display = zipOn ? 'none' : '';
      };
      bulk_zip_input.onchange = () => {
        GM_setValue('bulk_zip', bulk_zip_input.checked);
        syncBulkUi();
      };
      bulk_chunk_input.onchange = () => {
        GM_setValue('bulk_zip_chunk', bulk_chunk_input.checked);
        syncBulkUi();
      };
      bulk_limit_enable_input.onchange = () => {
        GM_setValue('bulk_scrape_limit_enabled', bulk_limit_enable_input.checked);
        syncBulkUi();
      };
      bulk_redownload_input.onchange = () => {
        GM_setValue('bulk_redownload', bulk_redownload_input.checked);
      };
      bulk_manual_input.onchange = () => {
        GM_setValue('bulk_manual_scroll', bulk_manual_input.checked);
      };
      bulk_stream_input.onchange = () => {
        GM_setValue('bulk_stream_download', bulk_stream_input.checked);
      };
      syncBulkUi();

      let filename_div = $element(dialog, 'div', null, null, 'tmd-settings-section');
      let filename_label = $element(filename_div, 'label', null, lang.dialog.pattern, 'tmd-settings-field-label');
      let filename_input = $element(filename_div, 'textarea', null, await GM_getValue('filename', filename), 'tmd-settings-textarea');
      filename_label.setAttribute('for', 'tmd-filename');
      filename_input.id = 'tmd-filename';
      let filename_tags = $element(filename_div, 'div', null, `
<button type="button" class="tmd-tag" title="user name">{user-name}</button>
<button type="button" class="tmd-tag" title="The user name after @ sign.">{user-id}</button>
<button type="button" class="tmd-tag" title="example: 1234567890987654321">{status-id}</button>
<button type="button" class="tmd-tag" title="{date-time} : Posted time in UTC.\n{date-time-local} : Your local time zone.\n\nDefault:\nYYYYMMDD-hhmmss => 20201231-235959\n\nExample of custom:\n{date-time:DD-MMM-YY hh.mm} => 31-DEC-21 23.59">{date-time}</button>
<button type="button" class="tmd-tag" title="Text content in tweet.">{full-text}</button>
<button type="button" class="tmd-tag" title="Type of &#34;video&#34; or &#34;photo&#34; or &#34;gif&#34;.">{file-type}</button>
<button type="button" class="tmd-tag" title="Original filename from URL.">{file-name}</button>
`, 'tmd-settings-tags');
      filename_input.selectionStart = filename_input.value.length;
      filename_tags.querySelectorAll('.tmd-tag').forEach(tag => {
        tag.onclick = () => {
          let ss = filename_input.selectionStart;
          let se = filename_input.selectionEnd;
          filename_input.value = filename_input.value.substring(0, ss) + tag.innerText + filename_input.value.substring(se);
          filename_input.selectionStart = ss + tag.innerText.length;
          filename_input.selectionEnd = ss + tag.innerText.length;
          filename_input.focus();
        };
      });
      btn_save.onclick = async () => {
        await GM_setValue('filename', filename_input.value);
        const savePositive = async (input, key) => {
          let v = parseInt(input.value, 10);
          if (!isNaN(v) && v > 0) await GM_setValue(key, v);
        };
        await savePositive(threads_input, 'download_max_threads');
        await savePositive(retries_input, 'download_max_retries');
        await savePositive(throttle_input, 'download_throttle_after');
        await savePositive(recover_input, 'download_recover_after');
        await savePositive(timeout_input, 'download_timeout_sec');
        await savePositive(hard_cap_input, 'bulk_hard_cap');
        await savePositive(zip_conc_input, 'zip_fetch_concurrency');
        await GM_setValue('bulk_persist_retry', persist_input.checked);
        await GM_setValue('cross_tab_sync', cross_tab_input.checked);
        await savePositive(bulk_files_input, 'bulk_zip_max_files');
        await savePositive(bulk_mb_input, 'bulk_zip_max_mb');
        await GM_setValue('bulk_scrape_limit_enabled', bulk_limit_enable_input.checked);
        await savePositive(bulk_limit_input, 'bulk_scrape_limit');
        await GM_setValue('bulk_manual_scroll', bulk_manual_input.checked);
        await GM_setValue('bulk_stream_download', bulk_stream_input.checked);
        await TabSync.refresh();
        await TMD.downloader.refreshLimits();
        wapper.remove();
      };
    },
    fetchJson: async function (status_id) {
      let base_url = `https://${host}/i/api/graphql/2ICDjqPd81tulZcYrtpTuQ/TweetResultByRestId`;
      let variables = {
        tweetId: status_id,
        with_rux_injections: false,
        includePromotedContent: true,
        withCommunity: true,
        withQuickPromoteEligibilityTweetFields: true,
        withBirdwatchNotes: true,
        withVoice: true,
        withV2Timeline: true
      };
      let features = {
        articles_preview_enabled: true,
        c9s_tweet_anatomy_moderator_badge_enabled: true,
        communities_web_enable_tweet_community_results_fetch: false,
        creator_subscriptions_quote_tweet_preview_enabled: false,
        creator_subscriptions_tweet_preview_api_enabled: false,
        freedom_of_speech_not_reach_fetch_enabled: true,
        graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
        longform_notetweets_consumption_enabled: false,
        longform_notetweets_inline_media_enabled: true,
        longform_notetweets_rich_text_read_enabled: false,
        premium_content_api_read_enabled: false,
        profile_label_improvements_pcf_label_in_post_enabled: true,
        responsive_web_edit_tweet_api_enabled: false,
        responsive_web_enhance_cards_enabled: false,
        responsive_web_graphql_exclude_directive_enabled: false,
        responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
        responsive_web_graphql_timeline_navigation_enabled: false,
        responsive_web_grok_analysis_button_from_backend: false,
        responsive_web_grok_analyze_button_fetch_trends_enabled: false,
        responsive_web_grok_analyze_post_followups_enabled: false,
        responsive_web_grok_image_annotation_enabled: false,
        responsive_web_grok_share_attachment_enabled: false,
        responsive_web_grok_show_grok_translated_post: false,
        responsive_web_jetfuel_frame: false,
        responsive_web_media_download_video_enabled: false,
        responsive_web_twitter_article_tweet_consumption_enabled: true,
        rweb_tipjar_consumption_enabled: true,
        rweb_video_screen_enabled: false,
        standardized_nudges_misinfo: true,
        tweet_awards_web_tipping_enabled: false,
        tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
        tweetypie_unmention_optimization_enabled: false,
        verified_phone_label_enabled: false,
        view_counts_everywhere_api_enabled: true
      };
      let url = `${base_url}?variables=${encodeURIComponent(JSON.stringify(variables))}&features=${encodeURIComponent(JSON.stringify(features))}`;
      let cookies = this.getCookie();
      let headers = {
        authorization: 'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA',
        'x-twitter-active-user': 'yes',
        'x-twitter-client-language': cookies.lang,
        'x-csrf-token': cookies.ct0
      };
      if (cookies.ct0 && cookies.ct0.length === 32) headers['x-guest-token'] = cookies.gt;
      let timeoutMs = await getTimeoutMs();
      let ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      let cancelAbort = bgTimeout(() => { if (ctrl) ctrl.abort(); }, timeoutMs);
      let tweet_detail;
      try {
        let fetchPromise = fetch(url, ctrl ? {headers: headers, signal: ctrl.signal} : {headers: headers});
        let result = await Promise.race([
          fetchPromise,
          sleep(timeoutMs).then(() => { throw new Error('TIMEOUT'); })
        ]);
        tweet_detail = await result.json();
      } catch (e) {
        throw new Error('TWEET_UNAVAILABLE');
      } finally {
        cancelAbort();
      }
      let tweet_result = tweet_detail && tweet_detail.data && tweet_detail.data.tweetResult && tweet_detail.data.tweetResult.result;
      if (!tweet_result) throw new Error('TWEET_UNAVAILABLE');
      if (tweet_result.__typename === 'TweetUnavailable' || tweet_result.__typename === 'TweetTombstone') {
        throw new Error('TWEET_UNAVAILABLE');
      }
      let tweet = tweet_result.tweet || tweet_result;
      if (tweet && (tweet.__typename === 'TweetUnavailable' || tweet.__typename === 'TweetTombstone')) {
        throw new Error('TWEET_UNAVAILABLE');
      }
      return tweet;
    },
    getCookie: function (name) {
      let cookies = {};
      document.cookie.split(';').filter(n => n.indexOf('=') > 0).forEach(n => {
        n.replace(/^([^=]+)=(.+)$/, (match, name, value) => {
          cookies[name.trim()] = value.trim();
        });
      });
      return name ? cookies[name] : cookies;
    },
    storage: async function (value) {
      let data = await GM_getValue('download_history', []);
      if (!Array.isArray(data)) data = [];
      let data_length = data.length;
      if (value) {
        if (Array.isArray(value)) data = data.concat(value);
        else if (data.indexOf(value) < 0) data.push(value);
      } else return data;
      if (data.length > data_length) GM_setValue('download_history', data);
    },
    storage_obsolete: function (is_remove) {
      let data = JSON.parse(localStorage.getItem('history') || '[]');
      if (is_remove) localStorage.removeItem('history');
      else return data;
    },
    formatDate: function (i, o, tz) {
      let d = new Date(i);
      if (tz) d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
      let m = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
      let v = {
        YYYY: d.getUTCFullYear().toString(),
        YY: d.getUTCFullYear().toString(),
        MM: d.getUTCMonth() + 1,
        MMM: m[d.getUTCMonth()],
        DD: d.getUTCDate(),
        hh: d.getUTCHours(),
        mm: d.getUTCMinutes(),
        ss: d.getUTCSeconds(),
        h2: d.getUTCHours() % 12,
        ap: d.getUTCHours() < 12 ? 'AM' : 'PM'
      };
      return o.replace(/(YY(YY)?|MMM?|DD|hh|mm|ss|h2|ap)/g, n => ('0' + v[n]).slice(-n.length));
    },
    fetchBuffer: async function (url) {
      let timeoutMs = await getTimeoutMs();
      await TabSync.acquire('fetch');
      try {
        return await new Promise((resolve, reject) => {
          let settled = false;
          let cancelTimer = bgTimeout(() => {
            if (settled) return;
            settled = true;
            reject(new Error('TIMEOUT'));
          }, timeoutMs);
          const done = (fn, arg) => {
            if (settled) return;
            settled = true;
            cancelTimer();
            fn(arg);
          };
          GM_xmlhttpRequest({
            method: 'GET',
            url: url,
            responseType: 'arraybuffer',
            timeout: timeoutMs,
            onload: r => {
              if (r.status >= 200 && r.status < 300) done(resolve, r.response);
              else done(reject, new Error('HTTP_' + r.status));
            },
            onerror: () => done(reject, new Error('NETWORK')),
            ontimeout: () => done(reject, new Error('TIMEOUT'))
          });
        });
      } finally {
        TabSync.release('fetch');
      }
    },
    saveBlob: async function (blob, name) {
      let timeoutMs = await getTimeoutMs();
      await TabSync.acquire('download');
      try {
        return await new Promise((resolve, reject) => {
          let url = URL.createObjectURL(blob);
          let settled = false;
          let cancelTimer = bgTimeout(() => {
            if (settled) return;
            settled = true;
            URL.revokeObjectURL(url);
            reject(new Error('TIMEOUT'));
          }, timeoutMs);
          const finish = (fn, arg) => {
            if (settled) return;
            settled = true;
            cancelTimer();
            URL.revokeObjectURL(url);
            fn(arg);
          };
          acquireBgKeepAlive();
          GM_download({
            url: url,
            name: name,
            onload: () => finish(resolve),
            onerror: result => finish(reject, result || new Error('DOWNLOAD_FAILED')),
            ontimeout: result => finish(reject, result || new Error('TIMEOUT'))
          });
        }).finally(() => {
          releaseBgKeepAlive();
        });
      } finally {
        TabSync.release('download');
      }
    },
    bulk: (function () {
      let bar, fab, statusEl, fabStatusEl, startBtn, stopBtn, hideBtn, optsEl;
      let zipInput, chunkInput, redownloadInput, filesInput, mbInput, limitEnabledInput, limitInput, limitFields, warnEl, chunkFields, manualInput, streamInput;
      let running = false;
      let abort = false;
      let collapsed = false;
      let lastPath = '';
      let phase = 'idle'; // idle | collect-manual | collect-auto | download
      let manualProceed = false;

      function setStatus(text) {
        let line = text || '';
        if (line) {
          let s = TabSync.summary();
          if (s.enabled && s.peers > 0) {
            let peerLine = (lang.bulk.peers || '+{n} other tab(s)')
              .replace('{n}', String(s.peers));
            if (s.peerBulk > 0) {
              peerLine += ' · ' + (lang.bulk.peers_bulk || '{n} also bulk-downloading')
                .replace('{n}', String(s.peerBulk));
            }
            line += ' | ' + peerLine;
          }
        }
        if (statusEl) statusEl.textContent = line;
        if (fab) {
          let base = lang && lang.bulk ? lang.bulk.show_title : 'Show bulk download panel';
          fab.title = line ? (base + ' - ' + line) : base;
          fab.setAttribute('aria-label', fab.title);
        }
        if (fabStatusEl) {
          fabStatusEl.textContent = line ? '•' : '';
          fabStatusEl.style.display = line && running ? '' : 'none';
        }
      }

      function applyCollapsed() {
        if (!bar) return;
        if (!isMediaPage()) {
          bar.style.display = 'none';
          if (fab) fab.style.display = 'none';
          return;
        }
        if (collapsed) {
          bar.style.display = 'none';
          if (fab) fab.style.display = 'flex';
        } else {
          bar.style.display = '';
          if (fab) fab.style.display = 'none';
        }
      }

      function setCollapsed(value) {
        collapsed = !!value;
        GM_setValue('bulk_bar_collapsed', collapsed);
        applyCollapsed();
      }

      function updateStartLabel(foundCount) {
        if (!startBtn) return;
        if (phase === 'collect-manual') {
          let streaming = !!(streamInput && streamInput.checked && zipInput && !zipInput.checked);
          let tpl = streaming
            ? (lang.bulk.finish_scroll || 'Done scrolling ({n} found)')
            : (lang.bulk.download_found || 'Download {n} found');
          startBtn.textContent = tpl.replace('{n}', String(foundCount != null ? foundCount : 0));
          return;
        }
        if (running) return;
        let manual = !!(manualInput && manualInput.checked);
        startBtn.textContent = manual ? (lang.bulk.watch || 'Watch while I scroll') : lang.bulk.start;
      }

      function setRunning(isRunning, mode) {
        let wasRunning = running;
        running = isRunning;
        phase = isRunning ? (mode || 'download') : 'idle';
        let allowStart = mode === 'collect-manual';
        if (startBtn) startBtn.disabled = isRunning && !allowStart;
        if (stopBtn) stopBtn.disabled = !isRunning;
        if (hideBtn) hideBtn.disabled = false;
        [zipInput, chunkInput, redownloadInput, filesInput, mbInput, limitEnabledInput, limitInput, manualInput, streamInput].forEach(el => {
          if (el) el.disabled = isRunning;
        });
        if (fab) fab.classList.toggle('tmd-bulk-fab-running', isRunning);
        if (isRunning && !wasRunning) acquireBgKeepAlive();
        else if (!isRunning && wasRunning) releaseBgKeepAlive();
        TabSync.setBulk(isRunning, isMediaPage() ? mediaPageUser() : '');
        if (!isRunning) updateStartLabel();
      }

      function syncOptUi() {
        if (!zipInput) return;
        let zipOn = zipInput.checked;
        if (chunkInput) chunkInput.closest('.tmd-bulk-opt').style.display = zipOn ? '' : 'none';
        if (chunkFields) chunkFields.style.display = zipOn && chunkInput.checked ? '' : 'none';
        if (warnEl) warnEl.style.display = zipOn && !chunkInput.checked ? '' : 'none';
        if (limitFields) limitFields.style.display = limitEnabledInput && limitEnabledInput.checked ? '' : 'none';
        if (streamInput) {
          let streamOpt = streamInput.closest('.tmd-bulk-opt');
          if (streamOpt) streamOpt.style.display = zipOn ? 'none' : '';
        }
        if (optsEl) {
          let hint = optsEl.querySelector('.tmd-bulk-hint');
          if (hint) {
            let streaming = !zipOn && streamInput && streamInput.checked;
            if (streaming) hint.textContent = lang.bulk.opts_hint_stream || lang.bulk.opts_hint;
            else if (manualInput && manualInput.checked) hint.textContent = lang.bulk.opts_hint_manual || lang.bulk.opts_hint;
            else hint.textContent = lang.bulk.opts_hint;
          }
        }
        if (!running) updateStartLabel();
      }

      async function loadOptDefaults() {
        if (!zipInput || running) return;
        zipInput.checked = await GM_getValue('bulk_zip', true);
        chunkInput.checked = await GM_getValue('bulk_zip_chunk', true);
        redownloadInput.checked = await GM_getValue('bulk_redownload', false);
        filesInput.value = await getPositiveInt('bulk_zip_max_files', LIMIT_DEFAULTS.bulk_zip_max_files);
        mbInput.value = await getPositiveInt('bulk_zip_max_mb', LIMIT_DEFAULTS.bulk_zip_max_mb);
        limitEnabledInput.checked = await GM_getValue('bulk_scrape_limit_enabled', false);
        limitInput.value = await getPositiveInt('bulk_scrape_limit', LIMIT_DEFAULTS.bulk_scrape_limit);
        if (manualInput) manualInput.checked = await GM_getValue('bulk_manual_scroll', false);
        if (streamInput) streamInput.checked = await GM_getValue('bulk_stream_download', true);
        syncOptUi();
      }

      function readRunOptions() {
        let maxFiles = parseInt(filesInput && filesInput.value, 10);
        let maxMb = parseInt(mbInput && mbInput.value, 10);
        let limit = parseInt(limitInput && limitInput.value, 10);
        let zip = !!(zipInput && zipInput.checked);
        return {
          zip: zip,
          chunk: !!(chunkInput && chunkInput.checked),
          redownload: !!(redownloadInput && redownloadInput.checked),
          maxFiles: !isNaN(maxFiles) && maxFiles > 0 ? maxFiles : LIMIT_DEFAULTS.bulk_zip_max_files,
          maxMb: !isNaN(maxMb) && maxMb > 0 ? maxMb : LIMIT_DEFAULTS.bulk_zip_max_mb,
          limitEnabled: !!(limitEnabledInput && limitEnabledInput.checked),
          limit: !isNaN(limit) && limit > 0 ? limit : LIMIT_DEFAULTS.bulk_scrape_limit,
          manual: !!(manualInput && manualInput.checked),
          stream: !zip && !!(streamInput && streamInput.checked)
        };
      }

      function scanIds(seen, ids, onNewId) {
        document.querySelectorAll('li[role="listitem"] a[href*="/status/"]').forEach(a => {
          let id = statusIdFromHref(a.href);
          if (id && !seen.has(id)) {
            seen.add(id);
            ids.push(id);
            if (onNewId) onNewId(id);
          }
        });
      }

      async function downloadOneLoose(status_id, timeoutSec) {
        await bulkHumanPace();
        await TabSync.acquire('fetch');
        let resolved;
        try {
          resolved = await TMD.resolveTweetMedia(status_id);
        } finally {
          TabSync.release('fetch');
        }
        let fileCount = resolved.files.length;
        if (!fileCount) throw new Error('MEDIA_NOT_FOUND');
        let ok = await new Promise(resolve => {
          let left = fileCount;
          let success = true;
          let settled = false;
          let cancelTimer = bgTimeout(() => {
            if (settled) return;
            settled = true;
            resolve(false);
          }, timeoutSec * 1000 * Math.max(1, fileCount));
          const finish = (value) => {
            if (settled) return;
            settled = true;
            cancelTimer();
            resolve(value);
          };
          (async () => {
            for (let i = 0; i < resolved.files.length; i++) {
              if (settled) return;
              if (i > 0) await humanPause(25, 110);
              let file = resolved.files[i];
              TMD.downloader.add({
                url: file.url,
                name: file.name,
                onload: () => {
                  left -= 1;
                  if (left === 0) finish(success);
                },
                onerror: () => {
                  success = false;
                  left -= 1;
                  if (left === 0) finish(false);
                }
              });
            }
          })().catch(e => {
            console.warn('[TMD] bulk loose queue', status_id, e);
            finish(false);
          });
        });
        if (ok) await TMD.markDownloaded(status_id);
        return ok;
      }

      function isWindowScroller(root) {
        return !root || root === document.documentElement || root === document.body || root === document.scrollingElement;
      }

      function getScrollRoot() {
        let best = document.scrollingElement || document.documentElement;
        let bestDelta = (best.scrollHeight || 0) - (best.clientHeight || 0);
        let consider = (el) => {
          if (!el) return;
          let delta = (el.scrollHeight || 0) - (el.clientHeight || 0);
          if (delta > bestDelta + 40) {
            best = el;
            bestDelta = delta;
          }
        };
        consider(document.querySelector('[data-testid="primaryColumn"]'));
        consider(document.querySelector('main[role="main"]'));
        consider(document.querySelector('main'));
        let item = document.querySelector('li[role="listitem"]');
        if (item) {
          let p = item.parentElement;
          while (p && p !== document.body) {
            let st = window.getComputedStyle(p);
            if ((st.overflowY === 'auto' || st.overflowY === 'scroll' || st.overflowY === 'overlay') &&
                p.scrollHeight > p.clientHeight + 80) {
              consider(p);
            }
            p = p.parentElement;
          }
        }
        return best;
      }

      function getScrollTop(root) {
        return isWindowScroller(root) ? (window.scrollY || window.pageYOffset || 0) : root.scrollTop;
      }

      function getClientHeight(root) {
        return isWindowScroller(root) ? window.innerHeight : root.clientHeight;
      }

      function getScrollHeight(root) {
        if (isWindowScroller(root)) {
          return Math.max(
            document.documentElement.scrollHeight || 0,
            document.body ? document.body.scrollHeight : 0,
            root.scrollHeight || 0
          );
        }
        return root.scrollHeight || 0;
      }

      function scrollToY(root, y) {
        if (isWindowScroller(root)) window.scrollTo(0, y);
        else root.scrollTo(0, y);
      }

      function scrollByY(root, y) {
        if (isWindowScroller(root)) window.scrollBy(0, y);
        else root.scrollBy(0, y);
      }

      function isNearBottom(root, pad) {
        pad = pad == null ? 400 : pad;
        return getScrollTop(root) + getClientHeight(root) >= getScrollHeight(root) - pad;
      }

      function isLoadingMore() {
        return !!(
          document.querySelector('[role="progressbar"]') ||
          document.querySelector('[data-testid="primaryColumn"] svg[aria-label*="Loading" i]') ||
          document.querySelector('[data-testid="primaryColumn"] svg[aria-label*="Laden" i]')
        );
      }

      async function collectIdsAuto(limit, onProgress, onNewId) {
        let seen = new Set();
        let ids = [];
        let root = getScrollRoot();
        scrollToY(root, 0);
        await sleep(jitter(320));
        // Only "no new status IDs" counts as idle. Scroll-height jitter must not reset this.
        // Stay patient: X often pauses loading mid-grid before the next chunk arrives.
        let noNewIdRounds = 0;
        let endConfirm = 0;
        let stableBottomHeight = -1;
        const END_CONFIRM_NEED = 5;
        const MAX_NO_NEW = 14;

        while (!abort && ids.length < limit) {
          root = getScrollRoot();
          let before = ids.length;
          scanIds(seen, ids, onNewId);
          if (ids.length > limit) ids.length = limit;
          onProgress(ids.length);
          if (ids.length >= limit) break;

          let items = document.querySelectorAll('li[role="listitem"]');
          let last = items[items.length - 1];
          if (last) {
            try { last.scrollIntoView({ block: 'end', inline: 'nearest' }); } catch (e) { /* ignore */ }
          }
          let scrollMul = 1.45 + Math.random() * 0.7;
          scrollByY(root, Math.max(getClientHeight(root) * scrollMul, randInt(1400, 2200)));

          let idGrew = false;
          let waitedForLoader = false;
          for (let i = 0; i < 10 && !abort; i++) {
            await sleep(jitter(220, 0.4));
            scanIds(seen, ids, onNewId);
            if (ids.length > limit) ids.length = limit;
            if (ids.length > before) {
              idGrew = true;
              break;
            }
            if (isLoadingMore() && i < 8) {
              waitedForLoader = true;
              continue;
            }
            // Wait longer before assuming "quiet" - loader often appears late.
            if (!isLoadingMore() && i >= 5) break;
          }
          onProgress(ids.length);
          if (ids.length >= limit) break;

          if (idGrew) {
            noNewIdRounds = 0;
            endConfirm = 0;
            stableBottomHeight = -1;
            // Occasional dwell after a successful page, like a human pausing on the grid.
            if (Math.random() < 0.18) await humanPause(200, 700);
            continue;
          }

          noNewIdRounds += 1;
          scrollToY(root, getScrollHeight(root));
          await sleep(jitter(waitedForLoader || isLoadingMore() ? 700 : 450, 0.4));
          scanIds(seen, ids, onNewId);
          if (ids.length > limit) ids.length = limit;
          onProgress(ids.length);
          if (ids.length > before) {
            noNewIdRounds = 0;
            endConfirm = 0;
            stableBottomHeight = -1;
            continue;
          }

          let atBottom = isNearBottom(root, 280);
          let loading = isLoadingMore();
          let h = getScrollHeight(root);
          if (atBottom && !loading) {
            if (stableBottomHeight >= 0 && Math.abs(h - stableBottomHeight) < 60) {
              endConfirm += 1;
            } else {
              endConfirm = 0;
              stableBottomHeight = h;
            }
            // Pause between confirms so a late page can still arrive.
            await sleep(jitter(450, 0.4));
            scanIds(seen, ids, onNewId);
            if (ids.length > before) {
              noNewIdRounds = 0;
              endConfirm = 0;
              stableBottomHeight = -1;
              onProgress(ids.length);
              continue;
            }
          } else {
            endConfirm = 0;
            if (!atBottom) stableBottomHeight = -1;
          }

          if (endConfirm >= END_CONFIRM_NEED) break;
          if (!atBottom) {
            scrollByY(root, randInt(2400, 3600));
            await sleep(jitter(300, 0.4));
            continue;
          }
          if (noNewIdRounds >= MAX_NO_NEW) break;
        }
        return ids;
      }

      async function collectIdsManual(limit, onProgress, onNewId) {
        let seen = new Set();
        let ids = [];
        let lastReported = -1;
        let scrollQueued = false;
        return await new Promise(resolve => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearInterval(iv);
            window.removeEventListener('scroll', onScroll, true);
            document.removeEventListener('scroll', onScroll, true);
            resolve(ids);
          };
          const tick = () => {
            if (done) return;
            scanIds(seen, ids, onNewId);
            if (ids.length > limit) ids.length = limit;
            // Only touch the UI when the count changes - avoids layout thrash while scrolling.
            if (ids.length !== lastReported) {
              lastReported = ids.length;
              onProgress(ids.length);
            }
            if (abort || manualProceed || ids.length >= limit) finish();
          };
          const onScroll = () => {
            if (scrollQueued || done) return;
            scrollQueued = true;
            requestAnimationFrame(() => {
              scrollQueued = false;
              tick();
            });
          };
          // No MutationObserver: updating our status/button would re-fire it and freeze the tab.
          const iv = setInterval(tick, 500);
          window.addEventListener('scroll', onScroll, { passive: true, capture: true });
          document.addEventListener('scroll', onScroll, { passive: true, capture: true });
          tick();
        });
      }

      return {
        ensureBar: async function () {
          let onMedia = isMediaPage();
          if (!onMedia) {
            if (bar) bar.style.display = 'none';
            if (fab) fab.style.display = 'none';
            lastPath = location.pathname;
            return;
          }
          if (!bar) {
            collapsed = await GM_getValue('bulk_bar_collapsed', false);
            bar = document.createElement('div');
            bar.className = 'tmd-bulk-bar';
            bar.innerHTML =
              '<div class="tmd-bulk-bar-inner">' +
                '<div class="tmd-bulk-actions">' +
                  '<button type="button" class="tmd-btn tmd-bulk-start"></button>' +
                  '<button type="button" class="tmd-btn-ghost tmd-bulk-stop" disabled></button>' +
                  '<span class="tmd-bulk-status"></span>' +
                  '<button type="button" class="tmd-btn-ghost tmd-bulk-hide" title=""></button>' +
                '</div>' +
                '<div class="tmd-bulk-opts">' +
                  '<label class="tmd-bulk-opt"><input type="checkbox" class="tmd-bulk-manual"> <span></span></label>' +
                  '<label class="tmd-bulk-opt"><input type="checkbox" class="tmd-bulk-stream"> <span></span></label>' +
                  '<label class="tmd-bulk-opt"><input type="checkbox" class="tmd-bulk-limit-enabled"> <span></span></label>' +
                  '<span class="tmd-bulk-limit-fields">' +
                    '<label class="tmd-bulk-opt tmd-bulk-opt-num"><span></span> <input type="number" min="1" class="tmd-settings-number tmd-bulk-limit"></label>' +
                  '</span>' +
                  '<label class="tmd-bulk-opt"><input type="checkbox" class="tmd-bulk-zip"> <span></span></label>' +
                  '<label class="tmd-bulk-opt"><input type="checkbox" class="tmd-bulk-chunk"> <span></span></label>' +
                  '<label class="tmd-bulk-opt"><input type="checkbox" class="tmd-bulk-redownload"> <span></span></label>' +
                  '<span class="tmd-bulk-chunk-fields">' +
                    '<label class="tmd-bulk-opt tmd-bulk-opt-num"><span></span> <input type="number" min="1" class="tmd-settings-number tmd-bulk-max-files"></label>' +
                    '<label class="tmd-bulk-opt tmd-bulk-opt-num"><span></span> <input type="number" min="1" class="tmd-settings-number tmd-bulk-max-mb"></label>' +
                  '</span>' +
                  '<div class="tmd-bulk-warn"></div>' +
                  '<div class="tmd-bulk-hint"></div>' +
                '</div>' +
              '</div>';
            document.body.appendChild(bar);
            fab = document.createElement('button');
            fab.type = 'button';
            fab.className = 'tmd-bulk-fab';
            fab.innerHTML =
              '<svg class="tmd-bulk-fab-icon" viewBox="0 0 24 24" aria-hidden="true">' +
                '<path d="M3,14 v5 q0,2 2,2 h14 q2,0 2,-2 v-5 M7,10 l4,4 q1,1 2,0 l4,-4 M12,3 v11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" />' +
              '</svg>' +
              '<span class="tmd-bulk-fab-status" aria-hidden="true"></span>';
            document.body.appendChild(fab);
            startBtn = bar.querySelector('.tmd-bulk-start');
            stopBtn = bar.querySelector('.tmd-bulk-stop');
            hideBtn = bar.querySelector('.tmd-bulk-hide');
            statusEl = bar.querySelector('.tmd-bulk-status');
            fabStatusEl = fab.querySelector('.tmd-bulk-fab-status');
            optsEl = bar.querySelector('.tmd-bulk-opts');
            zipInput = bar.querySelector('.tmd-bulk-zip');
            chunkInput = bar.querySelector('.tmd-bulk-chunk');
            redownloadInput = bar.querySelector('.tmd-bulk-redownload');
            filesInput = bar.querySelector('.tmd-bulk-max-files');
            mbInput = bar.querySelector('.tmd-bulk-max-mb');
            limitEnabledInput = bar.querySelector('.tmd-bulk-limit-enabled');
            limitInput = bar.querySelector('.tmd-bulk-limit');
            limitFields = bar.querySelector('.tmd-bulk-limit-fields');
            warnEl = bar.querySelector('.tmd-bulk-warn');
            chunkFields = bar.querySelector('.tmd-bulk-chunk-fields');
            manualInput = bar.querySelector('.tmd-bulk-manual');
            streamInput = bar.querySelector('.tmd-bulk-stream');
            startBtn.onclick = () => TMD.bulk.start();
            stopBtn.onclick = () => TMD.bulk.stop();
            hideBtn.onclick = () => setCollapsed(true);
            fab.onclick = () => {
              setCollapsed(false);
            };
            zipInput.onchange = syncOptUi;
            chunkInput.onchange = syncOptUi;
            limitEnabledInput.onchange = syncOptUi;
            manualInput.onchange = syncOptUi;
            streamInput.onchange = syncOptUi;
          }
          stopBtn.textContent = lang.bulk.stop;
          hideBtn.textContent = lang.bulk.hide;
          hideBtn.title = lang.bulk.hide_title;
          fab.title = lang.bulk.show_title;
          fab.setAttribute('aria-label', lang.bulk.show_title);
          bar.querySelector('.tmd-bulk-manual + span').textContent = lang.dialog.bulk_manual_scroll;
          bar.querySelector('.tmd-bulk-stream + span').textContent = lang.dialog.bulk_stream_download;
          bar.querySelector('.tmd-bulk-limit-enabled + span').textContent = lang.dialog.bulk_scrape_limit_enabled;
          bar.querySelector('.tmd-bulk-limit').previousElementSibling.textContent = lang.dialog.bulk_scrape_limit;
          bar.querySelector('.tmd-bulk-zip + span').textContent = lang.dialog.bulk_zip;
          bar.querySelector('.tmd-bulk-chunk + span').textContent = lang.dialog.bulk_zip_chunk;
          bar.querySelector('.tmd-bulk-redownload + span').textContent = lang.dialog.bulk_redownload;
          bar.querySelector('.tmd-bulk-max-files').previousElementSibling.textContent = lang.dialog.bulk_zip_max_files;
          bar.querySelector('.tmd-bulk-max-mb').previousElementSibling.textContent = lang.dialog.bulk_zip_max_mb;
          warnEl.textContent = lang.dialog.bulk_zip_unchunked_warn;
          if (!running && (lastPath !== location.pathname || !zipInput.dataset.ready)) {
            if (lastPath !== location.pathname) setStatus('');
            loadOptDefaults();
            zipInput.dataset.ready = '1';
          } else {
            syncOptUi();
          }
          lastPath = location.pathname;
          applyCollapsed();
        },
        toggleFromMenu: async function () {
          if (!isMediaPage()) {
            alert(lang.bulk.need_media);
            return;
          }
          await this.ensureBar();
          if (collapsed) {
            setCollapsed(false);
            return;
          }
          if (running) this.stop();
          else this.start();
        },
        stop: function () {
          abort = true;
          if (phase === 'collect-manual') manualProceed = false;
          setStatus(lang.bulk.stopping);
        },
        start: async function () {
          if (running && phase === 'collect-manual') {
            manualProceed = true;
            return;
          }
          if (running) return;
          if (!isMediaPage()) {
            alert(lang.bulk.need_media);
            return;
          }
          await this.ensureBar();
          setCollapsed(false);
          let opts = readRunOptions();
          if (opts.redownload && !confirm(lang.bulk.redownload_confirm)) return;
          abort = false;
          manualProceed = false;
          try {
            const HARD_CAP = await getPositiveInt('bulk_hard_cap', LIMIT_DEFAULTS.bulk_hard_cap);
            let limitEnabled = !!opts.limitEnabled;
            let limit = limitEnabled
              ? Math.min(opts.limit || LIMIT_DEFAULTS.bulk_scrape_limit, HARD_CAP)
              : HARD_CAP;
            let collectStatus = (n) => {
              if (opts.manual) {
                return limitEnabled
                  ? lang.bulk.watching.replace('{n}', String(n)).replace('{limit}', String(limit))
                  : lang.bulk.watching_unlimited.replace('{n}', String(n));
              }
              return limitEnabled
                ? lang.bulk.scrolling.replace('{n}', String(n)).replace('{limit}', String(limit))
                : lang.bulk.scrolling_unlimited.replace('{n}', String(n));
            };
            setRunning(true, opts.manual ? 'collect-manual' : 'collect-auto');
            await bulkHumanPace({reset: true, min: 80, max: 220});
            setStatus(collectStatus(0));
            if (opts.manual) updateStartLabel(0);

            let foundCount = 0;
            let streamQueue = [];
            let streamQueued = new Set();
            let streamDone = 0;
            let streamFailed = 0;
            let streamTotal = 0;
            let collectDone = false;
            let timeoutSec = await getPositiveInt('download_timeout_sec', LIMIT_DEFAULTS.download_timeout_sec);

            const refreshStatus = () => {
              let line = collectStatus(foundCount);
              if (opts.stream) {
                line += ' | ' + (lang.bulk.stream_progress || 'DL {done}/{total} (failed {failed}, queued {queued})')
                  .replace('{done}', String(streamDone))
                  .replace('{total}', String(streamTotal))
                  .replace('{failed}', String(streamFailed))
                  .replace('{queued}', String(streamQueue.length));
              }
              setStatus(line);
              if (opts.manual) updateStartLabel(foundCount);
            };

            let streamWake = null;
            const kickStream = () => {
              if (!streamWake) return;
              let resolve = streamWake;
              streamWake = null;
              resolve();
            };
            const waitStream = async () => {
              await Promise.race([
                new Promise(r => { streamWake = r; }),
                sleep(200)
              ]);
              streamWake = null;
            };

            const onNewId = (id) => {
              if (!opts.stream) return;
              if (!opts.redownload && historyHas(id)) return;
              if (streamQueued.has(id)) return;
              streamQueued.add(id);
              streamQueue.push(id);
              streamTotal += 1;
              refreshStatus();
              kickStream();
            };

            const streamer = (async () => {
              if (!opts.stream) return;
              let conc = await getPositiveInt('download_max_threads', LIMIT_DEFAULTS.download_max_threads);
              let active = 0;
              const pump = async () => {
                while (!abort && active < conc && streamQueue.length) {
                  active += 1;
                  let status_id = streamQueue.shift();
                  (async () => {
                    try {
                      let ok = await downloadOneLoose(status_id, timeoutSec);
                      if (ok) streamDone += 1;
                      else streamFailed += 1;
                    } catch (e) {
                      streamFailed += 1;
                      console.warn('[TMD] bulk stream', status_id, e);
                    } finally {
                      active -= 1;
                      refreshStatus();
                      kickStream();
                    }
                  })();
                  if (streamQueue.length && active < conc) await humanPause(40, 170);
                }
              };
              while (!abort && (!collectDone || streamQueue.length || active > 0)) {
                await pump();
                if (!abort && (streamQueue.length || active > 0 || !collectDone)) await waitStream();
              }
            })();

            let ids = opts.manual
              ? await collectIdsManual(limit, (n) => {
                  foundCount = n;
                  refreshStatus();
                }, onNewId)
              : await collectIdsAuto(limit, (n) => {
                  foundCount = n;
                  refreshStatus();
                }, onNewId);

            collectDone = true;
            kickStream();

            if (opts.stream) {
              setRunning(true, 'download');
              await streamer;
              setStatus((abort ? lang.bulk.stopped : lang.bulk.done)
                .replace('{n}', String(streamDone))
                .replace('{failed}', String(streamFailed)));
              return;
            }

            if (abort) {
              setStatus(lang.bulk.stopped.replace('{n}', String(ids.length)));
              return;
            }
            setRunning(true, 'download');
            let targets = opts.redownload ? ids.slice() : ids.filter(id => !historyHas(id));
            if (!targets.length) {
              setStatus(lang.bulk.nothing);
              return;
            }
            if (opts.zip) await this.downloadZip(targets, opts);
            else await this.downloadLoose(targets);
          } catch (e) {
            console.warn('[TMD] bulk', e);
            setStatus((lang.bulk.failed || 'Failed') + ': ' + (e && e.message ? e.message : 'ERROR'));
          } finally {
            manualProceed = false;
            setRunning(false);
            abort = false;
          }
        },
        downloadLoose: async function (targets) {
          let done = 0;
          let failed = 0;
          let persist = await GM_getValue('bulk_persist_retry', true);
          let timeoutSec = await getPositiveInt('download_timeout_sec', LIMIT_DEFAULTS.download_timeout_sec);
          let queue = targets.slice();
          let round = 0;
          while (queue.length && !abort) {
            round += 1;
            let nextQueue = [];
            for (let i = 0; i < queue.length; i++) {
              if (abort) break;
              let status_id = queue[i];
              setStatus(lang.bulk.downloading
                .replace('{done}', String(done))
                .replace('{total}', String(targets.length))
                .replace('{failed}', String(failed))
                + (nextQueue.length || (persist && queue.length - i > 0)
                  ? ' - ' + (lang.bulk.retrying || '{n} to retry').replace('{n}', String(nextQueue.length + (queue.length - i - 1)))
                  : ''));
              try {
                let ok = await downloadOneLoose(status_id, timeoutSec);
                if (ok) done += 1;
                else if (persist) nextQueue.push(status_id);
                else failed += 1;
              } catch (e) {
                console.warn('[TMD] bulk loose', status_id, e);
                if (persist && isPersistRequeueError(e)) nextQueue.push(status_id);
                else failed += 1;
              }
            }
            queue = nextQueue;
            if (queue.length && persist && !abort) {
              let cool = jitter(Math.min(60000, 4000 * Math.min(round, 10)), 0.4);
              setStatus((lang.bulk.waiting || 'Waiting {sec}s…').replace('{sec}', String(Math.ceil(cool / 1000)))
                + ' - ' + (lang.bulk.retrying || '{n} to retry').replace('{n}', String(queue.length)));
              await sleep(cool);
            }
          }
          setStatus((abort ? lang.bulk.stopped : lang.bulk.done)
            .replace('{n}', String(done))
            .replace('{failed}', String(failed)));
        },
        downloadZip: async function (targets, opts) {
          opts = opts || readRunOptions();
          let chunk = !!opts.chunk;
          let maxFiles = opts.maxFiles || LIMIT_DEFAULTS.bulk_zip_max_files;
          let maxMb = opts.maxMb || LIMIT_DEFAULTS.bulk_zip_max_mb;
          let maxBytes = maxMb * 1024 * 1024;
          let configuredConc = await getPositiveInt('zip_fetch_concurrency', LIMIT_DEFAULTS.zip_fetch_concurrency);
          configuredConc = await TabSync.sharedZipConcurrency(configuredConc);
          let activeConc = configuredConc;
          let maxRetry = await getPositiveInt('download_max_retries', LIMIT_DEFAULTS.download_max_retries);
          let recoverAfter = await getPositiveInt('download_recover_after', LIMIT_DEFAULTS.download_recover_after);
          let persist = await GM_getValue('bulk_persist_retry', true);
          let stamp = TMD.formatDate(new Date().toISOString(), 'YYYYMMDD-hhmmss', true);
          let user = mediaPageUser();
          let entries = [];
          let zipFiles = 0;
          let zipBytes = 0;
          let part = 1;
          let usedNames = new Set();
          let pendingIds = [];
          let packed = 0;
          let done = 0;
          let failed = 0;
          let errStreak = 0;
          let okStreak = 0;
          let round = 0;

          const uniqueName = (name) => {
            let base = String(name || 'file').replace(/^\/+/, '');
            if (!usedNames.has(base)) {
              usedNames.add(base);
              return base;
            }
            let m = base.match(/^(.*?)(\.[^.]+)?$/);
            let stem = m[1];
            let ext = m[2] || '';
            let n = 2;
            let candidate = stem + '-' + n + ext;
            while (usedNames.has(candidate)) {
              n += 1;
              candidate = stem + '-' + n + ext;
            }
            usedNames.add(candidate);
            return candidate;
          };

          const flushZip = async () => {
            if (zipFiles === 0) return;
            let toMark = pendingIds.slice();
            let toPack = entries;
            let name = chunk
              ? user + '_media_' + stamp + '_part' + part + '.zip'
              : user + '_media_' + stamp + '.zip';
            let partNum = String(part);
            let fileCount = String(toPack.length);
            setStatus(lang.bulk.zipping
              .replace('{n}', partNum)
              .replace('{pct}', '0')
              .replace('{files}', fileCount));
            let lastPct = -1;
            let bytes = await buildStoreZip(toPack, pct => {
              if (pct === lastPct) return;
              lastPct = pct;
              setStatus(lang.bulk.zipping
                .replace('{n}', partNum)
                .replace('{pct}', String(pct))
                .replace('{files}', fileCount));
            });
            setStatus(lang.bulk.zip_saving.replace('{n}', partNum));
            await TMD.saveBlob(new Blob([bytes], {type: 'application/zip'}), name);
            await Promise.all(toMark.map(id => TMD.markDownloaded(id)));
            done += toMark.length;
            pendingIds = [];
            part += 1;
            entries = [];
            zipFiles = 0;
            zipBytes = 0;
            usedNames = new Set();
          };

          const progress = (extra, left) => {
            let base = lang.bulk.downloading
              .replace('{done}', String(packed))
              .replace('{total}', String(targets.length))
              .replace('{failed}', String(failed));
            if (left > 0) {
              base += ' - ' + (lang.bulk.retrying || '{n} to retry').replace('{n}', String(left));
            }
            setStatus(extra ? (base + ' - ' + extra) : base);
          };

          const fetchBufferRetry = async (url) => {
            let lastErr = null;
            for (let attempt = 0; attempt <= maxRetry; attempt++) {
              if (abort) throw new Error('ABORTED');
              try {
                if (attempt > 0) {
                  let wait = jitter(Math.min(12000, 1000 * Math.pow(2, attempt - 1)), 0.45);
                  progress((lang.bulk.waiting || 'Waiting {sec}s…').replace('{sec}', String(Math.ceil(wait / 1000))));
                  await sleep(wait);
                }
                return await TMD.fetchBuffer(url);
              } catch (e) {
                lastErr = e;
                if (!isRetryableError(e, attempt) || attempt >= maxRetry) throw e;
              }
            }
            throw lastErr;
          };

          const fetchOne = async (status_id) => {
            let lastErr = null;
            for (let attempt = 0; attempt <= maxRetry; attempt++) {
              if (abort) throw new Error('ABORTED');
              try {
                if (attempt > 0) {
                  let wait = jitter(Math.min(15000, 1500 * Math.pow(2, attempt - 1)), 0.45);
                  progress((lang.bulk.waiting || 'Waiting {sec}s…').replace('{sec}', String(Math.ceil(wait / 1000))));
                  await sleep(wait);
                } else {
                  await bulkHumanPace({min: 55, max: 210});
                }
                await TabSync.acquire('fetch');
                let resolved;
                try {
                  resolved = await TMD.resolveTweetMedia(status_id);
                } finally {
                  TabSync.release('fetch');
                }
                let buffers = await Promise.all(resolved.files.map(async (file, idx) => {
                  await humanPause(15 + idx * 45, 70 + idx * 100);
                  let buf = await fetchBufferRetry(file.url);
                  let data = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
                  return {
                    origName: file.name,
                    data: data,
                    size: data.byteLength || 0,
                    crc: crc32Bytes(data)
                  };
                }));
                return {status_id: status_id, buffers: buffers};
              } catch (e) {
                lastErr = e;
                if (!isRetryableError(e, attempt) || attempt >= maxRetry) throw e;
              }
            }
            throw lastErr;
          };

          let queue = targets.slice();
          while (queue.length && !abort) {
            round += 1;
            let nextQueue = [];
            let i = 0;
            while (i < queue.length && !abort) {
              let batch = [];
              while (batch.length < activeConc && i < queue.length) {
                batch.push(queue[i++]);
              }
              let left = (queue.length - i) + nextQueue.length;
              progress(activeConc < configuredConc ? ('slow mode x' + activeConc) : '', left);
              let results = await Promise.all(batch.map(async (status_id, batchIdx) => {
                try {
                  if (batchIdx > 0) await humanPause(batchIdx * 35, batchIdx * 35 + 120);
                  return await fetchOne(status_id);
                } catch (e) {
                  console.warn('[TMD] bulk zip', status_id, e);
                  return {status_id: status_id, error: e};
                }
              }));
              let batchFail = 0;
              let batchOk = 0;
              for (let r = 0; r < results.length; r++) {
                if (abort) break;
                let item = results[r];
                if (item.error || !item.buffers || !item.buffers.length) {
                  batchFail += 1;
                  let err = item.error || new Error('MEDIA_NOT_FOUND');
                  // Persist: keep soft/rate-limit failures for later rounds. Skip deleted/missing.
                  if (persist && isPersistRequeueError(err)) nextQueue.push(item.status_id);
                  else failed += 1;
                  continue;
                }
                batchOk += 1;
                let addSize = item.buffers.reduce((s, b) => s + b.size, 0);
                if (chunk && zipFiles > 0 && (zipFiles + item.buffers.length > maxFiles || zipBytes + addSize > maxBytes)) {
                  await flushZip();
                }
                item.buffers.forEach(b => {
                  entries.push({
                    name: uniqueName(b.origName),
                    data: b.data,
                    crc: b.crc
                  });
                  zipFiles += 1;
                  zipBytes += b.size;
                });
                pendingIds.push(item.status_id);
                packed += 1;
                if (chunk && (zipFiles >= maxFiles || zipBytes >= maxBytes)) {
                  await flushZip();
                }
              }
              if (batchFail > 0) {
                errStreak += batchFail;
                okStreak = 0;
                activeConc = 1;
                let cool = jitter(Math.min(20000, 2000 + errStreak * 750), 0.4);
                progress((lang.bulk.waiting || 'Waiting {sec}s…').replace('{sec}', String(Math.ceil(cool / 1000))), nextQueue.length + (queue.length - i));
                await sleep(cool);
              } else if (batchOk > 0) {
                errStreak = 0;
                okStreak += batchOk;
                if (okStreak >= recoverAfter && activeConc < configuredConc) {
                  activeConc = Math.min(configuredConc, activeConc + 1);
                  okStreak = 0;
                }
                // Brief settle between successful batches.
                await humanPause(40, 160);
              }
            }
            queue = nextQueue;
            if (queue.length && persist && !abort) {
              let cool = jitter(Math.min(60000, 5000 * Math.min(round, 10)), 0.4);
              progress((lang.bulk.waiting || 'Waiting {sec}s…').replace('{sec}', String(Math.ceil(cool / 1000))), queue.length);
              await sleep(cool);
              activeConc = 1;
            } else if (!persist) {
              break;
            }
          }
          if (zipFiles > 0) await flushZip();
          setStatus((abort ? lang.bulk.stopped : lang.bulk.done)
            .replace('{n}', String(done))
            .replace('{failed}', String(failed)));
        }
      };
    })(),
    downloader: (function () {
      let tasks = [], thread = 0;
      let max_thread = LIMIT_DEFAULTS.download_max_threads;
      let configured_max_thread = LIMIT_DEFAULTS.download_max_threads;
      let retry = 0;
      let success_streak = 0;
      let max_retry = LIMIT_DEFAULTS.download_max_retries;
      let throttle_after = LIMIT_DEFAULTS.download_throttle_after;
      let recover_after = LIMIT_DEFAULTS.download_recover_after;
      let download_timeout_ms = LIMIT_DEFAULTS.download_timeout_sec * 1000;
      let failed = 0, notifier, has_failed = false;
      return {
        refreshLimits: async function () {
          configured_max_thread = await getPositiveInt('download_max_threads', LIMIT_DEFAULTS.download_max_threads);
          max_retry = await getPositiveInt('download_max_retries', LIMIT_DEFAULTS.download_max_retries);
          throttle_after = await getPositiveInt('download_throttle_after', LIMIT_DEFAULTS.download_throttle_after);
          recover_after = await getPositiveInt('download_recover_after', LIMIT_DEFAULTS.download_recover_after);
          download_timeout_ms = await getTimeoutMs();
          max_thread = retry >= throttle_after ? 1 : configured_max_thread;
        },
        pump: function () {
          while (thread < max_thread && tasks.length > 0) {
            thread += 1;
            this.next();
          }
          this.update();
        },
        add: function (task) {
          tasks.push(task);
          this.pump();
        },
        next: async function () {
          let task = tasks.shift();
          if (!task) {
            thread -= 1;
            this.update();
            return;
          }
          await TabSync.acquire('download');
          try {
            await this.start(task);
          } finally {
            TabSync.release('download');
          }
          if (tasks.length > 0) {
            // If concurrency was restored mid-run, fill spare worker slots first.
            this.pump();
            this.next();
          } else {
            thread -= 1;
            this.pump();
          }
        },
        start: function (task) {
          this.update();
          return new Promise(resolve => {
            let settled = false;
            let cancelTimer = bgTimeout(() => {
              finish(() => this.retry(task, {details: {current: 'TIMEOUT'}}));
            }, download_timeout_ms);
            const finish = (fn) => {
              if (settled) return;
              settled = true;
              cancelTimer();
              try { fn(); } catch (e) { console.warn('[TMD] download finish', e); }
              resolve();
            };
            acquireBgKeepAlive();
            GM_download({
              url: task.url,
              name: task.name,
              onload: result => {
                finish(() => {
                  success_streak += 1;
                  if (retry > 0) retry -= 1;
                  if (success_streak >= recover_after && max_thread < configured_max_thread) {
                    max_thread = configured_max_thread;
                    success_streak = 0;
                  }
                  task.onload();
                });
              },
              onerror: result => {
                finish(() => this.retry(task, result));
              },
              ontimeout: result => {
                finish(() => this.retry(task, result));
              }
            });
          }).finally(() => {
            releaseBgKeepAlive();
          });
        },
        retry: function (task, result) {
          retry += 1;
          success_streak = 0;
          if (retry >= throttle_after) max_thread = 1;
          let canceled = result && result.details && result.details.current === 'USER_CANCELED';
          if (canceled || (task.retry || 0) >= max_retry) {
            task.onerror(result);
            failed += 1;
          } else {
            task.retry = (task.retry || 0) + 1;
            // Re-queue only - current worker will pick it up after start() resolves.
            tasks.push(task);
            this.update();
          }
        },
        update: function() {
          if (!notifier) {
            notifier = document.createElement('div');
            notifier.title = 'Twitter Media Downloader';
            notifier.classList.add('tmd-notifier');
            notifier.innerHTML = '<label>0</label>|<label>0</label>';
            document.body.appendChild(notifier);
          }
          if (failed > 0 && !has_failed) {
            has_failed = true;
            notifier.innerHTML += '|';
            let clear = document.createElement('label');
            notifier.appendChild(clear);
            clear.onclick = () => {
              notifier.innerHTML = '<label>0</label>|<label>0</label>';
              failed = 0;
              has_failed = false;
              this.update();
            };
          }
          notifier.firstChild.innerText = thread;
          notifier.firstChild.nextElementSibling.innerText = tasks.length;
          if (failed > 0) notifier.lastChild.innerText = failed;
          if (thread > 0 || tasks.length > 0 || failed > 0) notifier.classList.add('running');
          else notifier.classList.remove('running');
        }
      };
    })(),
    language: {
      en: {
        download: 'Download', completed: 'Download Completed', settings: 'Settings',
        dialog: {
          title: 'Download Settings', save: 'Save', save_history: 'Remember download history', clear_history: '(Clear)', clear_confirm: 'Clear download history?', show_sensitive: 'Always show sensitive content', pattern: 'File Name Pattern',
          limits_section: 'Download limits', download_max_threads: 'Concurrent downloads', download_max_retries: 'Retries per file', download_throttle_after: 'Slow down after N errors', download_throttle_after_hint: 'After this many download errors, concurrency drops to 1.', download_recover_after: 'Restore speed after N successes', download_recover_after_hint: 'After this many successful downloads in a row, concurrency returns to normal.', download_timeout_sec: 'Download timeout (seconds)', download_timeout_sec_hint: 'Give up on a hung download/fetch after this many seconds so the bulk run can continue.', bulk_hard_cap: 'Max items per bulk run', zip_fetch_concurrency: 'ZIP fetch concurrency', zip_fetch_concurrency_hint: 'How many tweets to resolve/fetch in parallel while building ZIPs. Higher is faster; too high may rate-limit.', bulk_persist_retry: 'Keep retrying until done', bulk_persist_retry_hint: 'Soft failures (timeouts, rate limits) are retried with backoff until they succeed or you press Stop. Deleted/missing media is still skipped. Turn off to finish with whatever succeeded after normal retries.', cross_tab_sync: 'Coordinate across tabs', cross_tab_sync_hint: 'Share download/fetch limits across open X tabs. Prevents two media-page bulk runs from each using full concurrency. Status shows other active tabs.',
          bulk_section: 'Bulk media page', bulk_zip: 'Download as ZIP', bulk_zip_chunk: 'Split ZIP into chunks', bulk_zip_unchunked_warn: 'One very large ZIP uses more RAM while packing. Prefer chunks on low-memory machines.', bulk_zip_max_files: 'Max files per ZIP', bulk_zip_max_mb: 'Max MB per ZIP', bulk_scrape_limit_enabled: 'Limit scrape count', bulk_scrape_limit: 'Scrape limit', bulk_redownload: 'Also re-download already completed', bulk_manual_scroll: 'I\'ll scroll myself', bulk_stream_download: 'Download while scrolling', bulk_stream_download_hint: 'Loose downloads only. Starts saving as soon as media is found during auto/manual scroll. Hidden when ZIP is on.'
        },
        bulk: {
          menu: 'Bulk download media page', start: 'Download all', watch: 'Watch while I scroll', download_found: 'Download {n} found', finish_scroll: 'Done scrolling ({n} found)', stop: 'Stop', need_media: 'Open a profile Media tab first.',
          hide: 'Hide', hide_title: 'Hide bulk panel', show: 'Bulk download', show_title: 'Show bulk download panel',
          opts_hint: 'These options apply to this run only. Defaults come from Settings.',
          opts_hint_manual: 'Scroll until you reach the bottom (or your limit). The count updates live - then click Download N found.',
          opts_hint_stream: 'Loose mode: downloads start as items are found while scrolling. Click Done scrolling when finished (manual), or wait for auto-scroll to end.',
          redownload_confirm: 'Re-download is on. Previously completed tweets will be fetched again. Continue?',
          scrolling: 'Scrolling… {n}/{limit} found', scrolling_unlimited: 'Scrolling… {n} found',
          watching: 'Scroll freely… {n}/{limit} found - click Download when ready', watching_unlimited: 'Scroll freely… {n} found - click Download when ready',
          stream_progress: 'DL {done}/{total} (failed {failed}, queued {queued})',
          peers: '+{n} other tab(s)',
          peers_bulk: '{n} also bulk-downloading',
          nothing: 'Nothing to download', stopping: 'Stopping…',
          waiting: 'Waiting {sec}s…',
          retrying: '{n} to retry',
          downloading: 'Downloading {done}/{total} (failed {failed})',
          resolving: 'Resolving {done}/{total}… ({id})',
          fetching: 'Fetching media {done}/{total} - file {file}/{files} (failed {failed})',
          zipping: 'Packing ZIP part {n} locally… {pct}% ({files} files) - not re-downloading',
          zip_saving: 'Writing ZIP part {n} to disk…',
          done: 'Done: {n} saved, {failed} failed', stopped: 'Stopped after {n}', failed: 'Failed'
        }
      }
    },
    css: `
.tmd-down {margin-left: 12px; order: 99;}
.tmd-down:hover > div > div > div > div {color: rgba(29, 161, 242, 1.0);}
.tmd-down:hover > div > div > div > div > div {background-color: rgba(29, 161, 242, 0.1);}
.tmd-down:active > div > div > div > div > div {background-color: rgba(29, 161, 242, 0.2);}
.tmd-down:hover svg {color: rgba(29, 161, 242, 1.0);}
.tmd-down:hover div:first-child:not(:last-child) {background-color: rgba(29, 161, 242, 0.1);}
.tmd-down:active div:first-child:not(:last-child) {background-color: rgba(29, 161, 242, 0.2);}
.tmd-down.tmd-media {position: absolute; right: 0; top: 0; z-index: 10; pointer-events: auto;}
.tmd-down.tmd-media > div {display: flex; border-radius: 99px; margin: 2px;}
.tmd-down.tmd-media > div > div {display: flex; margin: 6px; color: #fff;}
.tmd-down.tmd-media:hover > div {background-color: rgba(255,255,255, 0.6);}
.tmd-down.tmd-media:hover > div > div {color: rgba(29, 161, 242, 1.0);}
.tmd-down.tmd-media:not(:hover) > div > div {filter: drop-shadow(0 0 1px #000);}
.tmd-down g {display: none;}
.tmd-down.download g.download, .tmd-down.completed g.completed, .tmd-down.loading g.loading,.tmd-down.failed g.failed {display: unset;}
.tmd-down.loading svg {animation: spin 1s linear infinite;}
@keyframes spin {0% {transform: rotate(0deg);} 100% {transform: rotate(360deg);}}
.tmd-btn {appearance: none; border: 0; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; background: #1d9bf0; color: #fff; font: 600 14px/1.2 system-ui, -apple-system, sans-serif; padding: 8px 18px; border-radius: 999px;}
.tmd-btn:hover {background: #1a8cd8;}
.tmd-btn:disabled {opacity: 0.5; cursor: default;}
.tmd-btn-ghost {appearance: none; border: 0; cursor: pointer; background: transparent; color: #1d9bf0; font: 500 13px/1.2 system-ui, -apple-system, sans-serif; padding: 4px 8px; border-radius: 6px;}
.tmd-btn-ghost:hover {background: rgba(29,155,240,0.12);}
.tmd-btn-ghost:disabled {opacity: 0.4; cursor: default;}
.tmd-tag {appearance: none; cursor: pointer; display: inline-flex; align-items: center; background: #202327; color: #e7e9ea; padding: 5px 10px; border-radius: 999px; border: 1px solid #2f3336; font: 600 12px/1.2 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; margin: 0;}
.tmd-tag:hover {border-color: #1d9bf0; color: #1d9bf0; background: rgba(29,155,240,0.08);}
.tmd-settings-backdrop {position: fixed; inset: 0; z-index: 10000; display: flex; align-items: center; justify-content: center; padding: 24px; background: rgba(0,0,0,0.65); backdrop-filter: blur(4px); -webkit-backdrop-filter: blur(4px); font-family: system-ui, -apple-system, "Segoe UI", sans-serif; color: #e7e9ea;}
.tmd-settings {width: min(560px, 100%); max-height: min(90vh, 720px); overflow: auto; background: #16181c; border: 1px solid #2f3336; border-radius: 16px; box-shadow: 0 24px 80px rgba(0,0,0,0.55); color: #e7e9ea;}
.tmd-settings-header {display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 18px 20px; border-bottom: 1px solid #2f3336; position: sticky; top: 0; background: #16181c; z-index: 1;}
.tmd-settings-title {margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -0.02em; color: #e7e9ea;}
.tmd-settings-section {margin: 16px 20px; padding: 4px 0; border: 1px solid #2f3336; border-radius: 12px; background: #0f1419;}
.tmd-settings-row {display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 16px; cursor: pointer;}
.tmd-settings-row + .tmd-settings-row {border-top: 1px solid #2f3336;}
.tmd-settings-label {font-size: 15px; font-weight: 500; color: #e7e9ea;}
.tmd-settings-actions {display: inline-flex; align-items: center; gap: 8px; flex-shrink: 0;}
.tmd-settings-field-label {display: block; padding: 14px 16px 8px; font-size: 13px; font-weight: 600; color: #71767b; text-transform: uppercase; letter-spacing: 0.04em;}
.tmd-settings-warn {display: none; padding: 0 16px 12px; font-size: 13px; line-height: 1.4; color: #e7a238;}
.tmd-settings-number {width: 88px; box-sizing: border-box; border: 1px solid #2f3336; border-radius: 8px; background: #000; color: #e7e9ea; font: 13px/1.2 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; padding: 6px 8px; outline: none;}
.tmd-settings-number:focus {border-color: #1d9bf0;}
.tmd-settings-textarea {display: block; width: calc(100% - 32px); margin: 0 16px 12px; box-sizing: border-box; min-height: 96px; resize: vertical; border: 1px solid #2f3336; border-radius: 10px; background: #000; color: #e7e9ea; font: 13px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; padding: 12px 14px; outline: none;}
.tmd-settings-textarea:focus {border-color: #1d9bf0; box-shadow: 0 0 0 1px #1d9bf0;}
.tmd-settings-tags {display: flex; flex-wrap: wrap; gap: 8px; padding: 0 16px 16px;}
.tmd-switch {appearance: none; width: 42px; height: 24px; margin: 0; border-radius: 999px; background: #333639; border: 0; position: relative; cursor: pointer; transition: background 0.15s ease; flex-shrink: 0;}
.tmd-switch::after {content: ""; position: absolute; top: 3px; left: 3px; width: 18px; height: 18px; border-radius: 50%; background: #fff; transition: transform 0.15s ease;}
.tmd-switch:checked {background: #1d9bf0;}
.tmd-switch:checked::after {transform: translateX(18px);}
.tmd-switch:focus-visible {outline: 2px solid #1d9bf0; outline-offset: 2px;}
.tmd-bulk-bar {position: fixed; top: 0; left: 0; right: 0; z-index: 9990; pointer-events: none; padding: 10px 12px; background: linear-gradient(to bottom, rgba(0,0,0,0.72), transparent 80%);}
.tmd-bulk-bar-inner {pointer-events: auto; display: flex; flex-direction: column; gap: 10px; max-width: 920px; margin: 0 auto; padding: 12px 14px; background: #16181c; border: 1px solid #2f3336; border-radius: 12px; box-shadow: 0 8px 28px rgba(0,0,0,0.45); color: #e7e9ea; font: 500 13px/1.3 system-ui, -apple-system, sans-serif;}
.tmd-bulk-actions {display: flex; align-items: center; gap: 10px;}
.tmd-bulk-status {flex: 1; min-width: 0; color: #71767b; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;}
.tmd-bulk-hide {flex-shrink: 0; color: #71767b !important;}
.tmd-bulk-hide:hover {color: #e7e9ea !important;}
.tmd-bulk-opts {display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; padding-top: 8px; border-top: 1px solid #2f3336;}
.tmd-bulk-opt {display: inline-flex; align-items: center; gap: 6px; cursor: pointer; color: #e7e9ea; font-weight: 500; user-select: none;}
.tmd-bulk-opt input[type="checkbox"] {accent-color: #1d9bf0; width: 15px; height: 15px; margin: 0;}
.tmd-bulk-opt-num {gap: 8px;}
.tmd-bulk-opt-num .tmd-settings-number {width: 72px;}
.tmd-bulk-chunk-fields, .tmd-bulk-limit-fields {display: inline-flex; flex-wrap: wrap; gap: 8px 14px; align-items: center;}
.tmd-bulk-warn {display: none; width: 100%; font-size: 12px; line-height: 1.35; color: #e7a238;}
.tmd-bulk-hint {width: 100%; font-size: 11px; line-height: 1.35; color: #71767b;}
/* Stack above X's bottom-right FABs (chat + companion), matching their circular size/spacing. */
.tmd-bulk-fab {position: fixed; right: 20px; bottom: calc(20px + 52px + 16px + 52px + 16px); z-index: 9991; display: none; align-items: center; justify-content: center; width: 52px; height: 52px; margin: 0; padding: 0; border: 0; border-radius: 9999px; background: #1d9bf0; color: #fff; box-shadow: rgba(0,0,0,0.08) 0px 8px 28px, rgba(0,0,0,0.2) 0 0 1px; cursor: pointer; transition: background 0.15s ease, transform 0.15s ease; overflow: visible;}
.tmd-bulk-fab:hover {background: #1a8cd8;}
.tmd-bulk-fab:active {transform: scale(0.96);}
.tmd-bulk-fab-icon {width: 22px; height: 22px; display: block;}
.tmd-bulk-fab-status {display: none; position: absolute; top: 2px; right: 2px; width: 10px; height: 10px; border-radius: 50%; background: #fff; box-shadow: 0 0 0 2px #1d9bf0;}
.tmd-bulk-fab-running {background: #1d9bf0;}
.tmd-bulk-fab-running .tmd-bulk-fab-icon {animation: spin 1s linear infinite;}
.tmd-bulk-fab-running .tmd-bulk-fab-status {display: block;}
@media (max-width: 700px) {
  .tmd-bulk-fab {right: 16px; bottom: calc(16px + 48px + 12px + 48px + 12px); width: 48px; height: 48px;}
  .tmd-bulk-fab-icon {width: 20px; height: 20px;}
}
.tmd-notifier {display: none; position: fixed; left: 16px; bottom: 16px; color: #e7e9ea; background: #16181c; border: 1px solid #2f3336; border-radius: 12px; padding: 6px 4px; box-shadow: 0 8px 32px rgba(0,0,0,0.45);}
.tmd-notifier.running {display: flex; align-items: center;}
.tmd-notifier label {display: inline-flex; align-items: center; margin: 0 8px; color: #e7e9ea;}
.tmd-notifier label:before {content: " "; width: 32px; height: 16px; background-position: center; background-repeat: no-repeat;}
.tmd-notifier label:nth-child(1):before {background-image:url("data:image/svg+xml;charset=utf8,<svg xmlns=%22http://www.w3.org/2000/svg%22 width=%2216%22 height=%2216%22 viewBox=%220 0 24 24%22><path d=%22M3,14 v5 q0,2 2,2 h14 q2,0 2,-2 v-5 M7,10 l4,4 q1,1 2,0 l4,-4 M12,3 v11%22 fill=%22none%22 stroke=%22%23e7e9ea%22 stroke-width=%222%22 stroke-linecap=%22round%22 /></svg>");}
.tmd-notifier label:nth-child(2):before {background-image:url("data:image/svg+xml;charset=utf8,<svg xmlns=%22http://www.w3.org/2000/svg%22 width=%2216%22 height=%2216%22 viewBox=%220 0 24 24%22><path d=%22M12,2 a1,1 0 0 1 0,20 a1,1 0 0 1 0,-20 M12,5 v7 h6%22 fill=%22none%22 stroke=%22%2371767b%22 stroke-width=%222%22 stroke-linejoin=%22round%22 stroke-linecap=%22round%22 /></svg>");}
.tmd-notifier label:nth-child(3):before {background-image:url("data:image/svg+xml;charset=utf8,<svg xmlns=%22http://www.w3.org/2000/svg%22 width=%2216%22 height=%2216%22 viewBox=%220 0 24 24%22><path d=%22M12,0 a2,2 0 0 0 0,24 a2,2 0 0 0 0,-24%22 fill=%22%23f66%22 stroke=%22none%22 /><path d=%22M14.5,5 a1,1 0 0 0 -5,0 l0.5,9 a1,1 0 0 0 4,0 z M12,17 a2,2 0 0 0 0,5 a2,2 0 0 0 0,-5%22 fill=%22%23fff%22 stroke=%22none%22 /></svg>");}
.tmd-down.tmd-img {position: absolute; right: 0; bottom: 0; display: none !important;}
.tmd-down.tmd-img > div {display: flex; border-radius: 99px; margin: 2px; background-color: rgba(255,255,255, 0.6);}
.tmd-down.tmd-img > div > div {display: flex; margin: 6px; color: #fff !important;}
.tmd-down.tmd-img:not(:hover) > div > div {filter: drop-shadow(0 0 1px #000);}
.tmd-down.tmd-img:hover > div > div {color: rgba(29, 161, 242, 1.0);}
:hover > .tmd-down.tmd-img, .tmd-img.loading, .tmd-img.completed, .tmd-img.failed {display: block !important;}
.tweet-detail-action-item {width: 20% !important;}
`,
    css_ss: `
/* show sensitive in media tab */
li[role="listitem"]>div>div>div>div:not(:last-child) {filter: none;}
li[role="listitem"]>div>div>div>div+div:last-child {display: none;}
`,
    svg: `
<g class="download"><path d="M3,14 v5 q0,2 2,2 h14 q2,0 2,-2 v-5 M7,10 l4,4 q1,1 2,0 l4,-4 M12,3 v11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" /></g>
<g class="completed"><path d="M3,14 v5 q0,2 2,2 h14 q2,0 2,-2 v-5 M7,10 l3,4 q1,1 2,0 l8,-11" fill="none" stroke="#1DA1F2" stroke-width="2" stroke-linecap="round" /></g>
<g class="loading"><circle cx="12" cy="12" r="10" fill="none" stroke="#1DA1F2" stroke-width="4" opacity="0.4" /><path d="M12,2 a10,10 0 0 1 10,10" fill="none" stroke="#1DA1F2" stroke-width="4" stroke-linecap="round" /></g>
<g class="failed"><circle cx="12" cy="12" r="11" fill="#f33" stroke="currentColor" stroke-width="2" opacity="0.8" /><path d="M14,5 a1,1 0 0 0 -4,0 l0.5,9.5 a1.5,1.5 0 0 0 3,0 z M12,17 a2,2 0 0 0 0,4 a2,2 0 0 0 0,-4" fill="#fff" stroke="none" /></g>
`
  };
})();

TMD.init();
