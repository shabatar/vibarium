// Finds projects on disk and collects plain facts about them. No AI here: this
// gives the agent a head start, and gives Vibarium a fallback when Ollama is off.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SKIP = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'target', '.next', '.nuxt', '.venv', 'venv', 'env',
  '__pycache__', '.cache', '.idea', '.vscode', 'vendor', 'coverage', '.pytest_cache', '.turbo', 'Pods',
]);
const MARKERS = [
  'package.json', 'pyproject.toml', 'requirements.txt', 'manage.py', 'Pipfile', 'go.mod', 'Cargo.toml',
  'docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml', 'Procfile', 'Gemfile',
  'run.sh', 'start.sh', 'index.html', 'app.py', 'main.py', 'Makefile', 'Dockerfile', 'deno.json',
];
const MAX_FOLDERS_SCANNED = 5000;
const SERVICE_DIRS = new Set(['apps', 'services', 'backend', 'frontend', 'server', 'client', 'api', 'web', 'ui']);

const exists = (...p) => fs.existsSync(path.join(...p));
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

function subdirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !SKIP.has(e.name) && !e.name.startsWith('.'))
      .map((e) => e.name);
  } catch { return []; }
}

const hasMarker = (dir) => MARKERS.some((m) => exists(dir, m));

// Is this directory itself one app, rather than a shelf holding several?
function isProjectRoot(dir) {
  if (exists(dir, '.git') || hasMarker(dir)) return true;
  return subdirs(dir).some((d) => SERVICE_DIRS.has(d) && (hasMarker(path.join(dir, d)) || d === 'apps' || d === 'services'));
}

export function discover(root, maxDepth = 3) {
  const abs = path.resolve(root);
  if (!isDir(abs)) throw new Error(`Not a folder: ${root}`);
  const found = [];
  let visited = 0;
  const walk = (dir, depth) => {
    visited += 1;
    if (visited > MAX_FOLDERS_SCANNED) return;
    if (isProjectRoot(dir)) { found.push(dir); return; }
    if (depth >= maxDepth) return;
    for (const d of subdirs(dir)) walk(path.join(dir, d), depth + 1);
  };
  walk(abs, 0);
  return found;
}

