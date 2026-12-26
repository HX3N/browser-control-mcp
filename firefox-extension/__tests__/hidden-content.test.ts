import { buildSnapshotCode, PageElementItem, PageReadResult } from "../page-snapshot";
import {
  buildFindCode,
  buildMediaListCode,
  buildTextWatchCode,
  buildWaitProbeCode,
  FindMatchResult,
  MediaListResult,
  TextWatchOutcome,
  TextWatchResult,
  WaitProbeResult,
} from "../interaction-scripts";
import { FRAME_VISIBILITY_CODE } from "../frames";
import { mockBrowser } from "./setup";

const sendMessage = jest.fn();
(mockBrowser.runtime as { sendMessage?: jest.Mock }).sendMessage = sendMessage;

// jsdom lays nothing out: a box is what the nearest data-rect says, a text box what the nearest
// data-text-rect says, and a client size what the element's own data-client says.
function rectFrom(value: string): DOMRect {
  const [left, top, width, height] = value.split(",").map(Number);
  return { left, top, width, height, toJSON: () => ({}) } as DOMRect;
}

function boxOf(el: Element): DOMRect {
  return rectFrom(el.closest("[data-rect]")?.getAttribute("data-rect") ?? "0,0,100,20");
}

function textBoxOf(range: Range): DOMRect {
  const parent = range.startContainer.parentElement!;
  const held = parent.closest("[data-text-rect]")?.getAttribute("data-text-rect");
  return held ? rectFrom(held) : boxOf(parent);
}

function layOut(view: Window & typeof globalThis): void {
  view.Element.prototype.getBoundingClientRect = function (this: Element) {
    return boxOf(this);
  };
  view.Range.prototype.getBoundingClientRect = function (this: Range) {
    return textBoxOf(this);
  };
  for (const [name, at] of [["clientWidth", 0], ["clientHeight", 1]] as const) {
    Object.defineProperty(view.Element.prototype, name, {
      configurable: true,
      get(this: Element) {
        return Number((this.getAttribute("data-client") ?? "1000,1000").split(",")[at]);
      },
    });
  }
}

const originalRect = Element.prototype.getBoundingClientRect;
const originalClientWidth = Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth")!;
const originalClientHeight = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight")!;

beforeAll(() => {
  layOut(window as Window & typeof globalThis);
});

afterAll(() => {
  Element.prototype.getBoundingClientRect = originalRect;
  delete (Range.prototype as Partial<Range>).getBoundingClientRect;
  Object.defineProperty(Element.prototype, "clientWidth", originalClientWidth);
  Object.defineProperty(Element.prototype, "clientHeight", originalClientHeight);
});

beforeEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  document.body.removeAttribute("style");
  document.body.removeAttribute("data-rect");
  document.body.removeAttribute("data-client");
});

function read(options: { outlineChars?: number } = {}): PageReadResult {
  const code = buildSnapshotCode({
    maxElements: 200,
    includeHidden: false,
    outlineChars: options.outlineChars,
  });
  return new Function(`return ${code}`)() as PageReadResult;
}

function textOf(page: PageReadResult): string {
  return page.items.flatMap((item) => (item.kind === "text" ? [item.text] : [])).join("\n");
}

function namesOf(page: PageReadResult): string[] {
  return page.items
    .filter((item): item is PageElementItem => item.kind === "element")
    .map((item) => item.name);
}

function find(phrase: string): FindMatchResult[] {
  return (new Function(`return ${buildFindCode(phrase, 20)}`)() as { matches: FindMatchResult[] })
    .matches;
}

function media(): MediaListResult {
  return new Function(`return ${buildMediaListCode()}`)() as MediaListResult;
}

function watch(carried: string | null = null, timeoutMs = 0): TextWatchResult {
  return new Function(
    `return ${buildTextWatchCode(undefined, "token-1", carried, 800, timeoutMs)}`
  )() as TextWatchResult;
}

function visibleMatch(selector: string): boolean {
  return (new Function(`return ${buildWaitProbeCode({ selector })}`)() as WaitProbeResult)
    .satisfied;
}

