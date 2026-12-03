/**
 * Local-browser driver for the dsh-local-browser-search plugin.
 *
 * Launches the user's installed Edge/Chrome over the Chrome DevTools Protocol
 * using ONLY Node built-ins: `node:child_process` for the process, `node:net`
 * for a free port, the global `fetch` and `WebSocket` for CDP. There is no
 * puppeteer/playwright dependency and no bundled browser download.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Browser discovery
// ---------------------------------------------------------------------------
const CANDIDATE_PATHS = [
  // Microsoft Edge
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/microsoft-edge',
  '/usr/bin/msedge',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  // Google Chrome
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  // Brave / Chromium
  'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

/** Resolve a browser executable path: explicit config, env, then auto-detect. */
export function findBrowserPath(preferred) {
  const candidates = [
    typeof preferred === 'string' && preferred.length > 0 ? preferred : undefined,
    typeof process.env.DSH_BROWSER_PATH === 'string' ? process.env.DSH_BROWSER_PATH : undefined,
  ].filter(Boolean);
  for (const c of candidates) if (c) return c;
  for (const p of CANDIDATE_PATHS) {
    try {
      if (existsSync(p)) return p;
    } catch {
      /* ignore */
    }
  }
  return undefined;
}

/** Pick an available TCP port for the DevTools endpoint. */
export function pickFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

// ---------------------------------------------------------------------------
// Process / CDP plumbing
// ---------------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll a JSON endpoint until it answers (or the deadline passes). */
async function pollJson(url, deadlineMs, signal) {
  const start = Date.now();
  for (;;) {
    if (signal && signal.aborted) throw aborted();
    try {
      const signals = [AbortSignal.timeout(2000)];
      if (signal) signals.push(signal);
      const res = await fetch(url, { signal: AbortSignal.any(signals) });
      if (res.ok) return await res.json();
    } catch (e) {
      if (signal && signal.aborted) throw aborted();
      /* not up yet */
    }
    if (Date.now() - start > deadlineMs) throw new Error(`CDP endpoint never came up: ${url}`);
    await sleep(300);
  }
}

/**
 * A tiny JSON-RPC-over-WebSocket client for CDP.
 * `send(method, params)` resolves with `result`; `once(event)` subscribes.
 */
/**
 * Default ceiling for a single CDP round-trip. CDP normally answers in
 * milliseconds; a response that never arrives means the page/renderer is
 * stuck (or the tab was navigated away mid-evaluate). Without a per-call
 * ceiling a pending `send()` keeps the whole agent turn alive forever and
 * the user's "stop" button has no effect.
 */
const CDP_CALL_TIMEOUT_MS = 15000;

