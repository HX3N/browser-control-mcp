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
    document.body.innerHTML = `<iframe id="fr"></iframe>`;
    const frame = document.getElementById("fr") as HTMLIFrameElement;
    frame.contentDocument!.body.innerHTML = "<p>inside the frame</p>";

    const result = runSnapshot({ target: { selector: "#fr" } });

    expect(lines(result).join("\n")).toContain("inside the frame");
    expect(result.scopeUnreachableFrame).toBeUndefined();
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
      /take a fresh snapshot and retry/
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

  it("still lists the options of an ordinary select", () => {
    const element = firstElement(`
      <select autocomplete="country">
        <option value="kr" selected>Korea</option>
        <option value="jp">Japan</option>
      </select>`);

    expect(element.options).toEqual(["Korea", "Japan"]);
    expect(element.optionValues).toEqual(["kr", "jp"]);
    expect(element.selectedValues).toEqual(["kr"]);
  });
});
