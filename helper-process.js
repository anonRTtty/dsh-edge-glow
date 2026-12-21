/**
 * Owns the Electron helper process that actually paints the glow.
 *
 * The Host half runs as plain Node (no `electron` module), so the overlay lives
 * in a child process that the plugin starts, re-parents and kills — the user
 * never launches anything by hand. The child is a normal Electron app directory
 * (`helper/`), which means Chromium owns a real GPU-composited, transparent,
 * click-through top-level window.
 *
 * The command channel is a per-run named pipe rather than stdio: Chromium's main
 * process does not inherit a usable stdin when the launcher is another GUI-subsystem
 * process (it reported EOF immediately after start), and a pipe also gives us
 * "host is gone" for free — the helper quits when the socket closes.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const HELPER_DIR = path.join(HERE, 'helper');

/** Is this pid still a live process? `EPERM` means "alive, not ours". */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === 'EPERM';
  }
}

/**
 * `$DSH_HOME` is the DSH data root (where `electron/`, `dsh-orb/` and the other
 * plugin runtimes live). `$DSH_PROFILE_DIR` points at `$DSH_HOME/profiles/<name>`,
 * so it is only ever a fallback for the data root, never the root itself.
 */
export function dshHome() {
  if (process.env.DSH_HOME) return process.env.DSH_HOME;
  const profile = process.env.DSH_PROFILE_DIR;
  if (profile) {
    const parent = path.dirname(profile);
    return path.basename(parent) === 'profiles' ? path.dirname(parent) : parent;
  }
  return path.join(os.homedir(), '.dsh');
}

export const STATE_DIR = path.join(dshHome(), 'dsh-edge-glow');

/**
 * Remove helper profiles left behind by earlier DSH runs.
 *
 * Each Host process keeps its own `helper-data-<pid>` for its lifetime (so the
 * GPU shader cache survives a helper restart); that means a crash or a hard
 * kill leaves one directory behind. Sweeping at plugin start keeps the count at
 * one per running DSH without paying for it on every helper stop.
 */
export function sweepProfiles(log) {
  const keep = `helper-data-${process.pid}`;
  let entries;
  try {
    entries = fs.readdirSync(STATE_DIR);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.startsWith('helper-data-') || entry === keep) continue;
    const target = path.join(STATE_DIR, entry);
    /* Only ever a directory we created, and only by its own name pattern. */
    if (!/^helper-data-\d+$/.test(entry)) continue;
    /* A profile may belong to a Host that is still running (a second DSH
       instance, or a selftest harness running beside the live plugin). Deleting
       it would drop that helper's Chromium cache — or its singleton lock mid
       run — so only dead owners are swept. */
    const owner = Number(entry.slice('helper-data-'.length));
    if (owner > 0 && pidAlive(owner)) continue;
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch {
      if (log && typeof log.debug === 'function') log.debug(`edge-glow: could not remove stale ${entry}`);
    }
  }
}

let pipeCounter = 0;

/**
 * Resolve an Electron binary that can open `helper/` as its app.
 *
 * DSH itself is packaged (`resources/app.asar`), so running DSH's own
 * DeepSeek Harness.exe with an app path would boot a second DSH instead of our
 * helper. What we need is a plain Electron distribution; the profile ecosystem
 * already keeps one under `$DSH_HOME/electron`, and dsh-orb keeps another.
 */
export function resolveElectron(config) {
  const explicit = config.electronPath || process.env.DSH_EDGE_GLOW_ELECTRON || '';
  if (explicit) {
    if (fs.existsSync(explicit)) return explicit;
    throw new Error(`edge-glow: configured electronPath does not exist: ${explicit}`);
  }
  const home = path.dirname(STATE_DIR);
  const candidates = [
    path.join(home, 'electron', 'electron.exe'),
    path.join(home, 'dsh-orb', 'electron-runtime', 'electron.exe'),
  ];
  /* Any plugin that vendors an Electron runtime keeps it here. */
  const scan = (root, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const full = path.join(root, entry.name);
      const runtime = path.join(full, 'electron-runtime', 'electron.exe');
      if (entry.name === 'electron-runtime') {
        candidates.push(path.join(full, 'electron.exe'));
        continue;
      }
      candidates.push(runtime);
      if (depth > 0 && (entry.name === 'node_modules' || entry.name === 'plugins')) {
        scan(full, depth - 1);
      }
    }
  };
  try {
    scan(home, 1);
    const profile = process.env.DSH_PROFILE_DIR;
    if (profile) {
      candidates.push(path.join(profile, 'node_modules', 'dsh-orb', 'electron-runtime', 'electron.exe'));
      scan(path.join(profile, 'node_modules'), 1);
    }
  } catch {
    /* unreadable DSH home: fall through to the explicit list */
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* ignore */
    }
  }
  throw new Error(
    'edge-glow: no Electron runtime found. Install any plugin that ships one ' +
      `(an electron.exe under ${home}) or set config.electronPath / DSH_EDGE_GLOW_ELECTRON.`,
  );
}

