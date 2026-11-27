import type { ElementTarget } from "@browser-control-mcp/common/server-messages";
import { sweepEase } from "./sweep-ease";

export const REF_ATTRIBUTE = "data-bcm-ref";

export function jsValue(value: unknown): string {
  return JSON.stringify(value ?? null);
}

export const MAX_ROOT_DEPTH = 5;

// A cross-origin frame throws on contentDocument and stays out of the walk. That is the
// browser's own boundary, not a bug to route around.
export const ROOT_WALKER_SOURCE = `
function __bcmRoots(start) {
  var roots = [];
  var seen = new Set();
  function walk(root, depth) {
    if (!root || depth > ${MAX_ROOT_DEPTH} || seen.has(root)) { return; }
    seen.add(root);
    roots.push(root);
    // A frame has no light-DOM children, so a walk that starts on one reaches nothing at all.
    if (root.tagName === 'IFRAME' || root.tagName === 'FRAME') {
      var own = null;
      try { own = root.contentDocument; } catch (err) { own = null; }
      if (own) { walk(own, depth + 1); }
    }
    if (root.shadowRoot) { walk(root.shadowRoot, depth + 1); }
    var nodes = root.querySelectorAll('*');
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      if (node.shadowRoot) { walk(node.shadowRoot, depth + 1); }
      var tag = node.tagName;
      if (tag === 'IFRAME' || tag === 'FRAME') {
        var inner = null;
        try { inner = node.contentDocument; } catch (err) { inner = null; }
        if (inner) { walk(inner, depth + 1); }
      }
    }
  }
  walk(start || document, 0);
  return roots;
}

function __bcmUnreachableFrames(scope, walked) {
  var roots = walked || __bcmRoots(scope);
  var out = [];
  for (var i = 0; i < roots.length; i++) {
    if (!roots[i].querySelectorAll) { continue; }
    var frames = roots[i].querySelectorAll('iframe,frame');
    for (var f = 0; f < frames.length; f++) {
      var inner = null;
      try { inner = frames[f].contentDocument; } catch (err) { inner = null; }
      if (inner) { continue; }
      var el = frames[f];
      var rect = { width: 0, height: 0 };
      try { rect = el.getBoundingClientRect(); } catch (err) { rect = { width: 0, height: 0 }; }
      var src = '';
      try { src = el.src || el.getAttribute('src') || ''; } catch (err) { src = ''; }
      var entry = {
        src: src,
        width: Math.round(rect.width || 0),
        height: Math.round(rect.height || 0)
      };
      var name = el.getAttribute('name') || el.getAttribute('title') || el.getAttribute('id') || '';
      if (name) { entry.name = name.slice(0, 80); }
      if (!entry.width || !entry.height) { entry.hidden = true; }
      out.push(entry);
    }
  }
  return out;
}

function __bcmFrameLabel(root) {
  if (root === document) { return ''; }
  // An anchor carries its own .host, so the element case has to be settled before that is read.
  if (root.nodeType === 1) {
    var owner = root.getRootNode ? root.getRootNode() : null;
    if (owner && owner !== root && owner.nodeType !== 1) { return __bcmFrameLabel(owner); }
    return '';
  }
  var host = root.host;
  if (host && host.tagName) { return 'shadow:' + host.tagName.toLowerCase(); }
  var frame = root.defaultView && root.defaultView.frameElement;
  if (!frame) { return 'frame'; }
  var name = frame.getAttribute('name') || frame.getAttribute('id') || frame.getAttribute('src') || '';
  if (name.length > 80) { name = name.slice(0, 80) + '...'; }
  return name ? 'frame:' + name : 'frame';
}
`;

