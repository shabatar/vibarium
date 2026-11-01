// Reading app logs. Apps write to these files directly, so they keep logging even when
// Vibarium isn't running.
import fs from 'node:fs';
import { stripAnsi } from './system.js';

const STREAM_INTERVAL_MS = 500;
const MAX_STREAM_CHUNK = 1024 * 1024;

function readRange(file, start, length) {
  const buf = Buffer.alloc(length);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buf, 0, length, start);
  } finally {
    fs.closeSync(fd);
  }
  return stripAnsi(buf.toString('utf8'));
}

export function tailLog(file, bytes) {
  try {
    const { size } = fs.statSync(file);
    const length = Math.min(size, bytes);
    return readRange(file, size - length, length);
  } catch {
    return '';
  }
}

// Calls onChunk with new output as it appears. Returns a function that stops watching.
export function followLog(file, onChunk) {
  let offset = 0;
  try { offset = fs.statSync(file).size; } catch { /* no output yet */ }
  const timer = setInterval(() => {
    try {
      const { size } = fs.statSync(file);
      if (size < offset) offset = 0; // the log was trimmed or cleared
      if (size === offset) return;
      const length = Math.min(size - offset, MAX_STREAM_CHUNK);
      const chunk = readRange(file, offset, length);
      offset += length;
      onChunk(chunk);
    } catch { /* the file can vanish between checks; the next one sorts it out */ }
  }, STREAM_INTERVAL_MS);
  return () => clearInterval(timer);
}
