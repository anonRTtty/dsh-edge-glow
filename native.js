/**
 * Win32 access for the edge-glow helper window (ESM).
 *
 * The plugin Host runs as plain Node, so there is no `electron` and no
 * BrowserWindow API there. Everything the glow layer needs from the OS — finding
 * the DSH frame, tracking its bounds, parenting our helper window, painting it
 * non-activating and topmost — goes through koffi, which ships inside the DSH
 * installation (node_modules/koffi). Resolving it from the running installation
 * keeps the plugin zero-install.
 */
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));

/* ------------------------------------------------------------ koffi load */
/**
 * The Host process is started by the Electron shell and inherits almost no
 * DSH_* environment (verified: `DSH_HOME`, `DSH_INSTALL_DIR` and friends are
 * absent inside it), so paths have to be derived from the process itself:
 * `process.execPath` is the DSH executable and `process.argv` holds the packed
 * Host entry, which together locate `resources/app.asar/dsh/node_modules/koffi`.
 */
function installRoots() {
  const roots = [];
  for (const key of ['DSH_INSTALL_DIR', 'DSH_RUNTIME_DIR', 'DSH_APP_DIR', 'DSH_PROFILE_DIR', 'DSH_HOME']) {
    if (process.env[key]) roots.push(process.env[key]);
  }
  if (process.execPath) roots.push(path.dirname(process.execPath));
  for (const arg of process.argv.slice(0, 4)) {
    if (typeof arg !== 'string' || arg.length < 4) continue;
    if (!/[\\/]/.test(arg)) continue;
    roots.push(path.dirname(path.resolve(arg)));
  }
  roots.push(HERE);
  return roots;
}