export const RESOLVER_SOURCE = `
function __bcmMemory() {
  if (!window.__bcmRefs) { window.__bcmRefs = new Map(); }
  return window.__bcmRefs;
}

function __bcmRefIndex() {
  if (!window.__bcmRefOf) { window.__bcmRefOf = new WeakMap(); }
  return window.__bcmRefOf;
}

function __bcmRemember(ref, el) {
  __bcmMemory().set(ref, new WeakRef(el));
  __bcmRefIndex().set(el, ref);
}

function __bcmRecall(ref) {
  var held = __bcmMemory().get(ref);
  return held ? held.deref() : undefined;
}

function __bcmRefFor(el) {
  var ref = __bcmRefIndex().get(el);
  return ref && __bcmRecall(ref) === el ? ref : null;
}

function __bcmSeedRefs(floor) {
  if ((window.__bcmRefSeq || 0) < floor) { window.__bcmRefSeq = floor; }
}

// The counter climbs and never restarts within a document, so a number the sweep frees is not
// handed to a second element: a ref the caller still holds goes stale instead of moving.
function __bcmMintRef() {
  window.__bcmRefSeq = (window.__bcmRefSeq || 0) + 1;
  return 'e' + window.__bcmRefSeq;
}

function __bcmSweepRefs() {
  var memory = __bcmMemory();
  var dead = [];
  memory.forEach(function (held, ref) {
    var el = held.deref();
    if (!el || !el.isConnected) { dead.push(ref); }
  });
  for (var i = 0; i < dead.length; i++) { memory.delete(dead[i]); }
}

function __bcmForget(ref) {
  if (ref) { __bcmMemory().delete(ref); }
}

function __bcmQueryAll(selector, start, walked) {
  var roots = walked || __bcmRoots(start);
  var found = [];
  for (var i = 0; i < roots.length; i++) {
    var matches = roots[i].querySelectorAll(selector);
    for (var j = 0; j < matches.length; j++) { found.push(matches[j]); }
  }
  return found;
}

function __bcmResolve(target) {
  if (target && target.ref) {
    var ref = String(target.ref);
    // The stamp is an attribute, so a page that copies markup copies the ref with it. The element
    // behind a ref is remembered as well, and a copy cannot inherit that.
    var known = __bcmRecall(ref);
    if (known) {
      if (known.isConnected && known.getAttribute('${REF_ATTRIBUTE}') === ref) { return known; }
      throw new Error('The element behind ref "' + ref + '" has left the page. Refs are stamped by page-snapshot and are dropped when the page re-renders or navigates, so take a fresh snapshot and retry.');
    }
    var byRef = __bcmQueryAll('[${REF_ATTRIBUTE}="' + ref.replace(/"/g, '') + '"]');
    if (byRef.length === 1) { return byRef[0]; }
    if (byRef.length > 1) {
      throw new Error('Ref "' + ref + '" is stamped on ' + byRef.length + ' elements, which is what a page that copies markup carrying a ref leaves behind. Take a fresh snapshot and retry.');
    }
    throw new Error('No element carries ref "' + ref + '" any more. Refs are stamped by page-snapshot and are dropped when the page re-renders or navigates, so take a fresh snapshot and retry.');
  }
  if (target && target.selector) {
    var matches;
    try {
      matches = __bcmQueryAll(target.selector);
    } catch (err) {
      throw new Error('Invalid CSS selector "' + target.selector + '": ' + err.message);
    }
    var index = target.index || 0;
    if (matches.length === 0) {
      throw new Error('No element matches the selector "' + target.selector + '"');
    }
    if (index >= matches.length) {
      throw new Error('The selector "' + target.selector + '" matched ' + matches.length + ' element(s), so index ' + index + ' is out of range');
    }
    return matches[index];
  }
  throw new Error('Provide either a ref from a page-snapshot or a CSS selector');
}

// A rect from inside a frame is measured against that frame's viewport, while everything that
// consumes one - the capture rect, the scroll goal, the fixed overlay - lives in the top document.
function __bcmRect(el) {
  var r = el.getBoundingClientRect();
  var top = r.top;
  var left = r.left;
  var win = el.ownerDocument && el.ownerDocument.defaultView;
  while (win && win !== window) {
    var frame = null;
    try { frame = win.frameElement; } catch (err) { frame = null; }
    if (!frame) { break; }
    var fr = frame.getBoundingClientRect();
    top += fr.top + (frame.clientTop || 0);
    left += fr.left + (frame.clientLeft || 0);
    win = frame.ownerDocument && frame.ownerDocument.defaultView;
  }
  return { top: top, left: left, width: r.width, height: r.height };
}

function __bcmLabelText(label) {
  var copy = label.cloneNode(true);
  var fields = copy.querySelectorAll('input, select, textarea');
  for (var i = 0; i < fields.length; i++) { fields[i].remove(); }
  return (copy.textContent || '').replace(/\\s+/g, ' ').trim();
}

function __bcmLabelledBy(el) {
  var ids = (el.getAttribute('aria-labelledby') || '').split(/\\s+/);
  var root = el.getRootNode();
  var parts = [];
  for (var i = 0; i < ids.length; i++) {
    var named = ids[i] && root.getElementById ? root.getElementById(ids[i]) : null;
    if (named) { parts.push((named.textContent || '').trim()); }
  }
  return parts.join(' ');
}

function __bcmLabel(el) {
  var tag = el.tagName.toLowerCase();
  var labels = el.labels || [];
  var buttonValue = tag === 'input' && /^(submit|button|reset)$/i.test(el.getAttribute('type') || '') ? el.value : '';
  var text = (el.getAttribute('aria-label') || __bcmLabelledBy(el) || (labels.length ? __bcmLabelText(labels[0]) : '') ||
    el.getAttribute('title') || el.getAttribute('placeholder') || el.getAttribute('alt') || (el.innerText || '').trim() ||
    buttonValue || el.getAttribute('name') || '').replace(/\\s+/g, ' ').trim();
  if (text.length > 60) { text = text.slice(0, 60) + '...'; }
  return text ? tag + ' "' + text + '"' : tag;
}

function __bcmScroll() {
  var doc = document.scrollingElement || document.documentElement;
  var height = Math.round(doc.scrollHeight);
  var seen = Math.round(doc.clientHeight || window.innerHeight || 0);
  return { scrollY: Math.round(doc.scrollTop), scrollHeight: height, scrollMax: Math.max(0, height - seen) };
}
`;

