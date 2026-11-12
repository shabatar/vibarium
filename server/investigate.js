// Clues about why an app failed, read straight from the facts with no AI. They show up
// even when Ollama is off, and they give the AI a head start when it is on.

const WELL_KNOWN_PORTS = {
  5432: 'PostgreSQL', 3306: 'MySQL', 6379: 'Redis', 27017: 'MongoDB', 11434: 'Ollama', 9200: 'Elasticsearch', 5672: 'RabbitMQ', 8080: 'another local server',
};

const firstMatch = (text, re) => text.match(re)?.[1];

// What a crashed, blocked or silent service's state and log suggest. Most specific first.
export function crashClues({ service, logs = '', declared = null }) {
  const clues = [];
  const add = (text) => { if (!clues.includes(text)) clues.push(text); };
  const code = service.exitCode;

  const portInUse = /EADDRINUSE|address already in use|port \d+ is (already )?in use|Errno 48/i.test(logs);
  if (service.portTakenBy) {
    add(`Port ${service.expectedPort} is held by ${service.portTakenBy.appName || service.portTakenBy.name} (pid ${service.portTakenBy.pid}).`);
  } else if (portInUse) {
    add('The log says its port was already in use when it started.');
  }

  const missingNode = firstMatch(logs, /Cannot find (?:module|package) '([^']+)'/) || firstMatch(logs, /ERR_MODULE_NOT_FOUND[^\n]*'([^']+)'/);
  const missingPy = firstMatch(logs, /No module named '?([\w.]+)'?/);
  const missing = missingNode || missingPy;
  if (missing && !missing.startsWith('.') && !missing.startsWith('/')) {
    const pkg = missing.startsWith('@') ? missing.split('/').slice(0, 2).join('/') : missing.split(/[/.]/)[0];
    const isDeclared = declared && declared.split(', ').includes(pkg);
    if (missingNode && declared && !isDeclared) add(`It needs the package "${pkg}", but the project doesn't list it as a dependency.`);
    else add(`The package "${pkg}" isn't installed. The install step may not have run, or ran in a different environment.`);
  } else if (missing) {
    add(`It can't find its own file ${missing}. A path in the code or the command is probably wrong.`);
  }

  if (code === 127 || /command not found|not found: \S+|No such file or directory.*\b(bin|venv)\b/i.test(logs)) {
    add('The command itself was not found. A tool may not be installed, or the install step (like creating .venv) has not run.');
  }
  if (code === 126 || /permission denied|EACCES/i.test(logs)) add('Something was not allowed: a script is not executable, or it tried to use a file or port it may not use.');
  if (code === 137 || service.error === 'Killed by SIGKILL.') add('It was killed outright (SIGKILL), usually because the Mac ran low on memory or another program stopped it.');
  if (code === 143 || code === 130) add('It was stopped by a signal from outside, not by its own error.');

  const refused = [...logs.matchAll(/ECONNREFUSED[^\n]*?:(\d{2,5})|Connection refused[^\n]*?(?:port\s*|:)(\d{2,5})/gi)].map((m) => +(m[1] || m[2]));
  for (const port of new Set(refused)) {
    add(`It tried to reach something on port ${port}${WELL_KNOWN_PORTS[port] ? ` (usually ${WELL_KNOWN_PORTS[port]})` : ''} and nothing answered. That needs to be running first.`);
  }

  const envVar = firstMatch(logs, /(?:environment variable|env var)\s+['"`]?([A-Z][A-Z0-9_]{2,})/i)
    || firstMatch(logs, /KeyError: '([A-Z][A-Z0-9_]{2,})'/)
    || firstMatch(logs, /\b([A-Z][A-Z0-9_]{2,}) (?:is not set|is required|must be set|is missing)/);
  if (envVar) add(`It expects the setting ${envVar}, which isn't set. It usually belongs in a .env file.`);

  if (/Unsupported engine|requires (?:Node(?:\.js)?|node) (?:version )?[>=^~]|ERR_REQUIRE_ESM|python_requires|requires Python/i.test(logs)) {
    add('The project wants a different version of Node or Python than the one that ran it.');
  }
  if (/ENOENT[^\n]*'([^']+)'/.test(logs) && !missing) add(`A file it expects is missing: ${firstMatch(logs, /ENOENT[^\n]*'([^']+)'/)}.`);

  if (service.waitingForPort) {
    add(`It's running but never opened port ${service.expectedPort}. It may use a different port, wait for something first, or have stalled.`);
  } else if (service.expectedPort && service.ports?.length && !service.ports.includes(service.expectedPort)) {
    add(`It opened port ${service.ports.join(', ')}, not ${service.expectedPort} as the plan says. The plan's port may be wrong.`);
  }
  return clues;
}

// What the leftovers of a stop have in common, in a sentence or two.
export function stopClues(problem) {
  const clues = [];
  const left = problem?.leftovers || [];
  if (left.some((l) => l.container)) clues.push('A Docker container is still up. Stopping its compose project (docker compose down) or its restart policy is the usual fix.');
  if (left.some((l) => l.parent?.name === 'launchd' && l.ageSec != null && l.ageSec < 30)) {
    clues.push('Something came back under launchd right after the stop. Check `launchctl list` and `brew services list` for an entry that restarts it.');
  }
  const keepers = [...new Set(left.filter((l) => l.pid && !l.canStop && /restarts it/.test(l.reason)).map((l) => `${l.parent.name} (pid ${l.parent.pid})`))];
  if (keepers.length) clues.push(`Kept alive by ${keepers.join(', ')}, which runs outside the app. Stop that first.`);
  if (left.some((l) => /another user/.test(l.reason))) clues.push('Some of it runs as another user, so only that user or sudo can stop it.');
  if (left.some((l) => /ignored both/.test(l.reason))) clues.push('Something ignored even a hard kill. That only happens when it is stuck in the system; it usually ends by itself or after a restart of the Mac.');
  return clues;
}

// The leftovers as lines the AI and people can read.
export function describeLeftovers(problem) {
  return (problem?.leftovers || []).map((l) => (l.container
    ? `- container ${l.name}${l.ports?.length ? ` on port ${l.ports.join(', ')}` : ''}: ${l.reason}`
    : `- pid ${l.pid} ${l.name}${l.ports?.length ? ` on port ${l.ports.join(', ')}` : ''}, parent ${l.parent.name} (pid ${l.parent.pid}), folder ${l.cwd || 'unknown'}, running ${l.ageSec}s\n  command: ${l.command}\n  ${l.reason}`)).join('\n');
}
