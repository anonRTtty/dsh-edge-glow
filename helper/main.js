'use strict';
/**
 * dsh-edge-glow helper (Electron).
 *
 * Owns exactly one frameless, transparent, click-through, non-activating
 * window. The host half positions it with SetWindowPos and tells it when the
 * agent is busy; this process only renders.
 *
 * Protocol: newline-delimited JSON.
 *   stdin  <- {cmd:"geometry"|"state"|"show"|"hide"|"ping", ...}
 *   stdout -> {t:"ready"|"metric"|"error", ...}
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');
const readline = require('node:readline');
const net = require('node:net');

/* ----------------------------------------------------------------- trace */

/* EDGE_GLOW_TRACE=<file> leaves a breadcrumb trail so a silent early exit in a
   packaged run stays diagnosable. Off unless the variable is set. */
const tracePath = process.env.EDGE_GLOW_TRACE ?? '';
function trace(step) {
  if (tracePath === '') return;
  try {
    require('node:fs').appendFileSync(tracePath, `${new Date().toISOString()} ${step}\n`);
  } catch {
    /* tracing must never be the reason something fails */
  }
}
trace('imports ok');

/* ------------------------------------------------------------------ argv */

const argv = process.argv.slice(1);
function arg(name, fallback = '') {
  const hit = argv.find((value) => value.startsWith(`--${name}=`));
  return hit === undefined ? fallback : hit.slice(name.length + 3);
}

/* Chromium parks an occluded window's frames; the overlay is always "covered"
   by the window it decorates, so that heuristic must stay off. */
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');
trace('switches ok');

let win = null;
let channel = null;
let rendererReady = false;
let lastGeometry = null;
const pending = [];

/* Records go to the host over a named pipe; stdout is only a debug fallback
   (Chromium's main process gives stdin/stdout a console that a spawned GUI
   process does not reliably inherit — stdin reported EOF immediately, which
   quit the helper 150ms after every start). */
function emit(payload) {
  const line = `${JSON.stringify(payload)}\n`;
  if (channel && channel.writable) {
    channel.write(line);
    return;
  }
  if (process.stdout.writable) process.stdout.write(line);
}

function hwndOf(target) {
  const buffer = target.getNativeWindowHandle();
  return buffer.length >= 8 ? Number(buffer.readBigUInt64LE(0)) : buffer.readUInt32LE(0);
}

function deliver(message) {
  if (!win || win.isDestroyed()) return;
  if (!rendererReady) {
    pending.push(message);
    if (pending.length > 64) pending.shift();
    return;
  }
  win.webContents.send('glow', message);
}

function flush() {
  rendererReady = true;
  while (pending.length > 0) {
    const message = pending.shift();
    win.webContents.send('glow', message);
  }
}

/* --------------------------------------------------------------- window */

function createWindow() {
  win = new BrowserWindow({
    x: -10000,
    y: -10000,
    width: 480,
    height: 320,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: false,
    acceptFirstMouse: false,
    enableLargerThanScreen: true,
    type: 'toolbar',
    thickFrame: false,
    roundedCorners: false,
    titleBarStyle: 'hidden',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      webgl: true,
      spellcheck: false,
      devTools: arg('devtools') === '1',
    },
  });

  win.setMenuBarVisibility(false);
  win.setAlwaysOnTop(false);
  /* Every click lands on whatever is underneath; the window is decoration. */
  win.setIgnoreMouseEvents(true, { forward: false });
  win.setContentProtection(false);

  /* Renderer diagnostics (shader compile failures above all) must reach the
     host log, so mirror them onto stderr. */
  win.webContents.on('console-message', (event) => {
    const level = event?.level ?? 'log';
    if (level === 'debug' || level === 'info') return;
    const text = String(event?.message ?? '');
    process.stderr.write(`[glow-renderer] ${level}: ${text}\n`);
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    emit({ t: 'error', message: 'renderer-gone', detail: JSON.stringify(details) });
  });

  win.loadFile(path.join(__dirname, 'glow.html'));

  win.webContents.once('did-finish-load', () => {
    if (lastGeometry) deliver(lastGeometry);
    /* The page must be *shown* or Chromium reports it as hidden and parks the
       animation loop (observed: fps collapsed to 1 while the frame still
       looked lit). Showing inactive briefly puts the window at the top of the
       Z-order, which is why the host immediately re-stacks it with SetWindowPos
       into the owner's slot — a few milliseconds, before anything is painted. */
    win.showInactive();
  });
  win.on('closed', () => {
    win = null;
  });
  return win;
}

