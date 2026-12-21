/**
 * dsh-edge-glow — Apple-Intelligence-style flowing light around the native
 * DeepSeek Harness window while an agent is working.
 *
 * Host half: translates agent lifecycle into a bus-like "someone is thinking"
 * signal and keeps a native overlay window glued to the DSH frame. The actual
 * painting happens in `helper/`, an Electron window this plugin owns.
 */
import fs from 'node:fs';
import path from 'node:path';
import { EdgeGlowLayer } from './layer.js';
import { resolveConfig } from './config.js';
import { STATE_DIR } from './helper-process.js';
import { mountSettings, readOverrides } from './settings.js';

export const name = 'dsh-edge-glow';
/** The settings page is served from a Host route; the WebUI is the only client. */
export const inject = ['webServer'];

const MAX_LOG_BYTES = 512 * 1024;
/* A turn that never reports an end is a lost event, not a 45-minute thought:
   `turn/end` is appended from a `finally`, so silence this long means nobody is
   going to tell us the task finished. */
const STALE_TURN_MS = 45 * 60 * 1000;

/** How long `agent/status` / `api-session/status` may stay silent before their
 *  "busy" claim is dropped. Both only fire on transitions, so this is a lost
 *  event, not a slow task — an open turn still keeps the light on by itself. */
const STALE_SIGNAL_MS = 30 * 60 * 1000;

/** Absolute ceiling on one continuous lit period, whatever the sources say. */
const MAX_LIT_MS = 3 * 60 * 60 * 1000;

/** Always-on forensic line: written even when `config.log` is false. */
function diag(lines) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const text = lines.map((line) => `${new Date().toISOString()} diag ${line}\n`).join('');
    fs.appendFileSync(path.join(STATE_DIR, 'glow.log'), text);
  } catch {
    /* diagnostics must never break the plugin */
  }
}

function makeLogger(ctx, config) {
  const file = path.join(STATE_DIR, 'glow.log');
  /* A failed append parks the logger for the rest of the process. */
  let broken = false;

  const write = (level, args) => {
    /* Warnings and errors are always recorded: they are what makes a silent
       runtime failure visible in a GUI app with no console. Everything else
       follows the live switch, so turning logging off in the settings page takes
       effect without a reload. */
    if (broken) return;
    if (level !== 'warn' && level !== 'error') {
      if (!config.log) return;
      if (level === 'debug' && !config.verbose) return;
    }
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      try {
        if (fs.statSync(file).size > MAX_LOG_BYTES) fs.renameSync(file, `${file}.1`);
      } catch {
        /* first write */
      }
      const text = args
        .map((value) => (value instanceof Error ? value.stack || String(value) : typeof value === 'string' ? value : JSON.stringify(value)))
        .join(' ');
      fs.appendFileSync(file, `${new Date().toISOString()} ${level} ${text}\n`);
    } catch {
      broken = true;
    }
  };

  const forward = (level, args) => {
    const logger = ctx?.logger;
    if (!logger) return;
    const sink = typeof logger[level] === 'function' ? logger[level].bind(logger) : null;
    if (!sink) return;
    try {
      sink(`[edge-glow] ${args.map((v) => (v instanceof Error ? v.message : v)).join(' ')}`);
    } catch {
      /* logging must never break the plugin */
    }
  };

  return {
    info: (...args) => { write('info', args); },
    warn: (...args) => { write('warn', args); forward('warn', args); },
    error: (...args) => { write('error', args); forward('error', args); },
    debug: (...args) => { if (config.verbose) write('debug', args); },
  };
}

