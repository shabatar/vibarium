// A scripted stand-in for Ollama, so the AI flows are repeatable and need no real model.
import http from 'node:http';

const toolCall = (name, args) => ({ role: 'assistant', content: '', tool_calls: [{ function: { name, arguments: args } }] });
const say = (content) => ({ role: 'assistant', content });

function planFor(facts) {
  const scripts = facts.packages?.['.']?.scripts || {};
  const script = ['dev', 'start'].find((s) => scripts[s]);
  return {
    summary: `A little app called ${facts.folder}.`,
    services: [{ name: 'web', cwd: '.', command: script === 'start' ? 'npm start' : `npm run ${script}` }],
  };
}

function reply(body) {
  const { messages, tools } = body;
  const system = messages[0]?.content || '';
  const last = messages.at(-1);

  if (system.includes('how to run a local software project')) {
    const facts = JSON.parse(messages[1].content.match(/Project facts:\n([\s\S]*?)\n\n/)[1]);
    if (last.role === 'tool') return toolCall('submit_plan', planFor(facts));
    return toolCall('read_file', { path: 'package.json' });
  }
  if (system.startsWith('You help someone')) {
    if (tools && last.role !== 'tool') return toolCall('read_file', { path: 'package.json' });
    return say('What happened: the bot needs a package that is missing.\nFix: add it and try again.');
  }
  if (tools) {
    if (last.role === 'tool') return say(`Done. ${last.content}`);
    const stop = last.content.match(/^stop (.+)$/i);
    if (stop) return toolCall('stop_app', { app: stop[1] });
    return say('Everything looks fine.');
  }
  return say('The bot needs a package that is missing. Add it and try again.');
}

export async function startFakeOllama() {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/tags') {
      res.end(JSON.stringify({ models: [{ name: 'test-model', size: 5e9, capabilities: ['tools'] }] }));
      return;
    }
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => res.end(JSON.stringify({ message: reply(JSON.parse(raw)) })));
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
}
