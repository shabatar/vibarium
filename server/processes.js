// Starts, stops and watches apps.
//
// Children are detached and write straight to their log file, so an app keeps
// running and logging if Vibarium quits, and Vibarium picks it up again on restart.
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { tailLog } from './logs.js';
import { snapshot, processes, descendants, inside, dockerSnapshot, dockerStop } from './system.js';

const TICK_MS = 2500;
const STOP_GRACE_MS = 5000;
// `docker compose up` takes containers down on SIGTERM, and that takes a while.
const STOP_GRACE_DOCKER_MS = 15000;
const SWEEP_GRACE_MS = 3000;
const RECHECK_MS = 1000;
const NO_PORT_SETTLE_MS = 3000;
const PORT_WAIT_MS = 45000;
const MAX_LOG_BYTES = 20 * 1024 * 1024;
const KEEP_LOG_BYTES = 2 * 1024 * 1024;
const MAX_RESTARTS = 3;
const ADOPT_AGE_SLACK_SEC = 120;
const LOG_FILE_MODE = 0o600;
const STABLE_AFTER_MS = 60000;
// Process names too common to mean "this is that app" just because the names match.
const GENERIC_NAMES = new Set(['node', 'python', 'python3', 'app', 'server', 'web', 'api', 'main', 'ruby', 'java', 'go', 'docker', 'test']);
const NOT_THE_APP = new Set(['grep', 'rg', 'tail', 'head', 'less', 'cat', 'vim', 'nvim', 'nano', 'emacs', 'lsof', 'ps', 'git', 'man', 'watch']);
const SHELL_WRAPPER = /\b(zsh|bash|sh|fish)\s+-\w*c\b/;
// Where climbing up from an app's process must stop: past these is your terminal or session.
const SESSION = /^-?(zsh|bash|sh|fish|dash|ksh|tcsh|csh|login|tmux|screen|sshd|launchd|Terminal|iTerm2?|ghostty|wezterm|alacritty|kitty|warp)$/i;
// A shell with only flags is someone's prompt. One running a script (sh run.sh) is the app.
function isSession(command) {
  const [first, ...rest] = command.trim().split(/\s+/);
  return SESSION.test(path.basename(first)) && rest.every((t) => t.startsWith('-')) && !SHELL_WRAPPER.test(command);
}

// Dev tools can have a project as their cwd and listen on a port. They aren't the app.
const TOOLING = /jetbrains|datagrip|pycharm|webstorm|intellij|code helper|cursor helper|language-?server|\blsp\b|\bmcp\b|copilot|\bclaude\b/i;

const key = (appId, svc) => `${appId}/${svc}`;
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
// True while the process or anything left in its process group is still around.
const groupAlive = (pid) => alive(pid) || alive(-pid);
// False when the process exists but belongs to someone else, so signals bounce off.
function permitted(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'EPERM'; }
}
function signal(pid, sig) {
  try { process.kill(pid, sig); return true; } catch { return false; }
}
const processName = (command) => path.basename(command.split(' ')[0]);

const PACKAGE_RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'cargo', 'go', 'make', 'docker']);

