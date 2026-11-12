// Clues read from the facts, and the doctor that may look at project files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diagnose } from '../../server/agent.js';
import { crashClues, describeLeftovers, stopClues } from '../../server/investigate.js';
import { tempDir, write } from '../helpers.js';

const svc = (over) => ({ name: 'web', command: 'npm start', status: 'crashed', exitCode: 1, ports: [], ...over });

test('crash clues name the usual suspects', () => {
  const undeclared = crashClues({ service: svc(), logs: "Error: Cannot find module 'express'\n at x", declared: 'react' });
  assert.match(undeclared[0], /"express".*doesn't list it/);
  assert.match(crashClues({ service: svc(), logs: "Cannot find module '@scope/pkg/sub'", declared: '@scope/pkg' })[0], /"@scope\/pkg" isn't installed/);
  assert.match(crashClues({ service: svc(), logs: "ModuleNotFoundError: No module named 'fastapi'" })[0], /"fastapi" isn't installed/);
  assert.match(crashClues({ service: svc(), logs: "Cannot find module './routes'" })[0], /own file/);
  assert.match(crashClues({ service: svc({ exitCode: 127 }), logs: 'zsh: command not found: vite' }).join(), /command itself was not found/);
  assert.match(crashClues({ service: svc({ exitCode: null, error: 'Killed by SIGKILL.' }), logs: '' }).join(), /low on memory/);
  assert.match(crashClues({ service: svc(), logs: 'Error: connect ECONNREFUSED 127.0.0.1:5432' }).join(), /port 5432 \(usually PostgreSQL\)/);
  assert.match(crashClues({ service: svc(), logs: 'Error: listen EADDRINUSE: address already in use :::3000' }).join(), /already in use/);
  assert.match(crashClues({ service: svc({ portTakenBy: { pid: 9, name: 'node' }, expectedPort: 3000 }), logs: '' })[0], /3000 is held by node \(pid 9\)/);
  assert.match(crashClues({ service: svc(), logs: 'Missing environment variable OPENAI_API_KEY' }).join(), /OPENAI_API_KEY/);
  assert.match(crashClues({ service: svc({ status: 'running', waitingForPort: true, expectedPort: 8000 }), logs: '' }).join(), /never opened port 8000/);
  assert.match(crashClues({ service: svc({ status: 'running', expectedPort: 8000, ports: [8001] }), logs: '' }).join(), /opened port 8001, not 8000/);
  assert.deepEqual(crashClues({ service: svc(), logs: 'all good' }), []);
});

test('stop clues and leftovers read plainly', () => {
  const problem = {
    leftovers: [
      { pid: 5, name: 'node', command: 'node server.js', cwd: '/a', ports: [3000], parent: { pid: 4, name: 'pm2' }, ageSec: 1, canStop: false, reason: 'It started again after the stop. Its parent, pm2 (pid 4), runs outside this app and restarts it.' },
      { container: 'abc', name: 'db', ports: [5432], canStop: true, reason: 'A Docker container from this folder is still running.' },
    ],
  };
  const clues = stopClues(problem);
  assert.ok(clues.some((c) => /docker compose down/.test(c)));
  assert.ok(clues.some((c) => /pm2 \(pid 4\)/.test(c)));
  const text = describeLeftovers(problem);
  assert.match(text, /pid 5 node on port 3000, parent pm2 \(pid 4\)/);
  assert.match(text, /container db on port 5432/);
  assert.deepEqual(stopClues(null), []);
});

const scripted = (replies, seen) => ({
  models: () => Promise.resolve([{ name: 'm', sizeGb: 5, tools: true }]),
  chat: (args) => { seen.push(args); return Promise.resolve(replies.shift()); },
});
const call = (name, args) => ({ content: '', tool_calls: [{ function: { name, arguments: args } }] });

test('the doctor can read project files, but not secrets, and must answer in the end', async (t) => {
  const root = write(tempDir(t), { 'package.json': '{"scripts":{"start":"node x.js"}}', '.env': 'KEY=hush' });
  const seen = [];
  const steps = [];
  const out = await diagnose({
    ollama: scripted([call('read_file', { path: 'package.json' }), call('read_file', { path: '.env' }), { content: 'What happened: x\nFix: y' }], seen),
    model: 'm', appName: 'cute', appDir: root, service: svc(), logs: 'boom', clues: ['A clue.'], onStep: (s) => steps.push(s),
  });
  assert.equal(out.text, 'What happened: x\nFix: y');
  assert.deepEqual(out.read, ['package.json'], 'a refused read is not counted');
  const tools = seen.at(-1).messages.filter((m) => m.role === 'tool').map((m) => m.content);
  assert.match(tools[0], /node x\.js/);
  assert.match(tools[1], /secrets/);
  assert.doesNotMatch(tools.join(), /hush/);
  assert.match(seen[0].messages[1].content, /Clues Vibarium found:\n- A clue\./);
  assert.ok(seen[0].tools.every((tl) => tl.function.name !== 'submit_plan'));
  assert.deepEqual(steps, ['Reading package.json', 'Reading .env']);

  // A model that only ever calls tools gets a last turn without them.
  const loopSeen = [];
  const loop = Array.from({ length: 5 }, () => call('list_dir', { path: '.' }));
  const stuck = await diagnose({
    ollama: scripted([...loop, { content: 'Fix: z' }], loopSeen), model: 'm', appName: 'a', appDir: root, kind: 'stop', service: svc(), logs: '', leftovers: '- pid 1 x',
  });
  assert.equal(stuck.text, 'Fix: z');
  assert.equal(loopSeen.at(-1).tools, undefined);
  assert.match(loopSeen[0].messages[0].content, /kept running/);
  assert.match(loopSeen[0].messages[1].content, /Still running after the stop:\n- pid 1 x/);
});
