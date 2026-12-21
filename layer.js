/**
 * The layer: decides *when* the glow is on, *where* the native overlay window
 * sits, and keeps the two in sync.
 *
 * Division of labour
 *   Host (this file)      agent lifecycle → on/off; window tracking → SetWindowPos;
 *                         process supervision.
 *   Helper (helper/)      an Electron window that paints the light.
 *
 * Nothing here touches the DSH window itself: the overlay is a separate owned,
 * non-activating, click-through popup sized to the frame plus a margin, so the
 * light can bleed outward like a real rim light. It is never topmost — it
 * occupies the Z-order slot directly above the DSH frame, so every window that
 * covers DSH covers the glow too.
 */
import * as native from './native.js';
import { HelperProcess, sweepProfiles } from './helper-process.js';
import { rendererConfig } from './config.js';

/* How often the overlay's Z-order slot is re-checked. `stackAbove` is a no-op
   unless the slot actually drifted, so this is a cheap guard against another
   component touching the window, not a periodic raise. */
const STACK_INTERVAL_MS = 500;
const SPAWN_COOLDOWN_MS = 1500;
const SPAWN_FAILURE_BACKOFF_MS = 30000;
/** Waiting this long for the first `ready` means the helper will not deliver. */
const HELPER_READY_MS = 3000;
const FAST_TRACK_MS = 640;
/* The renderer reports every 2s while it paints. Silence means it stopped: it
   gets one nudge, then the helper is replaced. This is the safety net that
   keeps a stopped compositor from leaving the light off for the rest of a turn. */
const LIVE_GRACE_MS = 4000;
const LIVE_RESTART_MS = 10000;
/* Re-assert the overlay's visibility this often while it should be lit. Windows
   can hide an owned window on its own; a re-show is idempotent. */
const RESHOW_INTERVAL_MS = 2000;
/* Poll cadence while the frame is minimised / cloaked: fast enough that a
   restore re-lights the rim almost immediately, cheap enough to run forever. */
const HIDDEN_POLL_MS = 60;

export class EdgeGlowLayer {
  constructor(config, log) {
    this.config = config;
    this.log = log;

    this.stopped = true;
    this.timer = null;
    this.nextAt = 0;

    /** How many agents are running right now. */
    this.demand = 0;
    /** Requests actually turning the light on (after debounce). */
    this.wanted = false;
    this.offTimer = null;

    this.helper = null;
    this.overlay = 0;
    this.overlayReady = false;
    this.overlayDpr = 1;

    this.hwnd = 0;
    this.targetPid = 0;
    this.lastGeometry = null;
    this.lastSent = '';
    this.radius = 8;

    this.active = false;
    this.precise = false;
    this.ticks = 0;
    this.fadeOutAt = 0;
    this.visible = false;
    this.lastShowAt = 0;
    this.paused = false;

    this.movingUntil = 0;
    this.lastStackAt = 0;
    this.lastSpawnAt = 0;
    this.lastMetricAt = 0;
    this.lastPokeAt = 0;
    this.spawnFailures = 0;
    this.retryAfter = 0;
    this.spawnedAt = 0;
    this.lastWarn = new Map();

    /* Push channel from Windows: the poll keeps working if this is empty. */
    this.hookHandles = [];
    this.lastEventAt = 0;
  }

