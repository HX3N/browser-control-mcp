import type { ElementTarget } from "@browser-control-mcp/common/server-messages";
import { sweepEase } from "./sweep-ease";

export const REF_ATTRIBUTE = "data-bcm-ref";

export function jsValue(value: unknown): string {
  return JSON.stringify(value ?? null);
}

export const MAX_ROOT_DEPTH = 5;

// The snapshot walk does not consult computed display for this: it costs a style flush per element.
export const BLOCK_TAGS = [
  "address", "article", "aside", "blockquote", "dd", "details", "dialog", "div", "dl", "dt",
  "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6",
  "header", "hr", "li", "main", "nav", "ol", "p", "pre", "section", "table", "tbody", "tfoot",
  "thead", "tr", "ul", "br", "legend", "caption", "menu", "option", "optgroup",
];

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
      // The one tie to a frame read on its own: after a redirect its address is no longer the src.
      var entry = {
        src: src,
        frameId: browser.runtime.getFrameId(el),
        width: Math.round(rect.width || 0),
        height: Math.round(rect.height || 0)
      };
      var name = el.getAttribute('name') || el.getAttribute('title') || el.getAttribute('id') || '';
      if (name) { entry.name = name.slice(0, 80); }
      if (!entry.width || !entry.height || !__bcmVisible(el)) { entry.hidden = true; }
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
      throw new Error('The element behind ref "' + ref + '" has left the page. Refs are stamped by read-page and are dropped when the page re-renders or navigates, so read the page again and retry.');
    }
    var byRef = __bcmQueryAll('[${REF_ATTRIBUTE}="' + ref.replace(/"/g, '') + '"]');
    if (byRef.length === 1) { return byRef[0]; }
    if (byRef.length > 1) {
      throw new Error('Ref "' + ref + '" is stamped on ' + byRef.length + ' elements, which is what a page that copies markup carrying a ref leaves behind. Read the page again and retry.');
    }
    throw new Error('No element carries ref "' + ref + '" any more. Refs are stamped by read-page and are dropped when the page re-renders or navigates, so read the page again and retry.');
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
  throw new Error('Provide either a ref from read-page or a CSS selector');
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
var __bcmBlockTags = new Set(${jsValue(BLOCK_TAGS)});
var __bcmPass = null;

// Verdicts are kept for one synchronous pass only, so the cache never holds elements past it.
function __bcmBeginPass() {
  var pass = {};
  ['style', 'visible', 'painted', 'closed', 'drawn', 'clipper', 'edges', 'reach', 'page'].forEach(function (kind) {
    pass[kind] = new WeakMap();
  });
  __bcmPass = pass;
  Promise.resolve().then(function () { if (__bcmPass === pass) { __bcmPass = null; } });
}

function __bcmOnce(kind, el, judge) {
  if (!__bcmPass) { return judge(el); }
  var cache = __bcmPass[kind];
  if (cache.has(el)) { return cache.get(el); }
  var verdict = judge(el);
  cache.set(el, verdict);
  return verdict;
}

// Elements from a frame belong to another document, and the top window's getComputedStyle
// rejects them.
function __bcmStyleOf(el) {
  return __bcmOnce('style', el, __bcmComputedStyle);
}

function __bcmComputedStyle(el) {
  var view = el.ownerDocument && el.ownerDocument.defaultView;
  return view ? view.getComputedStyle(el) : null;
}

function __bcmFlatParent(node) {
  if (node.assignedSlot) { return node.assignedSlot; }
  if (node.parentElement) { return node.parentElement; }
  var root = node.parentNode;
  return root && root.nodeType === 11 && root.host ? root.host : null;
}

function __bcmEmptyClipPath(el, value) {
  var shape = /^(inset|circle|ellipse|polygon)\\((.*)\\)$/.exec(value || '');
  if (!shape) { return false; }
  if (shape[1] === 'polygon') {
    var points = shape[2].split(',').map(function (point) { return point.trim(); });
    if (points[0] === 'nonzero' || points[0] === 'evenodd') { points.shift(); }
    return points.length > 0 && points.every(function (point) { return point === points[0]; });
  }
  var parts = shape[2].split(/(?:^|\\s)(?:round|at)\\s/)[0].trim().split(/\\s+/);
  var zero = function (part) { return /^0(\\.0+)?(px|%)?$/.test(part); };
  if (shape[1] === 'circle') { return zero(parts[0]); }
  if (shape[1] === 'ellipse') { return parts.slice(0, 2).some(zero); }
  if (parts.length > 4 || !parts.every(function (part) { return /^-?\\d*\\.?\\d+(px|%)?$/.test(part); })) { return false; }
  var top = parts[0];
  var right = parts[1] || top;
  var bottom = parts[2] || top;
  var left = parts[3] || right;
  var box = el.getBoundingClientRect();
  var span = function (part, size) { return /%$/.test(part) ? parseFloat(part) * size / 100 : parseFloat(part); };
  return span(top, box.height) + span(bottom, box.height) >= box.height ||
    span(left, box.width) + span(right, box.width) >= box.width;
}

// An auto edge parses to NaN, which leaves its pair not empty.
function __bcmEmptyClip(style) {
  if (style.position !== 'absolute' && style.position !== 'fixed') { return false; }
  var rect = /^rect\\((.*)\\)$/.exec(style.clip || '');
  if (!rect) { return false; }
  var edges = rect[1].trim().split(/[\\s,]+/).map(parseFloat);
  return edges[2] - edges[0] <= 0 || edges[1] - edges[3] <= 0;
}

function __bcmPaintedOut(el) {
  return __bcmOnce('painted', el, function () {
    var style = __bcmStyleOf(el);
    // display:contents has no box for any of these to apply to.
    if (style && style.display !== 'contents' &&
        (parseFloat(style.opacity) < 0.02 || /opacity\\(0%?\\)/.test(style.filter || '') ||
        __bcmEmptyClipPath(el, style.clipPath) || __bcmEmptyClip(style))) { return true; }
    var up = __bcmFlatParent(el);
    if (!up) { return false; }
    var above = __bcmStyleOf(up);
    return (!!above && above.contentVisibility === 'hidden') || __bcmPaintedOut(up);
  });
}

function __bcmClipsAxis(overflow) {
  return !!overflow && overflow !== 'visible';
}

// The overflow of html and body goes to the viewport.
function __bcmClips(el, style) {
  var tag = el.tagName.toLowerCase();
  if (tag === 'html' || tag === 'body' || style.display === 'inline' || style.display === 'contents') { return false; }
  return __bcmClipsAxis(style.overflowX) || __bcmClipsAxis(style.overflowY);
}

function __bcmContains(style, position) {
  return (position === 'absolute' && !!style.position && style.position !== 'static') ||
    [style.transform, style.translate, style.rotate, style.scale, style.perspective, style.filter, style.backdropFilter]
      .some(function (value) { return !!value && value !== 'none'; }) ||
    /transform|translate|rotate|scale|perspective|filter/.test(style.willChange || '') ||
    /paint|layout|strict|content/.test(style.contain || '') || style.contentVisibility === 'auto';
}

// A fixed body is a scroll lock, so neither it nor the root pins what it holds to the viewport.
function __bcmPositionOf(el, style) {
  var tag = el.tagName.toLowerCase();
  return style.position === 'fixed' && (tag === 'body' || tag === 'html') ? 'static' : style.position;
}

// Follows the containing blocks, so an absolute or fixed box escapes the overflow of what it skips.
function __bcmFindClipper(el) {
  var own = __bcmStyleOf(el);
  var position = own ? __bcmPositionOf(el, own) : '';
  var parent = __bcmFlatParent(el);
  if (parent && position !== 'absolute' && position !== 'fixed') {
    return __bcmClips(parent, __bcmStyleOf(parent)) ? { by: parent } : __bcmClipper(parent);
  }
  for (var up = parent; up; up = __bcmFlatParent(up)) {
    var style = __bcmStyleOf(up);
    if (!style) { continue; }
    if ((position === 'absolute' || position === 'fixed') && !__bcmContains(style, position)) { continue; }
    if (__bcmClips(up, style)) { return { by: up }; }
    position = __bcmPositionOf(up, style);
  }
  return { by: null, pinned: position === 'fixed' };
}

function __bcmClipper(el) {
  return __bcmOnce('clipper', el, __bcmFindClipper);
}

function __bcmReadEdges(clipper) {
  var style = __bcmStyleOf(clipper);
  var box = clipper.getBoundingClientRect();
  return {
    box: box,
    empty: (__bcmClipsAxis(style.overflowX) && clipper.clientWidth <= 1) ||
      (__bcmClipsAxis(style.overflowY) && clipper.clientHeight <= 1),
    left: box.left - clipper.scrollLeft,
    top: box.top - clipper.scrollTop,
    rtl: style.direction === 'rtl'
  };
}

function __bcmOutOfReach(el, rect, inside) {
  var own = inside ? __bcmStyleOf(el) : null;
  var found = own && __bcmClips(el, own) ? { by: el } : __bcmClipper(el);
  var clipper = found.by;
  if (!clipper) { return !__bcmWithinPage(el, rect, found.pinned); }
  var edges = __bcmOnce('edges', clipper, __bcmReadEdges);
  if (edges.empty || (!edges.rtl && rect.left + rect.width <= edges.left) || rect.top + rect.height <= edges.top) {
    return true;
  }
  return __bcmOnce('reach', clipper, function () { return __bcmOutOfReach(clipper, edges.box); });
}

function __bcmJudgeVisible(el) {
  var rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) { return false; }
  if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') { return false; }
  if (__bcmInClosedDetails(el)) { return false; }
  if (el.ownerDocument !== document && !__bcmFrameShown(el)) { return false; }
  var style = __bcmStyleOf(el);
  if (!style) { return false; }
  if (style.visibility === 'hidden' || style.display === 'none') { return false; }
  var frame = el.tagName === 'IFRAME' || el.tagName === 'FRAME';
  if ((frame || el.tagName === 'IMG' || el.tagName === 'VIDEO') && style.contentVisibility === 'hidden') { return false; }
  // A frame's border gives it a size even when there is no room left inside it.
  if (frame && (el.clientWidth <= 1 || el.clientHeight <= 1)) { return false; }
  return !__bcmPaintedOut(el) && !__bcmOutOfReach(el, rect);
}