function shownFrames(): boolean[] {
  return (new Function(`return ${FRAME_VISIBILITY_CODE}`)() as [number, boolean][]).map(
    ([, shown]) => shown
  );
}

const TEXT_ONLY_WAYS: [string, string][] = [
  ["a transparent colour", 'style="color:transparent"'],
  ["a zero font size", 'style="font-size:0" data-text-rect="0,0,0,0"'],
];

const SUBTREE_WAYS: [string, string][] = [
  ["opacity 0", 'style="opacity:0"'],
  ["an opacity(0) filter", 'style="filter:opacity(0)"'],
  ["a zero-size overflow-hidden box", 'style="overflow-x:hidden;overflow-y:hidden" data-client="0,0"'],
  ["a 1px overflow-hidden box", 'style="overflow-x:hidden;overflow-y:hidden" data-client="1,1"'],
  ["clip-path inset(100%)", 'style="clip-path:inset(100%)"'],
  ["clip-path inset(50%)", 'style="clip-path:inset(50%)"'],
  ["a clip-path circle of no radius", 'style="clip-path:circle(0px at 50% 50%)"'],
  ["a clip-path polygon of one point", 'style="clip-path:polygon(0px 0px, 0px 0px, 0px 0px)"'],
  ["clip rect(0, 0, 0, 0)", 'style="position:absolute;clip:rect(0px, 0px, 0px, 0px)"'],
  ["content-visibility hidden", 'style="content-visibility:hidden"'],
  ["a place off the page", 'data-rect="-9999,0,100,20"'],
];

const HIDDEN_TEXT_CHARS = "HIDDEN heading".length + "HIDDEN words".length + "HIDDEN pre".length;

function hide(attributes: string): void {
  document.body.innerHTML = `
    <p>open words</p><button>Open</button><img src="https://example.com/open.png" alt="open alt">
    <div id="wrap" ${attributes}>
      <h2>HIDDEN heading</h2>
      <p>HIDDEN words</p>
      <pre>HIDDEN pre</pre>
      <img src="https://example.com/hidden.png" alt="HIDDEN alt">
      <button>HIDDEN button</button>
      <details><summary>HIDDEN summary</summary><p>body</p></details>
      <button aria-expanded="false">HIDDEN toggle</button>
      <iframe id="near"></iframe>
      <iframe id="far" src="https://other.example/"></iframe>
    </div>
  `;
  const near = document.getElementById("near") as HTMLIFrameElement;
  layOut(near.contentWindow as Window & typeof globalThis);
  near.contentDocument!.body.innerHTML =
    "<p>FRAMED words</p><details><summary>FRAMED summary</summary><p>body</p></details>";
  Object.defineProperty(document.getElementById("far"), "contentDocument", { value: null });
}

describe.each(SUBTREE_WAYS)("content under %s", (_way, attributes) => {
  beforeEach(() => hide(attributes));

  it("is not read as text, heading, pre, alt or control, and its text is counted", () => {
    const page = read();

    expect(textOf(page)).toContain("open words");
    expect(textOf(page)).toContain("open alt");
    expect(textOf(page)).not.toMatch(/HIDDEN|FRAMED/);
    expect(namesOf(page)).toEqual(["Open"]);
    expect(page.hiddenTextChars).toBe(HIDDEN_TEXT_CHARS);
    expect(page.collapsed).toEqual([]);
  });

  it("does not show the frames it holds", () => {
    expect(read().unreachableFrames.map((frame) => frame.hidden)).toEqual([true]);
    expect(shownFrames()).toEqual([false, false]);
  });

  it("is not found, listed as media, waited for or seen by a text wait", () => {
    expect(find("HIDDEN")).toEqual([]);
    expect(find("FRAMED")).toEqual([]);
    expect(media().items.map((item) => item.alt)).toEqual(["open alt"]);
    expect(visibleMatch("#wrap button")).toBe(false);

    const { current } = watch();
    expect(current).toContain("open words");
    expect(current).not.toMatch(/HIDDEN|FRAMED/);
  });
});

