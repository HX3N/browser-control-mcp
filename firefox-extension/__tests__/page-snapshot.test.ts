import {
  buildSnapshotCode,
  formatPageItems,
  PageElementItem,
  PageItem,
  PageReadResult,
} from "../page-snapshot";
import type { ElementTarget } from "@browser-control-mcp/common";

interface SnapshotResult {
  scope?: PageReadResult["scope"];
  items: PageItem[];
  elements: { ref: string; tag: string; name: string }[];
  totalElements: number;
  hiddenElements: number;
  elementsTruncated: boolean;
  scopeUnreachableFrame?: { src: string };
}

function runSnapshot(options: {
  maxElements?: number;
  includeHidden?: boolean;
  target?: ElementTarget;
  controlsOnly?: boolean;
}): SnapshotResult {
  const code = buildSnapshotCode({
    maxElements: options.maxElements ?? 200,
    includeHidden: options.includeHidden ?? false,
    target: options.target,
    controlsOnly: options.controlsOnly,
  });
  const result = new Function(`return ${code}`)() as PageReadResult;
  return {
    ...result,
    elements: result.items.filter(
      (item): item is PageElementItem => item.kind === "element"
    ),
  };
}

function lines(result: SnapshotResult): string[] {
  return formatPageItems(result.items, { includeSelectors: false, includeHrefs: true }).split("\n");
}

// jsdom gives every element a client size of 0, which reads as a frame with no room to show anything.
function giveContentBoxes(view: Window & typeof globalThis): void {
  for (const name of ["clientWidth", "clientHeight"]) {
    Object.defineProperty(view.HTMLIFrameElement.prototype, name, { configurable: true, get: () => 10 });
  }
}

function takeContentBoxes(): void {
  delete (HTMLIFrameElement.prototype as { clientWidth?: number }).clientWidth;
  delete (HTMLIFrameElement.prototype as { clientHeight?: number }).clientHeight;
}