/** Candidate locations for the koffi addon, most specific first. */
function koffiCandidates() {
  const list = [];
  if (process.env.DSH_EDGE_GLOW_KOFFI) list.push(process.env.DSH_EDGE_GLOW_KOFFI);
  /* Where the packed runtime keeps its `node_modules`, relative to the app root
     (`<app>` is the directory holding the executable). */
  const layouts = [
    ['node_modules', 'koffi'],
    ['resources', 'app.asar', 'node_modules', 'koffi'],
    ['resources', 'app.asar', 'dsh', 'node_modules', 'koffi'],
    ['resources', 'app', 'node_modules', 'koffi'],
    ['dsh', 'node_modules', 'koffi'],
  ];
  for (const root of installRoots()) {
    let dir = path.resolve(root);
    for (let depth = 0; depth < 8; depth += 1) {
      for (const segments of layouts) list.push(path.join(dir, ...segments));
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return [...new Set(list)];
}

let koffi = null;
let loadError = null;

function requireKoffi() {
  if (koffi) return koffi;
  if (loadError) throw loadError;
  const attempts = [];
  for (const candidate of koffiCandidates()) {
    try {
      koffi = require(candidate);
      return koffi;
    } catch (error) {
      attempts.push(`${candidate}: ${error.code || error.message}`);
    }
  }
  loadError = new Error(`edge-glow: koffi unavailable (${attempts.join('; ')})`);
  throw loadError;
}

/* ------------------------------------------------------------- bindings  */
let api = null;
let dpiAware = false;

/* winmm is optional: a missing or oddly-built DLL must cost the fine clock,
   not the whole Win32 layer. */
function timerFunctions(winmm) {
  const out = { TimeBeginPeriod: null, TimeEndPeriod: null };
  for (const [name, signature] of [
    ['TimeBeginPeriod', 'uint timeBeginPeriod(uint period)'],
    ['TimeEndPeriod', 'uint timeEndPeriod(uint period)'],
  ]) {
    try {
      out[name] = winmm.func(signature);
    } catch {
      out[name] = null;
    }
  }
  return out;
}

function bind() {
  if (api) return api;
  const k = requireKoffi();
  const user32 = k.load('user32.dll');
  const dwmapi = k.load('dwmapi.dll');
  /* Timer resolution: Node's setTimeout on Windows is quantised to ~15.6 ms
     until some process asks for a finer clock, which caps how closely the
     overlay can follow a dragged window. winmm raises it for this process. */
  let winmm = null;
  try {
    winmm = k.load('winmm.dll');
  } catch {
    winmm = null;
  }

  /* koffi keeps one process-wide type registry, so a re-import of this module
     (the Host reloads plugins in place) would otherwise throw "Duplicate type
     name". A per-load suffix makes every registration distinct. */
  const callbackType = `EDGE_GLOW_EnumProc_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const EnumProc = k.proto(`bool ${callbackType}(intptr_t hwnd, intptr_t lparam)`);

  /* A missing export must not take the whole plugin down: these four only exist
     on newer Windows, and a throw here used to disable the light entirely. */
  const lazy = (signature) => {
    let fn = null;
    let failed = false;
    return (...args) => {
      if (failed) throw new Error(`export unavailable: ${signature}`);
      if (!fn) {
        try {
          fn = user32.func(signature);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
      return fn(...args);
    };
  };

  api = {
    koffi: k,
    user32,
    dwmapi,
    EnumWindows: user32.func(`bool EnumWindows(${callbackType} *cb, intptr_t lparam)`),
    IsWindow: user32.func('bool IsWindow(intptr_t hwnd)'),
    IsWindowVisible: user32.func('bool IsWindowVisible(intptr_t hwnd)'),
    IsIconic: user32.func('bool IsIconic(intptr_t hwnd)'),
    GetWindowThreadProcessId: user32.func('uint32 GetWindowThreadProcessId(intptr_t hwnd, uint32 *pid)'),
    GetWindow: user32.func('intptr_t GetWindow(intptr_t hwnd, uint32 cmd)'),
    GetWindowLongPtrW: user32.func('intptr_t GetWindowLongPtrW(intptr_t hwnd, int index)'),
    SetWindowLongPtrW: user32.func('intptr_t SetWindowLongPtrW(intptr_t hwnd, int index, intptr_t value)'),
    /* koffi ignores plain-object outputs on this build; raw buffers are the
       reliable convention. */
    GetWindowRect: user32.func('bool GetWindowRect(intptr_t hwnd, void *rect)'),
    SetWindowPos: user32.func(
      'bool SetWindowPos(intptr_t hwnd, intptr_t after, int x, int y, int cx, int cy, uint32 flags)',
    ),
    ShowWindow: user32.func('bool ShowWindow(intptr_t hwnd, int cmd)'),
    GetClassNameW: user32.func('int GetClassNameW(intptr_t hwnd, uint16_t *buf, int count)'),
    GetWindowTextW: user32.func('int GetWindowTextW(intptr_t hwnd, uint16_t *buf, int count)'),
    SetProcessDpiAwarenessContext: lazy('bool SetProcessDpiAwarenessContext(intptr_t ctx)'),
    /* winmm exports these in lower case, unlike most of the Win32 surface. */
    ...(winmm ? timerFunctions(winmm) : {}),
    GetDpiForWindow: lazy('uint32 GetDpiForWindow(intptr_t hwnd)'),
    MonitorFromWindow: lazy('intptr_t MonitorFromWindow(intptr_t hwnd, uint32 flags)'),
    GetMonitorInfoW: lazy('bool GetMonitorInfoW(intptr_t monitor, void *info)'),
    GetSystemMetrics: lazy('int GetSystemMetrics(int index)'),
    DwmGetWindowAttribute: dwmapi.func(
      'long DwmGetWindowAttribute(intptr_t hwnd, uint32 attr, void *out, uint32 size)',
    ),
  };
  return api;
}

/**
 * The Host is a plain Node child of DSH.exe, so it inherits no DPI awareness:
 * every rect it reads or writes would be virtualised on a scaled display and the
 * overlay would land in the wrong place. One call fixes the coordinate space.
 */
function fixDpiAwareness(a) {
  if (dpiAware) return;
  dpiAware = true;
  try {
    a.SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  } catch {
    /* Windows < 10 1703: stay in the current context */
  }
}

function init() {
  const a = bind();
  fixDpiAwareness(a);
  return a;
}

/* ------------------------------------------------------- timer precision */
let preciseDepth = 0;

/**
 * Ask Windows for a 1 ms scheduler tick, while something actually animates.
 *
 * Ref-counted so overlapping callers (start, settings retune, a second helper
 * round) cannot cancel each other, and released again on dispose so an idle
 * DSH does not leave the whole system on a high-resolution clock.
 */
function precisionOn() {
  try {
    const a = bind();
    if (!a.TimeBeginPeriod) return false;
    preciseDepth += 1;
    if (preciseDepth === 1) a.TimeBeginPeriod(1);
    return true;
  } catch {
    return false;
  }
}

function precisionOff() {
  try {
    const a = bind();
    if (!a.TimeEndPeriod || preciseDepth === 0) return false;
    preciseDepth -= 1;
    if (preciseDepth === 0) a.TimeEndPeriod(1);
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------- constants */
const GWL_STYLE = -16;
const GWL_EXSTYLE = -20;
const GWLP_HWNDPARENT = -8;

const WS_EX_TOOLWINDOW = 0x00000080;
const WS_EX_LAYERED = 0x00080000;
const WS_EX_TRANSPARENT = 0x00000020;
const WS_EX_NOACTIVATE = 0x08000000;
const WS_MAXIMIZE = 0x01000000;

const GW_OWNER = 4;
const GW_HWNDPREV = 3;

const SW_SHOWNOACTIVATE = 4;
const SW_HIDE = 0;
const SW_MINIMIZE = 6;
const SW_RESTORE = 9;
const SW_MAXIMIZE = 3;

const SWP_NOSIZE = 0x0001;
const SWP_NOMOVE = 0x0002;
const SWP_NOZORDER = 0x0004;
const SWP_NOACTIVATE = 0x0010;
const SWP_SHOWWINDOW = 0x0040;
const SWP_NOOWNERZORDER = 0x0200;
const SWP_NOSENDCHANGING = 0x0400;
/* Cross-process SetWindowPos blocks until the target *thread* handles it; with
   this flag it is posted instead. Without it every geometry tick paid a full
   round trip to the helper's UI thread, which showed up as the rim lagging
   behind a fast window drag. */
const SWP_ASYNCWINDOWPOS = 0x4000;

/* Insertion points for SetWindowPos. HWND_TOPMOST deliberately unused: a
   topmost overlay belongs to the desktop, not to the window it decorates. */
const HWND_TOP = 0;
const HWND_NOTOPMOST = -2;

const DWMWA_EXTENDED_FRAME_BOUNDS = 9;
const DWMWA_WINDOW_CORNER_PREFERENCE = 33;
const DWMWA_CLOAKED = 14;

const DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4;

/* --------------------------------------------------------------- helpers  */
/* --------------------------------------------------------- window events */

const EVENT_SYSTEM_MINIMIZESTART = 0x0016;
const EVENT_SYSTEM_MINIMIZEEND = 0x0017;
const EVENT_OBJECT_LOCATIONCHANGE = 0x800b;
const WINEVENT_OUTOFCONTEXT = 0x0000;
const WINEVENT_SKIPOWNPROCESS = 0x0002;

let hookSink = null;
let hookCallback = null;
let hookSet = null;

/**
 * Wake the layer the moment the frame moves or is minimised.
 *
 * Polling alone has to guess: too slow and the rim lags behind a drag, fast
 * enough and an idle app burns a scheduler slot 25 times a second. This is the
 * push side — the poll stays as the safety net for anything the hook misses
 * (a hook that silently dies leaves the light frozen otherwise).
 */
function hookWindowEvents(sink) {
  const a = bind();
  hookSink = sink;
  if (!hookCallback) {
    /* Same per-load suffix trick as the enum callback: koffi keeps one
       process-wide type table, and the Host reloads plugins in place. */
    const name = `EDGE_GLOW_WinEvent_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
    a.koffi.proto(
      `void ${name}(intptr_t hook, uint32 event, intptr_t hwnd, int32 object, int32 child, uint32 thread, uint32 time)`,
    );
    hookCallback = (hook, event, hwnd, object) => {
      /* Called on a system thread: keep it trivial and never let it throw. */
      try {
        if (object !== 0) return;
        if (hookSink) hookSink(Number(event), Number(hwnd));
      } catch {
        /* a failing hook must not take the process down */
      }
    };
    hookSet = a.user32.func(
      `intptr_t SetWinEventHook(uint32 min, uint32 max, intptr_t mod, ${name} *cb, uint32 pid, uint32 tid, uint32 flags)`,
    );
  }
  const flags = WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS;
  const handles = [];
  const move = hookSet(EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_LOCATIONCHANGE, 0, hookCallback, 0, 0, flags);
  if (Number(move)) handles.push(Number(move));
  const min = hookSet(EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND, 0, hookCallback, 0, 0, flags);
  if (Number(min)) handles.push(Number(min));
  return handles;
}

function unhookWindowEvents(handles) {
  if (!handles || !handles.length) return;
  try {
    const a = bind();
    const off = a.user32.func('bool UnhookWinEvent(intptr_t hook)');
    for (const handle of handles) {
      try {
        off(handle);
      } catch {
        /* already gone */
      }
    }
  } catch {
    /* process is going away anyway */
  }
}

function title(hwnd) {
  const { GetWindowTextW } = bind();
  const buf = Buffer.alloc(512 * 2);
  const n = GetWindowTextW(hwnd, buf, 512);
  return n > 0 ? buf.toString('utf16le', 0, n * 2) : '';
}

function klass(hwnd) {
  const { GetClassNameW } = bind();
  const buf = Buffer.alloc(256 * 2);
  const n = GetClassNameW(hwnd, buf, 256);
  return n > 0 ? buf.toString('utf16le', 0, n * 2) : '';
}

function pidOf(hwnd) {
  const { GetWindowThreadProcessId } = bind();
  const out = Buffer.alloc(4);
  GetWindowThreadProcessId(hwnd, out);
  return out.readUInt32LE(0);
}

function exStyle(hwnd) {
  return Number(bind().GetWindowLongPtrW(hwnd, GWL_EXSTYLE)) >>> 0;
}

function style(hwnd) {
  return Number(bind().GetWindowLongPtrW(hwnd, GWL_STYLE)) >>> 0;
}

function ownerOf(hwnd) {
  return Number(bind().GetWindow(hwnd, GW_OWNER)) || 0;
}

/** Monitor scale factor for the window's display (1.0 at 96 DPI). */
function scaleOf(hwnd) {
  if (!hwnd) return 1;
  try {
    const dpi = bind().GetDpiForWindow(hwnd);
    if (dpi > 48) return dpi / 96;
  } catch {
    /* pre-1607 */
  }
  return 1;
}

/** DWM extended frame bounds: the visual frame, shadow excluded. */
function frame(hwnd) {
  const a = bind();
  const buf = Buffer.alloc(16);
  if (a.DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, buf, 16) === 0) {
    const left = buf.readInt32LE(0);
    const top = buf.readInt32LE(4);
    const w = buf.readInt32LE(8) - left;
    const h = buf.readInt32LE(12) - top;
    if (w > 0 && h > 0) return { x: left, y: top, width: w, height: h, dwm: true };
  }
  const plain = Buffer.alloc(16);
  if (!a.GetWindowRect(hwnd, plain)) return null;
  return {
    x: plain.readInt32LE(0),
    y: plain.readInt32LE(4),
    width: plain.readInt32LE(8) - plain.readInt32LE(0),
    height: plain.readInt32LE(12) - plain.readInt32LE(4),
    dwm: false,
  };
}