describe.each(TEXT_ONLY_WAYS)("text drawn with %s", (_way, attributes) => {
  beforeEach(() => hide(attributes));

  it("is not read, found or seen by a text wait, and is counted", () => {
    const page = read();

    expect(textOf(page)).toContain("open words");
    expect(textOf(page)).not.toContain("HIDDEN words");
    expect(textOf(page)).not.toContain("HIDDEN heading");
    expect(textOf(page)).not.toContain("HIDDEN pre");
    expect(page.hiddenTextChars).toBe(HIDDEN_TEXT_CHARS);
    expect(find("HIDDEN words")).toEqual([]);
    expect(watch().current).not.toMatch(/HIDDEN (words|heading|pre)/);
  });
});

describe("the outline of a page with hidden text", () => {
  it.each([
    ["opacity 0", 'style="opacity:0"'],
    ...TEXT_ONLY_WAYS,
  ])("neither counts nor names a region by text under %s", (_way, attributes) => {
    document.body.innerHTML = `
      <section id="s">
        <h2 ${attributes}>HIDDEN name</h2>
        <p>Shown body text</p>
        <div ${attributes}>HIDDEN body</div>
      </section>
    `;

    expect(read({ outlineChars: 5 }).outline).toMatchObject([
      { id: "s", name: "Shown body text", chars: "Shown body text".length },
    ]);
  });
});

describe("content that stays visible", () => {
  function expectRead(text: string): void {
    expect(textOf(read())).toContain(text);
    expect(find(text)).toHaveLength(1);
    expect(watch().current).toContain(text);
  }

  it("keeps what an inner scroller has scrolled past", () => {
    document.body.innerHTML = `
      <div id="scroller" style="overflow-x:auto;overflow-y:auto" data-client="300,200" data-rect="0,100,300,200">
        <p data-rect="0,-400,300,20">scrolled past words</p>
        <button data-rect="0,-400,80,20">Scrolled button</button>
      </div>
    `;
    Object.defineProperty(document.getElementById("scroller"), "scrollTop", { value: 600 });

    expectRead("scrolled past words");
    expect(namesOf(read())).toEqual(["Scrolled button"]);
  });

  it("keeps an absolute box that escapes a zero-size static overflow-hidden parent", () => {
    document.body.innerHTML = `
      <div style="overflow-x:hidden;overflow-y:hidden" data-client="0,0">
        <div style="position:absolute"><span>escaped words</span></div>
        <button style="position:absolute">Escaped</button>
      </div>
    `;

    expectRead("escaped words");
    expect(namesOf(read())).toEqual(["Escaped"]);
  });

  it("keeps a page whose body hides its overflow and has no height", () => {
    document.body.setAttribute("style", "overflow-x:hidden;overflow-y:hidden");
    document.body.setAttribute("data-client", "0,0");
    document.body.innerHTML = "<p>body words</p>";

    expectRead("body words");
  });

  it("keeps text a background paints through transparent glyphs, or a shadow draws", () => {
    document.body.innerHTML = `
      <h1 style="color:transparent;background-clip:text">gradient words</h1>
      <div style="background-clip:text"><p style="color:transparent">nested gradient</p></div>
      <p style="color:transparent;text-shadow:0 0 1px red">shadow words</p>
    `;

    expectRead("gradient words");
    expectRead("nested gradient");
    expectRead("shadow words");
  });

  it("keeps what a partial clip and a partial opacity still paint", () => {
    document.body.innerHTML = `
      <p style="opacity:0.5">faint words</p>
      <p style="clip-path:inset(10px round 4px)" data-rect="0,0,100,40">inset words</p>
      <p style="clip-path:circle(50%)">round words</p>
    `;

    expectRead("faint words");
    expectRead("inset words");
    expectRead("round words");
  });

  it("keeps what a scroll lock pushed above the screen", () => {
    document.body.setAttribute("style", "position:fixed");
    document.body.setAttribute("data-rect", "0,-500,1000,2000");
    document.body.innerHTML = `
      <p data-rect="0,-450,300,20">locked words</p>
      <p data-rect="-9999,0,300,20">parked words</p>
    `;

    expectRead("locked words");
    expect(textOf(read())).not.toContain("parked words");
  });

  it("keeps the name a visually hidden label gives a shown icon button", () => {
    document.body.innerHTML = `
      <button><span style="position:absolute;clip:rect(0px, 0px, 0px, 0px)">Close</span></button>
      <button><span style="position:absolute;overflow-x:hidden;overflow-y:hidden" data-client="1,1">Menu</span></button>
      <span style="position:absolute;clip:rect(0px, 0px, 0px, 0px)">reader only</span>
    `;

    const page = read();
    expect(namesOf(page)).toEqual(["Close", "Menu"]);
    expect(textOf(page)).not.toContain("reader only");
  });
});

