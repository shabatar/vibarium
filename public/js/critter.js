// Every app gets its own little critter, drawn from a hash of its name, so it looks
// the same each time. Its face shows how the app is doing.
const PALETTES = [
  ['#f4a58a', '#e0815f'], ['#f7c873', '#e3a53f'], ['#a8d5a2', '#7cb575'], ['#9fcfe0', '#6faec4'],
  ['#c9b3e6', '#a48bcb'], ['#f2a9c4', '#d97fa2'], ['#d4b896', '#b4936d'], ['#b5d6c6', '#86b5a0'],
  ['#f0b8a0', '#d48f72'], ['#b8c4ea', '#8c9cd1'],
];

function hash(s) {
  let h = 2166136261;
  for (const c of s) { h ^= c.codePointAt(0); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

const BODIES = [
  'M50 14c22 0 36 16 36 38s-14 36-36 36-36-14-36-36 14-38 36-38z',
  'M50 12c26 0 38 20 36 42-2 20-16 34-36 34S16 74 14 54c-2-22 10-42 36-42z',
  'M50 18c20-2 40 12 38 36-2 22-18 34-38 34S14 76 12 54c-2-24 18-34 38-36z',
];

const EARS = [
  (c) => `<path d="M26 28 20 8l20 10z" fill="${c}"/><path d="M74 28 80 8 60 18z" fill="${c}"/>`,
  (c) => `<circle cx="24" cy="22" r="11" fill="${c}"/><circle cx="76" cy="22" r="11" fill="${c}"/>`,
  (c) => `<ellipse cx="34" cy="14" rx="7" ry="16" fill="${c}"/><ellipse cx="66" cy="14" rx="7" ry="16" fill="${c}"/>`,
  (c) => `<path d="M50 16 C46 6 54 2 58 6" fill="none" stroke="${c}" stroke-width="4" stroke-linecap="round"/>`,
];

const INK = '#4a3a33';
const FACES = {
  // awake: open eyes that blink, and a smile
  running: `<g class="eyes"><circle cx="38" cy="50" r="5" fill="${INK}"/><circle cx="62" cy="50" r="5" fill="${INK}"/><circle cx="39.6" cy="48.4" r="1.6" fill="#fff"/><circle cx="63.6" cy="48.4" r="1.6" fill="#fff"/></g><path d="M43 62q7 7 14 0" fill="none" stroke="${INK}" stroke-width="3" stroke-linecap="round"/>`,
  // half awake: one eye open
  partial: `<circle cx="38" cy="50" r="5" fill="${INK}"/><path d="M57 50q5 4 10 0" fill="none" stroke="${INK}" stroke-width="3" stroke-linecap="round"/><path d="M45 63h10" stroke="${INK}" stroke-width="3" stroke-linecap="round"/>`,
  // asleep: closed eyes
  stopped: `<path d="M32 50q6 5 12 0M56 50q6 5 12 0" fill="none" stroke="${INK}" stroke-width="3" stroke-linecap="round"/><ellipse cx="50" cy="63" rx="3" ry="2.4" fill="${INK}"/>`,
  // waking up: wide eyes and an o mouth
  starting: `<circle cx="38" cy="50" r="6" fill="#fff"/><circle cx="62" cy="50" r="6" fill="#fff"/><circle cx="38" cy="51" r="3.5" fill="${INK}"/><circle cx="62" cy="51" r="3.5" fill="${INK}"/><ellipse cx="50" cy="64" rx="3.5" ry="4" fill="${INK}"/>`,
  // poorly: x eyes and a wobbly mouth
  crashed: `<path d="M33 45l9 9M42 45l-9 9M58 45l9 9M67 45l-9 9" stroke="${INK}" stroke-width="3" stroke-linecap="round"/><path d="M42 65q4-5 8 0t8 0" fill="none" stroke="${INK}" stroke-width="3" stroke-linecap="round"/>`,
  // thinking: eyes look sideways
  reviewing: `<g class="eyes-look"><circle cx="38" cy="50" r="6" fill="#fff"/><circle cx="62" cy="50" r="6" fill="#fff"/><circle class="pupil" cx="38" cy="50" r="3.5" fill="${INK}"/><circle class="pupil" cx="62" cy="50" r="3.5" fill="${INK}"/></g><path d="M45 64h10" stroke="${INK}" stroke-width="3" stroke-linecap="round"/>`,
  // waiting on you: hopeful eyes
  ask: `<circle cx="38" cy="50" r="6" fill="${INK}"/><circle cx="62" cy="50" r="6" fill="${INK}"/><circle cx="40" cy="47.5" r="2.2" fill="#fff"/><circle cx="64" cy="47.5" r="2.2" fill="#fff"/><path d="M45 62q5 4 10 0" fill="none" stroke="${INK}" stroke-width="3" stroke-linecap="round"/>`,
};

const FACE_FOR = {
  running: 'running', partial: 'partial', stopped: 'stopped', 'no-plan': 'stopped', starting: 'starting',
  stopping: 'stopped', crashed: 'crashed', reviewing: 'reviewing', 'needs-approval': 'ask',
};

const EXTRAS = {
  stopped: '<text class="zzz z1" x="78" y="30">z</text><text class="zzz z2" x="86" y="20">z</text>',
  stopping: '<text class="zzz z1" x="78" y="30">z</text>',
  'needs-approval': '<text class="ask-mark" x="80" y="28">?</text>',
  'no-plan': '<text class="ask-mark" x="80" y="28">?</text>',
  crashed: `<g transform="rotate(-20 72 26)"><rect x="60" y="21" width="24" height="10" rx="4" fill="#fbeee0" stroke="${INK}" stroke-width="1.5"/><path d="M70 26h4M72 24v4" stroke="#d9694f" stroke-width="1.5" stroke-linecap="round"/></g>`,
  starting: '<path class="spark s1" d="M84 22l2 5 5 2-5 2-2 5-2-5-5-2 5-2z" fill="#f7c873"/><path class="spark s2" d="M16 16l1.5 4 4 1.5-4 1.5-1.5 4-1.5-4-4-1.5 4-1.5z" fill="#f7c873"/>',
  reviewing: `<g class="glass"><circle cx="80" cy="66" r="9" fill="rgba(255,255,255,.6)" stroke="${INK}" stroke-width="3"/><path d="M86 73l7 8" stroke="${INK}" stroke-width="4" stroke-linecap="round"/></g>`,
};

export function critter(name, status = 'running') {
  const h = hash(name);
  const [body, dark] = PALETTES[h % PALETTES.length];
  const shape = BODIES[(h >>> 4) % BODIES.length];
  const ears = EARS[(h >>> 8) % EARS.length](dark);
  const key = FACE_FOR[status] || 'stopped';
  const blush = ['crashed', 'stopped', 'stopping', 'no-plan'].includes(status) ? '' : '<ellipse cx="27" cy="60" rx="6" ry="3.5" fill="#f08f7f" opacity=".45"/><ellipse cx="73" cy="60" rx="6" ry="3.5" fill="#f08f7f" opacity=".45"/>';
  return `<svg class="critter is-${status}" viewBox="0 0 100 100" aria-hidden="true"><g class="critter-body">${ears}<path d="${shape}" fill="${body}"/>${blush}${FACES[key]}</g>${EXTRAS[status] || ''}</svg>`;
}

// The little world behind each critter. Its sky is the status you can read from across
// the room: day when running, a starry night when stopped, a storm when crashed.
const SPROUTS = [
  '<path d="M40 104q-3-14 2-22" stroke="#4f8a4d" stroke-width="3" fill="none" stroke-linecap="round"/><ellipse cx="46" cy="82" rx="7" ry="3.5" transform="rotate(-30 46 82)" fill="#6aa862"/><ellipse cx="37" cy="90" rx="6" ry="3" transform="rotate(25 37 90)" fill="#6aa862"/>',
  '<path d="M38 104q1-10-3-18M44 104q0-8 4-14" stroke="#4f8a4d" stroke-width="3" fill="none" stroke-linecap="round"/><circle cx="34" cy="84" r="4" fill="#f2a9c4"/><circle cx="49" cy="88" r="3.5" fill="#f7c873"/>',
  '<ellipse cx="42" cy="99" rx="11" ry="7" fill="#9c8f82"/><ellipse cx="39" cy="97" rx="4" ry="2" fill="#b7aa9c"/>',
];
const SPROUTS_RIGHT = [
  '<path d="M278 104q2-16-3-26" stroke="#4f8a4d" stroke-width="3" fill="none" stroke-linecap="round"/><ellipse cx="270" cy="80" rx="8" ry="4" transform="rotate(35 270 80)" fill="#6aa862"/><ellipse cx="281" cy="88" rx="7" ry="3.5" transform="rotate(-30 281 88)" fill="#6aa862"/>',
  '<ellipse cx="274" cy="99" rx="14" ry="8" fill="#9c8f82"/><ellipse cx="270" cy="96" rx="5" ry="2.4" fill="#b7aa9c"/>',
  '<path d="M270 104q0-10 4-16M280 104q0-8-3-13" stroke="#4f8a4d" stroke-width="3" fill="none" stroke-linecap="round"/><circle cx="275" cy="86" r="4" fill="#c9b3e6"/>',
];
const SKY = {
  day: '<circle class="sun" cx="262" cy="26" r="13" fill="#ffe08a"/><g fill="#fff" opacity=".85"><ellipse cx="60" cy="24" rx="17" ry="6"/><ellipse cx="71" cy="20" rx="11" ry="6"/></g>',
  night: '<path d="M262 14a13 13 0 1 0 11 21 11 11 0 0 1-11-21z" fill="#f4eecb"/><g fill="#fff"><circle class="star" cx="44" cy="20" r="1.4"/><circle class="star st2" cx="82" cy="34" r="1"/><circle class="star st3" cx="130" cy="16" r="1.3"/><circle class="star" cx="196" cy="30" r="1"/><circle class="star st2" cx="228" cy="14" r="1.3"/></g>',
  dawn: '<circle cx="262" cy="50" r="16" fill="#ffd27a"/><g fill="#fff" opacity=".6"><ellipse cx="66" cy="28" rx="20" ry="5"/></g>',
  storm: '<g fill="#fff" opacity=".55"><ellipse cx="240" cy="22" rx="28" ry="9"/><ellipse cx="264" cy="18" rx="17" ry="9"/><ellipse cx="62" cy="26" rx="20" ry="7"/></g><path class="bolt" d="M250 30l-7 13h6l-4 11 11-15h-6l4-9z" fill="#ffd95e"/>',
  mist: '<g fill="#fff" opacity=".5"><ellipse cx="72" cy="26" rx="24" ry="5"/><ellipse cx="240" cy="36" rx="30" ry="6"/></g>',
};
const SKY_FOR = {
  running: 'day', partial: 'dawn', stopped: 'night', 'no-plan': 'night', starting: 'dawn', stopping: 'night',
  crashed: 'storm', reviewing: 'mist', 'needs-approval': 'dawn',
};

export const skyFor = (status) => SKY_FOR[status] || 'night';

export function scenery(name, status) {
  const h = hash(name);
  const lit = SKY_FOR[status] === 'day' || SKY_FOR[status] === 'dawn';
  return `<svg class="scenery" viewBox="0 0 320 104" preserveAspectRatio="xMidYMax slice" aria-hidden="true">
    ${SKY[skyFor(status)]}
    ${SPROUTS[(h >>> 3) % SPROUTS.length]}${SPROUTS_RIGHT[(h >>> 6) % SPROUTS_RIGHT.length]}
    <path d="M0 92q40-14 90-6t110-2 120 6v14H0z" fill="${lit ? '#86bd79' : '#5d8f5c'}"/>
    <path d="M0 98q60-8 130-3t190-2v11H0z" fill="${lit ? '#6ea864' : '#4b7a4c'}"/>
  </svg>`;
}

// A critter in a jar.
export function logo(status = 'running') {
  return `<svg viewBox="0 0 64 64" aria-hidden="true" class="jar">
    <rect x="18" y="3" width="28" height="9" rx="3.5" fill="#c8623f"/>
    <rect x="9" y="11" width="46" height="50" rx="14" fill="#cfeaf5"/>
    <path d="M9 44q23-11 46 0v3a14 14 0 0 1-14 14H23A14 14 0 0 1 9 47z" fill="#86bd79"/>
    <g transform="translate(15 15) scale(.34)">${critter('vibarium', status).replace(/^<svg[^>]*>|<\/svg>$/g, '')}</g>
    <path d="M16 20q-2 7-1 15" stroke="#fff" stroke-width="3" stroke-linecap="round" fill="none" opacity=".75"/>
  </svg>`;
}