function connectCdp(wsUrl, signal) {
  const ws = new WebSocket(wsUrl);
  let nextId = 0;
  const pending = new Map();
  const listeners = new Map();
  let closed = false;
  let abortReason = null;

  /** Reject one pending call, clearing its timer. */
  const fail = (id, error) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    if (p.timer) clearTimeout(p.timer);
    p.reject(error);
  };

  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id !== undefined) {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (p.timer) clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
      else p.resolve(msg.result);
      return;
    }
    const set = listeners.get(msg.method);
    if (set) for (const fn of set) fn(msg.params);
  });
  ws.addEventListener('close', () => {
    closed = true;
    const error = new Error('CDP connection closed');
    for (const id of [...pending.keys()]) fail(id, error);
  });
  ws.addEventListener('error', () => ws.close());

  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve());
    ws.addEventListener('error', () => reject(new Error('WebSocket error')));
  });

  // A single abort tears down every in-flight CDP call immediately and makes
  // future send()/once() fail fast. This is what makes the agent's stop button
  // actually interrupt a hung browser_fetch/browser_search.
  const onAbort = () => {
    abortReason = signal?.reason ?? new Error('Browser call aborted');
    if (!(abortReason instanceof Error)) {
      const wrapped = new Error('Browser call aborted');
      wrapped.cause = abortReason;
      abortReason = wrapped;
    }
    const error = Object.assign(new Error('Browser call aborted'), {
      name: 'AbortError',
      cause: abortReason,
    });
    for (const id of [...pending.keys()]) fail(id, error);
  };
  if (signal && typeof signal.addEventListener === 'function') {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  return {
    get closed() {
      return closed;
    },
    async open() {
      if (abortReason) throw Object.assign(new Error('Browser call aborted'), { name: 'AbortError', cause: abortReason });
      await Promise.race([
        ready,
        new Promise((_, rej) => setTimeout(() => rej(new Error('CDP WebSocket connect timeout')), 10000)),
      ]);
    },
    send(method, params = {}, timeoutMs = CDP_CALL_TIMEOUT_MS) {
      if (abortReason || (signal && signal.aborted)) {
        if (!abortReason) onAbort();
        return Promise.reject(Object.assign(new Error('Browser call aborted'), { name: 'AbortError', cause: abortReason }));
      }
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          fail(id, new Error(`CDP call timeout: ${method} (no response within ${timeoutMs}ms)`));
        }, timeoutMs);
        if (timer && typeof timer.unref === 'function') timer.unref();
        pending.set(id, { resolve, reject, method, timer });
        try {
          ws.send(JSON.stringify({ id, method, params }));
        } catch (e) {
          fail(id, e);
        }
      });
    },
    once(event) {
      if (abortReason || (signal && signal.aborted)) {
        if (!abortReason) onAbort();
        return Promise.reject(Object.assign(new Error('Browser call aborted'), { name: 'AbortError', cause: abortReason }));
      }
      return new Promise((resolve, reject) => {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        let settled = false;
        const cleanup = () => {
          set.delete(fn);
          if (set.size === 0) listeners.delete(event);
          if (signal && typeof signal.removeEventListener === 'function') {
            signal.removeEventListener('abort', onEventAbort);
          }
        };
        const fn = (params) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(params);
        };
        const onEventAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(Object.assign(new Error('Browser call aborted'), { name: 'AbortError', cause: abortReason }));
        };
        set.add(fn);
        if (signal && typeof signal.addEventListener === 'function') {
          if (signal.aborted) onEventAbort();
          else signal.addEventListener('abort', onEventAbort, { once: true });
        }
      });
    },
    close() {
      try {
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
      } catch {
        /* ignore */
      }
      const error = new Error('CDP connection closed');
      for (const id of [...pending.keys()]) fail(id, error);
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    },
  };
}

/** Kill a process tree (Windows uses taskkill /T /F; POSIX kills the group). */
function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        process.kill(pid, 'SIGKILL');
      }
    }
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// Browser session
// ---------------------------------------------------------------------------
/**
 * Launch the local browser and hand back a bound page client.
 * @returns {Promise<{page: object, port: number, close: () => void}>}
 */