describe("the text a wait compares", () => {
  it("writes blocks, breaks and cells on their own lines and follows slots", () => {
    document.body.innerHTML = `
      <table><tbody><tr><td>a</td><td>b</td></tr></tbody></table>
      <p>x<br><br>y</p>
      <span>in</span><span>line</span>
      <details><summary>Sum</summary>direct<p>inside</p></details>
      <div id="host"><b>slotted</b></div>
    `;
    document.getElementById("host")!.attachShadow({ mode: "open" }).innerHTML =
      "<p>shadow</p><slot></slot>";

    expect(watch().current).toBe("a\tb\nx\ny\ninline\nSum\nshadow\nslotted");
  });
});

describe("a text wait on content that appears in place", () => {
  const outcome = () =>
    (window as unknown as { __bcmWatchResult: TextWatchOutcome | null }).__bcmWatchResult;
  const samples = (count: number) => jest.advanceTimersByTimeAsync(800 * count);

  beforeEach(() => {
    jest.useFakeTimers();
    sendMessage.mockClear();
  });

  afterEach(() => {
    jest.useRealTimers();
    delete (document as { getAnimations?: unknown }).getAnimations;
  });

  it("reports text faded in by a style change alone", async () => {
    document.body.innerHTML = `<p>A</p><p id="late" style="opacity:0">B faded in</p>`;
    expect(watch(null, 30000).current).toBe("A");

    document.getElementById("late")!.style.opacity = "1";
    await samples(3);

    expect(outcome()?.added).toBe("B faded in");
  });

  it("reads again after the last animation ends, though nothing in the DOM changed", async () => {
    let animations: { playState: string }[] = [{ playState: "running" }];
    Object.defineProperty(document, "getAnimations", {
      configurable: true,
      value: () => animations,
    });
    document.body.innerHTML = `<p>A</p><p id="late" data-text-rect="0,0,0,0">B grown</p>`;
    expect(watch(null, 30000).current).toBe("A");
    await samples(1);

    document.getElementById("late")!.removeAttribute("data-text-rect");
    animations = [];
    await samples(3);

    expect(outcome()?.added).toBe("B grown");
  });

  it("does not keep reading a page for an animation that never ends", async () => {
    const spinner = {
      playState: "running",
      effect: { getComputedTiming: () => ({ endTime: Infinity }) },
    };
    Object.defineProperty(document, "getAnimations", {
      configurable: true,
      value: () => [spinner],
    });
    document.body.innerHTML = `<p>A</p>`;
    watch(null, 30000);
    const reads = jest.spyOn(document, "createRange");

    await samples(5);

    expect(reads).not.toHaveBeenCalled();
    reads.mockRestore();
  });
});