export const SWEEP_EASE_SOURCE = `
var __bcmSweepEase = ${sweepEase.toString()};
`;

export const SCROLL_ANCHOR_SOURCE = `
function __bcmScrollToAnchor(el, smooth) {
  if (typeof el.scrollIntoView === 'function') {
    try { el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (err) { el.scrollIntoView(); }
  }
  var doc = document.scrollingElement || document.documentElement;
  var viewportHeight = window.innerHeight || document.documentElement.clientHeight;
  var goal = Math.max(0, Math.min(
    window.scrollY + __bcmRect(el).top - viewportHeight / 3,
    Math.max(0, doc.scrollHeight - viewportHeight)
  ));
  if (Math.abs(goal - window.scrollY) > 1) {
    if (smooth) {
      window.scrollTo({ top: goal, behavior: 'smooth' });
    } else {
      window.scrollTo(0, goal);
    }
  }
}
`;

export const VISIBILITY_SOURCE = `
function __bcmVisible(el) {
  var rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) { return false; }
  if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') { return false; }
  if (__bcmInClosedDetails(el)) { return false; }
  // Elements from a frame belong to another document, and the top window's getComputedStyle
  // rejects them.
  var view = el.ownerDocument && el.ownerDocument.defaultView;
  var style = view ? view.getComputedStyle(el) : null;
  if (!style) { return false; }
  if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') { return false; }
  return __bcmWithinPage(el, rect, view);
}

// Firefox gives the content of a closed details boxes of its full size; only rendering is skipped.
function __bcmInClosedDetails(el) {
  var parent = el.parentElement;
  for (var d = parent && parent.closest('details:not([open])'); d; d = d.parentElement && d.parentElement.closest('details:not([open])')) {
    var summary = d.querySelector(':scope > summary');
    if (!summary || !summary.contains(el)) { return true; }
  }
  return false;
}

// A rect is measured against the viewport, so it goes negative for anything the page has merely
// scrolled past. Only a box the page parked outside the document itself is beyond reach.
function __bcmWithinPage(el, rect, view) {
  if (!view) { return true; }
  var root = el.ownerDocument.documentElement;
  if (!root) { return true; }
  var left = rect.left + (view.scrollX || 0);
  var top = rect.top + (view.scrollY || 0);
  if (left + rect.width <= 0 || top + rect.height <= 0) { return false; }
  if (left >= Math.max(root.scrollWidth || 0, view.innerWidth || 0)) { return false; }
  return true;
}
`;