export async function launchBrowser({ executable, headless = true, userDataDir, signal } = {}) {
  const path = executable ?? findBrowserPath();
  if (!path) throw new Error('No local Chromium-based browser found. Install Edge/Chrome or set DSH_BROWSER_PATH.');
  const port = await pickFreePort();
  const temporaryProfile = !userDataDir;
  const dataDir = temporaryProfile ? mkdtempSync(join(tmpdir(), 'dsh-browser-')) : userDataDir;
  if (!temporaryProfile) mkdirSync(dataDir, { recursive: true });

  const args = [
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-extensions',
    '--disable-features=msEdgeFirstRunExperience,msEdgeNotFirstRunWaypoint,msEdgeWelcomePage',
    '--remote-allow-origins=*',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${dataDir}`,
  ];
  if (headless) args.push('--headless=new', '--disable-gpu', '--hide-scrollbars');
  args.push('about:blank');

  const proc = spawn(path, args, { stdio: 'ignore', windowsHide: true, detached: false });
  let exitedCode = null;
  proc.on('error', () => {});
  proc.on('exit', (code) => {
    exitedCode = code;
  });

  const abortClose = () => {
    killTree(proc.pid);
  };
  if (signal && typeof signal.addEventListener === 'function') {
    if (signal.aborted) abortClose();
    else signal.addEventListener('abort', abortClose, { once: true });
  }

  try {
    const version = await pollJson(`http://127.0.0.1:${port}/json/version`, 20000, signal);
    if (exitedCode !== null) throw new Error(`Browser exited early (code ${exitedCode})`);
    const list = await pollJson(`http://127.0.0.1:${port}/json/list`, 10000, signal);
    const target = (list || []).find((t) => t.type === 'page');
    if (!target) throw new Error('No page target available from the browser');
    const page = connectCdp(target.webSocketDebuggerUrl, signal);
    await page.open();
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    try {
      await page.send('Network.enable');
      await page.send('Network.setUserAgentOverride', {
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36 Edg/155.0.0.0',
        acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8',
      });
    } catch {
      /* UA override is best-effort */
    }
    return {
      page,
      port,
      browserPath: path,
      async close() {
        try {
          killTree(proc.pid);
        } finally {
          page.close();
          if (temporaryProfile) {
            setTimeout(() => {
              try {
                rmSync(dataDir, { recursive: true, force: true });
              } catch {
                /* ignore */
              }
            }, 500);
          }
        }
      },
    };
  } catch (e) {
    if (e.message === 'CDP endpoint never came up: ' + `http://127.0.0.1:${port}/json/version`) {
      killTree(proc.pid);
      throw new Error(`Local browser failed to start (${path}). Is a browser policy blocking remote debugging?${temporaryProfile ? '' : ` The user-data directory ${dataDir} may already be in use; close other browser windows using it.`}`);
    }
    killTree(proc.pid);
    throw e;
  }
}

/** Navigate the page to `url` and wait until it settles with real content. */
export async function navigateAndSettle(page, url, timeoutMs = 30000, signal, opts = {}) {
  const minText = opts.minText ?? 0; // minimum innerText length before we consider the page "settled"
  const deadline = Date.now() + timeoutMs;
  const loadFired = page.once('Page.loadEventFired');
  // The load event is only a side-channel; abort/close may reject it with no
  // consumer, so swallow that rejection to avoid an unhandled promise error.
  loadFired.catch(() => {});
  await page.send('Page.navigate', { url }).catch(() => {});
  let href = '';
  for (;;) {
    if (Date.now() > deadline) break;
    if (signal && signal.aborted) throw aborted();
    await sleep(150);
    try {
      const r = await page.send('Runtime.evaluate', {
        expression: `({ ready: document.readyState, href: location.href, len: (document.body && document.body.innerText ? document.body.innerText.trim().length : 0) })`,
        returnByValue: true,
      });
      const v = r?.result?.value ?? {};
      href = v.href ?? '';
      const ready = v.ready ?? 'loading';
      const len = v.len ?? 0;
      // Never accept the pre-navigation about:blank document as "settled".
      if (ready === 'complete' && href && href !== 'about:blank' && len >= minText) break;
    } catch {
      continue; // page mid-navigation
    }
  }
  // Give JS-rendered content a final beat after the first passing snapshot.
  if (minText > 0) await sleep(400);
  void loadFired;
  return href;
}

function aborted() {
  const e = new Error('Browser call aborted');
  e.name = 'AbortError';
  return e;
}

/** Evaluate an expression returning a JSON value, observing the abort signal. */
export async function evalValue(page, expression, signal) {
  if (signal && signal.aborted) throw aborted();
  const r = await page.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (r?.exceptionDetails) {
    throw new Error(`Page evaluation failed: ${r.exceptionDetails.text ?? 'unknown'}`);
  }
  return r?.result?.value;
}