/**
 * The raw `GetWindowRect` box.
 *
 * `frame()` reports the *visible* (DWM) outline, which is inset by the
 * invisible resize border; `SetWindowPos` works on this box instead. Tools
 * that want to place a window by its visible outline need the difference
 * between the two, otherwise every move silently shaves a few px off the
 * window.
 */
function windowRect(hwnd) {
  const buf = Buffer.alloc(16);
  if (!bind().GetWindowRect(hwnd, buf)) return null;
  return {
    x: buf.readInt32LE(0),
    y: buf.readInt32LE(4),
    width: buf.readInt32LE(8) - buf.readInt32LE(0),
    height: buf.readInt32LE(12) - buf.readInt32LE(4),
  };
}

function isCloaked(hwnd) {
  const a = bind();
  const out = Buffer.alloc(4);
  try {
    if (a.DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, out, 4) === 0) return out.readInt32LE(0) !== 0;
  } catch {
    /* older builds */
  }
  return false;
}

/**
 * Work area of the monitor the window is on, in physical pixels.
 *
 * A maximised frame is 8 DIP larger than the screen on every side (DWM keeps
 * that invisible border for the resize grip), so a rim drawn on the frame
 * line sits almost entirely off-screen and only its faint inward tail shows.
 * The layer clips the rim to this rect so the light runs along the part of
 * the window that is actually on a display.
 */
