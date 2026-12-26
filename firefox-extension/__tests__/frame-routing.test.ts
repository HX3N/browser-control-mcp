import { MessageHandler } from "../message-handler";
import { WebsocketClient } from "../client";
import { SessionChannel } from "../session-channel";
import { ExtensionConfig } from "../extension-config";
import {
  listDetachedFrames,
  parseFrameRef,
  stampFrameRef,
  MAX_DETACHED_FRAMES,
} from "../frames";

jest.mock("../client", () => {
  return {
    WebsocketClient: jest.fn().mockImplementation(() => {
      return {
        sendResourceToServer: jest.fn().mockResolvedValue(undefined),
        sendErrorToServer: jest.fn().mockResolvedValue(undefined),
      };
    }),
  };
});

const emptyPage = (items: unknown[] = []) => ({
  url: "https://example.com/",
  title: "Example",
  items,
  totalElements: items.length,
  listedElements: items.length,
  hiddenElements: 0,
  elementsTruncated: false,
  scrollY: 0,
  scrollHeight: 100,
  scrollMax: 0,
  collapsed: [],
  unreachableFrames: [],
});

describe("frame refs", () => {
  it("carries the frame in the ref and gives it back", () => {
    expect(stampFrameRef("e12", 3)).toBe("f3e12");
    expect(parseFrameRef("f3e12")).toEqual({ frameId: 3, ref: "e12" });
  });

  it("leaves a top-document ref alone", () => {
    expect(stampFrameRef("e12", 0)).toBe("e12");
    expect(parseFrameRef("e12")).toEqual({ frameId: 0, ref: "e12" });
  });
});

describe("listDetachedFrames", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("keeps only the frames the top document cannot walk into", async () => {
    (browser.webNavigation.getAllFrames as jest.Mock).mockResolvedValue([
      { frameId: 0, parentFrameId: -1, url: "https://example.com/" },
      { frameId: 1, parentFrameId: 0, url: "https://example.com/same.html" },
      { frameId: 2, parentFrameId: 0, url: "https://other.test/inner.html" },
      { frameId: 3, parentFrameId: 0, url: "about:blank", errorOccurred: true },
    ]);

    const frames = await listDetachedFrames(7, async (frameId) => [
      {
        reachable: frameId === 1,
        parentReachable: frameId === 1,
        url: frameId === 1 ? "https://example.com/same.html" : "https://other.test/inner.html",
      },
    ]);

    expect(frames).toEqual([
      {
        frameId: 2,
        parentFrameId: 0,
        url: "https://other.test/inner.html",
      },
    ]);
  });

  it("drops a frame its detached parent can already walk into", async () => {
    (browser.webNavigation.getAllFrames as jest.Mock).mockResolvedValue([
      { frameId: 0, parentFrameId: -1, url: "https://example.com/" },
      // The child comes first: getAllFrames promises no parent-first order.
      { frameId: 4, parentFrameId: 2, url: "https://other.test/child.html" },
      { frameId: 2, parentFrameId: 0, url: "https://other.test/outer.html" },
      { frameId: 5, parentFrameId: 2, url: "https://third.test/ad.html" },
    ]);

    const frames = await listDetachedFrames(7, async (frameId) => [
      {
        reachable: false,
        parentReachable: frameId === 4,
        url: `https://frame.test/${frameId}.html`,
      },
    ]);

    expect(frames.map((frame) => frame.frameId).sort()).toEqual([2, 5]);
  });

  it("stops after the frame budget", async () => {
    const many = Array.from({ length: MAX_DETACHED_FRAMES + 5 }, (_, index) => ({
      frameId: index + 1,
      parentFrameId: 0,
      url: `https://other.test/${index}.html`,
    }));
    (browser.webNavigation.getAllFrames as jest.Mock).mockResolvedValue([
      { frameId: 0, parentFrameId: -1, url: "https://example.com/" },
      ...many,
    ]);

    const frames = await listDetachedFrames(7, async () => [
      { reachable: false, url: "https://other.test/x.html" },
    ]);

    expect(frames).toHaveLength(MAX_DETACHED_FRAMES);
  });

  function probeAndReport(reports: Record<number, [number, boolean][]>, asked: number[] = []) {
    return async (frameId: number, code: string) => {
      if (code.includes("browser.runtime.getFrameId")) {
        asked.push(frameId);
        return [reports[frameId]];
      }
      // Frame 5 shares its parent's origin, so only its parent can be walked into from it.
      return [{ reachable: false, parentReachable: frameId === 5, url: "https://other.test/x.html" }];
    };
  }

  it("hides a frame under a hidden one, across a frame read through its parent", async () => {
    (browser.webNavigation.getAllFrames as jest.Mock).mockResolvedValue([
      { frameId: 0, parentFrameId: -1, url: "https://example.com/" },
      { frameId: 6, parentFrameId: 5, url: "https://third.test/deep.html" },
      { frameId: 4, parentFrameId: 0, url: "https://other.test/off.html" },
      { frameId: 5, parentFrameId: 4, url: "https://other.test/middle.html" },
      { frameId: 7, parentFrameId: 0, url: "https://other.test/on.html" },
    ]);
    const asked: number[] = [];

    const frames = await listDetachedFrames(
      7,
      probeAndReport({ 0: [[4, false], [7, true]], 4: [[6, true]] }, asked)
    );

    expect(frames.map((frame) => [frame.frameId, frame.hidden === true])).toEqual([
      [6, true],
      [4, true],
      [7, false],
    ]);
    expect(asked.sort()).toEqual([0, 4]);
  });

  it("leaves a frame shown when the visibility script fails", async () => {
    (browser.webNavigation.getAllFrames as jest.Mock).mockResolvedValue([
      { frameId: 0, parentFrameId: -1, url: "https://example.com/" },
      { frameId: 4, parentFrameId: 0, url: "https://other.test/off.html" },
    ]);

    const frames = await listDetachedFrames(7, async (_frameId, code) => {
      if (code.includes("browser.runtime.getFrameId")) {
        throw new Error("stalled");
      }
      return [{ reachable: false, url: "https://other.test/off.html" }];
    });

    expect(frames.map((frame) => [frame.frameId, frame.hidden === true])).toEqual([[4, false]]);
  });

  it("answers with nothing when the tab has no frame list", async () => {
    (browser.webNavigation.getAllFrames as jest.Mock).mockRejectedValue(
      new Error("no such tab")
    );
    expect(await listDetachedFrames(7, async () => [])).toEqual([]);
  });
});