export function apply(ctx, rawConfig) {
  /* Settings page > profile config > defaults: the page is the interactive
     surface, `cordis.patch.yml` the versioned one. */
  const config = resolveConfig({ ...(rawConfig || {}), ...readOverrides() });
  diag([
    `plugin apply pid=${process.pid} ppid=${process.ppid} node=${process.version} electron=${process.versions.electron || '-'} platform=${process.platform}`,
    `env DSH_HOME=${process.env.DSH_HOME || '-'} PROFILE_DIR=${process.env.DSH_PROFILE_DIR || '-'} INSTALL_DIR=${process.env.DSH_INSTALL_DIR || '-'}`,
    `state=${STATE_DIR}`,
    `config=${JSON.stringify(config)}`,
  ]);
  const log = makeLogger(ctx, config);
  const layer = new EdgeGlowLayer(config, log);
  /* Every source of "busy" carries a timestamp. Two of them only ever fire on a
     transition (`agent/status`, `api-session/status`), so a single lost "off"
     event used to pin the light on until DSH restarted — the worst failure this
     feature has. The sweep below gives each source a deadline. */
  const running = new Map();
  const busySessions = new Map();
  /** Session id → { turn, at }: turns that started and have not ended yet. */
  const openTurns = new Map();
  let disposeEvents = [];
  let armed = false;
  let staleTimer = null;
  let lastEventType = '';
  /** When the light was last observed going on, for the absolute-duration cap. */
  let litSince = 0;

  const sweep = () => {
    const now = Date.now();
    /* A turn with no events for 45 minutes is usually a lost `turn/end`, but it
       can also be one genuinely silent tool call. While another source still
       claims the task is running, keep it. */
    const claimed = running.size > 0 || busySessions.size > 0;
    for (const [id, turn] of openTurns) {
      if (now - turn.at > STALE_TURN_MS && !claimed) {
        openTurns.delete(id);
        log.warn(
          `edge-glow: turn ${turn.turn} of ${id} never ended; cleared after ${Math.round(STALE_TURN_MS / 60000)}min of silence`,
        );
      }
    }
    for (const [id, at] of running) {
      if (now - at > STALE_SIGNAL_MS) {
        running.delete(id);
        log.warn(`edge-glow: agent ${id} never reported idle; cleared after ${Math.round(STALE_SIGNAL_MS / 60000)}min`);
      }
    }
    for (const [id, at] of busySessions) {
      if (now - at > STALE_SIGNAL_MS) {
        busySessions.delete(id);
        log.warn(`edge-glow: session ${id} never reported idle; cleared after ${Math.round(STALE_SIGNAL_MS / 60000)}min`);
      }
    }
    /* Last resort: nothing is allowed to leave the rim lit for hours. */
    if (litSince && now - litSince > MAX_LIT_MS) {
      log.warn(`edge-glow: light stuck on for ${Math.round(MAX_LIT_MS / 60000)}min; forcing it off`);
      openTurns.clear();
      running.clear();
      busySessions.clear();
    }
    sync();
  };

  const armStale = () => {
    if (staleTimer) return;
    if (!openTurns.size && !running.size && !busySessions.size && !litSince) return;
    staleTimer = setTimeout(() => {
      staleTimer = null;
      sweep();
      armStale();
    }, 60000);
    if (typeof staleTimer.unref === 'function') staleTimer.unref();
  };

  const sync = () => {
    /* Three sources, and the turn is the authoritative one: an open turn spans
       the whole task — model output, tool calls, plugin runs, approval waits —
       while `api-session/status` only covers a single request and
       `agent/status` a single driver. */
    const busy = openTurns.size > 0 || running.size > 0 || busySessions.size > 0;
    /* One info line per transition, so a support log still tells you whether the
       light ever came on without drowning the file in per-frame telemetry. */
    if (busy !== armed) {
      armed = busy;
      litSince = busy ? Date.now() : 0;
      log.info(
        `edge-glow: light ${busy ? 'on' : 'off'} (turns=${openTurns.size} agents=${running.size} sessions=${busySessions.size})`,
      );
    }
    try {
      layer.setBusy(busy);
    } catch (error) {
      log.error(error);
    }
    /* Make sure the sweep is running for as long as anything claims busy. */
    if (busy) armStale();
  };

  /* The layer is created even when disabled: the settings page has to be able
     to switch the glow back on without a restart. */
  if (!config.enabled) log.info('edge-glow: disabled in settings (the 跑马灯 page can turn it back on)');

  /* Three independent lifecycle sources, all plain root-scope registrations:
   *
   *  - `session/event`     `turn/start` … `turn/end` is the task itself. This is
   *                        the only signal that survives a long silent stretch
   *                        (a five-minute tool call, a queued output step), so
   *                        it is what keeps the light on while nothing else
   *                        fires. `turn/end` is appended from a `finally`, so
   *                        interrupted, failed and cancelled turns close it too.
   *
   *  - `agent/status`      `running` spans the whole driver (pre-step, model
   *                        generation, tool calls, drain) and `idle` only lands
   *                        once the turn is genuinely over, so the light stays
   *                        on while a tool is busy with no output.
   *  - `api-session/status` (sessionId, running) is the same transition as seen
   *                        by the session controller — unscoped, so it is the
   *                        most reliable signal available to a root plugin, and
   *                        the one the Web UI itself uses to show "thinking".
   *
   * Whichever fires first starts the light; all three must go quiet for it to
   * fade. */
  const on = (name, handler) => {
    try {
      const dispose = ctx.on(name, handler);
      if (typeof dispose === 'function') disposeEvents.push(dispose);
      log.debug(`listening ${name}`);
    } catch (error) {
      log.warn(`edge-glow: could not listen for ${name}: ${error && error.message ? error.message : error}`);
    }
  };

  on('session/event', (session, event) => {
    const type = event && event.type;
    const id = (session && session.id) || (event && event.sessionId);
    if (!type || !id) return;
    /* Verbose only, and deduped: a turn appends thousands of events and the
       interesting question is "does this listener run at all", not the count. */
    if (type !== lastEventType) {
      lastEventType = type;
      log.debug(`session/event first ${type} (session ${id})`);
    }
    if (type === 'turn/start') {
      openTurns.set(id, { turn: Number(event.data && event.data.turn) || 0, at: Date.now() });
    } else if (type === 'turn/end') {
      openTurns.delete(id);
    } else {
      /* Any other append is proof of life for a turn we think is open. */
      const turn = openTurns.get(id);
      if (!turn) return;
      turn.at = Date.now();
      return;
    }
    log.debug(`session/event ${type} ${id} turns=${openTurns.size}`);
    armStale();
    sync();
  });

  on('agent/status', (payload) => {
    const status = payload?.status;
    const id = payload?.agent?.id ?? 'root';
    log.debug(`agent/status ${status} agent=${id}`);
    if (status === 'running') running.set(id, Date.now());
    else running.delete(id);
    sync();
  });

  on('api-session/status', (first, second) => {
    /* Two shapes exist: `(sessionId, running)` from the session controller and
       `{ sessionId, running }` from broadcast wrappers. Accept both rather than
       silently treating a truthy object as "busy". */
    const fromObject = first && typeof first === 'object';
    const sessionId = fromObject ? first.sessionId || first.id : first;
    const busy = fromObject ? first.running === true : second === true;
    log.debug(`api-session/status ${sessionId} running=${busy}`);
    if (!sessionId) return;
    if (busy) busySessions.set(sessionId, Date.now());
    else busySessions.delete(sessionId);
    sync();
  });

  on('agent/disposed', (payload) => {
    const id = payload?.agent?.id;
    if (id) running.delete(id);
    sync();
  });

  on('agent/error', (payload) => {
    /* A failure still ends the task, but the glow should not linger on a dead
       agent: drop it and let the debounced fade-out do the visual work. */
    const id = payload?.agent?.id;
    if (id) running.delete(id);
    sync();
  });

  mountSettings(ctx, {
    log,
    getConfig: () => layer.config,
    patchConfig: rawConfig,
    onChange: (next) => {
      try {
        layer.setTuning(next);
        log.info(
          `edge-glow: setting applied (enabled=${next.enabled} intensity=${next.intensity} inner=${next.innerBand})`,
        );
        sync();
      } catch (error) {
        log.error(error);
      }
    },
  });

  ctx.effect(() => {
    log.info('edge-glow: plugin loaded');
    if (layer.config.enabled) layer.start();
    return () => {
      if (staleTimer) {
        clearTimeout(staleTimer);
        staleTimer = null;
      }
      running.clear();
      busySessions.clear();
      openTurns.clear();
      for (const dispose of disposeEvents) {
        try {
          dispose();
        } catch {
          /* teardown is best effort */
        }
      }
      disposeEvents = [];
      layer.dispose();
    };
  });
}