function monitorWork(hwnd) {
  const a = bind();
  const info = Buffer.alloc(40);
  info.writeInt32LE(40, 0); // cbSize = sizeof(MONITORINFO)
  const monitor = a.MonitorFromWindow(hwnd, 2 /* MONITOR_DEFAULTTONEAREST */);
  if (!monitor || !a.GetMonitorInfoW(monitor, info)) return null;
  const left = info.readInt32LE(20);   // rcWork follows rcMonitor (4 + 16)
  const top = info.readInt32LE(24);
  const right = info.readInt32LE(28);
  const bottom = info.readInt32LE(32);
  if (right - left < 32 || bottom - top < 32) return null;
  return { x: left, y: top, width: right - left, height: bottom - top, right, bottom };
}

/**
 * Full monitor rect, taskbar included.
 *
 * `fillsMonitor` needs this one: a borderless window that covers the taskbar is
 * flush with `rcMonitor`, and against the *work* area it always looks 48 px too
 * tall — which is exactly the true-fullscreen case that used to fall through to
 * the "ordinary window" branch (no clipping, no inward light).
 */
function monitorRect(hwnd) {
  const a = bind();
  const info = Buffer.alloc(40);
  info.writeInt32LE(40, 0); // cbSize = sizeof(MONITORINFO)
  const monitor = a.MonitorFromWindow(hwnd, 2 /* MONITOR_DEFAULTTONEAREST */);
  if (!monitor || !a.GetMonitorInfoW(monitor, info)) return null;
  const left = info.readInt32LE(4);    // rcMonitor starts right after cbSize
  const top = info.readInt32LE(8);
  const right = info.readInt32LE(12);
  const bottom = info.readInt32LE(16);
  if (right - left < 32 || bottom - top < 32) return null;
  return { x: left, y: top, width: right - left, height: bottom - top, right, bottom };
}

