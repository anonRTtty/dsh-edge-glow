/**
 * The「跑马灯」settings page backend.
 *
 * One local HTTP endpoint behind the settings UI:
 *
 *   GET  /api/edge-glow/settings          → current values + the field table
 *   POST /api/edge-glow/settings          → { patch } applied, persisted, live
 *   POST /api/edge-glow/settings/reset    → back to the profile/default values
 *
 * Why HTTP rather than an IPC channel: a Host plugin has no channel to the
 * desktop window, but it does own a `webServer` route, and the Client half can
 * `fetch()` it same-origin from inside the app. No dependency, no build step, and
 * the values keep working if the page is closed.
 *
 * Persistence is a small JSON file under `$DSH_HOME/dsh-edge-glow/`, so the page
 * survives restarts without touching `cordis.patch.yml` (which stays the
 * versioned, reviewable place for defaults).
 */
import fs from 'node:fs';
import path from 'node:path';
import { STATE_DIR } from './helper-process.js';
import { DEFAULTS, SETTINGS_GROUPS, applySettingsPatch, resolveConfig, toSettingsValues } from './config.js';

const PREFIX = '/api/edge-glow/settings';
const FILE = path.join(STATE_DIR, 'settings.json');
const MAX_BODY = 64 * 1024;
/** Loopback hostnames a request may come from. */
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** The saved page overrides, as config-shaped values. Never throws. */
export function readOverrides() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const out = {};
    if (raw && typeof raw === 'object') {
      for (const key of Object.keys(raw)) {
        if (key in DEFAULTS) out[key] = raw[key];
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeOverrides(values) {
  const dir = path.dirname(FILE);
  fs.mkdirSync(dir, { recursive: true });
  /* Atomic-ish: a half-written settings file would silently fall back to
     defaults on the next start. */
  const temp = `${FILE}.${process.pid}.tmp`;
  const text = `${JSON.stringify(values, null, 2)}\n`;
  const fd = fs.openSync(temp, 'w');
  try {
    fs.writeSync(fd, text);
    /* The rename is only atomic for a reader if the bytes are on disk first;
       without fsync a power cut can leave an empty file that parses as "no
       settings" and silently reverts the page. */
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temp, FILE);
  } catch {
    /* An AV scanner holding the target open is the common one on Windows:
       fall back to an in-place write, which is what the reader can still use. */
    try {
      fs.writeFileSync(FILE, text);
    } finally {
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        /* nothing else to do */
      }
    }
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function fail(res, status, message) {
  sendJson(res, status, { ok: false, error: message });
}

/**
 * Reads are harmless and stay open to any loopback caller; writes need the
 * app's own peer, because they change what the strip displays. The handler's
 * own loopback + same-origin check still runs in both directions.
 */
const authPolicy = (request) => (request.method === 'GET' || request.method === 'HEAD' ? 'anonymous' : 'required');

/** Only the local app may read or write this: no token, so the host decides. */
function localRequest(req) {
  const host = String(req.headers.host || '');
  const name = host.replace(/:\d+$/, '').toLowerCase();
  if (!LOCAL_HOSTS.has(name)) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks = [];
    /* A client that opens a request and stops writing would otherwise pin the
       handler open for ever. */
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('request body timed out'));
      req.destroy();
    }, 5000);
    if (typeof timer.unref === 'function') timer.unref();
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY) {
        finish(reject, new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return finish(resolve, {});
      try {
        const parsed = JSON.parse(text);
        finish(resolve, parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        finish(reject, new Error('body is not JSON'));
      }
    });
    req.on('error', (error) => finish(reject, error));
    req.on('aborted', () => finish(reject, new Error('request aborted')));
  });
}

/**
 * Mount the endpoint.
 *
 * @param {object} ctx        Cordis context (`webServer` must be available).
 * @param {object} options
 * @param {object} options.log        logger from index.js
 * @param {() => object} options.getConfig   the live config object
 * @param {(next: object) => void} options.onChange  apply a new config
 * @param {object} options.patchConfig  the `config:` block from cordis.patch.yml
 */
export function mountSettings(ctx, options) {
  const { log, onChange } = options;
  const getConfig = options.getConfig || (() => options.config);
  const patchConfig = options.patchConfig && typeof options.patchConfig === 'object' ? options.patchConfig : {};

  /* Highest request id applied so far. A drag's POSTs can reach the host out of
     order; without this the older one wins the file and the readout.

     The counter is namespaced by the page instance that sent it: a reload (or a
     second window) restarts its own numbering at 1, and a bare server-side
     high-water mark then rejected every write as "stale" — which showed up as a
     slider that slid and then snapped straight back, for every control the page
     had touched enough times. */
  let lastSeq = 0;
  let lastSession = '';

  const snapshot = (config, seq) => ({
    ok: true,
    values: toSettingsValues(config),
    groups: SETTINGS_GROUPS,
    defaults: toSettingsValues(resolveConfig({})),
    file: FILE,
    seq: Number(seq) || 0,
  });

  const handler = async (req, res) => {
    if (!localRequest(req)) return fail(res, 403, 'edge-glow: settings are local-only');
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const reset = url.pathname.replace(/\/+$/, '').endsWith('/reset');

    if (req.method === 'GET' && !reset) {
      return sendJson(res, 200, snapshot(getConfig()));
    }
    if (req.method !== 'POST') return fail(res, 405, 'use GET or POST');

    try {
      if (reset) {
        writeOverrides({});
        lastSeq = 0;
        const next = resolveConfig({ ...patchConfig });
        onChange(next);
        log.info(`edge-glow: settings reset (${JSON.stringify(toSettingsValues(next))})`);
        return sendJson(res, 200, snapshot(next, 0));
      }

      const body = await readBody(req);
      const patch = body.patch && typeof body.patch === 'object' ? body.patch : body;
      const seq = Number(body.seq) || 0;
      /* A new page instance restarts its numbering; without this reset every
         write from a reloaded page looked stale and was thrown away. */
      const session = typeof body.session === 'string' ? body.session : '';
      if (session !== lastSession) {
        lastSession = session;
        lastSeq = 0;
      }
      const keys = Object.keys(patch).filter((key) => key in DEFAULTS);
      if (!keys.length) return fail(res, 400, 'no known setting in the request');
      if (seq && seq < lastSeq) {
        /* The logger the layer passes in has no debug(); keep this quiet anyway. */
        if (typeof log.debug === 'function') log.debug(`edge-glow: stale settings request ${seq} < ${lastSeq}; ignored`);
        return sendJson(res, 200, { ...snapshot(getConfig(), lastSeq), stale: true });
      }
      if (seq) lastSeq = seq;

      const saved = readOverrides();
      for (const key of keys) {
        const value = applySettingsPatch({ ...DEFAULTS, radius: null }, { [key]: patch[key] })[key];
        saved[key] = value;
      }
      writeOverrides(saved);
      const next = applySettingsPatch(getConfig(), patch);
      onChange(next);
      log.info(`edge-glow: settings applied ${JSON.stringify(patch)}`);
      return sendJson(res, 200, snapshot(next, lastSeq));
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      log.warn(`edge-glow: settings request failed (${message})`);
      return fail(res, 400, message);
    }
  };

  return ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: PREFIX, handler, auth: authPolicy }),
    'dsh-edge-glow: settings API',
  );
}

export const SETTINGS_FILE = FILE;
