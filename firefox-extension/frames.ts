import { RESOLVER_PRELUDE } from "./injected-common";

export const TOP_FRAME_ID = 0;

export const MAX_DETACHED_FRAMES = 16;

export interface DetachedFrame {
  frameId: number;
  parentFrameId: number;
  url: string;
  hidden?: boolean;
}

const REACHABILITY_PROBE = `(function () {
  var parentReachable = false;
  function answer(reachable) {
    return { reachable: reachable, parentReachable: parentReachable, url: location.href };
  }
  try {
    var win = window;
    while (win !== window.top) {
      var above = win.parent;
      if (!above || above === win) { return answer(false); }
      var held = true;
      try { void above.document.documentElement; } catch (err) { held = false; }
      if (win === window) { parentReachable = held; }
      if (!held) { return answer(false); }
      win = above;
    }
    parentReachable = true;
    return answer(true);
  } catch (err) {
    return answer(false);
  }
})();`;

export const FRAME_VISIBILITY_CODE = `(function () {
${RESOLVER_PRELUDE}
  __bcmBeginPass();
  var frames = __bcmQueryAll('iframe,frame');
  var out = [];
  for (var i = 0; i < frames.length; i++) {
    out.push([browser.runtime.getFrameId(frames[i]), __bcmVisible(frames[i])]);
  }
  return out;
})();`;

export function stampFrameRef(ref: string, frameId: number): string {
  return frameId === TOP_FRAME_ID ? ref : `f${frameId}${ref}`;
}

export function parseFrameRef(ref: string): { frameId: number; ref: string } {
  const marked = /^f(\d+)(e\d+)$/.exec(ref);
  return marked
    ? { frameId: Number(marked[1]), ref: marked[2] }
    : { frameId: TOP_FRAME_ID, ref };
}

export async function listDetachedFrames(
  tabId: number,
  runProbe: (frameId: number, code: string) => Promise<any[]>
): Promise<DetachedFrame[]> {
  let frames:
    | { frameId: number; parentFrameId: number; url: string; errorOccurred?: boolean }[]
    | null;
  try {
    frames = await browser.webNavigation.getAllFrames({ tabId });
  } catch (error) {
    return [];
  }
  if (!frames) {
    return [];
  }

  const candidates = frames.filter(
    (frame) => frame.frameId !== TOP_FRAME_ID && !frame.errorOccurred
  );
  const probes = await Promise.all(
    candidates.map((frame) =>
      runProbe(frame.frameId, REACHABILITY_PROBE).then(
        (results) =>
          results?.[0] as { reachable: boolean; parentReachable?: boolean; url: string } | undefined,
        () => undefined
      )
    )
  );
  const unreachable = new Map<number, DetachedFrame & { parentReachable: boolean }>();
  for (let i = 0; i < candidates.length; i++) {
    const frame = candidates[i];
    const probe = probes[i];
    if (!probe || probe.reachable) {
      continue;
    }
    unreachable.set(frame.frameId, {
      frameId: frame.frameId,
      parentFrameId: frame.parentFrameId,
      url: probe.url || frame.url,
      parentReachable: probe.parentReachable === true,
    });
  }

  // getAllFrames promises no parent-first order, so judging starts only after every probe is in.
  // A frame its own detached parent can walk into is read through that parent's injection.
  const detached: DetachedFrame[] = [];
  for (const frame of unreachable.values()) {
    if (frame.parentReachable && unreachable.has(frame.parentFrameId)) {
      continue;
    }
    if (detached.length >= MAX_DETACHED_FRAMES) {
      break;
    }
    detached.push({
      frameId: frame.frameId,
      parentFrameId: frame.parentFrameId,
      url: frame.url,
    });
  }
  if (detached.length > 0) {
    await markHiddenFrames(detached, frames, runProbe);
  }
  return detached;
}

// A frame's own document cannot tell whether the element holding it is shown, so the documents
// around it are asked.
async function markHiddenFrames(
  detached: DetachedFrame[],
  frames: { frameId: number; parentFrameId: number }[],
  runProbe: (frameId: number, code: string) => Promise<any[]>
): Promise<void> {
  const listed = new Map(detached.map((frame) => [frame.frameId, frame]));
  const parentOf = new Map(frames.map((frame) => [frame.frameId, frame.parentFrameId]));
  const detachedAbove = (frame: DetachedFrame): DetachedFrame | undefined => {
    let id = frame.parentFrameId;
    while (id > TOP_FRAME_ID && !listed.has(id)) {
      id = parentOf.get(id) ?? TOP_FRAME_ID;
    }
    return listed.get(id);
  };

  const holders = new Set([TOP_FRAME_ID]);
  for (const frame of detached) {
    for (let above = detachedAbove(frame); above; above = detachedAbove(above)) {
      holders.add(above.frameId);
    }
  }
  const notShown = new Set<number>();
  await Promise.all(
    Array.from(holders, (holder) =>
      runProbe(holder, FRAME_VISIBILITY_CODE)
        .then((results) => {
          for (const [frameId, shown] of (results?.[0] ?? []) as [number, boolean][]) {
            if (!shown) {
              notShown.add(frameId);
            }
          }
        })
        .catch(() => undefined)
    )
  );

  const isHidden = (frame: DetachedFrame): boolean => {
    const above = detachedAbove(frame);
    return notShown.has(frame.frameId) || (!!above && isHidden(above));
  };
  for (const frame of detached) {
    if (isHidden(frame)) {
      frame.hidden = true;
    }
  }
}