/**
 * Bounding box of every display, in physical pixels.
 *
 * Used for windows that are not maximised: they may hang off one monitor and
 * still be perfectly visible on the next one, so only the desktop edge is a
 * real cut-off. Maximised windows are clipped by Windows itself to their own
 * monitor, which is what monitorWork handles.
 */
function virtualScreen() {
  const a = bind();
  const x = a.GetSystemMetrics(76);  // SM_XVIRTUALSCREEN
  const y = a.GetSystemMetrics(77);  // SM_YVIRTUALSCREEN
  const width = a.GetSystemMetrics(78);  // SM_CXVIRTUALSCREEN
  const height = a.GetSystemMetrics(79); // SM_CYVIRTUALSCREEN
  if (width < 32 || height < 32) return null;
  return { x, y, width, height, right: x + width, bottom: y + height };
}

/** Corner radius in DIP (8 = Windows 11 default, 4 = small, 0 = square). */
function cornerRadius(hwnd) {
  const a = bind();
  const out = Buffer.alloc(4);
  out.writeInt32LE(-1, 0);
  let preference = -1;
  try {
    if (a.DwmGetWindowAttribute(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, out, 4) === 0) {
      preference = out.readInt32LE(0);
    }
  } catch {
    return 0;
  }
  switch (preference) {
    case 2: return 8;   // DWMWCP_ROUND
    case 3: return 4;   // DWMWCP_ROUNDSMALL
    case 1: return 0;   // DWMWCP_DONOTROUND
    default: return 8;  // DWMWCP_DEFAULT follows the system radius
  }
}

function isMaximized(hwnd) {
  return (style(hwnd) & WS_MAXIMIZE) !== 0;
}

/**
 * Does the window fill its monitor (within the invisible DWM border)?
 *
 * `isMaximized` reads WS_MAXIMIZE, which some shells never set when a window
 * is placed at the work area directly. The frame geometry always tells the
 * truth, and this is the case that matters for clipping: a frame that covers
 * its whole monitor is cut off by Windows at the monitor edge.
 */
function fillsMonitor(hwnd) {
  const f = frame(hwnd);
  const w = monitorRect(hwnd);
  if (!f || !w) return false;
  const tol = 20; // the 8 DIP border plus a little slack
  return (
    Math.abs(f.x - w.x) <= tol &&
    Math.abs(f.y - w.y) <= tol &&
    Math.abs(f.x + f.width - w.right) <= tol &&
    Math.abs(f.y + f.height - w.bottom) <= tol
  );
}

function isMinimized(hwnd) {
  return !!bind().IsIconic(hwnd);
}

/** Minimise / restore the frame (used by the regression test). */
function minimize(hwnd) {
  return !!bind().ShowWindow(hwnd, SW_MINIMIZE);
}

function restore(hwnd) {
  return !!bind().ShowWindow(hwnd, SW_RESTORE);
}