// Directories inside an app that look like separately runnable services.
function serviceRoots(appDir) {
  const roots = [];
  const consider = (dir) => { if (hasMarker(dir)) roots.push(dir); };
  for (const d of subdirs(appDir)) {
    const full = path.join(appDir, d);
    if (d === 'apps' || d === 'services') subdirs(full).forEach((s) => consider(path.join(full, s)));
    else if (SERVICE_DIRS.has(d)) consider(full);
  }
  return roots;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function nodePackageManager(dir, appDir) {
  for (const d of [dir, appDir]) {
    if (exists(d, 'pnpm-lock.yaml')) return 'pnpm';
    if (exists(d, 'yarn.lock')) return 'yarn';
    if (exists(d, 'bun.lockb') || exists(d, 'bun.lock')) return 'bun';
  }
  return 'npm';
}

// The port a script is likely to bind, from what is written in the project.
function guessPort(dir, pkg) {
  const blob = [
    pkg ? JSON.stringify(pkg.scripts || {}) : '',
    readText(path.join(dir, '.env.example')),
    readText(path.join(dir, 'vite.config.ts')),
    readText(path.join(dir, 'vite.config.js')),
  ].join('\n');
  // Word boundaries, so DB_PORT or REDIS_PORT isn't taken for the app's own port.
  const m = blob.match(/(?:--port[ =]|(?:^|[^\w])PORT\s*[=:]\s*|\bport\s*:\s*)(\d{2,5})/m);
  if (m) return +m[1];
  if (pkg) {
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    if (deps.vite) return 5173;
    if (deps.next || deps['react-scripts']) return 3000;
  }
  return null;
}

function nodeService(dir, appDir, name) {
  const pkg = readJson(path.join(dir, 'package.json'));
  if (!pkg) return null;
  const scripts = pkg.scripts || {};
  const pm = nodePackageManager(dir, appDir);
  const pick = ['dev', 'start', 'serve', 'preview'].find((s) => scripts[s]);
  let command = null;
  if (pick) command = pick === 'start' && pm === 'npm' ? 'npm start' : `${pm} run ${pick}`;
  else if (pkg.main && exists(dir, pkg.main)) command = `node ${pkg.main}`;
  else if (exists(dir, 'server.js')) command = 'node server.js';
  if (!command) return null;
  const needsInstall = (pkg.dependencies || pkg.devDependencies) && !exists(dir, 'node_modules');
  return {
    name, cwd: path.relative(appDir, dir) || '.', command,
    setup: needsInstall ? `${pm} install` : null, port: guessPort(dir, pkg),
  };
}

function pythonService(dir, appDir, name) {
  const venv = ['.venv', 'venv'].find((v) => exists(dir, v, 'bin', 'python'));
  const hasReqs = exists(dir, 'requirements.txt');
  const py = venv ? `${venv}/bin/python` : hasReqs ? '.venv/bin/python' : 'python3';
  const setup = !venv && hasReqs
    ? 'python3 -m venv .venv && .venv/bin/pip install -r requirements.txt' : null;
  const base = { name, cwd: path.relative(appDir, dir) || '.', setup };
  if (exists(dir, 'manage.py')) return { ...base, command: `${py} manage.py runserver`, port: 8000 };

  const deps = (readText(path.join(dir, 'requirements.txt')) + readText(path.join(dir, 'pyproject.toml'))).toLowerCase();
  const entry = ['app/main.py', 'main.py', 'app.py', 'streamlit_app.py', 'app/app.py'].find((f) => exists(dir, f));
  if (deps.includes('fastapi') && entry) {
    return { ...base, command: `${py} -m uvicorn ${entry.replace(/\.py$/, '').replaceAll('/', '.')}:app`, port: 8000 };
  }
  if (deps.includes('streamlit') && entry) return { ...base, command: `${py} -m streamlit run ${entry}`, port: 8501 };
  if (deps.includes('flask') && entry) return { ...base, command: `${py} -m flask --app ${entry} run`, port: 5000 };
  if (entry) return { ...base, command: `${py} ${entry}`, port: null };
  return null;
}

function dirService(dir, appDir, name) {
  const rel = path.relative(appDir, dir) || '.';
  for (const script of ['run.sh', 'start.sh']) {
    if (exists(dir, script)) return { name, cwd: rel, command: `sh ${script}`, setup: null, port: null };
  }
  const proc = readText(path.join(dir, 'Procfile')).match(/^web:\s*(.+)$/m);
  if (proc) return { name, cwd: rel, command: proc[1].trim(), setup: null, port: null };
  return (
    nodeService(dir, appDir, name)
    || pythonService(dir, appDir, name)
    || (exists(dir, 'go.mod') && { name, cwd: rel, command: 'go run .', setup: null, port: null })
    || (exists(dir, 'Cargo.toml') && { name, cwd: rel, command: 'cargo run', setup: null, port: null })
    || (['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'].some((f) => exists(dir, f))
      && { name, cwd: rel, command: 'docker compose up', setup: null, port: null })
    || (exists(dir, 'index.html') && { name, cwd: rel, command: 'python3 -m http.server 8080 --bind 127.0.0.1', setup: null, port: 8080 })
    || null
  );
}

// Best guess without AI. Prefers separate service folders in a monorepo.
export function heuristicPlan(appDir) {
  const roots = serviceRoots(appDir);
  let services = roots
    .map((dir) => dirService(dir, appDir, path.basename(dir)))
    .filter(Boolean);
  if (!services.length) {
    const svc = dirService(appDir, appDir, 'app');
    services = svc ? [svc] : [];
  }
  return services.length
    ? { summary: 'Best guess from the project files, without AI.', services }
    : null;
}

// Facts that orient the agent before it reads anything.
export function facts(appDir) {
  const out = { folder: path.basename(appDir), topLevel: [], projectFiles: [], packages: {}, alreadyInstalled: [] };
  try {
    out.topLevel = fs.readdirSync(appDir)
      .filter((f) => !SKIP.has(f) && f !== '.DS_Store')
      .slice(0, 60)
      .map((f) => (isDir(path.join(appDir, f)) ? `${f}/` : f));
  } catch { /* unreadable folder: the agent will report that */ }
  for (const dir of [appDir, ...serviceRoots(appDir)]) {
    const rel = path.relative(appDir, dir) || '.';
    for (const m of MARKERS) if (exists(dir, m)) out.projectFiles.push(path.join(rel, m));
    const pkg = readJson(path.join(dir, 'package.json'));
    if (pkg) out.packages[rel] = { name: pkg.name, scripts: pkg.scripts || {}, main: pkg.main };
    // These folders are hidden from the file listing, so say plainly whether they exist.
    for (const d of ['node_modules', '.venv', 'venv']) if (exists(dir, d)) out.alreadyInstalled.push(path.join(rel, d));
  }
  return out;
}

// Short labels for the card, e.g. ["Vite", "FastAPI"].
export function stackOf(appDir) {
  const labels = new Set();
  for (const dir of [...serviceRoots(appDir), appDir]) {
    const pkg = readJson(path.join(dir, 'package.json'));
    if (pkg) {
      const deps = { ...pkg.dependencies, ...pkg.devDependencies };
      const named = [['next', 'Next.js'], ['electron', 'Electron'], ['vite', 'Vite'], ['react-scripts', 'React'], ['express', 'Express'], ['fastify', 'Fastify']]
        .find(([d]) => deps[d]);
      labels.add(named ? named[1] : 'Node');
    }
    const py = (readText(path.join(dir, 'requirements.txt')) + readText(path.join(dir, 'pyproject.toml'))).toLowerCase();
    if (py || exists(dir, 'manage.py') || exists(dir, 'main.py') || exists(dir, 'app.py')) {
      const named = [['fastapi', 'FastAPI'], ['streamlit', 'Streamlit'], ['flask', 'Flask'], ['django', 'Django']].find(([d]) => py.includes(d));
      labels.add(named ? named[1] : 'Python');
    }
    if (exists(dir, 'go.mod')) labels.add('Go');
    if (exists(dir, 'Cargo.toml')) labels.add('Rust');
    if (['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'].some((f) => exists(dir, f))) labels.add('Docker');
  }
  if (!labels.size && exists(appDir, 'index.html')) labels.add('Static site');
  return [...labels].slice(0, 3);
}

const LIKELY_HOMES = ['vibecoding', 'projects', 'code', 'dev', 'src', 'repos', 'Developer', 'work', 'workspace', 'sites', 'Documents/GitHub', 'GitHub'];

// Folders that probably hold apps, so nobody has to type a path on day one.
export function suggestions(extra = [], home = os.homedir()) {
  const seen = new Set();
  const out = [];
  for (const dir of [...LIKELY_HOMES.map((d) => path.join(home, d)), ...extra]) {
    if (seen.has(dir) || !isDir(dir)) continue;
    seen.add(dir);
    const apps = discover(dir);
    if (apps.length) out.push({ path: dir, apps });
  }
  return out;
}

// A model that forgets the install step would give a plan that crashes on first start.
// Fills it in from the project files, and only when something is clearly missing.
export function fillSetup(appDir, original) {
  const svc = splitInstallSteps(original);
  if (svc.setup) return svc;
  const dir = path.join(appDir, svc.cwd);
  const venv = svc.command.match(/^(\.?venv)\/bin\//)?.[1];
  if (venv && !exists(dir, venv, 'bin', 'python')) {
    if (exists(dir, 'requirements.txt')) return { ...svc, setup: `python3 -m venv ${venv} && ${venv}/bin/pip install -r requirements.txt` };
    if (exists(dir, 'pyproject.toml')) return { ...svc, setup: `python3 -m venv ${venv} && ${venv}/bin/pip install .` };
    return svc;
  }
  const pkg = readJson(path.join(dir, 'package.json'));
  const hasDeps = pkg && Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).length > 0;
  if (hasDeps && !exists(dir, 'node_modules') && /^(npm|pnpm|yarn|bun|npx|node)\b/.test(svc.command)) {
    return { ...svc, setup: `${nodePackageManager(dir, appDir)} install` };
  }
  return svc;
}

const INSTALL_STEP = /^(python3? -m venv\b|\S*pip3? install\b|(npm|pnpm|yarn|bun) (i|install|ci)\b|uv sync\b|poetry install\b)/;

// "npm install && npm start" would reinstall on every start. Install steps belong in setup.
export function splitInstallSteps(svc) {
  const parts = svc.command.split(/\s+&&\s+/);
  let i = 0;
  while (i < parts.length - 1 && INSTALL_STEP.test(parts[i])) i += 1;
  if (!i) return svc;
  const moved = parts.slice(0, i).join(' && ');
  const setup = svc.setup && !svc.setup.includes(moved) ? `${svc.setup} && ${moved}` : svc.setup || moved;
  return { ...svc, command: parts.slice(i).join(' && '), setup };
}