  /* ------------------------------------------------------------- lifetime */

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    try {
      native.init();
    } catch (error) {
      this.warn('native', `edge-glow: Win32 layer unavailable (${error.message || error}); glow disabled`);
      this.stopped = true;
      return;
    }
    this.log.info('edge-glow: layer armed');
    sweepProfiles(this.log);
    if (this.config.helperLazy === false) {
      /* Opt-in: pay the Electron start-up at plugin load instead of on the
         first message, so the very first turn is already warm. */
      this.ensureHelper();
    }
    /* No SetWinEventHook here on purpose. Out-of-context hooks are delivered
       through the installing thread's Win32 message queue, and the Host is a
       plain Node process with no message pump — a probe with the frame being
       moved under it produced zero callbacks. Installing them would only leak
       two hooks per load, so the poll (with the fast chase while moving) stays
       the one tracking path. `native.hookWindowEvents` is kept for a future
       build that pumps messages. */
    this.arm(this.config.idlePollMs);
  }

  dispose() {
    this.stopped = true;
    if (this.precise) {
      this.precise = false;
      native.precisionOff();
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.offTimer) {
      clearTimeout(this.offTimer);
      this.offTimer = null;
    }
    if (this.hookHandles.length) {
      try {
        native.unhookWindowEvents(this.hookHandles);
      } catch {
        /* leaving the process anyway */
      }
      this.hookHandles = [];
    }
    this.killHelper();
    this.overlay = 0;
    this.overlayReady = false;
    this.log.info('edge-glow: layer disposed');
  }

  /* ------------------------------------------------------------ lifecycle */

  /** Called by the plugin with the aggregated agent state. */
  setBusy(busy) {
    /* A disabled plugin must stay disabled: the lifecycle events keep arriving
       after the settings page switched it off, and they used to bring the
       whole helper back up on the next turn. */
    if (this.stopped || this.config.enabled === false) return;
    this.demand = busy ? 1 : 0;
    if (busy) {
      if (this.offTimer) {
        clearTimeout(this.offTimer);
        this.offTimer = null;
      }
      this.wanted = true;
      this.arm(0);
      return;
    }
    /* Turn the light off only after a short gap: a turn boundary settled within
       a few hundred milliseconds is still the same task, and re-triggering the
       fade there would flicker. */
    if (this.offTimer) clearTimeout(this.offTimer);
    this.offTimer = setTimeout(() => {
      this.offTimer = null;
      this.wanted = false;
      this.arm(0);
    }, 240);
  }

  /** Force the light off (plugin disable / agent disposed). */
  clear() {
    this.demand = 0;
    this.wanted = false;
    this.arm(0);
  }

  /**
   * Apply a new configuration while the plugin is running.
   *
   * The object is mutated in place on purpose: `index.js`, the logger and the
   * helper all hold this same reference, so a single merge updates every reader
   * (a replaced object would leave the logger stuck on the old `log`/`verbose`).
   *
   * Renderer-only knobs go over the pipe; anything that changes the overlay's
   * box (margin, radius, inward band) also drops the geometry cache so the next
   * tick re-sends it — that is what makes those settings feel instant.
   */
  setTuning(next) {
    if (!next || typeof next !== 'object') return;
    Object.assign(this.config, next);
    this.lastSent = '';
    this.lastGeometry = null;

    if (next.enabled === false) {
      /* Drop the pending "busy" demand too, otherwise pumpActive() would light
         the window back up on the very next tick. */
      this.demand = 0;
      this.wanted = false;
      if (this.offTimer) {
        clearTimeout(this.offTimer);
        this.offTimer = null;
      }
      this.clear();
      this.killHelper();
      this.hideOverlay();
      return;
    }
    if (this.stopped) {
      if (this.config.enabled !== false) this.start();
      return;
    }
    this.send({ cmd: 'config', config: rendererConfig(this.config) });
    this.arm(0);
  }

  /* ---------------------------------------------------------------- timer */

  arm(delay) {
    if (this.stopped) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const wait = Math.max(0, Math.round(delay));
    this.timer = setTimeout(() => this.tick(), wait);
    if (typeof this.timer.unref === 'function') this.timer.unref();
    this.nextAt = Date.now() + wait;
  }

  tick() {
    this.timer = null;
    if (this.stopped) return;
    let delay;
    try {
      delay = this.wanted || this.helperAlive ? this.pump() : this.idleDelay();
    } catch (error) {
      this.log.error(error);
      delay = this.config.idlePollMs;
    }
    if (typeof delay === 'number' && delay < 0) return; // parked
    if (!this.stopped) this.arm(typeof delay === 'number' ? delay : this.config.idlePollMs);
  }

  /** Parked: nothing is on and no helper is running, so there is no work. */
  idleDelay() {
    return this.wanted ? 0 : -1;
  }

  get helperAlive() {
    return !!this.helper && this.helper.alive;
  }

  pump() {
    if (this.wanted) return this.pumpActive();
    return this.pumpIdle();
  }

  /* ----------------------------------------------------------- active path */

  pumpActive() {
    const win = this.locate();
    if (!win) {
      /* The frame is gone (app closing / restarting): nothing may stay lit. */
      this.hideOverlay();
      this.warn('window', 'edge-glow: DSH window not found yet; waiting');
      return this.config.idlePollMs;
    }
    if (!this.ensureHelper()) return this.config.idlePollMs;

    if (!this.overlayReady) {
      /* A helper that runs but never reports `ready` (no channel, GPU init
         failure, a process that dies without an `exit` event) used to poll at
         25 Hz for the whole task with nothing in the log. */
      if (this.spawnedAt && Date.now() - this.spawnedAt > HELPER_READY_MS) {
        this.warn('helper', `edge-glow: helper produced no overlay within ${HELPER_READY_MS}ms; restarting it`);
        this.noteSpawnFailure();
        this.killHelper();
        return this.config.idlePollMs;
      }
      return 40;
    }
    /* The overlay is an owned window: if Windows destroyed it with its owner,
       the renderer would keep painting into nothing. Start over instead. */
    if (this.overlay && !native.isValid(this.overlay)) {
      this.warn('overlay', 'edge-glow: overlay window disappeared; restarting helper');
      this.killHelper();
      return 40;
    }

    const geometry = this.syncGeometry(win);
    if (!geometry) {
      this.hideOverlay();
      return this.config.idlePollMs;
    }

    if (geometry.hidden) {
      this.hideOverlay('frame minimised / not visible');
      /* Shorter than the idle cadence: a minimise is usually followed by a
         restore a moment later, and at 260 ms the rim came back visibly late.
         This only costs a rect read while the window is hidden. */
      return Math.min(this.config.idlePollMs, HIDDEN_POLL_MS);
    }
    this.showOverlay(win.hwnd);
    this.setActive(true);
    /* While the frame is moving the whole tick budget goes to following it:
       the Z-order self-heal and the liveness probe are cheap but not free, and
       both are pointless 10 times per frame. */
    this.ticks += 1;
    const chasing = Date.now() < this.movingUntil;
    if (!chasing || this.ticks % 12 === 0) this.keepStacked(win.hwnd);
    if (!chasing || this.ticks % 24 === 0) this.checkLive();
    return this.pollDelay(geometry);
  }

  /** Nudge, then replace, a renderer that went quiet while it should be lit. */
  checkLive() {
    const now = Date.now();
    if (!this.lastMetricAt) {
      this.lastMetricAt = now;
      return;
    }
    const quiet = now - this.lastMetricAt;
    if (quiet < LIVE_GRACE_MS) return;
    if (quiet >= LIVE_RESTART_MS) {
      this.warn('live', `edge-glow: renderer silent for ${Math.round(quiet / 1000)}s; restarting helper`);
      this.killHelper();
      return;
    }
    if (now - this.lastPokeAt < LIVE_GRACE_MS) return;
    this.lastPokeAt = now;
    this.warn('live', `edge-glow: renderer quiet for ${Math.round(quiet / 1000)}s; re-kicking`);
    this.send({ cmd: 'state', active: true, energy: this.config.energy });
  }

  pumpIdle() {
    if (!this.helperAlive) return -1;
    const now = Date.now();
    if (this.active) {
      this.send({ cmd: 'state', active: false, energy: 0 });
      this.active = false;
      this.fadeOutAt = now;
    }
    /* The fade-out takes several hundred ms, and the overlay is still on
       screen for it: keep it in the owner's slot until it is hidden. */
    if (this.visible && this.hwnd && native.isValid(this.hwnd)) {
      if (
        !native.isVisible(this.hwnd) ||
        native.isMinimized(this.hwnd) ||
        native.isCloaked(this.hwnd)
      ) {
        this.hideOverlay('frame minimised / not visible');
      } else {
        this.keepStacked(this.hwnd);
      }
    }
    if (this.visible && now - this.fadeOutAt > this.config.fadeOutMs + 220) {
      this.hideOverlay();
    }
    /* `helperLazy: false` asks for a resident helper: never tear it down, so the
       next turn starts without an Electron cold start. */
    if (this.config.helperLazy === false) return this.config.idlePollMs;
    if (!this.config.keepAliveMs || now - this.fadeOutAt > this.config.keepAliveMs) {
      this.killHelper();
      return -1;
    }
    return this.config.idlePollMs;
  }

  pollDelay(geometry) {
    const now = Date.now();
    if (geometry.changed) this.movingUntil = now + FAST_TRACK_MS;
    /* ~9 ms while moving (the 1 ms clock makes that reachable): a 60 Hz drag
       moves the frame every 16 ms, so anything slower reads as lag. */
    if (now < this.movingUntil) return Math.max(8, Math.round(this.config.busyPollMs / 6));
    return this.config.busyPollMs;
  }

  /* --------------------------------------------------------- window events */

  /** Subscribe to move / minimise events; silent no-op when the OS refuses. */
  hookEvents() {
    if (this.hookHandles.length) return;
    try {
      const handles = native.hookWindowEvents((event, hwnd) => this.onWinEvent(event, hwnd));
      this.hookHandles = Array.isArray(handles) ? handles : [];
      if (this.hookHandles.length) {
        this.log.info(`edge-glow: win-event hooks installed (${this.hookHandles.length}); following the frame on events`);
      } else {
        this.warn('hook', 'edge-glow: win-event hooks refused; falling back to polling');
      }
    } catch (error) {
      this.hookHandles = [];
      this.warn('hook', `edge-glow: win-event hook unavailable (${error.message || error}); polling only`);
    }
  }

  onWinEvent(event, hwnd) {
    /* Only the pinned frame, and only while the rim is actually drawn. */
    if (!this.wanted || this.stopped) return;
    if (hwnd && this.hwnd && hwnd !== this.hwnd) return;
    if (this.config.verbose) this.log.debug(`win-event 0x${event.toString(16)} -> arm`);
    this.armNow(4);
  }

  /** Bring the next poll forward, but not more than once per few milliseconds. */
  armNow(gapMs) {
    if (this.stopped) return;
    const now = Date.now();
    if (this.nextAt && this.nextAt - now <= gapMs) return;
    this.arm(gapMs);
  }

  /* --------------------------------------------------------------- window */

  /**
   * Find (and remember) the DSH application frame.
   *
   * The Host is a Node child process, so its pid/parent pid are not the frame's
   * pid. Matching on what the frame *is* is both simpler and more robust: the
   * desktop shell is a top-level Chrome widget titled after DeepSeek Harness.
   * The largest such window is the app frame.
   */
  locate() {
    /* Identity is pinned to one process once it is known. The old fallback was
       "the biggest Chromium-style window", which is Chrome itself: minimising
       DSH shrinks its frame to the iconified rect, the layer used to drop the
       handle, and the glow then re-attached to the fullscreen browser
       underneath. Never adopt a window from another process than the pinned
       one, and never without a DSH title. */
    if (this.hwnd && native.isValid(this.hwnd)) {
      const pid = native.pidOf(this.hwnd);
      if (pid && pid !== process.pid && this.hwnd !== this.overlay) {
        this.targetPid = pid;
        return { hwnd: this.hwnd, pid };
      }
      this.hwnd = 0;
    }
    let windows;
    try {
      windows = native.listWindows();
    } catch (error) {
      this.warn('enumerate', `edge-glow: window enumeration failed (${error.message || error})`);
      return null;
    }
    const ours = this.overlay;
    /* The pinned process is gone (DSH restarted): release the pin so a new
       frame can be adopted. */
    if (this.targetPid && !windows.some((w) => w && w.pid === this.targetPid)) {
      this.targetPid = 0;
    }
    const candidates = windows.filter((w) => {
      if (!w || w.hwnd === ours) return false;
      if (!/Chrome_WidgetWin/i.test(w.klass)) return false;
      if (w.owner) return false;
      if (w.ex & native.WS_EX_TOOLWINDOW) return false;
      if (w.pid === process.pid) return false;
      if (this.targetPid && w.pid !== this.targetPid) return false;
      /* Electron uses one window class for every Chromium app, so the title is
         the only thing that tells DSH apart from Chrome. */
      if (!/deepseek|harness/i.test(w.title || '')) return false;
      /* A minimised frame reports its iconified rect; size means nothing then. */
      if (!w.iconic && (w.frame.width < 420 || w.frame.height < 320)) return false;
      return true;
    });
    if (!candidates.length) return null;
    candidates.sort((a, b) => b.frame.width * b.frame.height - a.frame.width * a.frame.height);
    const hit = candidates[0];
    this.hwnd = hit.hwnd;
    if (hit.pid) this.targetPid = hit.pid;
    this.log.info(`edge-glow: attached to frame hwnd=${hit.hwnd} pid=${hit.pid} (owned, not topmost) "${hit.title}"`);
    return { hwnd: hit.hwnd, pid: hit.pid };
  }

  syncGeometry(win) {
    /* Hidden state comes first: an iconified frame reports the -32000 rect,
       which used to clear `this.hwnd` and hand the glow to another window. */
    const hidden =
      !native.isValid(win.hwnd) ||
      !native.isVisible(win.hwnd) ||
      native.isMinimized(win.hwnd) ||
      native.isCloaked(win.hwnd);
    if (hidden) return { hidden: true, changed: false };

    const frame = native.frame(win.hwnd);
    if (!frame || frame.width < 100 || frame.height < 100 || frame.x < -20000 || frame.y < -20000) {
      if (!native.isValid(win.hwnd)) this.hwnd = 0;
      return { hidden: true, changed: false };
    }

    const scale = native.scaleOf(win.hwnd) || 1;
    const marginPx = Math.round(this.config.margin * scale);

    /* The rim is drawn on the window's own outline. Only a window that *fills*
       its monitor is clipped to the work area: there the DWM frame overhangs the
       screen by 8 DIP on every side (and 8 DIP past the taskbar at the bottom),
       so a rim drawn on the frame would sit off-screen or behind the taskbar,
       leaving only its faint inward tail visible — which reads as a ribbon
       floating a few dozen px inside the border. A normal window is never
       clipped: dragging it past the screen edge used to move its rim onto the
       display border, where it looked like the glow had jumped to Windows. */
    let vis = { x: frame.x, y: frame.y, right: frame.x + frame.width, bottom: frame.y + frame.height };

    const monitorFilling = native.isMaximized(win.hwnd) || native.fillsMonitor(win.hwnd);

    /* How much of the frame hangs off the monitor, per side (physical px). */
    let clip = [0, 0, 0, 0];
    if (this.config.clipToScreen && monitorFilling) {
      /* A maximised window's DWM frame overhangs the monitor work area on every
         side; the border the user sees is the work area's edge. */
      const bounds = native.monitorWork(win.hwnd) || native.virtualScreen();
      if (bounds) {
        const cut = (value, limit) => Math.min(Math.max(value, 0), limit);
        clip = [
          cut(bounds.x - frame.x, frame.width),
          cut(bounds.y - frame.y, frame.height),
          cut(frame.x + frame.width - bounds.right, frame.width),
          cut(frame.y + frame.height - bounds.bottom, frame.height),
        ];
        vis = {
          x: Math.max(vis.x, bounds.x),
          y: Math.max(vis.y, bounds.y),
          right: Math.min(vis.right, bounds.right),
          bottom: Math.min(vis.bottom, bounds.bottom),
        };
      }
    }
    const visWidth = Math.max(1, vis.right - vis.x);
    const visHeight = Math.max(1, vis.bottom - vis.y);
    const x = vis.x - marginPx;
    const y = vis.y - marginPx;
    const width = visWidth + marginPx * 2;
    const height = visHeight + marginPx * 2;
    const clipped = clip[0] + clip[1] + clip[2] + clip[3] > 0;
    /* The inward half only exists for a window that fills the monitor: there
       the rim sits on the screen edge and the light has to spill inward to be
       seen at all. A normal window gets the outer bloom only. */
    const inner =
      this.config.innerBand === true ? 1 : this.config.innerBand === false ? 0 : monitorFilling ? 1 : 0;
    if (clipped && clip.join() !== this.lastClipLog) {
      this.lastClipLog = clip.join();
      this.log.info(
        `edge-glow: rim clipped to the visible outline (l,t,r,b = ${clip.join(',')} px of ${width}x${height}); inward glow ${inner ? 'on' : 'off'}`,
      );
    } else if (!clipped) {
      this.lastClipLog = '';
    }

    /* A clipped outline ends on a screen edge, which is square. */
    const radius =
      this.config.radius === null || this.config.radius === undefined
        ? clipped || monitorFilling
          ? 0
          : native.cornerRadius(win.hwnd)
        : this.config.radius;
    this.radius = radius;

    /* The visible rect *is* the outline now, so the renderer needs no shift. */
    const shaderClip = [0, 0, 0, 0];

    const prev = this.lastGeometry;
    const changed =
      !prev ||
      prev.x !== x ||
      prev.y !== y ||
      prev.width !== width ||
      prev.height !== height ||
      prev.margin !== this.config.margin ||
      prev.radius !== radius ||
      prev.scale !== scale ||
      prev.clipped !== clipped ||
      prev.clip.join() !== clip.join();
    const innerChanged = !prev || prev.inner !== inner;

    if (changed) {
      /* Position *and* claim the Z-order slot in one call: the overlay is a
         sibling of DSH above it, never a topmost desktop window. */
      native.place(this.overlay, win.hwnd, x, y, width, height);
      this.lastGeometry = {
        x, y, width, height,
        margin: this.config.margin,
        radius,
        scale,
        clip: shaderClip,
        clipped,
        inner,
        hidden,
        changed: true,
      };
      const key = `${width}x${height}:${this.config.margin}:${radius}:${scale}:${shaderClip.join()}:${inner}`;
      if (key !== this.lastSent) {
        this.lastSent = key;
        this.send({
          cmd: 'geometry',
          width,
          height,
          margin: this.config.margin,
          radius,
          scale,
          clip: shaderClip,
          inner,
          active: this.active,
        });
      }
    } else if (innerChanged) {
      /* Same box, but the window started or stopped filling the monitor: only
         the inward half changes, so there is no need to move the overlay. */
      this.lastGeometry.inner = inner;
      this.lastSent = `${width}x${height}:${this.config.margin}:${radius}:${scale}:${shaderClip.join()}:${inner}`;
      this.send({
        cmd: 'geometry',
        width,
        height,
        margin: this.config.margin,
        radius,
        scale,
        clip: shaderClip,
        inner,
        active: this.active,
      });
    }
    const state = this.lastGeometry;
    state.hidden = hidden;
    state.changed = changed;
    return state;
  }

  /**
   * Keep the overlay in the slot directly above the DSH frame.
   *
   * Ownership alone already makes Windows carry owned windows along with their
   * owner, so this only repairs the rare drift (another component calling
   * SetWindowPos, a style change) and never promotes the window above other
   * applications.
   */
  keepStacked(frameHwnd) {
    if (!this.overlay) return;
    /* Never maintain the slot of a window that is not the pinned frame, or that
       cannot be seen anyway: this is what kept the glow alive over Chrome. */
    if (!frameHwnd || !native.isVisible(frameHwnd) || native.isMinimized(frameHwnd)) return;
    if (this.targetPid && native.pidOf(frameHwnd) !== this.targetPid) return;
    const now = Date.now();
    if (now - this.lastStackAt < STACK_INTERVAL_MS) return;
    this.lastStackAt = now;
    try {
      /* Electron drops the owner when it recreates window styles; re-attach if
         that happened rather than letting the overlay float free. */
      if (native.ownerOf(this.overlay) !== frameHwnd) {
        native.adopt(this.overlay, frameHwnd);
        return;
      }
      native.stackAbove(this.overlay, frameHwnd);
    } catch (error) {
      this.warn('stack', `edge-glow: Z-order maintenance failed (${error.message || error})`);
    }
  }

  showOverlay(frameHwnd) {
    if (!this.overlay) return;
    /* An owned window whose owner is minimised has to stay hidden, even if a
       stray SetWindowPos tries to show it. */
    if (!frameHwnd || !native.isVisible(frameHwnd) || native.isMinimized(frameHwnd)) return;
    const now = Date.now();
    /* Re-assert visibility once in a while: Windows may have hidden the owned
       window on its own (owner minimised, DWM composition change). */
    if (this.visible && now - this.lastShowAt < RESHOW_INTERVAL_MS) return;
    this.lastShowAt = now;
    native.show(this.overlay, frameHwnd);
    this.visible = true;
  }

  hideOverlay(reason) {
    if (!this.overlay || !this.visible) return;
    /* Stop the renderer before the window goes away. A hidden window keeps its
       rAF loop otherwise, which is a full GPU pass per frame for nothing. */
    this.send({ cmd: 'pause' });
    native.hide(this.overlay);
    this.visible = false;
    /* The renderer is dark now, so the layer must stop claiming it is active.
       Leaving `active` true made the restore path a no-op — `setActive(true)`
       returns early when the flag already matches — so the renderer stayed
       paused until the 4 s liveness probe re-kicked it, which is why the rim
       took seconds to come back after a minimise/restore. */
    this.active = false;
    this.releaseClock();
    this.lastMetricAt = 0;
    this.lastPokeAt = 0;
    if (reason) this.log.info(`edge-glow: overlay hidden (${reason})`);
  }

  /* --------------------------------------------------------------- helper */

  ensureHelper() {
    if (this.helperAlive) return true;
    const now = Date.now();
    if (now < this.retryAfter) return false;
    if (now - this.lastSpawnAt < SPAWN_COOLDOWN_MS) return false;
    this.lastSpawnAt = now;

    const helper = new HelperProcess({
      config: this.config,
      log: this.log,
      /* Both callbacks carry the instance they came from: a helper that is
         replaced (restart, timeout) can still emit `exit` afterwards, and that
         late exit used to wipe the state of the live one. */
      onMessage: (message) => this.onHelperMessage(message, helper),
      onExit: (code, signal) => this.onHelperExit(code, signal, helper),
    });
    this.helper = helper;
    this.spawnedAt = Date.now();
    this.overlayReady = false;
    this.overlay = 0;
    this.lastSent = '';
    if (!helper.start()) {
      this.helper = null;
      this.spawnFailures += 1;
      this.retryAfter = Date.now() + SPAWN_FAILURE_BACKOFF_MS;
      return false;
    }
    return true;
  }

  killHelper() {
    if (!this.helper) return;
    const helper = this.helper;
    this.helper = null;
    this.overlay = 0;
    this.overlayReady = false;
    this.lastSent = '';
    this.visible = false;
    this.active = false;
    this.lastMetricAt = 0;
    this.lastPokeAt = 0;
    this.lastGeometry = null;
    this.lastStackAt = 0;
    this.spawnedAt = 0;
    helper.stop();
  }

  onHelperMessage(message, from) {
    if (from && from !== this.helper) return;
    switch (message.t) {
      case 'ready': {
        const hwnd = Number(message.hwnd) || 0;
        if (!hwnd) return;
        this.overlay = hwnd;
        this.overlayDpr = Number(message.dpr) || 1;
        this.overlayReady = true;
        this.spawnFailures = 0;
        this.lastStackAt = 0;
        this.lastGeometry = null;
        this.lastSent = '';
        this.send({ cmd: 'config', config: rendererConfig(this.config) });
        /* A resident helper (`helperLazy: false`) can be ready before any frame
           has been found; adopt then rather than failing the ready handshake
           and restarting a perfectly healthy helper. */
        const win = this.locate();
        if (win) native.adopt(hwnd, win.hwnd);
        this.log.info(`edge-glow: overlay ready hwnd=${hwnd} dpr=${this.overlayDpr} gl=${message.gl || '?'}`);
        this.arm(0);
        break;
      }
      case 'metric':
        this.lastMetric = message;
        this.lastMetricAt = Date.now();
        this.log.debug(`edge-glow: fps=${message.fps} alpha=${message.alpha}`);
        break;
      case 'error':
        this.log.warn(`edge-glow: helper reported ${message.message} ${message.detail || ''}`);
        break;
      default:
        break;
    }
  }

  onHelperExit(code, signal, from) {
    if (from && from !== this.helper) {
      /* A replaced helper's late exit; the live one is fine. */
      return;
    }
    this.overlay = 0;
    this.overlayReady = false;
    this.lastSent = '';
    this.visible = false;
    this.active = false;
    this.lastGeometry = null;
    if (this.stopped) return;
    /* A helper that dies within the grace window never worked: back off a little
       more on each try instead of spawning a 200 MB Electron every 1.5s. */
    if (this.spawnedAt && Date.now() - this.spawnedAt < LIVE_GRACE_MS) this.noteSpawnFailure();
    else this.spawnFailures = 0;
    if (this.wanted) {
      this.arm(SPAWN_COOLDOWN_MS);
    } else {
      this.arm(-1);
    }
  }

  /** Grow the retry gap: 1.5s, 3s, 4.5s … capped at 12s. */
  noteSpawnFailure() {
    this.spawnFailures = Math.min(8, this.spawnFailures + 1);
    const wait = SPAWN_COOLDOWN_MS * Math.min(8, this.spawnFailures);
    this.retryAfter = Date.now() + wait;
    this.warn('spawn', `edge-glow: helper failed ${this.spawnFailures}×; retrying in ${Math.round(wait / 1000)}s`);
  }

  /* -------------------------------------------------------------- plumbing */

  send(message) {
    if (!this.helper) return false;
    return this.helper.send(message);
  }

  setActive(on) {
    if (on === this.active) return;
    this.active = on;
    /* A renderer stops reporting once the rim has faded out, so the last metric
       can be minutes old without meaning it is stuck. Judge liveness from the
       moment the layer wakes up, or the first tick of a new turn kills a
       perfectly healthy helper and the light comes up ~1.7 s late. */
    this.lastMetricAt = on ? Date.now() : 0;
    this.lastPokeAt = 0;
    this.send({ cmd: 'state', active: on, energy: on ? this.config.energy : 0 });
    /* A turn just started: let the renderer draw the light round the frame
       instead of fading the whole rim up at once. */
    if (on) this.send({ cmd: 'wake' });
    /* The rim only ever has to chase the window while it is lit, so the fine
       clock is held exactly as long as there is something moving. */
    if (on) this.holdClock();
    else this.releaseClock();
  }

  /** 1 ms scheduler tick for this process, while the rim is animating. */
  holdClock() {
    if (this.precise) return;
    this.precise = native.precisionOn() === true;
  }

  releaseClock() {
    if (!this.precise) return;
    this.precise = false;
    native.precisionOff();
  }

  warn(key, text) {
    const now = Date.now();
    const seen = this.lastWarn.get(key) || 0;
    if (now - seen < 5000) return;
    this.lastWarn.set(key, now);
    this.log.warn(text);
  }
}