/** Maximise (used by the test tools; the layer itself never moves DSH). */
function maximize(hwnd) {
  return !!bind().ShowWindow(hwnd, SW_MAXIMIZE);
}

/**
 * One EnumWindows callback for the whole process.
 *
 * koffi turns a JS function into a native callback the first time it sees it;
 * passing a fresh arrow every call (as this used to) registers a new one each
 * time, and those are only freed with the module.
 */
let enumSink = null;
let enumCallback = null;

function enumWindows(sink) {
  const a = bind();
  if (!enumCallback) {
    enumCallback = (hwnd) => {
      try {
        return enumSink ? enumSink(hwnd) : true;
      } catch {
        return false;
      }
    };
  }
  enumSink = sink;
  try {
    a.EnumWindows(enumCallback, 0);
  } finally {
    enumSink = null;
  }
}

function listWindows() {
  const a = bind();
  const out = [];
  enumWindows((hwnd) => {
    const h = Number(hwnd);
    if (!h) return true;
    const iconic = !!a.IsIconic(h);
    if (!a.IsWindowVisible(h) && !iconic) return true;
    if (isCloaked(h)) return true;
    const f = frame(h);
    if (!f) return true;
    /* An iconified window reports its -32000 rect, so size proves nothing
       there; it still has to be visible to the layer as "hidden". */
    if (!iconic && (f.width < 40 || f.height < 40)) return true;
    out.push({
      hwnd: h,
      pid: pidOf(h),
      klass: klass(h),
      title: title(h),
      frame: f,
      ex: exStyle(h),
      owner: ownerOf(h),
      iconic,
    });
    return true;
  });
  return out;
}

/** Pick the largest visible, unowned, non-tool top-level frame among `pids`. */
function findDshWindow(pids) {
  const wanted = new Set((pids || []).filter((p) => p > 0));
  if (!wanted.size) return null;
  const a = bind();
  const candidates = [];
  enumWindows((hwnd) => {
    const h = Number(hwnd);
    if (!h) return true;
    if (!wanted.has(pidOf(h))) return true;
    if (!a.IsWindowVisible(h)) return true;
    if (ownerOf(h) !== 0) return true;
    if (isCloaked(h)) return true;
    if (exStyle(h) & WS_EX_TOOLWINDOW) return true;
    const f = frame(h);
    if (!f || f.width < 320 || f.height < 240) return true;
    candidates.push({ hwnd: h, pid: pidOf(h), klass: klass(h), title: title(h), frame: f });
    return true;
  });
  if (!candidates.length) return null;
  candidates.sort((x, y) => y.frame.width * y.frame.height - x.frame.width * x.frame.height);
  return candidates[0];
}

/**
 * The window that currently sits directly above `owner` in the global Z-order.
 *
 * Z-order is a single desktop-wide list, and `hWndInsertAfter` places a window
 * *directly below* the window it names. So inserting the overlay after this
 * handle parks it immediately above DSH and below everything that already
 * covers DSH — which is the whole point: the glow must be covered by Chrome
 * whenever Chrome covers DSH.
 *
 * `0` means the owner is the frontmost normal window; HWND_TOP is then the
 * right insertion point anyway.
 */
function slotAbove(owner) {
  if (!owner) return HWND_TOP;
  const prev = Number(bind().GetWindow(owner, GW_HWNDPREV)) || 0;
  return prev;
}

/** Make the helper window a non-activating owned popup of `owner`. */
function adopt(hwnd, owner) {
  const a = bind();
  a.SetWindowLongPtrW(hwnd, GWLP_HWNDPARENT, owner);
  /* An earlier build left WS_EX_TOPMOST on this window; strip it before
     claiming the owned slot, otherwise the ownership is cosmetic. */
  a.SetWindowPos(
    hwnd,
    HWND_NOTOPMOST,
    0, 0, 0, 0,
    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOSENDCHANGING,
  );
  stackAbove(hwnd, owner);
  return true;
}

/**
 * Position the overlay *inside the owner's Z-order slot*.
 *
 * This used to pass HWND_TOPMOST, which promoted the glow to a desktop-wide
 * topmost window: it then floated over Chrome and every other application.
 */
