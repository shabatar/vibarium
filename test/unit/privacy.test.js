// Stops personal details and secrets from reaching the repository.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const SKIP = new Set(['node_modules', '.git', 'coverage', 'package-lock.json']);
const THIS_FILE = path.relative(ROOT, import.meta.filename);

function sourceFiles(dir = ROOT) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (SKIP.has(entry.name)) return [];
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(full) : [full];
  });
}

test('no source file mentions this machine, this user, or their home folder', () => {
  const { username } = os.userInfo();
  const home = os.homedir();
  for (const file of sourceFiles()) {
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!text.includes(username), `${path.relative(ROOT, file)} mentions the username`);
    assert.ok(!text.includes(home), `${path.relative(ROOT, file)} mentions the home folder`);
    assert.ok(!text.includes(os.hostname()), `${path.relative(ROOT, file)} mentions the machine name`);
  }
});

test('no source file contains anything shaped like a real secret', () => {
  const secret = /\b(ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|sk-[A-Za-z0-9]{32,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{20,})\b|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
  for (const file of sourceFiles()) {
    if (path.relative(ROOT, file) === THIS_FILE) continue;
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), secret, path.relative(ROOT, file));
  }
});

test('.gitignore keeps private and generated files out', () => {
  const ignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  for (const pattern of ['node_modules/', 'coverage/', '.env', 'vibarium-config*.json', '*.log']) {
    assert.ok(ignore.includes(pattern), `.gitignore should cover ${pattern}`);
  }
});