export class HelperProcess {
  /**
   * @param {object} options
   * @param {import('./config.js').DEFAULTS} options.config
   * @param {{info:Function, warn:Function, error:Function, debug:Function}} options.log
   * @param {(msg:object)=>void} options.onMessage  records from the helper
   * @param {(code:number|null,signal:string|null, intentional:boolean)=>void} options.onExit
   */
  constructor({ config, log, onMessage, onExit }) {
    this.config = config;
    this.log = log;
    this.onMessage = onMessage;
    this.onExit = onExit;
    this.child = null;
    this.server = null;
    this.socket = null;
    this.pipeName = '';
    this.userDataDir = path.join(STATE_DIR, `helper-data-${process.pid}`);
    this.pid = 0;
    this.startedAt = 0;
    this.intentionalStop = false;
    this.lastError = '';
    this.spawnFailed = false;
    this.exitReported = false;
  }

  get alive() {
    /* A failed spawn (EPERM under AV, ENOENT, a blocked DLL) emits `error` and
       sometimes never emits `exit`, so the old check reported a phantom helper
       that was alive forever: the layer then waited for a `ready` that could
       never come, at 25 polls a second, with nothing in the log. */
    return (
      !!this.child &&
      this.child.pid > 0 &&
      this.child.exitCode === null &&
      !this.child.killed &&
      !this.spawnFailed
    );
  }

  get connected() {
    return !!this.socket && !this.socket.destroyed;
  }

  start() {
    if (this.alive) return true;
    let binary;
    try {
      binary = resolveElectron(this.config);
    } catch (error) {
      this.lastError = String(error.message || error);
      this.log.error(this.lastError);
      return false;
    }
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
    } catch {
      /* the child can still run without a private state directory */
    }

