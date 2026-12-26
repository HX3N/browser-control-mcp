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
  buildSelectOptionCode,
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
import { FRAME_VISIBILITY_CODE } from "../frames";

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
  [
    "select option",
    buildSelectOptionCode({
      cmd: "select-option",
      tabId: 1,
      ...target,
      values: ["a", "b'c"],
    }),
  ],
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
  ["frame visibility", FRAME_VISIBILITY_CODE],
];
describe("injected script builders emit parsable JavaScript", () => {
  for (const [name, code] of cases) {
    it(name, () => {
      expect(() => new Function(code)).not.toThrow();
    });
  }
});

describe("execute js results", () => {
  it("allows await in the function body", async () => {
    await expect(
      runExecuteJs("await Promise.resolve(1); return 42;")
    ).resolves.toEqual({ result: "42", isTruncated: false });
  });

  it("awaits a returned promise", async () => {
    await expect(
      runExecuteJs("return Promise.resolve({ answer: 42 });")
    ).resolves.toEqual({
      result: JSON.stringify({ answer: 42 }),
      isTruncated: false,
    });
  });

  it("rejects when the returned promise rejects", async () => {
    await expect(
      runExecuteJs('return Promise.reject(new Error("async boom"));')
    ).rejects.toThrow("async boom");
  });

  it("turns a thrown value that is not an Error into one", async () => {
    await expect(
      runExecuteJs('await Promise.resolve(); throw "plain reason";')
    ).rejects.toThrow("plain reason");
  });

  it("preserves synchronous returns", async () => {
    document.title = "Browser Control";
    await expect(runExecuteJs("return document.title;")).resolves.toEqual({
      result: "Browser Control",
      isTruncated: false,
    });
  });

  it("preserves DOM summaries", async () => {
    document.body.innerHTML = "<button>Run now</button>";
    await expect(
      runExecuteJs("return document.querySelector('button');")
    ).resolves.toEqual({ result: '[button "Run now"]', isTruncated: false });
  });

  it("truncates the resolved value", async () => {
    await expect(
      runExecuteJs('return Promise.resolve("abcdef");', 3)
    ).resolves.toEqual({ result: "abc", isTruncated: true });
  });
});