function __bcmVisible(el) {
  return __bcmOnce('visible', el, __bcmJudgeVisible);
}

// The frame element is judged in its own document, so a frame further out is reached from there.
function __bcmFrameShown(el) {
  var view = el.ownerDocument && el.ownerDocument.defaultView;
  var frame = null;
  try { frame = view && view.frameElement; } catch (err) { frame = null; }
  return !frame || __bcmVisible(frame);
}

function __bcmClearColor(color) {
  return color === 'transparent' || /^rgba\\((?:[^,]+,){3}\\s*0(\\.0+)?\\)$/.test(color || '') ||
    /\\/\\s*0(\\.0+)?%?\\s*\\)$/.test(color || '');
}

function __bcmClippedToText(el) {
  for (var at = el; at; at = __bcmFlatParent(at)) {
    var style = __bcmStyleOf(at);
    if (style && /\\btext\\b/.test(style.backgroundClip || style.webkitBackgroundClip || '')) { return true; }
  }
  return false;
}

function __bcmInHiddenDetails(holder) {
  if (holder.tagName === 'DETAILS' && !holder.open) { return true; }
  for (var at = holder; at; at = at.getRootNode().host) {
    if (__bcmInClosedDetails(at)) { return true; }
  }
  return false;
}

function __bcmDrawsText(parent) {
  var style = __bcmStyleOf(parent);
  if (!style) { return false; }
  if (style.visibility === 'hidden' || style.visibility === 'collapse' || style.display === 'none') { return false; }
  if (__bcmPaintedOut(parent) || style.contentVisibility === 'hidden') { return false; }
  if (parent.ownerDocument !== document && !__bcmFrameShown(parent)) { return false; }
  return !__bcmClearColor(style.webkitTextFillColor || style.color) ||
    (!!style.textShadow && style.textShadow !== 'none') || __bcmClippedToText(parent);
}