    /* One profile per Host process rather than per spawn. Wiping it every time
       also wiped Chromium's GPU shader cache, so every helper restart paid a
       cold compile. Only the singleton files have to go: a leftover
       SingletonLock is what makes a fresh helper believe it is a duplicate. */
    this.userDataDir = path.join(STATE_DIR, `helper-data-${process.pid}`);
    try {
      fs.mkdirSync(this.userDataDir, { recursive: true });
      for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
        try {
          fs.rmSync(path.join(this.userDataDir, name), { force: true });
        } catch {
          /* held by a dying child; the next spawn retries */
        }
      }
    } catch {
      /* Chromium will create it itself */
    }

    pipeCounter += 1;
    this.pipeName = `\\\\.\\pipe\\dsh-edge-glow-${process.pid}-${pipeCounter}-${Math.random().toString(36).slice(2, 10)}`;
    this.intentionalStop = false;
    this.spawnFailed = false;
    this.exitReported = false;
    this.startedAt = Date.now();

    this.#listen(binary);
    return true;
  }

  #listen(binary) {
    this.#closeServer();
    const server = net.createServer((socket) => {
      if (this.socket && !this.socket.destroyed) {
        /* Exactly one client: an unexpected second connection is dropped. */
        socket.destroy();
        return;
      }
      this.socket = socket;
      socket.setEncoding('utf8');
      readline.createInterface({ input: socket }).on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed || trimmed[0] !== '{') return;
        let message;
        try {
          message = JSON.parse(trimmed);
        } catch {
          return;
        }
        try {
          this.onMessage(message);
        } catch (error) {
          this.log.error(error);
        }
      });
      socket.on('error', (error) => this.log.debug(`edge-glow: channel error: ${error.message || error}`));
      socket.on('close', () => {
        if (this.socket === socket) this.socket = null;
      });
      this.log.debug('edge-glow: helper channel connected');
    });
    server.on('error', (error) => {
      this.lastError = String(error.message || error);
      this.log.error(`edge-glow: channel listen failed: ${this.lastError}`);
    });
    server.listen(this.pipeName, () => {
      this.#spawn(binary);
    });
    this.server = server;
  }

  #spawn(binary) {
    const env = { ...process.env };
    /* DSH's own env carries ELECTRON_RUN_AS_NODE, which would turn the helper
       into a plain Node process where require('electron') does not exist. */
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.ELECTRON_NO_ATTACH_CONSOLE;
    env.DSH_EDGE_GLOW_HELPER = '1';

    const args = [];
    if (this.config.noSandbox) args.push('--no-sandbox', '--disable-gpu-sandbox');
    args.push(
      /* One data directory per host process. Chromium keeps a single-instance
         lock inside it, and the helper treats "another instance wants my
         profile" as a reason to quit — so two hosts (the live plugin plus a
         test harness, or a reloaded plugin overlapping its own helper) must not
         share one directory, or they spend their lives kicking each other out
         and the glow never gets a frame. */
      `--user-data-dir=${this.userDataDir}`,
      '--disable-http-cache',
      '--disk-cache-size=1',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
      '--disable-features=CalculateNativeWinOcclusion,MediaRouter',
    );
    /* Switches must precede the app path; anything after it is the app's argv. */
    args.push(HELPER_DIR, `--ipc=${this.pipeName}`);

    let child;
    try {
      child = spawn(binary, args, {
        cwd: HELPER_DIR,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      this.lastError = String(error.message || error);
      this.log.error(`edge-glow: helper spawn failed: ${this.lastError}`);
      this.#closeServer();
      return;
    }
    this.child = child;
    this.pid = child.pid || 0;

    /* stdout remains a debug channel (records go over the pipe). */
    if (child.stdout) {
      readline.createInterface({ input: child.stdout }).on('line', (line) => {
        const text = line.trim();
        if (text) this.log.debug(`[helper-out] ${text}`);
      });
    }
    if (child.stderr) {
      readline.createInterface({ input: child.stderr }).on('line', (line) => {
        const text = line.trim();
        if (text) this.log.debug(`[helper] ${text}`);
      });
    }
    child.on('error', (error) => {
      this.lastError = String(error.message || error);
      this.log.error(`edge-glow: helper error: ${this.lastError}`);
      /* No pid means the process never started; `exit` will not follow. */
      if (!child.pid) {
        this.spawnFailed = true;
        this.child = null;
        this.pid = 0;
        this.#closeServer();
        this.#reportExit(-1, null);
      }
    });
    child.on('exit', (code, signal) => {
      const wasIntentional = this.intentionalStop;
      this.child = null;
      this.pid = 0;
      this.#closeServer();
      this.#reportExit(code, signal, wasIntentional);
    });
    this.log.info(`edge-glow: helper started pid=${this.pid} binary=${binary}`);
  }

  /** Report a helper death exactly once, whatever path notices it first. */
  #reportExit(code, signal, expected) {
    if (this.exitReported) return;
    this.exitReported = true;
    const wasIntentional = expected === undefined ? this.intentionalStop : expected;
    if (!wasIntentional) {
      this.log.warn(
        `edge-glow: helper exited (code=${code}, signal=${signal}) after ${Date.now() - this.startedAt}ms`,
      );
    }
    try {
      this.onExit(code, signal, wasIntentional);
    } catch (error) {
      this.log.error(error);
    }
  }

  send(message) {
    if (!this.connected) return false;
    try {
      this.socket.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch (error) {
      this.log.debug(`edge-glow: send failed: ${error.message || error}`);
      return false;
    }
  }

  stop(graceMs = 600) {
    const child = this.child;
    if (!child) {
      this.#closeServer();
      return;
    }
    this.intentionalStop = true;
    this.send({ cmd: 'quit' });
    const timer = setTimeout(() => {
      if (this.child === child) {
        try {
          child.kill();
        } catch {
          /* already gone */
        }
        this.#closeServer();
      }
    }, graceMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  #closeServer() {
    const socket = this.socket;
    this.socket = null;
    if (socket && !socket.destroyed) {
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    }
    const server = this.server;
    this.server = null;
    if (server) {
      try {
        server.close();
      } catch {
        /* ignore */
      }
    }
    /* The profile outlives a single helper on purpose (shader cache), so it is
       swept by `sweepProfiles()` when the plugin starts, not on every stop. */
  }
}