/* ----------------------------------------------------------------- host I/O */

ipcMain.on('glow-ready', (_event, payload) => {
  flush();
  emit({
    t: 'ready',
    pid: process.pid,
    hwnd: hwndOf(win),
    dpr: typeof payload?.dpr === 'number' ? payload.dpr : 1,
    gl: payload?.gl ?? 'unknown',
  });
  if (selfTest) runSelfTest();
});

ipcMain.on('glow-metric', (_event, payload) => {
  if (!payload || typeof payload !== 'object') return;
  emit({
    t: 'metric',
    fps: payload.fps ?? 0,
    alpha: payload.alpha ?? 0,
    energy: payload.energy ?? 0,
    gl: payload.gl ?? '',
    probe: Array.isArray(payload.probe) ? payload.probe : undefined,
    probeTail: Array.isArray(payload.probeTail) ? payload.probeTail : undefined,
    probeTailMid: Array.isArray(payload.probeTailMid) ? payload.probeTailMid : undefined,
    probeTailRight: Array.isArray(payload.probeTailRight) ? payload.probeTailRight : undefined,
  });
});

/* A renderer that loses its GL context is unrecoverable in place: surface it so
   the host can restart the helper instead of leaving an invisible window. */
ipcMain.on('glow-error', (_event, payload) => {
  emit({ t: 'error', message: String(payload?.message || 'renderer error'), detail: payload?.detail || '' });
});

function applyCommand(message) {
  if (!message || typeof message !== 'object') return;
  switch (message.cmd) {
    case 'geometry': {
      lastGeometry = { t: 'geometry', ...message };
      const geometry = { ...message };
      delete geometry.cmd;
      deliver(lifecycle.geometry(geometry));
      break;
    }
    case 'state':
      lifecycle.state(message);
      deliver({ t: 'state', active: message.active === true, energy: Number(message.energy) || 0 });
      break;
    case 'config':
      deliver({ t: 'config', config: message.config });
      break;
    case 'wake':
      /* The host's turn just started: the renderer plays its sweep once. */
      deliver({ t: 'wake' });
      break;
    case 'show':
      /* Same rule as on load: the page must be genuinely shown for Chromium to
         keep animating; the host re-stacks the window into its Z-order slot
         straight after this. */
      if (win && !win.isDestroyed()) win.showInactive();
      deliver({ t: 'pause', paused: false });
      break;
    case 'hide':
      deliver({ t: 'pause', paused: true });
      break;
    case 'pause':
      /* `hideOverlay` sends this before hiding the window: the renderer stops
         its animation loop rather than burning frames on an invisible surface. */
      deliver({ t: 'pause', paused: true });
      break;
    case 'ping':
      emit({ t: 'pong', at: Date.now() });
      break;
    case 'quit':
      app.quit();
      break;
    default:
      break;
  }
}

/* ------------------------------------------------------------------ boot */

const singleInstance = app.requestSingleInstanceLock();
trace(`singleInstanceLock=${singleInstance}`);
/* Temporary forensics: who is ending the process? */
const quitReal = app.quit.bind(app);
app.quit = function tracedQuit(...args) {
  trace(`app.quit() from ${new Error().stack.split('\n').slice(1, 4).join(' | ')}`);
  return quitReal(...args);
};
if (!singleInstance) {
  /* A second helper for the same data directory must never appear. */
  trace('quit: second instance');
  app.quit();
} else {
  app.on('second-instance', () => app.quit());
  app.on('window-all-closed', (event) => event.preventDefault());
  app.on('will-quit', () => trace('will-quit'));
  app.on('before-quit', () => {
    trace('before-quit');
    if (win && !win.isDestroyed()) win.destroy();
  });
  app.whenReady().then(() => {
    trace('whenReady');
    createWindow();
    trace('window created');
    connectChannel();
  });
}