describe("frame routing", () => {
  let messageHandler: MessageHandler;
  let mockClient: jest.Mocked<WebsocketClient>;

  beforeEach(() => {
    jest.clearAllMocks();
    mockClient = new WebsocketClient(
      8080,
      "test-secret"
    ) as jest.Mocked<WebsocketClient>;
    messageHandler = new MessageHandler(new SessionChannel(mockClient));

    const config: ExtensionConfig = {
      secret: "test-secret",
      toolSettings: {},
      permissionMode: "denylist" as const,
      domainDenyList: [],
      ports: [8089],
      auditLog: [],
    };
    (browser.storage.local.get as jest.Mock).mockResolvedValue({ config });
    (browser.tabs.get as jest.Mock).mockResolvedValue({
      id: 123,
      url: "https://example.com/",
      windowId: 1,
    });
    (browser.tabs.update as jest.Mock).mockResolvedValue({ id: 123 });
    (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
    (browser.webNavigation.getAllFrames as jest.Mock).mockResolvedValue([
      { frameId: 0, parentFrameId: -1, url: "https://example.com/" },
      { frameId: 4, parentFrameId: 0, url: "https://other.test/inner.html" },
    ]);
  });

  it("appends a detached frame's items with refs that name the frame", async () => {
    (browser.tabs.executeScript as jest.Mock).mockImplementation(
      async (_tabId: number, details: { code?: string; frameId?: number }) => {
        const code = details.code ?? "";
        if (code.includes("win !== window.top")) {
          return [{ reachable: false, url: "https://other.test/inner.html" }];
        }
        if (code.includes("__bcmCollapsed(")) {
          return details.frameId === 4
            ? [
                {
                  ...emptyPage([
                    { kind: "text", text: "inside the frame" },
                    {
                      kind: "element",
                      ref: "e1",
                      role: "button",
                      name: "Press",
                      tag: "button",
                      selector: "button",
                    },
                  ]),
                  url: "https://other.test/inner.html",
                },
              ]
            : [
                {
                  ...emptyPage([{ kind: "text", text: "the page itself" }]),
                  unreachableFrames: [
                    {
                      src: "https://other.test/inner.html",
                      frameId: 4,
                      width: 300,
                      height: 200,
                    },
                  ],
                },
              ];
        }
        return [true];
      }
    );

    await messageHandler.handleDecodedMessage({
      cmd: "read-page",
      tabId: 123,
      correlationId: "read-1",
    });

    const sent = mockClient.sendResourceToServer.mock.calls[0][0] as {
      text: string;
      unreachableFrames: unknown[];
      totalElements: number;
    };
    expect(sent.text).toContain("the page itself");
    expect(sent.text).toContain("## frame other.test/inner.html");
    expect(sent.text).toContain("[f4e1] button");
    expect(sent.unreachableFrames).toEqual([]);
    expect(sent.totalElements).toBe(3);
  });

  it("does not call a frame unreadable once it was read under a redirected address", async () => {
    (browser.tabs.executeScript as jest.Mock).mockImplementation(
      async (_tabId: number, details: { code?: string; frameId?: number }) => {
        const code = details.code ?? "";
        if (code.includes("win !== window.top")) {
          return [{ reachable: false, url: "https://other.test/inner.html" }];
        }
        if (code.includes("__bcmCollapsed(")) {
          return details.frameId === 4
            ? [emptyPage([{ kind: "text", text: "inside the frame" }])]
            : [
                {
                  ...emptyPage(),
                  unreachableFrames: [
                    { src: "https://other.test/start", frameId: 4, width: 300, height: 200 },
                    { src: "https://other.test/inner.html", frameId: 9, width: 300, height: 200 },
                  ],
                },
              ];
        }
        return [true];
      }
    );

    await messageHandler.handleDecodedMessage({
      cmd: "read-page",
      tabId: 123,
      correlationId: "read-1",
    });

    const sent = mockClient.sendResourceToServer.mock.calls[0][0] as unknown as {
      unreachableFrames: { frameId: number }[];
    };
    expect(sent.unreachableFrames.map((frame) => frame.frameId)).toEqual([9]);
  });

  it("clicks inside the frame the ref names", async () => {
    (browser.tabs.executeScript as jest.Mock).mockImplementation(
      async (_tabId: number, details: { code?: string }) => {
        const code = details.code ?? "";
        if (code.includes("win !== window.top")) {
          return [{ reachable: false, url: "https://other.test/inner.html" }];
        }
        return [{ target: 'button "Press"', detail: "clicked", scrollY: 0 }];
      }
    );

    await messageHandler.handleDecodedMessage({
      cmd: "click-element",
      tabId: 123,
      ref: "f4e1",
      correlationId: "click-1",
    });

    const clickCall = (browser.tabs.executeScript as jest.Mock).mock.calls.find(
      ([, details]) => details.code?.includes("__bcmDispatchClick(el")
    );
    expect(clickCall?.[1].frameId).toBe(4);
    expect(clickCall?.[1].code).toContain('"ref":"e1"');
  });

  it("refuses a drag whose two ends sit in different documents", async () => {
    await expect(
      messageHandler.handleDecodedMessage({
        cmd: "drag-element",
        tabId: 123,
        ref: "f4e1",
        to: { ref: "e2" },
        correlationId: "drag-1",
      })
    ).rejects.toThrow("different frames");
  });

  describe("a detached frame that is not shown", () => {
    const VISIBILITY_SCRIPT = "browser.runtime.getFrameId";

    type Details = { code?: string; frameId?: number };

    // Frame 4 is display:none in the top document, frame 5 is shown.
    function twoFrames(includeHidden: boolean, answer: (details: Details, code: string) => unknown) {
      (browser.storage.local.get as jest.Mock).mockResolvedValue({
        config: {
          secret: "test-secret",
          toolSettings: {},
          permissionMode: "denylist",
          domainDenyList: [],
          ports: [8089],
          auditLog: [],
          includeHiddenElements: includeHidden,
        },
      });
      (browser.webNavigation.getAllFrames as jest.Mock).mockResolvedValue([
        { frameId: 0, parentFrameId: -1, url: "https://example.com/" },
        { frameId: 4, parentFrameId: 0, url: "https://other.test/off.html" },
        { frameId: 5, parentFrameId: 0, url: "https://other.test/on.html" },
      ]);
      (browser.find.find as jest.Mock).mockResolvedValue({ count: 0 });
      (browser.tabs.executeScript as jest.Mock).mockImplementation(
        async (_tabId: number, details: Details) => {
          const code = details.code ?? "";
          if (code.includes("win !== window.top")) {
            const page = details.frameId === 4 ? "off" : "on";
            return [{ reachable: false, url: `https://other.test/${page}.html` }];
          }
          if (code.includes(VISIBILITY_SCRIPT)) {
            return [[[4, false], [5, true]]];
          }
          return [answer(details, code)];
        }
      );
    }

    const button = (ref: string, name: string) => ({
      kind: "element",
      ref,
      role: "button",
      name,
      tag: "button",
    });

    async function read(includeHidden: boolean) {
      twoFrames(includeHidden, (details, code) => {
        if (!code.includes("__bcmCollapsed(")) {
          return true;
        }
        if (details.frameId === 4) {
          return {
            ...emptyPage([{ kind: "text", text: "secret words" }, button("e1", "Trap")]),
            totalElements: 1,
            listedElements: 1,
            collapsed: [{ label: "secret section", kind: "details" }],
          };
        }
        if (details.frameId === 5) {
          return {
            ...emptyPage([{ kind: "text", text: "open words" }, button("e1", "Press")]),
            totalElements: 1,
            listedElements: 1,
          };
        }
        return {
          ...emptyPage([{ kind: "text", text: "the page itself" }]),
          totalElements: 0,
          listedElements: 0,
          unreachableFrames: [
            { src: "https://other.test/off.html", frameId: 4, width: 0, height: 0, hidden: true },
          ],
        };
      });
      await messageHandler.handleDecodedMessage({
        cmd: "read-page",
        tabId: 123,
        correlationId: "read-1",
      });
      return mockClient.sendResourceToServer.mock.calls[0][0] as unknown as {
        text: string;
        totalElements: number;
        listedElements: number;
        hiddenElements: number;
        collapsed: unknown[];
        unreachableFrames: unknown[];
      };
    }

    it("is only counted by a read", async () => {
      const sent = await read(false);

      expect(sent.text).not.toContain("secret");
      expect(sent.text).not.toContain("off.html");
      expect(sent.text).not.toContain("f4e1");
      expect(sent.text).toContain("open words");
      expect([sent.totalElements, sent.listedElements, sent.hiddenElements]).toEqual([2, 1, 1]);
      expect(sent.collapsed).toEqual([]);
      expect(sent.unreachableFrames).toEqual([]);
    });

    it("is listed after the visible frames, marked hidden, when a read asks to", async () => {
      const sent = await read(true);

      expect(sent.text).not.toContain("secret");
      expect(sent.text).toContain('[f4e1] button "Trap" hidden');
      expect(sent.text.indexOf("## frame other.test/off.html")).toBeGreaterThan(
        sent.text.indexOf('[f5e1] button "Press"')
      );
      expect([sent.totalElements, sent.listedElements, sent.hiddenElements]).toEqual([2, 2, 1]);
      expect(sent.collapsed).toEqual([]);
    });

    it("adds the hidden text of the shown frames only", async () => {
      twoFrames(false, (details, code) => {
        if (!code.includes("__bcmCollapsed(")) {
          return true;
        }
        const hiddenTextChars = details.frameId === 4 ? 100 : details.frameId === 5 ? 20 : 3;
        return { ...emptyPage(), hiddenTextChars };
      });
      await messageHandler.handleDecodedMessage({
        cmd: "read-page",
        tabId: 123,
        correlationId: "read-1",
      });

      expect(mockClient.sendResourceToServer.mock.calls[0][0]).toMatchObject({
        hiddenTextChars: 23,
      });
    });

    async function find(includeHidden: boolean) {
      const asked: number[] = [];
      twoFrames(includeHidden, (details, code) => {
        if (!code.includes("var nameAttributes")) {
          return true;
        }
        asked.push(details.frameId ?? 0);
        return details.frameId
          ? {
              matches: [
                { ref: "e1", tag: "p", context: "Search", controls: [{ ref: "e2", label: "button" }] },
              ],
            }
          : { matches: [] };
      });
      await messageHandler.handleDecodedMessage({
        cmd: "find-highlight",
        tabId: 123,
        queryPhrase: "Search",
        correlationId: "find-1",
      });
      const sent = mockClient.sendResourceToServer.mock.calls[0][0] as unknown as {
        matches: { ref: string; hidden?: boolean; controls: { ref: string; hidden?: boolean }[] }[];
      };
      return { asked, matches: sent.matches };
    }

    it("is skipped by a find", async () => {
      const { asked, matches } = await find(false);

      expect(asked).toEqual([0, 5]);
      expect(matches.map((match) => match.ref)).toEqual(["f5e1"]);
    });

    it("is searched last by a find that asks for hidden elements", async () => {
      const { asked, matches } = await find(true);

      expect(asked).toEqual([0, 5, 4]);
      expect(matches.map((match) => [match.ref, match.hidden])).toEqual([
        ["f5e1", undefined],
        ["f4e1", true],
      ]);
      expect(matches[1].controls).toEqual([{ ref: "f4e2", label: "button", hidden: true }]);
    });

    async function media(includeHidden: boolean) {
      const image = (name: string, hidden?: boolean) => ({
        url: `https://example.com/${name}.png`,
        kind: "image",
        ...(hidden ? { hidden } : {}),
      });
      twoFrames(includeHidden, (details, code) => {
        if (!code.includes("function addPlayable")) {
          return true;
        }
        // Each frame also holds one image its own document hides.
        const name = details.frameId === 4 ? "off" : details.frameId === 5 ? "on" : "top";
        const items = [image(name)];
        if (includeHidden && details.frameId) {
          items.push(image(`${name}-ghost`, true));
        }
        return {
          items,
          totalItems: items.length,
          hiddenItems: details.frameId ? 1 : 0,
          isTruncated: false,
          unreachableFrames: details.frameId ? 0 : 2,
        };
      });
      await messageHandler.handleDecodedMessage({
        cmd: "get-media",
        tabId: 123,
        correlationId: "media-1",
      });
      const sent = mockClient.sendResourceToServer.mock.calls[0][0] as unknown as {
        items: { url: string; hidden?: boolean }[];
        totalItems: number;
        hiddenItems: number;
      };
      return {
        ...sent,
        listed: sent.items.map((item) => [item.url.replace(/^.*\/|\.png$/g, ""), item.hidden]),
      };
    }

    it("has its media only counted as hidden", async () => {
      const sent = await media(false);

      expect(sent.listed).toEqual([["top", undefined], ["on", undefined]]);
      expect(sent.totalItems).toBe(2);
      expect(sent.hiddenItems).toBe(3);
    });

    it("has its media listed last, marked hidden, when asked for", async () => {
      const sent = await media(true);

      expect(sent.listed).toEqual([
        ["top", undefined],
        ["on", undefined],
        ["on-ghost", true],
        ["off", true],
        ["off-ghost", true],
      ]);
      expect(sent.totalItems).toBe(5);
      expect(sent.hiddenItems).toBe(3);
    });
  });

  describe("find across documents", () => {
    type FindAnswer = { matches: { ref: string; tag: string; context: string }[]; more?: boolean };

    function answerFind(answer: (byName: boolean, frameId: number | undefined, code: string) => FindAnswer) {
      (browser.find.find as jest.Mock).mockResolvedValue({ count: 0 });
      (browser.tabs.executeScript as jest.Mock).mockImplementation(
        async (_tabId: number, details: { code?: string; frameId?: number }) => {
          const code = details.code ?? "";
          if (code.includes("win !== window.top")) {
            return [{ reachable: false, url: "https://other.test/inner.html" }];
          }
          if (code.includes("var nameAttributes")) {
            return [answer(code.includes("var byName = true"), details.frameId, code)];
          }
          return [true];
        }
      );
    }

    async function find(maxMatches?: number) {
      await messageHandler.handleDecodedMessage({
        cmd: "find-highlight",
        tabId: 123,
        queryPhrase: "Search",
        maxMatches,
        correlationId: "find-1",
      });
      return mockClient.sendResourceToServer.mock.calls[0][0] as { matches: { ref: string }[]; moreMatches?: boolean };
    }

    it("reads text in a frame before falling back to control names anywhere", async () => {
      const passes: string[] = [];
      answerFind((byName, frameId) => {
        passes.push(`${byName ? "names" : "text"}:${frameId ?? 0}`);
        if (byName) {
          return { matches: [{ ref: "e9", tag: "input", context: 'placeholder="Search"' }] };
        }
        return { matches: frameId === 4 ? [{ ref: "e1", tag: "p", context: "Search here" }] : [] };
      });

      const sent = await find();

      expect(sent.matches.map((match) => match.ref)).toEqual(["f4e1"]);
      expect(passes).toEqual(["text:0", "text:4"]);
    });

    it("does not run the name pass in a frame the text pass could not reach", async () => {
      const passes: string[] = [];
      answerFind((byName, frameId) => {
        passes.push(`${byName ? "names" : "text"}:${frameId ?? 0}`);
        if (frameId === 4) {
          throw new Error("stalled");
        }
        return { matches: byName ? [{ ref: "e9", tag: "input", context: 'placeholder="Search"' }] : [] };
      });

      const sent = await find();

      expect(sent.matches.map((match) => match.ref)).toEqual(["e9"]);
      expect(passes).toEqual(["text:0", "text:4", "names:0"]);
    });

    it("says more exist when a frame past a full budget still holds a match", async () => {
      const name = { ref: "e9", tag: "input", context: 'placeholder="Search"' };
      answerFind((byName, frameId, code) => {
        if (!byName) {
          return { matches: [] };
        }
        if (frameId === 4) {
          return code.includes("var maxMatches = 0") ? { matches: [], more: true } : { matches: [name] };
        }
        return { matches: [name, name] };
      });

      const sent = await find(2);

      expect(sent.matches).toHaveLength(2);
      expect(sent.moreMatches).toBe(true);
    });
  });
});