// ---------------------------------------------------------------------------
// Search-engine result extraction (runs inside the page)
// ---------------------------------------------------------------------------
/** Bing organic results: `#b_results li.b_algo` → title, href, snippet. */
const EXTRACT_BING = `(() => {
  const out = [];
  for (const li of document.querySelectorAll('#b_results > li.b_algo')) {
    const a = li.querySelector('h2 a');
    const p = li.querySelector('p, .b_caption p');
    if (a) out.push({ title: (a.textContent || '').trim(), url: a.href, snippet: p ? (p.textContent || '').trim() : '' });
  }
  return out;
})()`;

/** DuckDuckGo HTML endpoint results. */
const EXTRACT_DDG = `(() => {
  const out = [];
  for (const r of document.querySelectorAll('.result, .web-result')) {
    const a = r.querySelector('a.result__a, a.result__a[href]');
    const sn = r.querySelector('.result__snippet');
    if (a) out.push({ title: (a.textContent || '').trim(), url: a.href, snippet: sn ? (sn.textContent || '').trim() : '' });
  }
  return out;
})()`;

/** Google organic results. */
const EXTRACT_GOOGLE = `(() => {
  const out = [];
  for (const g of document.querySelectorAll('div.g, div[data-sokoban-container] div.g, div.MjjYud')) {
    const a = g.querySelector('a');
    if (!a || !a.href || a.href === '#') continue;
    const h = a.querySelector('h3');
    const sn = g.querySelector('[data-sncf], .VwiC3b, [data-content-feature="1"]');
    if (h) out.push({ title: (h.textContent || '').trim(), url: a.href, snippet: sn ? (sn.textContent || '').trim() : '' });
  }
  return out;
})()`;

/** Baidu organic results: `#content_left` result containers → title, href, snippet. */
const EXTRACT_BAIDU = `(() => {
  const out = [];
  const seen = new Set();
  const nodes = document.querySelectorAll('#content_left .result, #content_left .c-container, #content_left [tpl], #content_left .result-op');
  for (const el of nodes) {
    const h = el.querySelector('h3');
    const a = h ? h.querySelector('a') : el.querySelector('a[href]');
    if (!a) continue;
    const sn = el.querySelector('.c-abstract, [class*="content-right"], .c-span-last, .c-color-text');
    const real = el.getAttribute('mu') || a.getAttribute('data-landurl') || a.getAttribute('data-url') || a.href;
    if (!real || !/^https?:/i.test(real) || seen.has(real)) continue;
    seen.add(real);
    let snippet = sn ? (sn.textContent || '').replace(/\s+/g, ' ').trim() : '';
    if (!snippet) {
      const titleText = h ? (h.textContent || '').trim() : '';
      const full = (el.textContent || '').replace(/\s+/g, ' ').trim();
      snippet = (full.startsWith(titleText) ? full.slice(titleText.length) : full).trim().slice(0, 240);
    }
    out.push({ title: (h ? h.textContent : a.textContent || '').trim(), url: real, snippet });
  }
  return out;
})()`;

/** Sogou organic results: `vrwrap` / `rb` cards → title, href, snippet. */
const EXTRACT_SOGOU = `(() => {
  const out = [];
  const seen = new Set();
  for (const el of document.querySelectorAll('.vrwrap, .rb, .result')) {
    const h = el.querySelector('h3');
    const a = h ? h.querySelector('a') : el.querySelector('a[href]');
    if (!a) continue;
    const sn = el.querySelector('.str_info, .text-layout, .space-txt, .fz-mid');
    const real = a.getAttribute('data-url') || a.href;
    if (!real || !/^https?:/i.test(real) || seen.has(real)) continue;
    seen.add(real);
    out.push({ title: (h ? h.textContent : a.textContent || '').trim(), url: real, snippet: sn ? (sn.textContent || '').replace(/\s+/g, ' ').trim() : '' });
  }
  return out;
})()`;

