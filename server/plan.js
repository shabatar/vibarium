// Checks a run plan, whoever wrote it. The model's output is never trusted as is:
// anything wrong here goes back to it as an error message it can fix.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const clean = (s) => (typeof s === 'string' ? s.trim() : '');

function resolveInside(root, rel) {
  const full = path.resolve(root, rel || '.');
  try {
    const real = fs.realpathSync(full);
    return real === root || real.startsWith(`${root}${path.sep}`) ? real : null;
  } catch {
    return null;
  }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

const PM_COMMANDS = new Set(['install', 'i', 'ci', 'add', 'remove', 'run', 'exec', 'dlx', 'x', 'create', 'workspace', 'workspaces', 'why', 'link', 'init', 'global']);

// The package.json script a command runs, when that's certain. Flags and workspace forms
// like "pnpm --filter web dev" return null, because they aren't about this package.json.
function scriptName(command) {
  const explicit = command.match(/^(?:npm|pnpm|yarn|bun)\s+run\s+(?:--?\S+\s+)*([\w:.-]+)/);
  if (explicit) return explicit[1];
  if (/^npm\s+(start|test)\b/.test(command)) return command.match(/^npm\s+(\w+)/)[1];
  const shorthand = command.match(/^(?:pnpm|yarn|bun)\s+(\w[\w:-]*)(?:\s|$)/);
  return shorthand && !PM_COMMANDS.has(shorthand[1]) ? shorthand[1] : null;
}

function checkCommand(cwdAbs, command) {
  const pkg = readJson(path.join(cwdAbs, 'package.json'));
  const script = scriptName(command);
  if (script && pkg && !pkg.scripts?.[script]) {
    return `"${command}": package.json has no "${script}" script. It has: ${Object.keys(pkg.scripts || {}).join(', ') || 'none'}.`;
  }
  const file = command.match(/^(?:node|sh|bash|python3?|\.?\.?\/?[\w./-]*python3?)\s+([\w./-]+\.(?:js|mjs|cjs|sh|py))\b/);
  if (file && !fs.existsSync(path.join(cwdAbs, file[1]))) return `"${command}": ${file[1]} does not exist in that folder.`;
  const direct = command.match(/^(\.\/[\w./-]+)/);
  if (direct && !fs.existsSync(path.join(cwdAbs, direct[1]))) return `"${command}": ${direct[1]} does not exist in that folder.`;
  return null;
}

// Returns { plan } or { errors }.
export function validatePlan(appDir, raw) {
  let root;
  try {
    root = fs.realpathSync(appDir);
  } catch {
    return { errors: ["The app's folder can't be found."] };
  }
  const errors = [];
  const list = Array.isArray(raw?.services) ? raw.services : [];
  if (!list.length) errors.push('services must be a non-empty list.');
  const services = [];
  const names = new Set();

  list.forEach((s, i) => {
    const command = clean(s?.command);
    if (!command) { errors.push(`services[${i}].command is empty.`); return; }
    if (command.includes('\n')) { errors.push(`services[${i}].command must be one line.`); return; }
    const cwd = clean(s.cwd) || '.';
    const cwdAbs = resolveInside(root, cwd);
    if (!cwdAbs) { errors.push(`services[${i}].cwd "${cwd}" is not a folder inside the app.`); return; }
    const problem = checkCommand(cwdAbs, command);
    if (problem) errors.push(problem);
    if (/^(echo|printf|true|false|exit|:)\b/.test(command)) {
      errors.push(`"${command}" doesn't start anything. Give the real start command, and put any worries in concerns.`);
    }

    let name = clean(s.name).toLowerCase().replace(/[^\w.-]+/g, '-') || `service-${i + 1}`;
    while (names.has(name)) name += '-2';
    names.add(name);

    const port = s.port == null || s.port === '' ? null : Number(s.port);
    if (port !== null && !(Number.isInteger(port) && port > 0 && port < 65536)) {
      errors.push(`services[${i}].port "${s.port}" is not a valid port.`);
      return;
    }
    const setup = clean(s.setup) || null;
    if (setup?.includes('\n')) { errors.push(`services[${i}].setup must be one line.`); return; }
    services.push({ name, cwd: path.relative(root, cwdAbs) || '.', command, setup, port });
  });

  if (errors.length) return { errors };
  const concerns = clean(raw.concerns).slice(0, 400) || null;
  return { plan: { summary: clean(raw.summary).slice(0, 400), concerns, services } };
}

// Things worth a second look before approving. Plain words, since the reader may not
// know what every flag means.
const FLAGS = [
  [/\bsudo\b/, 'warn', 'Asks for admin rights (sudo).'],
  [/\brm\s+-\w*[rf]/, 'warn', 'Deletes files (rm).'],
  [/\b(curl|wget)\b[^|\n]*\|\s*(ba|z)?sh\b/, 'warn', 'Downloads code and runs it straight away.'],
  [/0\.0\.0\.0/, 'warn', 'Other devices on your network could reach it (0.0.0.0).'],
  [/(?:^|[\s;&(])pip3?\s+install|break-system-packages/m, 'warn', 'Installs Python packages system-wide, outside this project.'],
  [/\b(npm|pnpm|yarn)\s+(i|install|add)\s+(-g|--global)\b|\bbrew\s+install\b/, 'warn', 'Installs a tool on your whole computer.'],
  [/\beval\b|base64\s+(-d|--decode)/, 'warn', 'Runs generated or hidden code.'],
  [/\.ssh\b|\.aws\b|\bsecurity\s+find-/, 'warn', 'Touches your credentials.'],
  [/\b(pkill|killall)\b|\bkill\s+-/, 'warn', 'Can stop other programs.'],
  [/\bgit\s+push\b|\bdeploy\b|\bpublish\b/, 'warn', 'May publish something outside your computer.'],
  [/<redacted>/, 'warn', 'A secret was removed from this when it was exported. Edit the plan to put it back.'],
];

const SCRIPT_SHOWN = 4000;
const SCRIPT_SCANNED = 256 * 1024;

// Identifies what a plan would run, so a person only ever approves the plan they saw.
export function planHash(plan) {
  const parts = (plan?.services || []).map((s) => [s.name, s.cwd, s.command, s.setup || null, s.port ?? null]);
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}

export function setupLooksDone(dir, setup) {
  if (!setup) return true;
  if (/\b(npm|pnpm|yarn|bun)\b.*\b(install|i|ci)\b/.test(setup)) return fs.existsSync(path.join(dir, 'node_modules'));
  if (/\b(venv|pip|uv sync|poetry install)\b/.test(setup)) return ['.venv', 'venv'].some((v) => fs.existsSync(path.join(dir, v)));
  return false;
}

function readScript(cwdAbs, command) {
  const m = (command || '').match(/^(?:(?:ba|z)?sh\s+)?(\.{0,2}\/?[\w./-]+\.sh)\b/);
  if (!m) return null;
  try {
    const text = fs.readFileSync(path.join(cwdAbs, m[1]), 'utf8');
    return { file: m[1], text, tooLong: text.length > SCRIPT_SCANNED };
  } catch {
    return null;
  }
}

// Adds what a person needs to judge a plan: what a shorthand really runs, the scripts
// behind it, and anything risky. Runs on every plan, whoever wrote it. Scripts are checked
// in full, even though only the start of each is shown.
export function annotate(appDir, svc) {
  const cwdAbs = path.join(appDir, svc.cwd);
  const pkg = readJson(path.join(cwdAbs, 'package.json'));
  const name = scriptName(svc.command);
  const resolves = (name && pkg?.scripts?.[name]) || null;
  const found = [readScript(cwdAbs, svc.command), readScript(cwdAbs, svc.setup)].filter(Boolean);
  const haystack = [svc.command, svc.setup, resolves, ...found.map((s) => s.text.slice(0, SCRIPT_SCANNED))].filter(Boolean).join('\n');
  const flags = FLAGS.filter(([re]) => re.test(haystack)).map(([, level, text]) => ({ level, text }));
  if (found.some((s) => s.tooLong)) flags.push({ level: 'warn', text: 'A script here is too long to check in full. Read it yourself.' });
  if (found.length) flags.push({ level: 'info', text: 'Runs a script. Anything it calls in turn is not checked.' });
  if (svc.setup && /\b(install|ci|sync|add)\b/.test(svc.setup) && !svc.setupDone) {
    flags.push({ level: 'info', text: 'Downloads and installs packages the first time it runs.' });
  }
  const scripts = found.map((s) => ({
    file: s.file,
    text: s.text.length > SCRIPT_SHOWN ? `${s.text.slice(0, SCRIPT_SHOWN)}\n… (cut off)` : s.text,
  }));
  return { ...svc, resolves, scripts, flags };
}
