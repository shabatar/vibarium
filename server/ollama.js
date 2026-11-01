// Minimal Ollama client. Everything stays on this machine.
// Honours Ollama's own OLLAMA_HOST setting, which is often a bind address like 0.0.0.0:11434.
export function ollamaUrlFromEnv(value = process.env.OLLAMA_HOST) {
  if (!value) return null;
  const withScheme = /^https?:\/\//.test(value) ? value : `http://${value}`;
  try {
    const url = new URL(withScheme);
    if (url.hostname === '0.0.0.0') url.hostname = '127.0.0.1';
    if (!url.port && url.protocol === 'http:') url.port = '11434';
    return url.origin;
  } catch {
    return null;
  }
}

export class Ollama {
  constructor(getUrl) {
    this.getUrl = getUrl;
    this.thinkers = new Set();
  }

  async models() {
    const res = await fetch(`${this.getUrl()}/api/tags`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) throw new Error(`Ollama answered ${res.status}`);
    const { models } = await res.json();
    this.thinkers = new Set(models.filter((m) => (m.capabilities || []).includes('thinking')).map((m) => m.name));
    return models.map((m) => ({
      name: m.name,
      sizeGb: +(m.size / 1e9).toFixed(1),
      tools: (m.capabilities || []).includes('tools'),
      thinking: (m.capabilities || []).includes('thinking'),
    }));
  }

  async chat({ model, messages, tools, signal }) {
    const body = { model, messages, tools, stream: false, options: { temperature: 0.1, num_ctx: 16384 } };
    // Long silent deliberation makes reviews 10x slower with no better plans. gpt-oss
    // can't turn thinking off, only down.
    if (this.thinkers.has(model)) body.think = /^gpt-oss/.test(model) ? 'low' : false;
    const res = await fetch(`${this.getUrl()}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) throw new Error(`Ollama: ${(await res.text()).slice(0, 300)}`);
    return (await res.json()).message;
  }
}

// The largest tool-capable model that loads comfortably. In testing on real projects the
// small ones guessed without reading any files, so size is worth the extra wait here.
export function pickModel(models) {
  const usable = models.filter((m) => m.tools);
  const sized = usable.filter((m) => m.sizeGb >= 3 && m.sizeGb <= 30).sort((a, b) => b.sizeGb - a.sizeGb);
  return sized[0]?.name || usable[0]?.name || null;
}