export const PAGE_READ_SOURCE = `
function __bcmFlatText(el, limit) {
  var raw = el.getAttribute('aria-label') || el.innerText || el.textContent || '';
  raw = raw.replace(/\\s+/g, ' ').trim();
  return raw.length > limit ? raw.slice(0, limit) + '...' : raw;
}

function __bcmOnScreen(el) {
  var rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) { return false; }
  var view = el.ownerDocument && el.ownerDocument.defaultView;
  var style = view ? view.getComputedStyle(el) : null;
  if (!style) { return false; }
  return style.visibility !== 'hidden' && style.display !== 'none';
}

function __bcmPanelFor(el) {
  var controls = el.getAttribute('aria-controls');
  if (!controls) { return null; }
  var doc = el.ownerDocument;
  var ids = controls.split(/\\s+/);
  for (var i = 0; i < ids.length; i++) {
    var panel = ids[i] && doc.getElementById ? doc.getElementById(ids[i]) : null;
    if (panel) { return panel; }
  }
  return null;
}

// Only frame documents are added: a shadow root's text already rides the host's innerText.
function __bcmReadRoots(scope, walked) {
  var roots = walked || __bcmRoots(scope);
  var out = [scope];
  for (var i = 0; i < roots.length; i++) {
    var root = roots[i];
    if (root !== scope && root.nodeType === 9 && root !== document && root.body) { out.push(root.body); }
  }
  return out;
}

function __bcmReadText(scope) {
  var roots = __bcmReadRoots(scope);
  var parts = [scope.innerText || ''];
  for (var i = 1; i < roots.length; i++) {
    var text = roots[i].innerText || '';
    if (!text) { continue; }
    var label = __bcmFrameLabel(roots[i].ownerDocument) || 'frame';
    parts.push('[' + label + ']\\n' + text);
  }
  return parts.join('\\n\\n');
}

function __bcmCollapsed(scope, limit, walked) {
  var found = [];
  if (!scope || !scope.querySelectorAll) { return found; }
  var roots = __bcmReadRoots(scope, walked);

  for (var r = 0; r < roots.length && found.length < limit; r++) {
    var root = roots[r];
    if (!root.querySelectorAll) { continue; }

    var closed = [];
    if (root.matches && root.matches('details:not([open])')) { closed.push(root); }
    var nested = root.querySelectorAll('details:not([open])');
    for (var d = 0; d < nested.length; d++) {
      var details = nested[d];
      var parent = details.parentElement;
      // A closed details inside another closed one is already covered by the outer entry.
      if (parent && parent.closest && parent.closest('details:not([open])')) { continue; }
      closed.push(details);
    }

    for (var c = 0; c < closed.length && found.length < limit; c++) {
      var summary = closed[c].querySelector('summary');
      if (summary && !__bcmOnScreen(summary)) { continue; }
      var summaryLength = summary ? summary.textContent.length : 0;
      found.push({
        label: summary ? __bcmFlatText(summary, 120) : '',
        kind: 'details',
        chars: Math.max(0, closed[c].textContent.length - summaryLength)
      });
    }

    var toggles = root.querySelectorAll('[aria-expanded="false"],[role="tab"][aria-selected="false"],[aria-controls]');
    for (var t = 0; t < toggles.length && found.length < limit; t++) {
      var toggle = toggles[t];
      if (toggle.tagName.toLowerCase() === 'summary') { continue; }
      if (toggle.closest && toggle.closest('details:not([open])')) { continue; }
      if (!__bcmOnScreen(toggle)) { continue; }

      var expanded = toggle.getAttribute('aria-expanded');
      var selected = toggle.getAttribute('aria-selected');
      if (expanded === 'true' || selected === 'true') { continue; }

      var panel = __bcmPanelFor(toggle);
      // Without aria-expanded the only proof of a collapse is a panel this control names and
      // the page does not show; a control with neither says nothing.
      if (expanded !== 'false' && !panel) { continue; }
      if (panel && __bcmOnScreen(panel)) { continue; }

      var kind = toggle.getAttribute('role') === 'tab' || selected === 'false' ? 'tab' : 'expandable';
      var entry = { label: __bcmFlatText(toggle, 120), kind: kind };
      if (panel) { entry.chars = panel.textContent.length; }
      found.push(entry);
    }
  }

  return found;
}
`;