const ENGINES = {
  bing: { url: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}`, extract: EXTRACT_BING },
  baidu: { url: (q) => `https://www.baidu.com/s?wd=${encodeURIComponent(q)}`, extract: EXTRACT_BAIDU },
  sogou: { url: (q) => `https://www.sogou.com/web?query=${encodeURIComponent(q)}`, extract: EXTRACT_SOGOU },
  duckduckgo: { url: (q) => `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`, extract: EXTRACT_DDG },
  google: { url: (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}`, extract: EXTRACT_GOOGLE },
};

// Hard ceiling for one local-browser wait. Config may ask for more, but a
// search/fetch never blocks longer than this.
const HARD_WAIT_CAP_MS = 30000;

/** Short signature of the current result list, used to detect settle. */
function resultSignature(raw) {
  try {
    return JSON.stringify((raw || []).slice(0, 12).map((item) => [item.url, item.title]));
  } catch {
    return '';
  }
}

/**
 * Runs at document-start in every new document (Page.addScriptToEvaluateOnNewDocument).
 *
 * `readyState === 'complete'` only covers the initial HTML. Dynamic data arrives
 * later through fetch/XHR, and single-page apps swap routes without any load
 * event at all. This tracker records what is really happening so the host can
 * wait for genuine quiescence instead of guessing:
 *   - inflight: how many fetch/XHR requests are still open
 *   - lastActivity: last network/DOM change
 *   - lastNavigate: last pushState/replaceState/popstate/hashchange
 */
const PAGE_ACTIVITY_SOURCE = `(() => {
  if (window.__dshPageActivity) return;
  const state = {
    inflight: 0,
    lastMutation: Date.now(),
    lastNavigate: Date.now(),
    lastActivity: Date.now(),
    startedAt: Date.now(),
  };
  window.__dshPageActivity = state;
  const bump = () => { state.lastActivity = Date.now(); };

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (...args) {
      state.inflight += 1;
      bump();
      return origFetch.apply(this, args).finally(() => {
        state.inflight = Math.max(0, state.inflight - 1);
        bump();
      });
    };
  }

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (...args) {
    this.__dshTracked = true;
    return origOpen.apply(this, args);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    if (this.__dshTracked) {
      state.inflight += 1;
      bump();
      const done = () => {
        state.inflight = Math.max(0, state.inflight - 1);
        bump();
      };
      this.addEventListener('loadend', done, { once: true });
    }
    return origSend.apply(this, args);
  };

  try {
    new MutationObserver(() => {
      state.lastMutation = Date.now();
      bump();
    }).observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
    });
  } catch {}

  const markNav = () => {
    state.lastNavigate = Date.now();
    bump();
  };
  for (const method of ['pushState', 'replaceState']) {
    const orig = history[method];
    if (typeof orig === 'function') {
      history[method] = function (...args) {
        const result = orig.apply(this, args);
        markNav();
        return result;
      };
    }
  }
  window.addEventListener('popstate', markNav, true);
  window.addEventListener('hashchange', markNav, true);
})()`;

/** Install the tracker for every document this page will load (must run before navigate). */
async function installPageActivityTracker(page) {
  try {
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_ACTIVITY_SOURCE });
  } catch {
    /* best effort: without the tracker we fall back to text stability only */
  }
}

/** Wait until the document itself reports readyState=complete. */
async function waitForDocumentComplete(page, deadline, signal) {
  while (Date.now() < deadline) {
    if (signal && signal.aborted) throw aborted();
    try {
      if ((await evalValue(page, 'document.readyState', signal)) === 'complete') return true;
    } catch {
      /* mid-navigation */
    }
    await sleep(150);
  }
  return false;
}

/**
 * Wait for a genuinely quiet page: loaded, no in-flight requests, no DOM or
 * route activity for `quietMs`. This is what catches asynchronously rendered
 * data and SPA route swaps that never fire a second load event.
 */
async function waitForPageQuiet(page, deadline, signal, opts = {}) {
  const quietMs = opts.quietMs ?? 3000;
  const minText = opts.minText ?? 0;
  let lastText = '';
  let textStableSince = Date.now();
  while (Date.now() < deadline) {
    if (signal && signal.aborted) throw aborted();
    let state;
    try {
      state = await evalValue(
        page,
        `(() => {
          const a = window.__dshPageActivity;
          return {
            ready: document.readyState,
            text: String(document.body && document.body.innerText || '').trim(),
            inflight: a ? a.inflight : 0,
            lastActivity: a ? a.lastActivity : 0,
            lastNavigate: a ? a.lastNavigate : 0,
          };
        })()`,
        signal,
      );
    } catch {
      await sleep(200);
      continue;
    }
    const now = Date.now();
    const text = String(state?.text ?? '');
    if (text !== lastText) {
      lastText = text;
      textStableSince = now;
    }
    const recent = Math.max(state?.lastActivity ?? 0, state?.lastNavigate ?? 0, textStableSince);
    const quietFor = now - recent;
    if (state?.ready === 'complete' && text.length >= minText && (state?.inflight ?? 0) === 0 && quietFor >= quietMs) {
      return true;
    }
    await sleep(200);
  }
  return false;
}

/**
 * Poll extraction until the result list stops changing.
 *
 * `readyState === 'complete'` is not enough: search engines render their
 * organic results asynchronously after the load event, so a single immediate
 * extraction often returns an empty array and the caller closes the browser
 * before anything appears.
 */
async function waitForSearchResults(page, impl, maxResults, deadline, signal) {
  const want = Math.min(5, Math.max(1, maxResults || 8));
  let raw = [];
  let signature = '';
  let stableSince = 0;
  let ready = false;
  while (Date.now() < deadline) {
    if (signal && signal.aborted) throw aborted();
    try {
      const state = await evalValue(page, '({ ready: document.readyState, href: location.href })', signal);
      ready = state?.ready === 'complete';
    } catch {
      await sleep(200);
      continue;
    }
    try {
      const value = await evalValue(page, impl.extract, signal);
      raw = Array.isArray(value) ? value : [];
    } catch {
      raw = [];
    }
    const count = raw.filter((item) => item && item.url && item.title).length;
    const nextSignature = resultSignature(raw);
    const now = Date.now();
    if (nextSignature !== signature) {
      signature = nextSignature;
      stableSince = now;
    }
    const stableFor = now - stableSince;
    // Enough results and stable, or a stable non-empty/empty list on a slow page.
    if (ready && count >= want && stableFor >= 500) break;
    if (ready && count > 0 && stableFor >= 1200) break;
    if (ready && count === 0 && stableFor >= 2500) break;
    await sleep(250);
  }
  return raw;
}

/** Wait until the visible document text stops changing for 3s (SPA / marketing pages). */
async function waitForTextStable(page, deadline, signal, minText = 80) {
  let last = '';
  let stableSince = Date.now();
  while (Date.now() < deadline) {
    if (signal && signal.aborted) throw aborted();
    try {
      const state = await evalValue(
        page,
        "({ ready: document.readyState, text: String(document.body && document.body.innerText || '').trim() })",
        signal,
      );
      const text = String(state?.text ?? '');
      const now = Date.now();
      if (text !== last) {
        last = text;
        stableSince = now;
      }
      if (state?.ready === 'complete' && text.length >= minText && now - stableSince >= 3000) break;
    } catch {
      /* keep polling while the document is mid-navigation */
    }
    await sleep(200);
  }
}

/**
 * Perform a web search in the local browser.
 * @returns {Promise<{sources: Array<{title,url,snippet}>, total: number, examinedUrl: string, engine: string}>}
 */
export async function browserSearch({ query, engine = 'bing', maxResults = 8, headless = true, executable, userDataDir, timeoutMs = 30000, signal } = {}) {
  const impl = ENGINES[engine] ?? ENGINES.bing;
  if (!query || query.trim().length === 0) throw new Error('query must be a non-empty string');
  // One shared budget: navigation + settle + result polling all count against it.
  const deadline = Date.now() + Math.min(timeoutMs, HARD_WAIT_CAP_MS);
  const session = await launchBrowser({ executable, headless, userDataDir, signal });
  try {
    await installPageActivityTracker(session.page);
    const href = await navigateAndSettle(
      session.page,
      impl.url(query.trim()),
      Math.max(1000, deadline - Date.now()),
      signal,
      { minText: 200 },
    );
    // Never extract before the page itself has finished loading its DOM.
    await waitForDocumentComplete(session.page, deadline, signal);
    // Dynamic result blocks arrive after load; wait for network/DOM to go quiet,
    // but cap this phase so result polling still gets the rest of the budget.
    await waitForPageQuiet(session.page, Math.min(deadline, Date.now() + 6000), signal, { quietMs: 1500, minText: 200 });
    let raw = await waitForSearchResults(session.page, impl, maxResults, deadline, signal);
    if (!Array.isArray(raw)) raw = [];
    const cleaned = engine === 'google'
      ? raw.map((r) => ({ ...r, url: cleanGoogleUrl(r.url) })).filter((r) => /^https?:/.test(r.url))
      : raw.filter((r) => r.title && r.url && /^(https?:\/\/)/i.test(r.url));
    const external = cleaned.filter((r) => {
      if (engine === 'baidu' && /^https?:\/\/(?:www\.)?baidu\.com\/s\b/i.test(r.url)) return false;
      if (engine === 'sogou' && /^https?:\/\/(?:www\.)?sogou\.com\/web\b/i.test(r.url)) return false;
      return true;
    });
    if (external.length === 0 && /(wappass|captcha|antispider|verify)/i.test(href)) {
      throw new Error(`${engine} 返回了验证码/反爬页面（${href}）；请改用 Bing，或在可见窗口中打开该引擎完成一次验证后重试。`);
    }
    return { sources: external.slice(0, maxResults), total: external.length, examinedUrl: href, engine };
  } finally {
    await session.close();
  }
}

/** Strip Google's redirect-wrapped hrefs back to the target URL. */
function cleanGoogleUrl(url) {
  try {
    const u = new URL(url);
    if (u.hostname === 'www.google.com' && u.pathname === '/url') {
      const q = u.searchParams.get('q');
      if (q && /^https?:/.test(q)) return q;
    }
    return url;
  } catch {
    return url;
  }
}

/**
 * Fetch the text content of a URL using the local browser.
 * @returns {Promise<{url, finalUrl, title, text, truncated}>}
 */
export async function browserFetch({ url, maxChars = 120000, headless = true, executable, userDataDir, timeoutMs = 30000, signal } = {}) {
  if (!url || !/^https?:/i.test(url.trim())) throw new Error('url must be a valid http(s) URL');
  const deadline = Date.now() + Math.min(timeoutMs, HARD_WAIT_CAP_MS);
  const session = await launchBrowser({ executable, headless, userDataDir, signal });
  try {
    await installPageActivityTracker(session.page);
    const finalUrl = await navigateAndSettle(
      session.page,
      url.trim(),
      Math.max(1000, deadline - Date.now()),
      signal,
      { minText: 80 },
    );
    await waitForDocumentComplete(session.page, deadline, signal);
    // 动态渲染 / SPA 路由切换：等网络与 DOM 静默 3s；最多占用 10s，剩余时间留给取正文。
    await waitForPageQuiet(session.page, Math.min(deadline, Date.now() + 10000), signal, { quietMs: 3000, minText: 80 });
    const title = await evalValue(session.page, 'document.title', signal) ?? '';
    const text = await evalValue(
      session.page,
      `(() => {
        const clone = document.body.cloneNode(true);
        clone.querySelectorAll('script,style,noscript,svg,nav,header,footer,form,.ad,iframe').forEach(n => n.remove());
        return (clone.innerText || '').replace(/[ \\t\\r\\n]{2,}/g,' ').trim();
      })()`,
      signal,
    ) ?? '';
    return { url: url.trim(), finalUrl, title, text: text.slice(0, maxChars), truncated: text.length > maxChars };
  } finally {
    await session.close();
  }
}