// The part of a command that also shows up in `ps`, used to spot apps with no port.
// "node worker.js" gives "worker.js". A bare word like "dev" would match almost anything,
// so runners keep their whole command: "yarn dev" stays "yarn dev". Compound commands
// can't be matched reliably.
export function commandSignature(command) {
  if (!command || /[;&|<>$`]/.test(command)) return null;
  const tokens = command.trim().split(/\s+/).filter((t) => !/^\w+=/.test(t));
  if (!tokens.length) return null;
  if (tokens.length === 1) return path.basename(tokens[0]);
  if (PACKAGE_RUNNERS.has(path.basename(tokens[0]))) return tokens.join(' ');
  return tokens.slice(1, 4).join(' ');
}

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Matches whole words only, so "worker.js" doesn't match "my-worker.js.map".
export const matchesSignature = (processCommand, signature) => new RegExp(`(^|[\\s/])${escapeRegex(signature)}(\\s|$)`).test(processCommand);

// What a managed app sees. Being launched through `npm start` adds npm's own settings to
// the environment, and those would confuse an app's own npm scripts.
export function childEnv(env = process.env) {
  const clean = Object.fromEntries(Object.entries(env).filter(([k]) => !/^(npm_|INIT_CWD$|VIBARIUM_)/i.test(k)));
  return { ...clean, PYTHONUNBUFFERED: '1', BROWSER: 'none' };
}

export class Supervisor extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
    this.rt = new Map();
    this.snap = { procs: new Map(), listeners: new Map(), cwds: new Map() };
    this.docker = [];
    this.tickCount = 0;
    // Why the last stop of an app didn't finish, by app id.
    this.stopProblems = new Map();
    // Pick back up what was running when Vibarium last quit.
    for (const [k, saved] of Object.entries(store.state.running || {})) {
      const family = Object.keys(saved.family || {}).map(Number);
      if (groupAlive(saved.pid) || family.some(alive)) this.rt.set(k, { ...saved, phase: 'starting', adopted: true });
    }
  }

  async begin() {
    this.snap = await snapshot();
    this.dropReusedPids();
    await this.tick();
    this.timer = setInterval(() => this.tick().catch((err) => console.error('Vibarium status check failed:', err.message)), TICK_MS);
    this.timer.unref?.();
  }

  // The system reuses process ids. After a reboot or a long gap a saved id may belong to
  // something else entirely, and signalling that would stop an innocent program. A process
  // Vibarium started leads its own group and has been alive since it was launched.
  dropReusedPids() {
    const { procs } = this.snap;
    let changed = false;
    for (const [k, r] of this.rt) {
      if (!r.adopted) continue;
      const leader = procs.get(r.pid);
      const members = [...procs.values()].some((p) => p.pgid === r.pid) || this.familyAlive(r, procs).length > 0;
      const age = (Date.now() - r.startedAt) / 1000;
      const sameLeader = !leader || (leader.pgid === r.pid && Math.abs(leader.ageSec - age) < ADOPT_AGE_SLACK_SEC);
      if (!members || !sameLeader) {
        this.rt.delete(k);
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  end() { clearInterval(this.timer); }

  persist() {
    const running = {};
    for (const [k, r] of this.rt) {
      if (r.pid && ['starting', 'running', 'stopping'].includes(r.phase)) running[k] = { pid: r.pid, startedAt: r.startedAt, family: r.family };
    }
    this.store.state.running = running;
    this.store.save();
  }

  logPath(appId, svc) {
    return path.join(this.store.logDir(appId), `${svc.replace(/[^\w.-]/g, '_')}.log`);
  }

  banner(file, text) {
    fs.appendFileSync(file, `\n── vibarium · ${new Date().toLocaleString()} · ${text} ──\n`, { mode: LOG_FILE_MODE });
  }

  spawnShell(app, svc, command) {
    const file = this.logPath(app.id, svc.name);
    const fd = fs.openSync(file, 'a', LOG_FILE_MODE);
    try {
      return spawn(process.env.SHELL || '/bin/zsh', ['-lc', command], {
        cwd: path.join(app.path, svc.cwd),
        detached: true,
        stdio: ['ignore', fd, fd],
        env: childEnv(),
      });
    } finally {
      fs.closeSync(fd);
    }
  }

  // ---- starting

  async start(appId, only) {
    const app = this.store.app(appId);
    if (!app) throw new Error('No such app.');
    if (!app.plan?.services?.length) throw new Error(`${app.name} has no run plan yet.`);
    if (!app.approved) throw new Error(`${app.name}'s run plan is waiting for your approval.`);
    // A finished review replaces the plan, and that must not strand what's running.
    if (['running', 'queued'].includes(app.review?.state)) throw new Error(`${app.name} is being reviewed. Try again once that's done.`);
    await this.tick();
    this.stopProblems.delete(app.id);
    const results = app.plan.services
      .filter((s) => !only || s.name === only)
      .map((svc) => this.startService(app, svc));
    this.emit('change');
    this.poke();
    return results;
  }

  startService(app, svc) {
    const k = key(app.id, svc.name);
    const current = this.rt.get(k);
    if (current && ['setup', 'starting', 'running', 'stopping'].includes(current.phase)) {
      return { service: svc.name, ok: true, message: 'already awake' };
    }
    if (this.externalsFor(app).some((e) => e.service === svc.name)) {
      return { service: svc.name, ok: true, message: 'already running (started outside Vibarium)' };
    }
    if (!fs.existsSync(path.join(app.path, svc.cwd))) {
      this.rt.set(k, { phase: 'crashed', error: `Folder is missing: ${path.join(app.path, svc.cwd)}` });
      return { service: svc.name, ok: false, message: 'folder is missing' };
    }
    const owner = svc.port && this.portOwner(svc.port);
    if (owner) {
      const error = `Port ${svc.port} is taken by ${owner.appName || owner.name} (pid ${owner.pid}).`;
      this.rt.set(k, { phase: 'blocked', error });
      return { service: svc.name, ok: false, message: error };
    }
    if (svc.setup && !svc.setupDone) this.runSetup(app, svc);
    else this.launch(app, svc);
    return { service: svc.name, ok: true, message: 'waking up' };
  }

  runSetup(app, svc) {
    const k = key(app.id, svc.name);
    this.banner(this.logPath(app.id, svc.name), `setup: ${svc.setup}`);
    const child = this.spawnShell(app, svc, svc.setup);
    const r = { phase: 'setup', pid: child.pid, startedAt: Date.now() };
    this.rt.set(k, r);
    child.on('exit', (code) => {
      if (this.rt.get(k) !== r) return;
      if (r.stopping) {
        this.rt.set(k, { phase: 'stopped' });
      } else if (code === 0) {
        svc.setupDone = true;
        this.store.save();
        this.launch(app, svc);
      } else {
        this.rt.set(k, { phase: 'crashed', exitCode: code, error: `Setup failed: ${svc.setup} exited with code ${code}.` });
      }
      this.poke();
    });
    child.on('error', (err) => this.rt.set(k, { phase: 'crashed', error: err.message }));
  }

  launch(app, svc, restarts = 0) {
    const k = key(app.id, svc.name);
    const file = this.logPath(app.id, svc.name);
    this.trimLog(file);
    this.banner(file, `start: ${svc.command}`);
    const child = this.spawnShell(app, svc, svc.command);
    const r = { phase: 'starting', pid: child.pid, startedAt: Date.now(), restarts };
    this.rt.set(k, r);
    child.on('exit', (code, sig) => {
      if (this.rt.get(k) !== r) return;
      r.exitCode = code;
      r.exitSignal = sig;
      r.exited = true;
      this.poke();
    });
    child.on('error', (err) => {
      if (this.rt.get(k) === r) this.rt.set(k, { phase: 'crashed', error: err.message });
    });
    this.persist();
  }

  trimLog(file) {
    try {
      const { size } = fs.statSync(file);
      if (size <= MAX_LOG_BYTES) return;
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(KEEP_LOG_BYTES);
      fs.readSync(fd, buf, 0, KEEP_LOG_BYTES, size - KEEP_LOG_BYTES);
      fs.closeSync(fd);
      fs.writeFileSync(file, buf);
    } catch { /* no log yet */ }
  }

  // ---- stopping

  // Everything a managed service owns: its process group, any descendants that moved
  // themselves to another group, and anything it was seen to own before (see remember).
  managedPids(r, procs = this.snap.procs) {
    const pids = new Set();
    if (!r?.pid) return pids;
    for (const p of procs.values()) if (p.pgid === r.pid) pids.add(p.pid);
    for (const pid of this.familyAlive(r, procs)) pids.add(pid);
    for (const pid of [...pids, r.pid]) for (const d of descendants(procs, pid)) pids.add(d);
    return pids;
  }

  // Family members still running. A pid only counts while it runs the same command, since
  // the system hands out ids again.
  familyAlive(r, procs = this.snap.procs) {
    return Object.entries(r?.family || {}).filter(([pid, command]) => procs.get(+pid)?.command === command).map(([pid]) => +pid);
  }

  // Remembers every process a service owns. A daemon leaves the process group and its
  // parent exits, which hands it to launchd, and from then on nothing links it to the
  // service. Remembering it while the link still exists keeps it from escaping a stop.
  // A process adopted by launchd in the service's folder after the service started is
  // also taken as its own, because that is exactly how a daemon looks a moment later.
  remember(app, svc, r) {
    const { procs, cwds } = this.snap;
    const family = r.family || {};
    const before = Object.keys(family).join();
    // The group finds its own members again, so only the ones that left it need remembering.
    for (const pid of this.managedPids(r)) if (procs.get(pid).pgid !== r.pid) family[pid] = procs.get(pid).command;
    const dir = path.join(app.path, svc.cwd);
    const maxAge = (Date.now() - r.startedAt) / 1000 + 2;
    const leaders = new Set([...this.rt.values()].map((x) => x.pid).filter((pid) => pid && pid !== r.pid));
    for (const p of procs.values()) {
      if (p.ppid !== 1 || family[p.pid] || p.ageSec > maxAge || p.pid === process.pid || leaders.has(p.pgid)) continue;
      if (!inside(dir, cwds.get(p.pid)) || this.notTheApp(app, p)) continue;
      family[p.pid] = p.command;
    }
    for (const pid of Object.keys(family)) if (procs.get(+pid)?.command !== family[pid]) delete family[pid];
    r.family = family;
    return Object.keys(family).join() !== before;
  }

  notTheApp(app, proc) {
    const name = processName(proc.command);
    return NOT_THE_APP.has(name) || isSession(proc.command)
      || TOOLING.test(proc.command.replaceAll(app.path, '')) || /<defunct>|\(\w+\)$/.test(proc.command);
  }

  // The topmost ancestor that is still part of this app. Stopping only the process that
  // holds the port leaves a watcher or reloader above it (node --watch, nodemon,
  // uvicorn --reload, npm run dev), and that simply starts it again. Climbing stops at
  // shells, your terminal, launchd, dev tools and anything outside the app's folder.
  rootOf(app, pid) {
    const { procs, cwds } = this.snap;
    let root = pid;
    for (let p = procs.get(pid); p;) {
      const parent = procs.get(p.ppid);
      if (!parent || parent.pid <= 1 || parent.pid === process.pid || this.notTheApp(app, parent)) break;
      if (!inside(app.path, cwds.get(parent.pid)) && !parent.command.includes(`${app.path}/`)) break;
      root = parent.pid;
      p = parent;
    }
    return root;
  }

  async stop(appId, only) {
    const app = this.store.app(appId);
    if (!app) throw new Error('No such app.');
    const since = Date.now();
    await this.look();
    const jobs = [];
    const targeted = new Set();
    const track = (pids) => { for (const pid of pids) targeted.add(pid); };

    for (const svc of app.plan?.services || []) {
      if (only && svc.name !== only) continue;
      const k = key(app.id, svc.name);
      const r = this.rt.get(k);
      if (r?.pid && ['setup', 'starting', 'running'].includes(r.phase)) {
        r.stopping = true;
        if (r.phase !== 'setup') r.phase = 'stopping';
        const grace = /\bdocker\b|\bcompose\b/.test(svc.command) ? STOP_GRACE_DOCKER_MS : STOP_GRACE_MS;
        jobs.push(this.terminate(r.pid, (procs) => this.managedPids(r, procs), grace).then((pids) => {
          track(pids);
          if (this.rt.get(k) === r) this.rt.set(k, { phase: 'stopped' });
          this.banner(this.logPath(app.id, svc.name), 'stopped');
        }));
      } else if (r && ['crashed', 'blocked', 'exited'].includes(r.phase)) {
        this.rt.delete(k);
      }
    }

    // Started elsewhere: signal the app's own processes, never the shell or terminal
    // above them. When several services share one launcher, stopping just one of them
    // leaves the launcher alone.
    const externals = this.externalsFor(app).filter((e) => !only || e.service === only);
    for (const ext of externals) {
      if (ext.containerId) jobs.push(dockerStop(ext.containerId));
      else {
        const top = only ? ext.top : ext.root;
        jobs.push(this.terminate(null, (procs) => descendants(procs, top)).then(track));
      }
    }

    this.emit('change');
    await Promise.all(jobs);

    // Check it worked. Something may have restarted it, or slipped out of reach. One more
    // sweep catches most of that; whatever is left gets explained rather than hidden.
    let left = await this.leftovers(app, only, since, targeted);
    if (left.some((l) => l.canStop)) {
      await this.sweep(left);
      left = await this.leftovers(app, only, since, targeted);
    }
    if (left.length) this.stopProblems.set(app.id, { at: Date.now(), service: only || null, leftovers: left });
    else this.stopProblems.delete(app.id);
    this.persist();
    await this.tick();
    return { stopped: jobs.length, leftovers: left };
  }

  // A fresh picture of the machine, including Docker, so a stop acts on now, not on the
  // last status check.
  async look() {
    [this.snap, this.docker] = await Promise.all([snapshot(), dockerSnapshot()]);
    this.computeExternals();
  }

  // What still runs after a stop: processes it signalled that survived, anything from the
  // app still seen as running, and processes that appeared in its folder since the stop
  // began (a reloader's child that outlived it, or something restarting the app).
  async leftovers(app, only, since, targeted) {
    await this.look();
    const { procs, cwds } = this.snap;
    const found = new Map();
    const add = (pid, survived) => {
      const p = procs.get(pid);
      if (p && !found.has(pid) && pid !== process.pid && !/<defunct>|\(\w+\)$/.test(p.command)) found.set(pid, this.describe(app, pid, since, survived));
    };
    // Other services keep running when only one is stopped, and are not leftovers.
    const stillManaged = new Set();
    for (const r of this.rt.values()) for (const pid of this.managedPids(r)) stillManaged.add(pid);
    for (const ext of this.externalsFor(app)) if (only && ext.service !== only) for (const pid of ext.pids || []) stillManaged.add(pid);
    for (const pid of targeted) if (!stillManaged.has(pid)) add(pid, true);
    for (const ext of this.externalsFor(app)) {
      if (only && ext.service !== only) continue;
      if (ext.containerId) {
        found.set(`docker:${ext.containerId}`, {
          container: ext.containerId, name: ext.name, ports: ext.ports, canStop: true,
          reason: 'A Docker container from this folder is still running. If it keeps coming back, its restart policy brings it back.',
        });
      } else {
        for (const pid of ext.pids) add(pid, false);
      }
    }
    const dirs = (app.plan?.services || []).filter((s) => !only || s.name === only).map((s) => path.join(app.path, s.cwd));
    const maxAge = (Date.now() - since) / 1000 + 1;
    for (const p of procs.values()) {
      // Something you just ran from your own terminal there is yours, not a leftover.
      if (p.ageSec > maxAge || stillManaged.has(p.pid) || isSession(procs.get(p.ppid)?.command || '')) continue;
      if (dirs.some((d) => inside(d, cwds.get(p.pid))) && !this.notTheApp(app, p)) add(p.pid, false);
    }
    return [...found.values()];
  }

  // One leftover process, with a plain guess at why it is still there.
  describe(app, pid, since, survived) {
    const { procs, listeners, cwds } = this.snap;
    const p = procs.get(pid);
    const parent = procs.get(p.ppid);
    const parentName = p.ppid === 1 ? 'launchd' : parent ? processName(parent.command) : `pid ${p.ppid}`;
    const parentInApp = parent && (inside(app.path, cwds.get(parent.pid)) || parent.command.includes(`${app.path}/`));
    const fresh = p.ageSec * 1000 < Date.now() - since;
    let reason;
    let canStop = true;
    if (!permitted(pid)) {
      reason = 'It belongs to another user (perhaps it was started with sudo), so Vibarium is not allowed to stop it.';
      canStop = false;
    } else if (fresh && p.ppid === 1) {
      reason = 'It started again after the stop, and macOS (launchd) is its parent. A launch agent, login item or brew service may be keeping it alive.';
    } else if (fresh && !parentInApp) {
      // Stopping it again would only start the same race. Whoever restarts it has to go.
      reason = `It started again after the stop. Its parent, ${parentName} (pid ${p.ppid}), runs outside this app and restarts it. Stop that to stop it for good.`;
      canStop = false;
    } else if (fresh) {
      reason = `It started again after the stop, started by ${parentName} (pid ${p.ppid}).`;
    } else if (survived) {
      reason = 'It ignored both the polite stop (SIGTERM) and the hard one (SIGKILL). It may be stuck waiting on the disk or the network.';
    } else {
      reason = `It is still running in the app's folder, under ${parentName}. Vibarium did not see it as part of the app.`;
    }
    return {
      pid,
      name: processName(p.command),
      command: p.command.slice(0, 300),
      cwd: cwds.get(pid) || null,
      ports: [...(listeners.get(pid) || [])],
      parent: { pid: p.ppid, name: parentName },
      ageSec: p.ageSec,
      reason,
      canStop,
    };
  }

  async sweep(left) {
    const pids = new Set(left.filter((l) => l.pid && l.canStop).map((l) => l.pid));
    await Promise.all([
      ...left.filter((l) => l.container).map((l) => dockerStop(l.container)),
      pids.size && this.terminate(null, (procs) => [...pids].flatMap((pid) => [...descendants(procs, pid)]), SWEEP_GRACE_MS),
    ]);
  }

  // Asks politely, then insists. Looks again every second while waiting, because a
  // watcher can start a fresh child while the old one shuts down. Returns every pid it
  // signalled.
  async terminate(groupId, collect, graceMs = STOP_GRACE_MS) {
    const targets = new Set();
    const hitNew = (procs, sig) => {
      for (const pid of collect(procs)) {
        if (targets.has(pid)) continue;
        targets.add(pid);
        signal(pid, sig);
      }
    };
    const hitAll = (sig) => {
      if (groupId) signal(-groupId, sig);
      targets.forEach((pid) => signal(pid, sig));
    };
    const anyAlive = () => (groupId && signal(-groupId, 0)) || [...targets].some(alive);
    hitNew(this.snap.procs, 'SIGTERM');
    if (groupId) signal(-groupId, 'SIGTERM');
    const deadline = Date.now() + graceMs;
    let looked = Date.now();
    while (Date.now() < deadline) {
      if (!anyAlive()) return targets;
      await sleep(150);
      if (Date.now() - looked >= RECHECK_MS) {
        looked = Date.now();
        hitNew(await processes(), 'SIGTERM');
      }
    }
    hitNew(await processes(), 'SIGKILL');
    hitAll('SIGKILL');
    for (let i = 0; i < 7 && anyAlive(); i++) await sleep(150);
    return targets;
  }

  async restart(appId, only) {
    // Check first: stopping and then refusing to start would leave the app down.
    const app = this.store.app(appId);
    if (!app) throw new Error('No such app.');
    if (!app.plan?.services?.length) throw new Error(`${app.name} has no run plan yet.`);
    if (!app.approved) throw new Error(`${app.name}'s run plan is waiting for your approval.`);
    if (['running', 'queued'].includes(app.review?.state)) throw new Error(`${app.name} is being reviewed. Try again once that's done.`);
    await this.stop(appId, only);
    return this.start(appId, only);
  }

  async stopAll() {
    const busy = this.store.apps.filter((a) => {
      const v = this.view(a);
      return v.strays.length || v.services.some((s) => s.retrying || ['setup', 'starting', 'running'].includes(s.status));
    });
    await Promise.all(busy.map((a) => this.stop(a.id)));
    return busy.map((a) => a.name);
  }

  // Stops whatever holds a port this app needs. Only ever called on an explicit click.
  async freePort(appId, service) {
    const app = this.store.app(appId);
    const svc = app?.plan?.services?.find((s) => s.name === service);
    if (!svc?.port) throw new Error('That service has no port.');
    this.snap = await snapshot();
    const owner = this.portOwner(svc.port);
    if (!owner) { this.rt.delete(key(appId, service)); return { freed: null }; }
    if (owner.pid === process.pid) throw new Error('That port is Vibarium itself.');
    if (owner.appId) await this.stop(owner.appId);
    else await this.terminate(null, (procs) => descendants(procs, owner.pid));
    this.rt.delete(key(appId, service));
    await this.tick();
    return { freed: owner.appName || owner.name };
  }

  // Forget per-service state when a plan changes.
  forget(appId) {
    for (const k of [...this.rt.keys()]) if (k.startsWith(`${appId}/`)) this.rt.delete(k);
    this.persist();
  }

  // ---- watching

  // Whoever awaits this gets a snapshot taken after they asked. Returning early from a
  // check already in flight would hand back the past: a port that has since been freed
  // would still look taken. Callers that pile up share the one next run.
  tick() {
    if (this.nextTick) return this.nextTick;
    const previous = this.currentTick || Promise.resolve();
    this.nextTick = previous.catch(() => {}).then(() => {
      this.nextTick = null;
      this.currentTick = this.runTick();
      return this.currentTick;
    });
    return this.nextTick;
  }

  // A status check nobody waits for. Its failure is logged, never left unhandled.
  poke() {
    this.tick().catch((err) => console.error('Vibarium status check failed:', err.message));
  }

  async runTick() {
    this.snap = await snapshot();
    if (this.tickCount % 4 === 0) dockerSnapshot().then((list) => { this.docker = list; });
    this.refreshPhases();
    this.computeExternals();
    this.emit('change');
  }

  refreshPhases() {
    const now = Date.now();
    this.tickCount += 1;
    let dirty = false;
    for (const app of this.store.apps) {
      for (const svc of app.plan?.services || []) {
        const k = key(app.id, svc.name);
        const r = this.rt.get(k);
        if (r?.phase === 'crashed' && r.retryAt && r.retryAt <= now) {
          // Restarting may have been switched off during the wait.
          if (app.keepAwake) this.launch(app, svc, r.restarts);
          else delete r.retryAt;
          continue;
        }
        if (r?.phase === 'blocked' && svc.port && !this.portOwner(svc.port)) {
          this.rt.delete(k);
          continue;
        }
        if (!r?.pid || r.phase === 'setup' || r.phase === 'stopping') continue;
        dirty = this.remember(app, svc, r) || dirty;
        const pids = this.managedPids(r);

        if (pids.size === 0 && (r.exited || !alive(r.pid))) {
          dirty = true;
          // An app picked up after a restart has no exit handler, so all that's known is it died.
          if ((r.exitCode || r.exitSignal || (r.adopted && !r.exited)) && !r.stopping) {
            const error = r.exitCode ? `Exited with code ${r.exitCode}.`
              : r.exitSignal ? `Killed by ${r.exitSignal}.` : 'It stopped unexpectedly.';
            const crash = { phase: 'crashed', exitCode: r.exitCode ?? null, error, endedAt: now };
            const used = now - r.startedAt > STABLE_AFTER_MS ? 0 : (r.restarts || 0);
            if (app.keepAwake && used < MAX_RESTARTS) {
              crash.restarts = used + 1;
              crash.retryAt = now + 2000 * 2 ** used;
            } else if (app.keepAwake) {
              crash.gaveUp = true;
            }
            this.rt.set(k, crash);
          } else {
            this.rt.set(k, { phase: 'exited', note: 'Finished on its own (exit code 0).', endedAt: now });
          }
          continue;
        }

        if (r.phase === 'starting') {
          const listening = [...pids].some((p) => this.snap.listeners.has(p));
          const age = now - r.startedAt;
          if (listening || age > (svc.port ? PORT_WAIT_MS : NO_PORT_SETTLE_MS)) r.phase = 'running';
        }
        if (this.tickCount % 24 === 0) this.trimLog(this.logPath(app.id, svc.name));
      }
    }
    if (dirty) this.persist();
  }

  // Listeners whose cwd sits inside an app but that Vibarium didn't start.
  computeExternals() {
    const { listeners, cwds, procs } = this.snap;
    const managed = new Set();
    for (const r of this.rt.values()) for (const p of this.managedPids(r)) managed.add(p);
    const apps = [...this.store.apps].sort((a, b) => b.path.length - a.path.length);
    this.externals = new Map(apps.map((a) => [a.id, []]));

    for (const [pid, ports] of listeners) {
      if (managed.has(pid) || pid === process.pid) continue;
      const cwd = cwds.get(pid);
      const proc = procs.get(pid);
      if (!cwd || !proc) continue;
      const name = processName(proc.command);
      // Its folder, then a path in its command line, then a packaged app's own name.
      const app = apps.find((a) => inside(a.path, cwd))
        || apps.find((a) => proc.command.includes(`${a.path}/`))
        || apps.find((a) => a.name.toLowerCase() === name.toLowerCase() && name.length > 2 && !GENERIC_NAMES.has(name.toLowerCase()));
      if (!app) continue;
      if (TOOLING.test(proc.command.replaceAll(app.path, ''))) continue;
      const service = this.serviceFor(app, cwd, ports);
      const root = this.rootOf(app, pid);
      // Two listeners under one launcher for the same service are one thing running.
      const same = this.externals.get(app.id).find((e) => e.root === root && e.service === service);
      if (same) same.ports = [...new Set([...same.ports, ...ports])].sort((a, b) => a - b);
      else this.externals.get(app.id).push({ pid, root, ports: [...ports], cwd, name, service });
    }

    this.findPortlessProcesses(apps, managed);
    this.findContainers(apps);
    this.settleExternals();
  }

  // Which processes each external owns. Normally everything under its launcher, but when
  // one launcher runs several services (concurrently, a Procfile), each service only owns
  // its own branch, so stopping one leaves the others running.
  settleExternals() {
    const { procs } = this.snap;
    for (const list of this.externals.values()) {
      for (const e of list) {
        if (e.containerId) continue;
        const shared = list.some((o) => o !== e && o.root === e.root && o.service !== e.service);
        e.top = shared ? e.pid : e.root;
        e.pids = descendants(procs, e.top);
      }
    }
  }

  // Workers with no port: same folder as a service and running that service's command.
  findPortlessProcesses(apps, managed) {
    const { cwds, procs } = this.snap;
    const claimed = new Set();
    for (const list of this.externals.values()) {
      for (const e of list) for (const d of descendants(procs, e.root)) claimed.add(d);
    }
    for (const app of apps) {
      for (const svc of app.plan?.services || []) {
        const signature = commandSignature(svc.command);
        if (!signature) continue;
        const dir = path.join(app.path, svc.cwd);
        for (const proc of procs.values()) {
          if (managed.has(proc.pid) || claimed.has(proc.pid) || proc.pid === process.pid) continue;
          if (!inside(dir, cwds.get(proc.pid)) || !matchesSignature(proc.command, signature)) continue;
          const name = processName(proc.command);
          if (NOT_THE_APP.has(name) || SHELL_WRAPPER.test(proc.command)) continue;
          if (TOOLING.test(proc.command.replaceAll(app.path, ''))) continue;
          const root = this.rootOf(app, proc.pid);
          for (const d of descendants(procs, root)) claimed.add(d);
          this.externals.get(app.id).push({ pid: proc.pid, root, ports: [], cwd: cwds.get(proc.pid), name, service: svc.name });
        }
      }
    }
  }

  findContainers(apps) {
    for (const c of this.docker) {
      if (!c.workdir) continue;
      const app = apps.find((a) => inside(a.path, c.workdir));
      if (!app) continue;
      const service = this.serviceFor(app, c.workdir, new Set(c.ports));
      // A compose command Vibarium started owns its own containers.
      const ours = (app.plan?.services || []).some((s) => s.command.includes('docker') && this.rt.get(key(app.id, s.name))?.pid);
      if (ours) continue;
      this.externals.get(app.id).push({ containerId: c.id, ports: c.ports, cwd: c.workdir, name: c.name, service });
    }
  }

  serviceFor(app, cwd, ports) {
    const services = app.plan?.services || [];
    const byPort = services.find((s) => s.port && ports.has(s.port));
    if (byPort) return byPort.name;
    const byDir = services
      .filter((s) => inside(path.join(app.path, s.cwd), cwd))
      .sort((a, b) => b.cwd.length - a.cwd.length)[0];
    return byDir?.name ?? null;
  }

  externalsFor(app) {
    return this.externals?.get(app.id) || [];
  }

  portOwner(port) {
    for (const [pid, ports] of this.snap.listeners) {
      if (!ports.has(port)) continue;
      const p = this.snap.procs.get(pid);
      const owner = { pid, name: p ? processName(p.command) : 'another process' };
      for (const app of this.store.apps) {
        const external = this.externalsFor(app).some((e) => e.pid === pid || e.pids?.has(pid));
        const mine = (app.plan?.services || []).some((s) => this.managedPids(this.rt.get(key(app.id, s.name))).has(pid));
        if (external || mine) return { ...owner, appId: app.id, appName: app.name };
      }
      return owner;
    }
    return null;
  }

  // The most useful recent log line: what a crash said, or what startup is doing now.
  lastLine(appId, service, wantError) {
    const lines = tailLog(this.logPath(appId, service), 4096)
      .split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('── vibarium'));
    if (wantError) {
      const hit = lines.findLast((l) => /\b(error|exception|cannot|failed|fatal|not found|denied|refused)\b/i.test(l) && !/^at\s/.test(l));
      if (hit) return hit.slice(0, 220);
    }
    return lines.at(-1)?.slice(0, 220) || null;
  }

  // ---- what the UI sees

  view(app) {
    const { procs, listeners } = this.snap;
    const externals = this.externalsFor(app);
    const services = (app.plan?.services || []).map((svc) => {
      const r = this.rt.get(key(app.id, svc.name));
      const ext = externals.filter((e) => e.service === svc.name);
      let pids = r?.pid ? this.managedPids(r) : new Set();
      let status = r?.phase || 'stopped';
      let startedAt = r?.startedAt || null;
      if (ext.length && !['setup', 'starting', 'running', 'stopping'].includes(status)) {
        status = 'running';
        pids = new Set(ext.flatMap((e) => [...(e.pids || [])]));
        const age = Math.max(...ext.map((e) => procs.get(e.pid)?.ageSec || 0));
        startedAt = age ? Date.now() - age * 1000 : null;
      }
      const list = [...pids].map((p) => procs.get(p)).filter(Boolean);
      const ports = [...new Set([
        ...list.flatMap((p) => [...(listeners.get(p.pid) || [])]),
        ...ext.flatMap((e) => e.ports),
      ])].sort((a, b) => a - b);
      const containers = ext.filter((e) => e.containerId).map((e) => e.name);
      const awake = ['starting', 'running'].includes(status);
      return {
        name: svc.name,
        cwd: svc.cwd,
        command: svc.command,
        setup: svc.setup,
        setupDone: !!svc.setupDone,
        resolves: svc.resolves || null,
        scripts: svc.scripts || [],
        flags: svc.flags || [],
        containers,
        lastLine: ['setup', 'starting', 'crashed', 'blocked'].includes(status) ? this.lastLine(app.id, svc.name, status === 'crashed') : null,
        retrying: r?.retryAt ? { attempt: r.restarts, of: MAX_RESTARTS } : null,
        gaveUp: !!r?.gaveUp,
        expectedPort: svc.port,
        status,
        elsewhere: ext.length > 0 && !r?.pid,
        ports,
        pids: list.map((p) => p.pid),
        processes: list.slice(0, 12).map((p) => ({ pid: p.pid, name: processName(p.command) })),
        cpu: +list.reduce((n, p) => n + p.cpu, 0).toFixed(1),
        memMb: Math.round(list.reduce((n, p) => n + p.rssKb, 0) / 1024),
        startedAt: awake ? startedAt : null,
        error: r?.error || null,
        note: r?.phase === 'exited' && ext.length ? 'Its start command finished and left the app running in the background.' : r?.note || null,
        exitCode: r?.exitCode ?? null,
        waitingForPort: status === 'running' && !!svc.port && !ports.length && !ext.length,
        portTakenBy: !awake && svc.port ? this.portOwner(svc.port) : null,
      };
    });
    const strays = externals.filter((e) => !e.service)
      .map((e) => ({ pid: e.pid, name: e.name, ports: e.ports, cwd: e.cwd, containerId: e.containerId }));
    return { services, strays, stopProblem: this.stopProblem(app), status: this.aggregate(app, services, strays) };
  }

  // The last stop's leftovers that are still around. Forgotten once they're all gone.
  stopProblem(app) {
    const problem = this.stopProblems.get(app.id);
    if (!problem) return null;
    const containers = new Set(this.docker.map((c) => c.id));
    const leftovers = problem.leftovers.filter((l) => (l.container ? containers.has(l.container) : this.snap.procs.has(l.pid)));
    if (!leftovers.length) {
      this.stopProblems.delete(app.id);
      return null;
    }
    return { ...problem, leftovers };
  }

  aggregate(app, services, strays) {
    if (app.review?.state === 'running' || app.review?.state === 'queued') return 'reviewing';
    const is = (...names) => services.some((s) => names.includes(s.status));
    const awake = services.filter((s) => s.status === 'running').length;
    if (is('stopping')) return 'stopping';
    if (is('setup', 'starting')) return 'starting';
    if (awake === services.length && awake > 0) return 'running';
    if (awake > 0 || strays.length) return is('crashed', 'blocked') ? 'crashed' : 'partial';
    if (is('crashed', 'blocked')) return 'crashed';
    if (!services.length) return 'no-plan';
    if (!app.approved) return 'needs-approval';
    return 'stopped';
  }
}
