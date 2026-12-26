import {
  buildAttachOverlayCode,
  buildConcealOverlayCode,
  buildDetachOverlayCode,
  buildOutlineOverlayCode,
  buildReclaimTabMarkCode,
  buildRestOverlayCode,
  buildRevealOverlayCode,
  buildScriptResultOverlayCode,
} from "../highlight-overlay";
import {
  buildExecuteJsCode,
  buildHoverCode,
  buildDragCode,
  buildInPageNavigateCode,
  buildInPageNavigationCheckCode,
  buildMediaFetchCode,
  buildRegionBoxCode,
  buildTextResultCode,
  buildDownloadUrlCode,
  buildUploadChunkCode,
  buildUploadFilesCode,
  buildQuietProbeCode,
  buildWaitProbeCode,
} from "../interaction-scripts";
import {
  DEFAULT_OVERLAY_COLORS,
} from "../extension-config";

const target = { ref: "e7", selector: undefined, index: 0 };
const bySelector = { ref: undefined, selector: "#list", index: 2 };

interface ExecuteJsOutput {
  result: string;
  isTruncated: boolean;
}

function runExecuteJs(code: string, maxLength = 20000): Promise<ExecuteJsOutput> {
  return new Function(`return ${buildExecuteJsCode(code, maxLength)}`)();
}

function attachReq(
  overrides: Partial<Parameters<typeof buildAttachOverlayCode>[0]> = {}
): Parameters<typeof buildAttachOverlayCode>[0] {
  return {
    status: "Reading",
    state: "read",
    markTab: true,
    showAurora: true,
    showFocus: true,
    showBadge: true,
    idleStatus: "Claude connected",
    resetAfterMs: 0,
    sweepMs: 2000,
    accents: DEFAULT_OVERLAY_COLORS.accents,
    aurora: DEFAULT_OVERLAY_COLORS.aurora,
    ...overrides,
  };
}

const cases: [string, string][] = [
  [
    "overlay attach, resting with a code panel",
    buildAttachOverlayCode(
      attachReq({
        status: "Running JavaScript",
        state: "exec",
        showFocus: false,
        resetAfterMs: 4000,
        resting: true,
        detail: "document.title = 'it\\'s \"quoted\"';\n</script>\n${x}",
      })
    ),
  ],
  ["overlay rest", buildRestOverlayCode()],
  [
    "overlay script result, error with quotes and a backslash",
    buildScriptResultOverlayCode("SyntaxError: it's \"bad\" \\ here", "Error", true),
  ],
  ["media fetch", buildMediaFetchCode("https://example.com/a.png?x=1&y='2'", 8 * 1024 * 1024)],
  ["upload chunk", buildUploadChunkCode("u1", "AAAA")],
  ["download url by selector", buildDownloadUrlCode({ selector: "a[download]", index: 1 })],
  ["overlay detach", buildDetachOverlayCode()],
  ["overlay conceal", buildConcealOverlayCode()],
  ["overlay reveal", buildRevealOverlayCode()],
  ["overlay reclaim tab mark", buildReclaimTabMarkCode()],
  ["overlay outline regions", buildOutlineOverlayCode([{ ref: "e41", label: "e41 It's \"quoted\"", level: 1, depth: 0 }])],
  ["in-page navigation, start", buildInPageNavigateCode("https://example.com/a?b='c'")],
  ["in-page navigation, check", buildInPageNavigationCheckCode({ via: "link", before: "https://example.com/" }, true)],
  ["text result, scoped by ref", buildTextResultCode(target)],
  ["hover", buildHoverCode({ cmd: "hover-element", tabId: 1, ...bySelector })],
  [
    "drag",
    buildDragCode({
      cmd: "drag-element",
      tabId: 1,
      ...target,
      to: { selector: "#drop'zone", index: 1 },
    }),
  ],
  [
    "upload files",
    buildUploadFilesCode({
      cmd: "upload-files",
      tabId: 1,
      ...target,
      files: [{ name: "a'b.png", mimeType: "image/png", base64: "AAAA" }],
    }),
  ],
  ["region box", buildRegionBoxCode({ x0: 10, y0: 20, x1: 300, y1: 200 })],
  [
    "wait probe, scoped by ref",
    buildWaitProbeCode({
      selector: "#done",
      state: "detached",
      within: target,
    }),
  ],
  ["quiet probe", buildQuietProbeCode(false)],
];
describe("injected script builders emit parsable JavaScript", () => {
  for (const [name, code] of cases) {
    it(name, () => {
      expect(() => new Function(code)).not.toThrow();
    });
  }
});

describe("execute js results", () => {
  it.each([
    ["allows await in the function body", "await Promise.resolve(1); return 42;", "42"],
    ["awaits a returned promise", "return Promise.resolve({ answer: 42 });", JSON.stringify({ answer: 42 })],
    ["preserves synchronous returns", "return document.title;", "Browser Control"],
    ["preserves DOM summaries", "return document.querySelector('button');", '[button "Run now"]'],
  ])("%s", async (_name, code, result) => {
    document.title = "Browser Control";
    document.body.innerHTML = "<button>Run now</button>";
    await expect(runExecuteJs(code)).resolves.toEqual({ result, isTruncated: false });
  });

  it.each([
    ["rejects when the returned promise rejects", 'return Promise.reject(new Error("async boom"));', "async boom"],
    ["turns a thrown value that is not an Error into one", 'await Promise.resolve(); throw "plain reason";', "plain reason"],
  ])("%s", async (_name, code, message) => {
    await expect(runExecuteJs(code)).rejects.toThrow(message);
  });

  it("truncates the resolved value", async () => {
    await expect(
      runExecuteJs('return Promise.resolve("abcdef");', 3)
    ).resolves.toEqual({ result: "abc", isTruncated: true });
  });
});