const VALUE_SETTER_SOURCE = `
function __bcmSetValue(el, value) {
  var proto = Object.getPrototypeOf(el);
  var descriptor = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
  if (descriptor && descriptor.set) {
    descriptor.set.call(el, value);
  } else {
    el.value = value;
  }
}

function __bcmNotify(el) {
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function __bcmSubmitOwner(el) {
  var form = el.form || (el.closest ? el.closest('form') : null);
  if (!form) { return false; }
  if (typeof form.requestSubmit === 'function') {
    form.requestSubmit();
  } else {
    form.submit();
  }
  return true;
}

var __BCM_LEGACY_CODES = {
  Backspace: 8, Tab: 9, Enter: 13, Escape: 27, ' ': 32,
  PageUp: 33, PageDown: 34, End: 35, Home: 36,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46
};

function __bcmCodeName(key) {
  if (key.length !== 1) { return key; }
  if (key === ' ') { return 'Space'; }
  if (/[a-zA-Z]/.test(key)) { return 'Key' + key.toUpperCase(); }
  if (/[0-9]/.test(key)) { return 'Digit' + key; }
  return '';
}

function __bcmLegacyCode(key) {
  if (Object.prototype.hasOwnProperty.call(__BCM_LEGACY_CODES, key)) {
    return __BCM_LEGACY_CODES[key];
  }
  if (key.length === 1) { return key.toUpperCase().charCodeAt(0); }
  return 0;
}

function __bcmKeyEvents(el, key, modifiers) {
  var legacy = __bcmLegacyCode(key);
  var init = {
    key: key,
    code: __bcmCodeName(key),
    keyCode: legacy,
    which: legacy,
    charCode: 0,
    bubbles: true,
    cancelable: true,
    composed: true,
    view: el.ownerDocument ? el.ownerDocument.defaultView : window,
    ctrlKey: modifiers.indexOf('Control') !== -1,
    shiftKey: modifiers.indexOf('Shift') !== -1,
    altKey: modifiers.indexOf('Alt') !== -1,
    metaKey: modifiers.indexOf('Meta') !== -1
  };
  var allowed = el.dispatchEvent(new KeyboardEvent('keydown', init));
  if (allowed && key.length === 1) {
    var press = {};
    for (var name in init) { press[name] = init[name]; }
    press.charCode = key.charCodeAt(0);
    press.keyCode = key.charCodeAt(0);
    press.which = key.charCodeAt(0);
    el.dispatchEvent(new KeyboardEvent('keypress', press));
  }
  el.dispatchEvent(new KeyboardEvent('keyup', init));
  return allowed;
}
`;