function place(hwnd, owner, x, y, cx, cy) {
  const a = bind();
  const after = slotAbove(owner);
  /* No SWP_SHOWWINDOW: moving a hidden overlay must not bring it back. When
     DSH is minimised the window is hidden on purpose, and a geometry tick used
     to re-show it at its last (full-screen) position, which looked exactly
     like the glow changing owner to whatever was behind it. */
  let flags = SWP_NOACTIVATE | SWP_NOSENDCHANGING | SWP_ASYNCWINDOWPOS;
  let target = after;
  /* Already hovering right above the owner: keep the Z-order untouched. */
  if (after === hwnd) {
    target = HWND_TOP;
    flags |= SWP_NOZORDER;
  }
  return a.SetWindowPos(
    hwnd,
    target,
    Math.round(x),
    Math.round(y),
    Math.max(1, Math.round(cx)),
    Math.max(1, Math.round(cy)),
    flags,
  );
}

function moveResize(hwnd, x, y, cx, cy) {
  return bind().SetWindowPos(
    hwnd,
    0,
    Math.round(x),
    Math.round(y),
    Math.max(1, Math.round(cx)),
    Math.max(1, Math.round(cy)),
    SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOSENDCHANGING,
  );
}

/**
 * Cheap self-heal: if the overlay has drifted out of its slot, put it back.
 * A no-op while it is already directly above the owner, so this can run on
 * every poll without generating Z-order churn.
 */
function stackAbove(hwnd, owner) {
  if (!hwnd || !owner) return true;
  const a = bind();
  const prev = Number(a.GetWindow(owner, GW_HWNDPREV)) || 0;
  if (prev === hwnd) return true;
  return a.SetWindowPos(
    hwnd,
    prev,
    0, 0, 0, 0,
    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOSENDCHANGING | SWP_ASYNCWINDOWPOS,
  );
}

/** Backwards-compatible name for `stackAbove` (older call sites). */
function raise(hwnd, owner) {
  return stackAbove(hwnd, owner);
}

function show(hwnd, owner) {
  const a = bind();
  const after = slotAbove(owner);
  if (after === hwnd) return a.ShowWindow(hwnd, SW_SHOWNOACTIVATE);
  return a.SetWindowPos(
    hwnd,
    after,
    0, 0, 0, 0,
    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_NOSENDCHANGING,
  );
}

function hide(hwnd) {
  return bind().ShowWindow(hwnd, SW_HIDE);
}

function isValid(hwnd) {
  return !!bind().IsWindow(hwnd);
}

function isVisible(hwnd) {
  return !!bind().IsWindowVisible(hwnd);
}

/**
 * Every top-level window in Z-order, front-most first. Only used by the
 * verification scripts, which assert the overlay sits directly above DSH and
 * below whatever covers DSH.
 */
function zOrder() {
  const a = bind();
  const out = [];
  enumWindows((hwnd) => {
    const h = Number(hwnd);
    if (h) out.push(h);
    return true;
  });
  return out;
}

/** Is the process behind a tracked frame still around? */
function pidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    /* EPERM means "exists but not ours", which is still alive. */
    return error && error.code === 'EPERM';
  }
}

export {
  init,
  listWindows,
  zOrder,
  hookWindowEvents,
  unhookWindowEvents,
  findDshWindow,
  frame,
  windowRect,
  precisionOn,
  precisionOff,
  title,
  klass,
  pidOf,
  exStyle,
  ownerOf,
  scaleOf,
  monitorWork,
  monitorRect,
  virtualScreen,
  cornerRadius,
  isCloaked,
  isMaximized,
  fillsMonitor,
  isMinimized,
  minimize,
  restore,
  maximize,
  adopt,
  place,
  moveResize,
  stackAbove,
  raise,
  show,
  hide,
  isValid,
  isVisible,
  pidAlive,
  WS_EX_TOOLWINDOW,
  WS_EX_LAYERED,
  WS_EX_TRANSPARENT,
  WS_EX_NOACTIVATE,
};

export default {
  init,
  precisionOn,
  precisionOff,
  listWindows,
  zOrder,
  hookWindowEvents,
  unhookWindowEvents,
  findDshWindow,
  frame,
  title,
  klass,
  pidOf,
  exStyle,
  ownerOf,
  scaleOf,
  monitorWork,
  monitorRect,
  virtualScreen,
  cornerRadius,
  isCloaked,
  isMaximized,
  fillsMonitor,
  isMinimized,
  minimize,
  restore,
  adopt,
  place,
  moveResize,
  stackAbove,
  raise,
  show,
  hide,
  isValid,
  isVisible,
  pidAlive,
};
