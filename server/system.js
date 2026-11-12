// Read-only view of what is running on this machine, from `ps` and `lsof`.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

async function sh(cmd, args) {
  try {
    const { stdout } = await run(cmd, args, { maxBuffer: 32 * 1024 * 1024, timeout: 8000 });
    return stdout;
  } catch (err) {
    // lsof exits 1 when some pids vanish mid-scan but still prints useful output.
    return err.stdout || '';
  }
}

// ps etime is [[dd-]hh:]mm:ss
export function parseEtime(s) {
  const [days, rest] = s.includes('-') ? s.split('-') : ['0', s];
  const parts = rest.split(':').map(Number);
  while (parts.length < 3) parts.unshift(0);
  return +days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
}

export function parsePs(out) {
  const procs = new Map();
  for (const line of out.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+([\d.,]+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    procs.set(+m[1], {
      pid: +m[1], ppid: +m[2], pgid: +m[3], rssKb: +m[4], cpu: parseFloat(m[5].replace(',', '.')),
      ageSec: parseEtime(m[6]), command: m[7],
    });
  }
  return procs;
}

// Parses `lsof -F pn` output into pid -> [values of the n field].
function parseLsofNames(out) {
  const byPid = new Map();
  let pid = null;
  for (const line of out.split('\n')) {
    if (line[0] === 'p') {
      pid = +line.slice(1);
      if (!byPid.has(pid)) byPid.set(pid, []);
    } else if (line[0] === 'n' && pid != null) {
      byPid.get(pid).push(line.slice(1));
    }
  }
  return byPid;
}

function portFromName(name) {
  const m = name.match(/:(\d+)$/);
  return m ? +m[1] : null;
}

export async function snapshot() {
  const [psOut, listenOut] = await Promise.all([
    sh('ps', ['-axo', 'pid=,ppid=,pgid=,rss=,%cpu=,etime=,command=']),
    sh('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn']),
  ]);
  const procs = parsePs(psOut);
  const listeners = new Map(); // pid -> Set(port)
  for (const [pid, names] of parseLsofNames(listenOut)) {
    const ports = names.map(portFromName).filter(Boolean);
    if (ports.length) listeners.set(pid, new Set(ports));
  }

  // cwd only for processes owned by this user: asking for every pid is slow.
  const cwds = new Map();
  const cwdOut = await sh('lsof', ['-a', '-u', String(process.getuid()), '-d', 'cwd', '-Fpn']);
  for (const [pid, names] of parseLsofNames(cwdOut)) if (names[0]) cwds.set(pid, names[0]);

  return { procs, listeners, cwds, at: Date.now() };
}

// Just the process list: cheap enough to call several times while something shuts down.
export async function processes() {
  return parsePs(await sh('ps', ['-axo', 'pid=,ppid=,pgid=,rss=,%cpu=,etime=,command=']));
}

// A pid plus all of its descendants.
export function descendants(procs, rootPid) {
  const kids = new Map();
  for (const p of procs.values()) {
    if (!kids.has(p.ppid)) kids.set(p.ppid, []);
    kids.get(p.ppid).push(p.pid);
  }
  const out = new Set();
  const stack = [rootPid];
  while (stack.length) {
    const pid = stack.pop();
    if (out.has(pid) || !procs.has(pid)) continue;
    out.add(pid);
    stack.push(...(kids.get(pid) || []));
  }
  return out;
}

export const inside = (dir, p) => !!p && (p === dir || p.startsWith(dir.endsWith('/') ? dir : `${dir}/`));

export const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '').replace(/\r(?!\n)/g, '\n');

// `docker ps --format '{{json .}}'` prints one JSON object per line.
export function parseDockerPs(out) {
  const list = [];
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    try {
      const c = JSON.parse(line);
      const labels = Object.fromEntries(String(c.Labels || '').split(',').map((kv) => {
        const i = kv.indexOf('=');
        return [kv.slice(0, i), kv.slice(i + 1)];
      }));
      const ports = [...String(c.Ports || '').matchAll(/:(\d+)->/g)].map((m) => +m[1]);
      list.push({
        id: c.ID,
        name: c.Names,
        ports: [...new Set(ports)],
        workdir: labels['com.docker.compose.project.working_dir'] || null,
        service: labels['com.docker.compose.service'] || null,
      });
    } catch { /* not a container line */ }
  }
  return list;
}

// Quiet when Docker isn't installed or isn't running, which is the usual case.
export async function dockerSnapshot() {
  try {
    const { stdout } = await run('docker', ['ps', '--no-trunc', '--format', '{{json .}}'], { timeout: 3000 });
    return parseDockerPs(stdout);
  } catch {
    return [];
  }
}

export async function dockerStop(id) {
  try { await run('docker', ['stop', id], { timeout: 30000 }); } catch { /* it may already be gone */ }
}