const CLICK_DISPATCH_SOURCE = `
function __bcmPointerInit(el, buttonIndex, modifiers) {
  var rect = el.getBoundingClientRect();
  var mods = modifiers || [];
  return {
    bubbles: true,
    cancelable: true,
    view: window,
    clientX: rect.left + rect.width / 2,
    clientY: rect.top + rect.height / 2,
    button: buttonIndex,
    buttons: buttonIndex === 0 ? 1 : buttonIndex === 1 ? 4 : 2,
    ctrlKey: mods.indexOf('Control') !== -1,
    shiftKey: mods.indexOf('Shift') !== -1,
    altKey: mods.indexOf('Alt') !== -1,
    metaKey: mods.indexOf('Meta') !== -1
  };
}

function __bcmDispatchHover(el) {
  __bcmScrollToAnchor(el, false);
  var pointerInit = __bcmPointerInit(el, 0, []);
  pointerInit.buttons = 0;
  el.dispatchEvent(new PointerEvent('pointerover', pointerInit));
  el.dispatchEvent(new PointerEvent('pointerenter', pointerInit));
  el.dispatchEvent(new MouseEvent('mouseover', pointerInit));
  el.dispatchEvent(new MouseEvent('mouseenter', pointerInit));
  el.dispatchEvent(new PointerEvent('pointermove', pointerInit));
  el.dispatchEvent(new MouseEvent('mousemove', pointerInit));
}

function __bcmDispatchClick(el, buttonIndex, clickCount, modifiers) {
  __bcmScrollToAnchor(el, false);
  var pointerInit = __bcmPointerInit(el, buttonIndex, modifiers);

  if (typeof el.focus === 'function') {
    try { el.focus({ preventScroll: true }); } catch (err) { /* focus is best effort */ }
  }

  el.dispatchEvent(new MouseEvent('mouseover', pointerInit));
  el.dispatchEvent(new MouseEvent('mousemove', pointerInit));
  el.dispatchEvent(new MouseEvent('mousedown', pointerInit));
  el.dispatchEvent(new MouseEvent('mouseup', pointerInit));

  var plain = !pointerInit.ctrlKey && !pointerInit.shiftKey && !pointerInit.altKey && !pointerInit.metaKey;
  if (buttonIndex === 0) {
    for (var i = 0; i < clickCount; i++) {
      // el.click() cannot carry modifier keys, and a modified click must not run the plain
      // default action (a link would navigate the tab instead of opening a new one).
      if (plain) { el.click(); } else { el.dispatchEvent(new MouseEvent('click', pointerInit)); }
    }
    if (clickCount > 1) {
      el.dispatchEvent(new MouseEvent('dblclick', pointerInit));
    }
  } else if (buttonIndex === 2) {
    el.dispatchEvent(new MouseEvent('contextmenu', pointerInit));
  } else {
    el.dispatchEvent(new MouseEvent('auxclick', pointerInit));
  }
}
`;

export const ELEMENT_RESOLVER_SOURCE = `
${ROOT_WALKER_SOURCE}
${RESOLVER_SOURCE}
`;

export function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

const LIB_SOURCE = `
${ELEMENT_RESOLVER_SOURCE}
${VISIBILITY_SOURCE}
${SCROLL_ANCHOR_SOURCE}
${PAGE_READ_SOURCE}
${VALUE_SETTER_SOURCE}
${CLICK_DISPATCH_SOURCE}
`;

const LIB_NAMES = Array.from(
  LIB_SOURCE.matchAll(/^function (__bcm\w+)\(/gm),
  (match) => match[1]
);

export const LIB_VERSION = fnv1a(LIB_SOURCE);

export const NEEDS_PREFIX = "__bcmNeeds:";

export function needsOf(results: unknown): "lib" | "overlay" | null {
  if (!Array.isArray(results) || results.length !== 1) {
    return null;
  }
  if (results[0] === `${NEEDS_PREFIX}lib`) {
    return "lib";
  }
  if (results[0] === `${NEEDS_PREFIX}overlay`) {
    return "overlay";
  }
  return null;
}

export const LIB_INSTALL_CODE = `(function () { window.__bcmLib = (function () {
${LIB_SOURCE}
 return { v: ${jsValue(LIB_VERSION)}, ${LIB_NAMES.map((name) => `${name}: ${name}`).join(", ")} }; })(); })();`;

// Must be the first statement of a builder: a sentinel return has to leave no side effect behind.
export function libPrelude(need: "lib" | "overlay", extraMissing = ""): string {
  return `var __bcmL; try { __bcmL = window.__bcmLib; if (!__bcmL || __bcmL.v !== ${jsValue(LIB_VERSION)}${extraMissing}) { __bcmL = null; } } catch (e) { __bcmL = null; } if (!__bcmL) { return ${jsValue(NEEDS_PREFIX + need)}; } var ${LIB_NAMES.map((name) => `${name} = __bcmL.${name}`).join(", ")};`;
}

export const RESOLVER_PRELUDE = libPrelude("lib");

export function isElementTargeted(target?: ElementTarget): boolean {
  return !!(target && (target.ref || target.selector));
}

export function targetLiteral(target: ElementTarget): string {
  return jsValue({
    ref: target.ref,
    selector: target.selector,
    index: target.index,
  });
}
