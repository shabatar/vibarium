// All of Vibarium's state lives in one JSON file, written atomically. The data folder
// is private to this user, because logs can hold anything an app printed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCHEMA_VERSION = 1;
const PRIVATE_DIR = 0o700;
const PRIVATE_FILE = 0o600;

export function dataDir() {
  return process.env.VIBARIUM_DATA
    || path.join(os.homedir(), 'Library', 'Application Support', 'Vibarium');
}

const defaults = () => ({
  version: SCHEMA_VERSION,
  apps: [],
  running: {},
  settings: { scoutModel: null, chatModel: null, ollamaUrl: 'http://127.0.0.1:11434' },
});

function makePrivate(target, mode) {
  try { fs.chmodSync(target, mode); } catch { /* it may have just gone away */ }
}

// Earlier versions left these readable by other accounts on the machine.
function tightenPermissions(dir) {
  makePrivate(dir, PRIVATE_DIR);
  const logs = path.join(dir, 'logs');
  if (!fs.existsSync(logs)) return;
  makePrivate(logs, PRIVATE_DIR);
  for (const app of fs.readdirSync(logs)) {
    const appDir = path.join(logs, app);
    makePrivate(appDir, PRIVATE_DIR);
    if (!fs.statSync(appDir).isDirectory()) continue;
    for (const file of fs.readdirSync(appDir)) makePrivate(path.join(appDir, file), PRIVATE_FILE);
  }
}

export class Store {
  constructor(dir = dataDir()) {
    this.dir = dir;
    this.file = path.join(dir, 'vibarium.json');
    fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR });
    tightenPermissions(dir);
    this.state = this.load();
  }

  load() {
    const base = defaults();
    if (!fs.existsSync(this.file)) return base;
    makePrivate(this.file, PRIVATE_FILE);
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!saved || !Array.isArray(saved.apps)) throw new Error('unexpected shape');
      return { ...base, ...saved, version: SCHEMA_VERSION, settings: { ...base.settings, ...saved.settings } };
    } catch (err) {
      // Never overwrite what can't be read: someone may be able to rescue it.
      const rescue = `${this.file}.corrupt-${Date.now()}`;
      fs.renameSync(this.file, rescue);
      console.error(`Vibarium could not read its data file (${err.message}). Kept it as ${rescue} and started fresh.`);
      return base;
    }
  }

  save() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: PRIVATE_FILE });
    fs.renameSync(tmp, this.file);
  }

  get apps() { return this.state.apps; }

  set apps(list) { this.state.apps = list; }

  get settings() { return this.state.settings; }

  app(id) { return this.state.apps.find((a) => a.id === id); }

  logDir(appId) {
    const dir = path.join(this.dir, 'logs', appId);
    fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR });
    return dir;
  }
}
