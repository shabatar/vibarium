// Patches the page in place, so focus, text selection and animations survive updates.

export const $ = (id) => document.getElementById(id);


function patch(a, b) {
  if (a.nodeType !== 1) {
    if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue;
    return;
  }
  if (a.hasAttribute('data-keep') && b.hasAttribute('data-keep')) return;
  for (const { name } of [...a.attributes]) {
    if (!b.hasAttribute(name) && name !== 'open') a.removeAttribute(name);
  }
  for (const { name, value } of [...b.attributes]) {
    if (a.getAttribute(name) !== value) a.setAttribute(name, value);
  }
  if (a.tagName === 'INPUT' && a.type === 'checkbox' && document.activeElement !== a) a.checked = b.hasAttribute('checked');
  patchChildren(a, b);
}

function patchChildren(a, b) {
  const keyed = new Map();
  for (const c of a.children) if (c.hasAttribute('data-k')) keyed.set(c.getAttribute('data-k'), c);
  let cur = a.firstChild;
  for (const n of [...b.childNodes]) {
    const k = n.nodeType === 1 ? n.getAttribute('data-k') : null;
    let match = null;
    if (k !== null) match = keyed.get(k) || null;
    else if (cur && cur.nodeType === n.nodeType && cur.nodeName === n.nodeName && !(cur.nodeType === 1 && cur.hasAttribute('data-k'))) match = cur;
    if (match) {
      if (match === cur) cur = cur.nextSibling;
      else a.insertBefore(match, cur);
      patch(match, n);
    } else {
      a.insertBefore(n, cur);
    }
  }
  while (cur) {
    const next = cur.nextSibling;
    a.removeChild(cur);
    cur = next;
  }
}

export function morph(el, html) {
  const holder = document.createElement('div');
  holder.innerHTML = html;
  patchChildren(el, holder);
}