describe("a frame or a picture with nothing to draw in", () => {
  function addFrame(attributes: string): void {
    document.body.innerHTML = `<p>open words</p><iframe id="near" ${attributes}></iframe>`;
    const frame = document.getElementById("near") as HTMLIFrameElement;
    layOut(frame.contentWindow as Window & typeof globalThis);
    frame.contentDocument!.body.innerHTML = "<p>FRAMED words</p>";
  }

  it.each([
    ["no content width or height", 'data-rect="0,0,4,4" data-client="0,0"'],
    ["no content height", 'data-rect="0,0,304,4" data-client="300,0"'],
    ["a 1px content width", 'data-client="1,100"'],
    ["its content skipped", 'style="content-visibility:hidden"'],
  ])("does not show a frame with %s", (_what, attributes) => {
    addFrame(attributes);

    expect(shownFrames()).toEqual([false]);
    expect(textOf(read())).not.toContain("FRAMED");
    expect(find("FRAMED")).toEqual([]);
    expect(watch().current).not.toContain("FRAMED");
  });

  it("shows a frame that has a content box", () => {
    addFrame('data-client="300,150"');

    expect(shownFrames()).toEqual([true]);
    expect(textOf(read())).toContain("FRAMED words");
  });

  it("leaves out an image or a video whose content is skipped", () => {
    document.body.innerHTML = `
      <img src="https://example.com/skipped.png" alt="SKIPPED alt" style="content-visibility:hidden">
      <video src="https://example.com/skipped.mp4" style="content-visibility:hidden"></video>
      <img src="https://example.com/open.png" alt="open alt">
    `;

    expect(media().items.map((item) => item.url)).toEqual(["https://example.com/open.png"]);
    expect(textOf(read())).toBe("open alt");
  });
});