/* ---------------------------------------------------------------- channel */

const ipcName = arg('ipc');
let connectAttempt = 0;

function handleLine(line) {
  const trimmed = line.trim();
  if (trimmed === '') return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch (error) {
    emit({ t: 'error', message: 'bad json', detail: String(error?.message ?? error) });
    return;
  }
  try {
    applyCommand(message);
  } catch (error) {
    emit({ t: 'error', message: 'command failed', detail: String(error?.message ?? error) });
  }
}

/**
 * Attach to the host's named pipe. The host listens first, so a short retry
 * window is all that is needed; a missing channel means nobody to paint for.
 */
function connectChannel() {
  if (ipcName === '') {
    trace('no --ipc: stdout channel only');
    return;
  }
  const attempt = net.connect({ path: ipcName });
  attempt.once('connect', () => {
    trace('channel connected');
    channel = attempt;
    attempt.setEncoding('utf8');
    readline.createInterface({ input: attempt }).on('line', handleLine);
    attempt.on('close', () => {
      trace('channel closed -> quit');
      channel = null;
      app.quit();
    });
    attempt.on('error', (error) => trace(`channel error: ${error?.message ?? error}`));
  });
  attempt.once('error', (error) => {
    /* ENOENT = host pipe not there yet (or already gone). */
    attempt.destroy();
    connectAttempt += 1;
    if (connectAttempt > 40) {
      trace(`channel give up after ${connectAttempt} attempts: ${error?.message ?? error}`);
      app.quit();
      return;
    }
    setTimeout(connectChannel, 120);
  });
}

process.on('uncaughtException', (error) => {
  trace(`uncaught ${error?.stack ?? error}`);
  emit({ t: 'error', message: 'uncaught', detail: String(error?.stack ?? error) });
});
process.on('unhandledRejection', (error) => {
  trace(`unhandled ${error?.stack ?? error}`);
  emit({ t: 'error', message: 'unhandled', detail: String(error?.stack ?? error) });
});

/* -------------------------------------------------------------- geometry */

/**
 * Turn a physical-pixel rect from the host into renderer-space numbers.
 * The BrowserWindow is moved by the host (SetWindowPos), so this side only
 * forwards proportions the shader needs.
 */
const lifecycle = {
  geometry(message) {
    const width = Number(message.width) || 0;
    const height = Number(message.height) || 0;
    return {
      t: 'geometry',
      width,
      height,
      margin: Number(message.margin) || 0,
      radius: Number(message.radius) || 0,
      scale: Number(message.scale) || 1,
      clip: Array.isArray(message.clip) ? message.clip.map((value) => Number(value) || 0) : [0, 0, 0, 0],
      /* Set by the host per frame: 1 only when the window fills its monitor and
         the light has nowhere to go but inward. */
      inner: Number(message.inner) > 0.5 ? 1 : 0,
      active: message.active === true,
    };
  },
  state(message) {
    this.active = message.active === true;
  },
  active: false,
};

/* ------------------------------------------------------------- selftest */

/**
 * `--selftest=x,y,width,height` paints a live glow over a fixed screen rect
 * so the effect can be reviewed without the harness running.
 */
const selfTest = arg('selftest');

function runSelfTest() {
  const parts = selfTest.split(',').map((value) => Number(value));
  const [x, y, width, height] = parts;
  if (![x, y, width, height].every((value) => Number.isFinite(value))) return;
  const scale = 1;
  const margin = Math.round(32 * scale);
  lastGeometry = {
    t: 'geometry',
    width: width + margin * 2,
    height: height + margin * 2,
    margin,
    radius: Math.round(10 * scale),
    scale,
  };
  win.setBounds({
    x: Math.round(x - margin),
    y: Math.round(y - margin),
    width: Math.round(width + margin * 2),
    height: Math.round(height + margin * 2),
  });
  deliver(lifecycle.geometry(lastGeometry));
  deliver({ t: 'state', active: true, energy: 1 });
  win.showInactive();
  emit({ t: 'selftest', x, y, width, height });
}

trace('module end');