describe("buildSnapshotCode", () => {
  const originalRect = Element.prototype.getBoundingClientRect;

  beforeAll(() => {
    Element.prototype.getBoundingClientRect = function () {
      return {
        width: 10,
        height: 10,
        top: 0,
        left: 0,
        right: 10,
        bottom: 10,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect;
    };
  });

  afterAll(() => {
    Element.prototype.getBoundingClientRect = originalRect;
  });

  beforeEach(() => {
    document.body.innerHTML = `
      <nav id="side">
        <a href="/hot1">hot one</a>
        <a href="/hot2">hot two</a>
      </nav>
      <div id="list">
        <a href="/p1">post one</a>
        <a href="/p2">post two</a>
        <button>load more</button>
      </div>
    `;
  });

  it("lists the whole document when no target is given", () => {
    const result = runSnapshot({});

    expect(result.elements.map((element) => element.name)).toEqual([
      "hot one",
      "hot two",
      "post one",
      "post two",
      "load more",
    ]);
    expect(result.elements[0].ref).toBe("e1");
    expect(result.totalElements).toBe(5);
  });

  it("builds selectors only when asked for them", () => {
    const read = (includeSelectors: boolean) =>
      (new Function(
        `return ${buildSnapshotCode({ maxElements: 200, includeHidden: false, includeSelectors })}`
      )() as PageReadResult).items.filter(
        (item): item is PageElementItem => item.kind === "element"
      );

    expect(read(false).map((element) => element.selector)).toEqual([
      undefined, undefined, undefined, undefined, undefined,
    ]);
    expect(read(true).map((element) => element.selector)).toEqual([
      "html > body > nav > a:nth-of-type(1)",
      "html > body > nav > a:nth-of-type(2)",
      "html > body > div > a:nth-of-type(1)",
      "html > body > div > a:nth-of-type(2)",
      "html > body > div > button",
    ]);
  });

  it("lists only what is inside the target element", () => {
    const result = runSnapshot({ target: { selector: "#list" } });

    expect(result.elements.map((element) => element.name)).toEqual([
      "post one",
      "post two",
      "load more",
    ]);
    expect(result.totalElements).toBe(3);
  });

  it("reads a scoped frame element through its own document", () => {
    giveContentBoxes(window as Window & typeof globalThis);
    document.body.innerHTML = `<iframe id="fr"></iframe>`;
    const frame = document.getElementById("fr") as HTMLIFrameElement;
    frame.contentDocument!.body.innerHTML = "<p>inside the frame</p>";

    const result = runSnapshot({ target: { selector: "#fr" } });

    expect(lines(result).join("\n")).toContain("inside the frame");
    expect(result.scopeUnreachableFrame).toBeUndefined();
    takeContentBoxes();
  });

  it("flags a scoped frame element whose document is out of reach", () => {
    document.body.innerHTML = `<iframe id="fr" src="https://other.example/page"></iframe>`;
    const frame = document.getElementById("fr") as HTMLIFrameElement;
    Object.defineProperty(frame, "contentDocument", {
      get() {
        throw new Error("cross-origin");
      },
    });

    const result = runSnapshot({ target: { selector: "#fr" } });

    expect(result.scopeUnreachableFrame).toEqual({
      src: "https://other.example/page",
    });
  });

  it("names the scope element, and leaves scope out of a whole-page read", () => {
    expect(runSnapshot({}).scope).toBeUndefined();

    const scoped = runSnapshot({ target: { selector: "#list button" } });

    expect(scoped.scope).toEqual({ role: "button", tag: "button", name: "load more" });
  });

  it("includes the target element itself when it matches the selector", () => {
    const result = runSnapshot({ target: { selector: "#list a" } });

    expect(result.elements.map((element) => element.name)).toEqual([
      "post one",
    ]);
  });

  it("honours the selector index", () => {
    const result = runSnapshot({ target: { selector: "#list a", index: 1 } });

    expect(result.elements.map((element) => element.name)).toEqual([
      "post two",
    ]);
  });

  it("throws with a retry hint when the scope ref is gone", () => {
    expect(() => runSnapshot({ target: { ref: "e99" } })).toThrow(
      /read the page again and retry/
    );
  });

  it("throws when the scope selector matches nothing", () => {
    expect(() => runSnapshot({ target: { selector: "#missing" } })).toThrow(
      /No element matches the selector/
    );
  });

  it("truncates a scoped snapshot with maxElements", () => {
    const result = runSnapshot({
      target: { selector: "#list" },
      maxElements: 2,
    });

    expect(result.elements).toHaveLength(2);
    expect(result.totalElements).toBe(3);
    expect(result.elementsTruncated).toBe(true);
  });
});

describe("same-origin frames that are not shown", () => {
  const originalRect = Element.prototype.getBoundingClientRect;
  const box = () => ({ width: 10, height: 10, top: 0, left: 0, toJSON: () => ({}) }) as DOMRect;

  function addFrame(id: string, style: string, html: string): void {
    const frame = document.createElement("iframe");
    frame.id = id;
    frame.setAttribute("style", style);
    document.body.appendChild(frame);
    frame.contentDocument!.body.innerHTML = html;
    giveContentBoxes(frame.contentWindow as Window & typeof globalThis);
    (frame.contentWindow as Window & typeof globalThis).Element.prototype.getBoundingClientRect = box;
  }

  beforeAll(() => {
    Element.prototype.getBoundingClientRect = box;
    giveContentBoxes(window as Window & typeof globalThis);
  });

  afterAll(() => {
    takeContentBoxes();
    Element.prototype.getBoundingClientRect = originalRect;
  });

  beforeEach(() => {
    document.body.innerHTML = "";
    addFrame("off", "display:none", "<h2>secret title</h2><p>secret words</p><button>Trap</button>");
    addFrame("on", "", "<p>open words</p><button>Press</button>");
  });

  it("counts a hidden frame's controls and writes none of its text", () => {
    const result = runSnapshot({});
    const text = lines(result).join("\n");

    expect(text).not.toContain("secret");
    expect(text).not.toContain("Trap");
    expect(text).not.toContain("[frame:off]");
    expect(text).toContain("[frame:on]");
    expect(text).toContain("open words");
    expect(result.elements.map((element) => element.name)).toEqual(["Press"]);
    expect(result.totalElements).toBe(2);
    expect(result.hiddenElements).toBe(1);
  });

  it("lists a hidden frame's controls marked hidden when asked to, still without its text", () => {
    const result = runSnapshot({ includeHidden: true });

    expect(
      (result.elements as PageElementItem[]).map((element) => [element.name, element.hidden])
    ).toEqual([
      ["Trap", true],
      ["Press", undefined],
    ]);
    expect(lines(result).join("\n")).not.toContain("secret");
  });

  it("treats a frame inside a hidden frame as hidden too", () => {
    const outer = document.getElementById("off") as HTMLIFrameElement;
    const inner = outer.contentDocument!.createElement("iframe");
    outer.contentDocument!.body.appendChild(inner);
    inner.contentDocument!.body.innerHTML = "<p>secret depth</p><button>Deep</button>";
    (inner.contentWindow as Window & typeof globalThis).Element.prototype.getBoundingClientRect = box;

    const result = runSnapshot({});

    expect(lines(result).join("\n")).not.toContain("secret");
    expect(result.elements.map((element) => element.name)).toEqual(["Press"]);
    expect(result.hiddenElements).toBe(2);
  });
});

describe("text and elements interleaved", () => {
  const originalRect = Element.prototype.getBoundingClientRect;

  beforeAll(() => {
    Element.prototype.getBoundingClientRect = function () {
      return { width: 10, height: 10, top: 0, left: 0, toJSON: () => ({}) } as DOMRect;
    };
  });

  afterAll(() => {
    Element.prototype.getBoundingClientRect = originalRect;
  });

  it("keeps the order of the page, so a control sits next to the text it belongs to", () => {
    document.body.innerHTML = `
      <h2>Comments</h2>
      <div class="comment"><p>First comment by <a href="/alice">alice</a></p><button>Edit</button></div>
      <div class="comment"><p>Second comment</p><button>Edit</button></div>
    `;

    expect(lines(runSnapshot({}))).toEqual([
      "## Comments",
      "First comment by",
      '[e1] link "alice" href="/alice"',
      '[e2] button "Edit"',
      "Second comment",
      '[e3] button "Edit"',
    ]);
  });

  it("writes a heading that only names its link or button on that control's line", () => {
    document.body.innerHTML = `
      <h2><a href="/post">Title</a></h2>
      <h3><button>More</button></h3>
      <h2>About <a href="/team">us</a></h2>
    `;

    expect(lines(runSnapshot({}))).toEqual([
      '## [e1] link "Title" href="/post"',
      '### [e2] button "More"',
      "## About us",
      '[e3] link "us" href="/team"',
    ]);
    expect(lines(runSnapshot({ controlsOnly: true }))[0]).toBe('[e1] link "Title" href="/post"');
  });

  it("sizes a collapsed section on its listed toggle and leaves only the others to the notice", () => {
    document.body.innerHTML = `
      <details><summary>Notes</summary><p>Twelve chars</p></details>
      <button aria-expanded="false" aria-controls="panel">Filters</button>
      <div id="panel" style="display:none">hidden panel</div>
      <details><p>no summary here</p></details>
    `;
    const result = runSnapshot({});

    expect(lines(result)).toEqual([
      '[e1] button <summary> "Notes" collapsed ~12ch',
      '[e2] button "Filters" collapsed ~12ch',
    ]);
    expect((result as unknown as PageReadResult).collapsed).toEqual([
      { label: "", kind: "details", chars: "no summary here".length },
    ]);
  });

  it("drops the text and keeps the controls when asked for controls only", () => {
    document.body.innerHTML = `
      <h2>Comments</h2>
      <p>First comment by <a href="/alice">alice</a></p>
      <button>Edit</button>
    `;

    expect(lines(runSnapshot({ controlsOnly: true }))).toEqual([
      '[e1] link "alice" href="/alice"',
      '[e2] button "Edit"',
    ]);
  });

  it("does not repeat the text of a control as a text line", () => {
    document.body.innerHTML = `<p>Go <a href="/x">there</a> now</p>`;

    expect(lines(runSnapshot({}))).toEqual([
      "Go",
      '[e1] link "there" href="/x"',
      "now",
    ]);
  });

  it("leaves out text the page does not render, and scripts", () => {
    document.body.innerHTML = `
      <p>Shown</p>
      <p style="display: none">Not shown</p>
      <script>var x = 1;</script>
      <pre>  keep\n    this</pre>
    `;

    expect(lines(runSnapshot({}))).toEqual(["Shown", "  keep", "    this"]);
  });

  it("reads the text inside a scoped element only", () => {
    document.body.innerHTML = `
      <nav>Outside</nav>
      <div id="main"><p>Inside</p><button>Go</button></div>
    `;

    expect(lines(runSnapshot({ target: { selector: "#main" } }))).toEqual([
      "Inside",
      '[e1] button "Go"',
    ]);
  });
});

describe("sensitive fields", () => {
  const originalRect = Element.prototype.getBoundingClientRect;

  beforeAll(() => {
    Element.prototype.getBoundingClientRect = function () {
      return {
        width: 10,
        height: 10,
        top: 0,
        left: 0,
        right: 10,
        bottom: 10,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect;
    };
  });

  afterAll(() => {
    Element.prototype.getBoundingClientRect = originalRect;
  });

  function firstElement(html: string): PageElementItem {
    document.body.innerHTML = html;
    return runSnapshot({}).items.find(
      (item): item is PageElementItem => item.kind === "element"
    )!;
  }

  function valueOf(html: string): string | undefined {
    return firstElement(html).value;
  }

  it.each([
    ["a password", `<input type="password" value="hunter2">`, "(7 characters, not shown)"],
    [
      "a hint among other autocomplete tokens",
      `<input type="text" autocomplete="section-pay billing cc-number" value="4111">`,
      "(4 characters, not shown)",
    ],
    ["an ordinary field (left alone)", `<input type="text" autocomplete="email" value="a@b.com">`, "a@b.com"],
  ])("reports a field value for %s", (_name, html, expected) => {
    expect(valueOf(html)).toBe(expected);
  });

  it("does not list the options of a sensitive select, nor name it after one", () => {
    const element = firstElement(`
      <select autocomplete="cc-exp-month">
        <option value="03" selected>March</option>
        <option value="04">April</option>
      </select>`);

    expect(element.options).toBeUndefined();
    expect(element.name).not.toContain("March");
    expect(element.value).toBe("(2 characters, not shown)");
  });

  it("lists the values when a label is the value of another option", () => {
    const element = firstElement(`
      <select><option value="1" selected>0</option><option value="2">1</option></select>`);

    expect(element.options).toEqual(["0", "1"]);
    expect(element.optionValues).toEqual(["1", "2"]);
    expect(element.selectedValues).toEqual(["1"]);
  });

  it("still lists the options of an ordinary select", () => {
    const element = firstElement(`
      <select autocomplete="country">
        <option value="kr" selected>Korea</option>
        <option value="jp">Japan</option>
      </select>`);

    expect(element.options).toEqual(["Korea", "Japan"]);
    expect(element.selectedValues).toEqual(["Korea"]);
  });
});