describe("a box fixed outside the viewport of a scrolled page", () => {
  beforeEach(() => {
    Object.defineProperty(window, "scrollY", { value: 500, configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(window, "scrollY", { value: 0, configurable: true });
  });

  it("is off the page, itself or through a fixed ancestor", () => {
    document.body.innerHTML = `
      <div style="position:fixed" data-rect="0,-100,100,20"><p>PARKED above</p></div>
      <p style="position:fixed" data-rect="-200,0,100,20">PARKED left</p>
      <button style="position:fixed" data-rect="0,-100,80,20">PARKED button</button>
      <p style="position:fixed" data-rect="0,0,100,20">pinned header</p>
      <p data-rect="0,-100,100,20">scrolled past words</p>
      <div style="transform:translateZ(0)" data-rect="0,-400,300,300">
        <p style="position:fixed">boxed words</p>
      </div>
    `;

    const page = read();
    expect(textOf(page)).not.toContain("PARKED");
    expect(namesOf(page)).toEqual([]);
    expect(textOf(page)).toContain("pinned header");
    expect(textOf(page)).toContain("scrolled past words");
    expect(textOf(page)).toContain("boxed words");
    expect(find("PARKED")).toEqual([]);
    expect(watch().current).not.toContain("PARKED");
  });

  it("is off the page past the bottom or the right edge, where no scroll reaches it", () => {
    document.body.innerHTML = `
      <p style="position:fixed" data-rect="0,5000,100,20">PARKED below</p>
      <p style="position:fixed" data-rect="5000,0,100,20">PARKED right</p>
      <p data-rect="0,5000,100,20">further down</p>
    `;

    expect(textOf(read())).toBe("further down");
  });

  it.each(["translate:0 10px", "will-change:filter", "content-visibility:auto"])(
    "stays readable in an ancestor that scrolled past and holds it: %s",
    (holding) => {
      document.body.innerHTML = `
        <div style="${holding}" data-rect="0,-400,300,300">
          <p style="position:fixed" data-rect="0,-350,100,20">held words</p>
        </div>
      `;

      expect(textOf(read())).toBe("held words");
    }
  );

  it("is off the page under a scroll lock too, while the locked page is not", () => {
    Object.defineProperty(window, "scrollY", { value: 0, configurable: true });
    document.body.setAttribute("style", "position:fixed");
    document.body.setAttribute("data-rect", "0,-500,1000,2000");
    document.body.innerHTML = `
      <p data-rect="0,-450,300,20">locked words</p>
      <p style="position:fixed" data-rect="0,-100,100,20">PARKED in a lock</p>
    `;

    expect(textOf(read())).toBe("locked words");
  });
});

describe("an element without a box of its own", () => {
  it.each([
    "opacity:0",
    "filter:opacity(0)",
    "clip-path:inset(100%)",
    "position:absolute;clip:rect(0px, 0px, 0px, 0px)",
  ])("hides nothing with %s under display:contents", (style) => {
    document.body.innerHTML = `<div style="display:contents;${style}"><p>boxless words</p></div>`;

    expect(textOf(read())).toContain("boxless words");
    expect(find("boxless words")).toHaveLength(1);
  });

  it("still passes on what an ancestor hides", () => {
    document.body.innerHTML = `<div style="opacity:0"><div style="display:contents"><p>boxless words</p></div></div>`;

    expect(textOf(read())).toBe("");
  });
});

describe("the options of a select in the text a wait compares", () => {
  // As in the browser, an option has no box of its own.
  const select = (attributes: string) =>
    `<select data-text-rect="0,0,0,0" ${attributes}><option>One</option><optgroup label="More"><option>Two</option><option hidden>Three</option></optgroup></select>`;

  it("are listed one to a line for a select that is shown", () => {
    document.body.innerHTML = `<p>pick</p>${select("")}`;

    expect(watch().current).toBe("pick\nOne\nTwo");
  });

  it.each(['style="opacity:0"', 'style="display:none"', 'data-rect="-9999,0,100,20"'])(
    "are left out for a select under %s",
    (attributes) => {
      document.body.innerHTML = `<p>pick</p><div ${attributes}>${select("")}</div>`;

      expect(watch().current).toBe("pick");
    }
  );
});

describe("a heading that names its only control", () => {
  it("is written on the control's line though the two differ in case", () => {
    document.body.innerHTML = `<h2><a href="/p" aria-label="TITLE">Title</a></h2>`;

    expect(read().items).toMatchObject([{ kind: "element", name: "TITLE", level: 2 }]);
  });
});

describe("an element wait on a frame's content", () => {
  it.each([
    ["shown", "", true],
    ["hidden", 'style="opacity:0"', false],
  ])("counts it as the frame is %s", (_how, attributes, expected) => {
    document.body.innerHTML = `<div ${attributes}><iframe id="near"></iframe></div>`;
    const frame = document.getElementById("near") as HTMLIFrameElement;
    layOut(frame.contentWindow as Window & typeof globalThis);
    frame.contentDocument!.body.innerHTML = "<em>inside</em>";

    expect(visibleMatch("em")).toBe(expected);
  });
});

describe("what a pass over a page costs", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const page = () => {
    document.body.innerHTML = `
      <div><p>needle <b>one</b> and <i>two</i></p><button>Edit</button><button>Reply</button></div>
      <div style="overflow-x:hidden;overflow-y:hidden"><p>needle three <a href="/x">link</a></p></div>
      <section><h2>needle title</h2><p>needle four</p><button>More</button></section>
    `;
  };

  it.each([
    ["a read", () => void read()],
    ["an outline", () => void read({ outlineChars: 5 })],
    ["a find", () => void find("needle")],
    ["a text wait", () => void watch()],
  ])("asks for each element's computed style once in %s", (_what, run) => {
    page();
    const asked = jest.spyOn(window, "getComputedStyle");

    run();

    const elements = asked.mock.calls.map(([el]) => el);
    expect(elements.length).toBe(new Set(elements).size);
  });

  it.each([false, true])("reads no layout after a find stamped its first ref (by name: %s)", (byName) => {
    page();
    document.querySelectorAll("button").forEach((button) => button.setAttribute("title", "needle"));
    const calls: string[] = [];
    const setAttribute = Element.prototype.setAttribute;
    jest.spyOn(Element.prototype, "setAttribute").mockImplementation(function (this: Element, name, value) {
      calls.push("stamp");
      setAttribute.call(this, name, value);
    });
    jest.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      calls.push("layout");
      return boxOf(this);
    });

    new Function(`return ${buildFindCode("needle", 20, false, false, byName)}`)();

    expect(calls).toContain("stamp");
    expect(calls.slice(calls.indexOf("stamp"))).not.toContain("layout");
  });

  it("judges the page afresh each time", () => {
    document.body.innerHTML = `<div id="box"><p>moving words</p></div>`;
    const box = document.getElementById("box")!;
    expect(textOf(read())).toContain("moving words");

    box.style.opacity = "0";

    expect(textOf(read())).toBe("");
    expect(find("moving words")).toEqual([]);
    expect(watch().current).toBe("");
  });
});
