// Moving project setups between machines, or keeping them in a safe place.
//
// An exported file holds what's needed to set an app up again and nothing else: no logs,
// process ids, AI transcripts or approvals. Anything that looks like a secret in a command
// is replaced before it's written, and paths are relative to the home folder so the file
// doesn't carry a username.
//
// An imported file is treated as untrusted, however friendly it looks. It could have come
// from anyone, and it contains commands. So an import can never approve a plan.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { annotate, planHash, setupLooksDone, validatePlan } from './plan.js';

export const CONFIG_FORMAT = 'vibarium-config';
export const CONFIG_VERSION = 1;
export const REDACTED = '<redacted>';
const MAX_APPS = 500;
const MAX_NAME = 60;
const OPTIONS = ['pinned', 'autoStart', 'keepAwake'];

const SECRET_NAME = '[A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|CREDENTIALS?|AUTH)[A-Za-z0-9_]*';
const VALUE = '("[^"]*"|\'[^\']*\'|[^\\s;&|]+)';
const isReference = (value) => /^["']?\$/.test(value); // $API_KEY reads the environment, so it holds nothing

const REDACTIONS = [
  [new RegExp(`\\b(${SECRET_NAME})=${VALUE}`, 'gi'), (m, name, value) => (isReference(value) ? m : `${name}=${REDACTED}`)],
  [new RegExp(`(--?[a-z0-9-]*(?:api-?key|token|secret|password|passwd|auth)[a-z0-9-]*)([= ])${VALUE}`, 'gi'), (m, flag, sep, value) => (isReference(value) ? m : `${flag}${sep}${REDACTED}`)],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, (m, scheme) => `${scheme}${REDACTED}@`],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/g, () => `Bearer ${REDACTED}`],
  [/\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}\b/g, () => REDACTED],
  [/\b(?:ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[abprs]|npm|hf)[-_][A-Za-z0-9_-]{16,}\b/g, () => REDACTED],
  [/\bAKIA[0-9A-Z]{16}\b/g, () => REDACTED],
];

export function redact(text) {
  if (!text) return text ?? null;
  return REDACTIONS.reduce((out, [pattern, replace]) => out.replace(pattern, replace), String(text));
}

export const toPortablePath = (full, home = os.homedir()) => (
  full === home || full.startsWith(`${home}${path.sep}`) ? `~${full.slice(home.length)}` : full
);

export function fromPortablePath(portable, home = os.homedir()) {
  if (portable === '~') return home;
  return portable.startsWith('~/') ? path.join(home, portable.slice(2)) : portable;
}

function exportApp(app, home) {
  const plan = app.plan && {
    summary: redact(app.plan.summary) || '',
    concerns: redact(app.plan.concerns),
    services: app.plan.services.map((s) => ({
      name: s.name,
      cwd: s.cwd,
      command: redact(s.command),
      setup: redact(s.setup),
      port: s.port ?? null,
    })),
  };
  return {
    name: app.name,
    path: toPortablePath(app.path, home),
    options: Object.fromEntries(OPTIONS.map((k) => [k, !!app[k]])),
    plan: plan || null,
  };
}

export function buildExport(apps, { home = os.homedir(), now = new Date() } = {}) {
  return {
    format: CONFIG_FORMAT,
    version: CONFIG_VERSION,
    exportedAt: now.toISOString(),
    apps: apps.map((app) => exportApp(app, home)),
  };
}

// Checks the file's shape. Throws a message a person can act on.
export function parseConfig(raw) {
  if (raw?.format !== CONFIG_FORMAT) throw new Error("That doesn't look like a Vibarium config file.");
  if (!Number.isInteger(raw.version) || raw.version < 1) throw new Error('That config file has no valid version.');
  if (raw.version > CONFIG_VERSION) throw new Error('That config file comes from a newer Vibarium. Update this one first.');
  if (!Array.isArray(raw.apps)) throw new Error('That config file has no list of apps.');
  if (raw.apps.length > MAX_APPS) throw new Error(`That config file has more than ${MAX_APPS} apps.`);
  return raw.apps;
}

const isDirectory = (p) => {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
};

// Works out what importing one entry would do, without changing anything.
function assess(entry, index, { apps, home, isSelf }) {
  const base = { index, name: typeof entry?.name === 'string' ? entry.name.trim().slice(0, MAX_NAME) : '', path: null };
  if (typeof entry?.path !== 'string' || !entry.path || entry.path.includes('\0')) {
    return { ...base, action: 'skip', reason: 'It has no folder path.' };
  }
  const wanted = fromPortablePath(entry.path, home);
  base.path = wanted;
  base.name = base.name || path.basename(wanted);
  if (!path.isAbsolute(wanted)) return { ...base, action: 'skip', reason: "Its folder path isn't absolute." };
  if (!isDirectory(wanted)) return { ...base, action: 'skip', reason: "That folder doesn't exist on this computer." };

  const real = fs.realpathSync(wanted);
  base.path = real;
  if (isSelf(real)) return { ...base, action: 'skip', reason: 'Vibarium cannot manage itself.' };

  const existing = apps.find((a) => a.path === real);
  let plan = null;
  let planProblem = null;
  if (entry.plan != null) {
    const checked = validatePlan(real, entry.plan);
    if (checked.errors) {
      planProblem = checked.errors[0];
    } else {
      plan = checked.plan;
      plan.services = plan.services.map((s) => annotate(real, {
        ...s, setupDone: setupLooksDone(path.join(real, s.cwd), s.setup),
      }));
    }
  }
  const unchanged = existing?.plan && plan && planHash(existing.plan) === planHash(plan);
  return {
    ...base,
    action: existing ? (plan && !unchanged ? 'update' : 'keep') : 'add',
    appId: existing?.id || null,
    plan,
    planProblem,
    options: entry.options && typeof entry.options === 'object' ? entry.options : {},
  };
}

export function assessConfig(raw, context) {
  return parseConfig(raw).map((entry, i) => assess(entry, i, context));
}

// The preview shown before anything happens. Includes the flags that plan review shows.
export const describeAssessment = (item) => ({
  index: item.index,
  name: item.name,
  path: item.path,
  action: item.action,
  reason: item.reason || null,
  planProblem: item.planProblem || null,
  concerns: item.plan?.concerns || null,
  services: (item.plan?.services || []).map((s) => ({
    name: s.name, cwd: s.cwd, command: s.command, setup: s.setup, port: s.port, flags: s.flags,
  })),
});

export function applyOptions(app, options) {
  for (const key of OPTIONS) if (key in options) app[key] = !!options[key];
}
