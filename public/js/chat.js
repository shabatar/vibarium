// The Ask box.
import { critter } from './critter.js';
import { $, morph } from './dom.js';
import { esc } from './format.js';
import { api, isUp, prefs, ui } from './state.js';

function chatChips() {
  const { apps } = ui.state;
  const chips = [];
  const crashed = apps.find((a) => a.status === 'crashed');
  if (crashed) chips.push(`Why did ${crashed.name} crash?`);
  if (apps.length) chips.push("What's running?");
  if (apps.some(isUp)) chips.push('Stop everything');
  const asleep = apps.find((a) => a.approved && !isUp(a));
  if (asleep) chips.push(`Start ${asleep.name}`);
  return chips.slice(0, 4);
}

export function renderChat() {
  const log = $('chatLog');
  const hasChat = ui.chat.length > 0 || ui.chatBusy;
  log.hidden = !hasChat;
  const waited = ui.chatBusy && Date.now() - ui.chatStarted > 6000;
  const html = (ui.chat.length && !ui.chatBusy ? '<div class="chat-head" data-k="head"><button class="tiny" data-act="clear-chat">Clear</button></div>' : '')
    + ui.chat.map((m, i) => `<div class="bubble ${m.role === 'user' ? 'user' : m.role === 'err' ? 'err' : 'bot'}" data-k="m${i}">${esc(m.content)}${m.did?.length ? `<span class="did">${m.did.map((d) => `${d.ok === false ? '✗' : '✓'} ${esc(d.result)}`).join('<br>')}</span>` : ''}</div>`).join('')
    + (ui.chatBusy ? `<div class="bubble bot thinking" data-k="think" aria-label="Thinking"><i>•</i><i>•</i><i>•</i>${waited ? '<small>The first reply takes longer while the model loads.</small>' : ''}</div>` : '');
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 30;
  morph(log, html);
  if (atEnd) log.scrollTop = log.scrollHeight;

  const chips = !hasChat && ui.chatFocused && ui.state.ollama.online ? chatChips() : [];
  const box = $('chatChips');
  box.hidden = !chips.length;
  morph(box, chips.map((c) => `<button type="button" class="chip-btn" data-act="chat-chip" data-text="${esc(c)}">${esc(c)}</button>`).join(''));

  $('chatSend').disabled = ui.chatBusy;
  const online = ui.state.ollama.online;
  $('chatInput').disabled = !online && ui.loaded;
  const example = ui.state.apps[0]?.name || 'my-app';
  $('chatInput').placeholder = !online && ui.loaded ? 'Chat needs Ollama. Start it in Settings.' : `Ask: “start ${example} and stop everything else”`;
  const mood = ui.chatBusy ? 'reviewing' : 'running';
  if ($('chatCritter').dataset.mood !== mood) {
    $('chatCritter').innerHTML = critter('vibarium-helper', mood);
    $('chatCritter').dataset.mood = mood;
  }
}

export async function sendChat(text) {
  const history = ui.chat.filter((m) => m.role !== 'err').map(({ role, content }) => ({ role, content }));
  ui.chat.push({ role: 'user', content: text });
  ui.chatBusy = true;
  ui.chatStarted = Date.now();
  renderChat();
  try {
    const out = await api('POST', 'chat', { message: text, history });
    ui.chat.push({ role: 'assistant', content: out.reply, did: out.did });
  } catch (err) {
    ui.chat.push({ role: 'err', content: err.message });
  } finally {
    ui.chatBusy = false;
    ui.chat = ui.chat.slice(-20);
    prefs.set('chat', ui.chat);
    renderChat();
    if (!ui.openId) $('chatInput').focus();
  }
}