function __bcmTextShown(node) {
  var parent = __bcmFlatParent(node);
  if (!parent || __bcmOnce('closed', node.parentElement || parent, __bcmInHiddenDetails) ||
      !__bcmOnce('drawn', parent, __bcmDrawsText)) { return false; }
  if (!/\\S/.test(node.nodeValue)) { return true; }
  var range = node.ownerDocument.createRange();
  if (typeof range.getBoundingClientRect !== 'function') { return true; }
  range.selectNodeContents(node);
  var rect = range.getBoundingClientRect();
  return rect.width > 0 && rect.height >= 2 && !__bcmOutOfReach(parent, rect, true);
}

function __bcmFlatChildren(el) {
  if (el.shadowRoot) { return el.shadowRoot.childNodes; }
  var assigned = el.assignedNodes ? el.assignedNodes() : [];
  return assigned.length ? assigned : el.childNodes;
}

// One formatter for every read: a text wait compares its lines from one sample to the next.
function __bcmShownText(el, unshown) {
  var lines = [];
  var line = '';
  var preformatted = false;
  function keeps(style) {
    var space = (style && style.whiteSpace) || '';
    return space.indexOf('pre') === 0 || space === 'break-spaces';
  }
  function end(evenIfEmpty) {
    if (!preformatted) { line = line.trim(); }
    if (line || evenIfEmpty) { lines.push(line); }
    line = '';
    preformatted = false;
  }
  function write(node) {
    var parent = __bcmFlatParent(node);
    if (keeps(parent && __bcmStyleOf(parent))) {
      node.nodeValue.split('\\n').forEach(function (part, i) {
        if (i) { end(true); }
        if (part) { line += part; preformatted = true; }
      });
      return;
    }
    var text = node.nodeValue.replace(/\\s+/g, ' ');
    line += !line || /\\s$/.test(line) ? text.replace(/^ /, '') : text;
  }
  function walk(node) {
    if (node.nodeType === 3) {
      if (!/\\S/.test(node.nodeValue) || __bcmTextShown(node)) { write(node); }
      else if (unshown) { unshown(node.nodeValue); }
      return;
    }
    if (node.nodeType !== 1) { return; }
    var tag = node.tagName.toLowerCase();
    if (/^(script|style|noscript|template|textarea|iframe|frame)$/.test(tag)) { return; }
    var style = __bcmStyleOf(node);
    var display = style ? style.display : '';
    if (display === 'none') { return; }
    // An option has no box of its own, so a shown select stands for all of them.
    if (tag === 'select') {
      if (__bcmVisible(node)) {
        end(false);
        Array.prototype.forEach.call(node.options, function (option) {
          var optionStyle = __bcmStyleOf(option);
          if (optionStyle && optionStyle.display === 'none') { return; }
          line = option.text;
          end(false);
        });
      }
      return;
    }
    if (tag === 'br') { end(keeps(style)); return; }
    var cell = display === 'table-cell' || (!display && (tag === 'td' || tag === 'th'));
    var block = !cell && (display ? !/^(inline|contents)/.test(display) : __bcmBlockTags.has(tag));
    if (block) { end(false); }
    if (cell && line) { line = line.replace(/ +$/, '') + '\\t'; }
    __bcmFlatChildren(node).forEach(walk);
    if (block) { end(false); }
  }
  walk(el);
  end(false);
  return lines.join('\\n').replace(/\\s+$/, '');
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

// A scroll lock fixes the body and shifts it up instead, while scrollY reads zero.
function __bcmReadPage(doc) {
  var view = doc.defaultView;
  var root = doc.documentElement;
  if (!view || !root) { return null; }
  var scrolledX = view.scrollX || 0;
  var scrolledY = view.scrollY || 0;
  var body = doc.body;
  if (body && __bcmStyleOf(body).position === 'fixed') {
    var locked = body.getBoundingClientRect();
    if (locked.left < 0) { scrolledX = -locked.left; }
    if (locked.top < 0) { scrolledY = -locked.top; }
  }
  return {
    x: scrolledX,
    y: scrolledY,
    width: Math.max(root.scrollWidth || 0, view.innerWidth || 0),
    viewWidth: view.innerWidth,
    viewHeight: view.innerHeight
  };
}

// A rect is viewport-relative, so what was merely scrolled past reads negative. Only a box parked
// outside the document is beyond reach, or outside the viewport for one pinned to it.
function __bcmWithinPage(el, rect, pinned) {
  var page = __bcmOnce('page', el.ownerDocument, __bcmReadPage);
  if (!page) { return true; }
  var left = rect.left + (pinned ? 0 : page.x);
  var top = rect.top + (pinned ? 0 : page.y);
  if (left + rect.width <= 0 || top + rect.height <= 0) { return false; }
  if (pinned) { return !(left >= page.viewWidth || top >= page.viewHeight); }
  return !(left >= page.width);
}
`;

export const PAGE_READ_SOURCE = `
function __bcmFlatText(el, limit) {
  var raw = el.getAttribute('aria-label') || el.innerText || el.textContent || '';
  raw = raw.replace(/\\s+/g, ' ').trim();
  return raw.length > limit ? raw.slice(0, limit) + '...' : raw;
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

// Only frame documents are added: the text of a shadow root is read with its host.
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
  __bcmBeginPass();
  var roots = __bcmReadRoots(scope);
  var parts = [__bcmShownText(scope)];
  for (var i = 1; i < roots.length; i++) {
    var text = __bcmFrameShown(roots[i]) ? __bcmShownText(roots[i]) : '';
    if (!text) { continue; }
    var label = __bcmFrameLabel(roots[i].ownerDocument) || 'frame';
    parts.push('[' + label + ']\\n' + text);
  }
  return parts.join('\\n\\n');
}

function __bcmCollapsed(scope, limit, walked, listed) {
  var found = [];
  function add(toggle, entry) {
    if (toggle && listed && listed(toggle, entry.chars)) { return; }
    found.push(entry);
  }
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
      if (!__bcmVisible(summary || closed[c])) { continue; }
      var summaryLength = summary ? summary.textContent.length : 0;
      add(summary, {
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
      if (!__bcmVisible(toggle)) { continue; }

      var expanded = toggle.getAttribute('aria-expanded');
      var selected = toggle.getAttribute('aria-selected');
      if (expanded === 'true' || selected === 'true') { continue; }

      var panel = __bcmPanelFor(toggle);
      // Without aria-expanded the only proof of a collapse is a panel this control names and
      // the page does not show; a control with neither says nothing.
      if (expanded !== 'false' && !panel) { continue; }
      if (panel && __bcmVisible(panel)) { continue; }

      var kind = toggle.getAttribute('role') === 'tab' || selected === 'false' ? 'tab' : 'expandable';
      var entry = { label: __bcmFlatText(toggle, 120), kind: kind };
      if (panel) { entry.chars = panel.textContent.length; }
      add(toggle, entry);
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
