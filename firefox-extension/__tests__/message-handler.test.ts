import { MessageHandler } from "../message-handler";
import { WebsocketClient } from "../client";
import { SessionChannel } from "../session-channel";
import type { ServerMessageRequest } from "@browser-control-mcp/common";
import { ExtensionConfig } from "../extension-config";
import { grantTabAuthorization, revokeTabAuthorization } from "../tab-authorization";
import { forgetPageEvents, recordPageEvent } from "../page-events";
import { DIALOG_GUARD_PROBE } from "../dialog-guard";

// Mock the WebsocketClient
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

describe("MessageHandler", () => {
  let messageHandler: MessageHandler;
  let mockClient: jest.Mocked<WebsocketClient>;
  let defaultConfig: ExtensionConfig;

  beforeEach(() => {
    jest.resetAllMocks();
    (WebsocketClient as unknown as jest.Mock).mockImplementation(() => ({
      sendResourceToServer: jest.fn().mockResolvedValue(undefined),
      sendErrorToServer: jest.fn().mockResolvedValue(undefined),
    }));
    (browser.webNavigation.getAllFrames as jest.Mock).mockResolvedValue([]);
    (browser.browserAction.setBadgeText as jest.Mock).mockResolvedValue(undefined);
    (browser.browserAction.setBadgeBackgroundColor as jest.Mock).mockResolvedValue(undefined);
    (browser.i18n.getMessage as jest.Mock).mockImplementation((key: string) => key);

    // Create a new instance of WebsocketClient and MessageHandler
    mockClient = new WebsocketClient(
      8080,
      "test-secret"
    ) as jest.Mocked<WebsocketClient>;
    messageHandler = new MessageHandler(new SessionChannel(mockClient));

    // Mock browser.storage.local.get to return default config
    defaultConfig = {
      secret: "test-secret",
      toolSettings: {
        "open-browser-tab": true,
        "close-browser-tabs": true,
        "get-list-of-open-tabs": true,
        "get-recent-browser-history": true,
        "get-tab-web-content": true,
        "resize-browser-window": true,
        "find-highlight-in-browser-tab": true,
      },
      permissionMode: "denylist" as const,
      domainDenyList: [],
      ports: [8089],
      auditLog: [],
    };

    (browser.storage.local.get as jest.Mock).mockResolvedValue({
      config: defaultConfig,
    });
  });

  const allowTab = (overrides: Record<string, unknown> = {}): void => {
    (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
    (browser.tabs.get as jest.Mock).mockResolvedValue({
      id: 123,
      url: "https://example.com",
      ...overrides,
    });
  };

  const tab = (overrides: Record<string, unknown> = {}) => ({
    id: 123,
    url: "https://example.com",
    title: "Example",
    windowId: 1,
    active: true,
    ...overrides,
  });

  const mockAgentWindow = (): void => {
    (browser.tabs.create as jest.Mock).mockResolvedValue({ id: 321 });
    (browser.windows.getLastFocused as jest.Mock).mockResolvedValue({
      id: 1, left: 100, top: 20, width: 2000, height: 1000,
    });
    (browser.windows.create as jest.Mock).mockResolvedValue({ id: 9, width: 1600, height: 900 });
    (browser.tabs.query as jest.Mock).mockResolvedValue([]);
  };

  describe("handleDecodedMessage", () => {
    describe("refusals", () => {
      afterEach(() => {
        revokeTabAuthorization(123);
      });

      it.each([
        [
          "open-tab",
          { cmd: "open-tab", url: "https://example.com", correlationId: "test-correlation-id" },
          "open-browser-tab",
          "Command 'open-tab' is disabled in extension settings: 'toolOpenBrowserTabName' in the extension popup is off.",
          () => browser.tabs.create as jest.Mock,
        ],
        [
          "upload-chunk",
          {
            cmd: "upload-chunk",
            correlationId: "test-correlation-id",
            tabId: 123,
            uploadId: "u1",
            base64: "AAAA",
          },
          "upload-files",
          "Command 'upload-chunk' is disabled in extension settings",
          () => browser.tabs.executeScript as jest.Mock,
        ],
        [
          "download-file",
          { cmd: "download-file", correlationId: "test-correlation-id", tabId: 123, ref: "e3" },
          "download-file",
          "Command 'download-file' is disabled in extension settings",
          () => browser.downloads.download as jest.Mock,
        ],
        [
          "capture-screenshot",
          { cmd: "capture-screenshot", tabId: 123, correlationId: "test-correlation-id" },
          "capture-tab-screenshot",
          "Command 'capture-screenshot' is disabled in extension settings: 'toolCaptureTabScreenshotName' in the extension popup is off.",
          () => browser.tabs.captureVisibleTab as jest.Mock,
        ],
      ] as [string, ServerMessageRequest, string, string, () => jest.Mock][])(
        "rejects %s while its switch is off",
        async (_command, request, toolKey, error, spy) => {
          (browser.storage.local.get as jest.Mock).mockResolvedValue({
            config: {
              ...defaultConfig,
              toolSettings: { ...defaultConfig.toolSettings, [toolKey]: false },
            },
          });

          await expect(messageHandler.handleDecodedMessage(request)).rejects.toThrow(error);
          expect(spy()).not.toHaveBeenCalled();
        }
      );

      type Refusal = {
        name: string;
        request: ServerMessageRequest;
        config?: Partial<ExtensionConfig>;
        tab?: Record<string, unknown>;
        permission?: boolean;
        grant?: boolean;
        error: string;
        spy: () => jest.Mock;
      };

      it.each<Refusal>([
        {
          name: "a URL out of the configured scope",
          request: { cmd: "open-tab", url: "http://example.com", correlationId: "test-correlation-id" },
          error: "HTTPS pages and http:// on localhost only",
          spy: () => browser.tabs.create as jest.Mock,
        },
        {
          name: "opening a domain on the deny list",
          request: { cmd: "open-tab", url: "https://example.com", correlationId: "test-correlation-id" },
          config: { domainDenyList: ["example.com", "another.com"] },
          error: "Domain in user defined deny list",
          spy: () => browser.tabs.create as jest.Mock,
        },
        {
          name: "reading a tab on the deny list",
          request: { cmd: "read-page", tabId: 123, correlationId: "test-correlation-id" },
          config: { domainDenyList: ["example.com"] },
          tab: { id: 123, url: "https://example.com" },
          error: "Domain in tab URL is in the deny list",
          spy: () => browser.tabs.executeScript as jest.Mock,
        },
        {
          name: "reading a page without host permission",
          request: { cmd: "read-page", tabId: 123, correlationId: "test-correlation-id" },
          tab: { id: 123, url: "https://example.com" },
          permission: false,
          error: 'not yet granted permission to access the domain "https://example.com"',
          spy: () => browser.tabs.executeScript as jest.Mock,
        },
        {
          name: "finding in a page without host permission",
          request: {
            cmd: "find-highlight",
            tabId: 123,
            queryPhrase: "test",
            correlationId: "test-correlation-id",
          },
          tab: { id: 123, url: "https://example.com" },
          permission: false,
          error: "not yet granted permission for the following operations: find",
          spy: () => browser.find.find as jest.Mock,
        },
        {
          name: "a screenshot of a tab on the deny list",
          request: { cmd: "capture-screenshot", tabId: 123, correlationId: "test-correlation-id" },
          config: { domainDenyList: ["example.com"] },
          tab: tab(),
          grant: true,
          error: "Domain in tab URL is in the deny list",
          spy: () => browser.tabs.captureVisibleTab as jest.Mock,
        },
      ])("refuses $name", async ({ request, config, tab: openTab, permission, grant, error, spy }) => {
        if (grant) {
          grantTabAuthorization(123, "https://example.com");
        }
        if (config) {
          (browser.storage.local.get as jest.Mock).mockResolvedValue({
            config: { ...defaultConfig, ...config },
          });
        }
        if (openTab) {
          (browser.tabs.get as jest.Mock).mockResolvedValue(openTab);
        }
        if (permission !== undefined) {
          (browser.permissions.contains as jest.Mock).mockResolvedValue(permission);
        }

        await expect(messageHandler.handleDecodedMessage(request)).rejects.toThrow(error);
        expect(spy()).not.toHaveBeenCalled();
      });
    });

    describe("resize-window with its switch off", () => {
      const resizeRequest = (tabId: number): ServerMessageRequest => ({
        cmd: "resize-window",
        tabId,
        width: 800,
        left: 10,
        correlationId: "test-correlation-id",
      });

      beforeEach(() => {
        (browser.storage.local.get as jest.Mock).mockResolvedValue({
          config: {
            ...defaultConfig,
            toolSettings: { ...defaultConfig.toolSettings, "resize-browser-window": false },
          },
        });
        (browser.tabs.get as jest.Mock).mockResolvedValue({ windowId: 9 });
        (browser.windows.update as jest.Mock).mockResolvedValue({
          width: 800,
          height: 600,
          left: 10,
          top: 20,
        });
      });

      const openedTabs = (): Set<number> =>
        (messageHandler as unknown as { openedTabs: Set<number> }).openedTabs;

      const switchedOff = (patch: Partial<ExtensionConfig>): void => {
        (browser.storage.local.get as jest.Mock).mockResolvedValue({
          config: {
            ...defaultConfig,
            toolSettings: { ...defaultConfig.toolSettings, "resize-browser-window": false },
            ...patch,
          },
        });
      };

      it.each([
        ["the session's popup window of a tab it opened", {}],
      ] as [string, Partial<ExtensionConfig>][])("resizes and moves %s", async (_name, patch) => {
        switchedOff(patch);
        openedTabs().add(5);
        (browser.windows.get as jest.Mock).mockResolvedValue({ type: "popup" });

        await messageHandler.handleDecodedMessage(resizeRequest(5));

        expect(browser.windows.update).toHaveBeenCalledWith(9, {
          width: 800,
          left: 10,
          state: "normal",
        });
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "window-resized",
          correlationId: "test-correlation-id",
          tabId: 5,
          width: 800,
          height: 600,
          left: 10,
          top: 20,
        });
      });

      it.each([
        ["the session's popup window once the agent window is switched off", { agentWindow: false }, 5, true, "popup"],
        ["a window the user owns", {}, 6, false, "normal"],
      ] as [string, Partial<ExtensionConfig>, number, boolean, string][])(
        "refuses %s",
        async (_name, patch, tabId, opened, windowType) => {
          switchedOff(patch);
          if (opened) {
            openedTabs().add(tabId);
          }
          (browser.windows.get as jest.Mock).mockResolvedValue({ type: windowType });

          await expect(
            messageHandler.handleDecodedMessage(resizeRequest(tabId))
          ).rejects.toThrow("is disabled in extension settings");
          expect(browser.windows.update).not.toHaveBeenCalled();
        }
      );
    });

    describe("hold release", () => {
      type Internals = {
        openedTabs: Set<number>;
        claimedTabs: Map<number, unknown>;
        touchTab(tabId: number, holdMs: number): void;
      };
      const internals = () => messageHandler as unknown as Internals;

      const runOutHold = async () => {
        jest.advanceTimersByTime(150);
        await jest.advanceTimersByTimeAsync(0);
      };

      beforeEach(() => {
        jest.useFakeTimers();
        (browser.tabs.executeScript as jest.Mock).mockResolvedValue([true]);
      });

      afterEach(() => {
        jest.useRealTimers();
      });

      it.each([
        ["keeps a tab this session opened after its hold runs out", 5, true],
        ["gives a user's tab back completely after its hold runs out", 6, false],
      ])("%s", async (_name, tabId, opened) => {
        if (opened) {
          internals().openedTabs.add(tabId);
        }
        internals().touchTab(tabId, 100);

        await runOutHold();

        expect(internals().openedTabs.has(tabId)).toBe(opened);
        expect(internals().claimedTabs.has(tabId)).toBe(false);
      });

      it("still lets the session resize its own window once the hold has run out", async () => {
        (browser.storage.local.get as jest.Mock).mockResolvedValue({
          config: {
            ...defaultConfig,
            toolSettings: { ...defaultConfig.toolSettings, "resize-browser-window": false },
          },
        });
        (browser.tabs.get as jest.Mock).mockResolvedValue({ windowId: 9 });
        (browser.windows.get as jest.Mock).mockResolvedValue({ type: "popup" });
        (browser.windows.update as jest.Mock).mockResolvedValue({
          width: 800,
          height: 600,
          left: 10,
          top: 20,
        });
        internals().openedTabs.add(5);
        internals().touchTab(5, 100);

        await runOutHold();
        await messageHandler.handleDecodedMessage({
          cmd: "resize-window",
          tabId: 5,
          width: 800,
          left: 10,
          correlationId: "test-correlation-id",
        });

        expect(browser.windows.update).toHaveBeenCalledWith(9, {
          width: 800,
          left: 10,
          state: "normal",
        });
      });
    });

    describe("lead before an action", () => {
      it.each([
        ["waits when the overlay points at an element", { top: 0, left: 0, width: 10, height: 10 }, true],
        ["does not wait when there is nothing to point at", null, false],
      ])("%s", async (_name, rect, waits) => {
        allowTab();
        defaultConfig.overlayTimings = { leadMs: 37 };
        (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
          { rect, target: "button", wasInView: true, detail: "clicked", scrollY: 0 },
        ]);
        const timer = jest.spyOn(global, "setTimeout");

        await messageHandler.handleDecodedMessage({
          cmd: "click-element",
          tabId: 123,
          ref: "e1",
          correlationId: "test-correlation-id",
        } as ServerMessageRequest);

        expect(timer.mock.calls.some(([, ms]) => ms === 37)).toBe(waits);
        timer.mockRestore();
      });
    });

    describe("text cap of a read", () => {
      it.each([
        ["a plain read", {}, 50_000],
        ["a scoped read", { ref: "e1" }, 20_000],
        ["a full read", { full: true }, 20_000],
        ["a continued read", { offset: 10 }, 20_000],
        ["a controls-only read", { controlsOnly: true }, 20_000],
      ])("cuts %s at its own length", async (_name, extra, length) => {
        allowTab();
        (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
          {
            items: [{ kind: "text", text: "x".repeat(60_000) }],
            totalElements: 0,
            listedElements: 0,
            hiddenElements: 0,
            elementsTruncated: false,
            collapsed: [],
            unreachableFrames: [],
          },
        ]);

        await messageHandler.handleDecodedMessage({
          cmd: "read-page",
          tabId: 123,
          correlationId: "test-correlation-id",
          ...extra,
        } as ServerMessageRequest);

        const sent = mockClient.sendResourceToServer.mock.calls[0][0] as unknown as {
          text: string;
          isTruncated: boolean;
        };
        expect(sent.text).toHaveLength(length);
        expect(sent.isTruncated).toBe(true);
      });
    });

    describe("expectedOrigin", () => {
      const clickRequest: ServerMessageRequest = {
        cmd: "click-element",
        tabId: 123,
        ref: "e4",
        correlationId: "test-correlation-id",
        expectedOrigin: "https://example.com",
      };

      it("refuses to act once the tab has moved elsewhere", async () => {
        (browser.tabs.get as jest.Mock).mockResolvedValue({
          id: 123,
          url: "https://elsewhere.test/checkout",
        });

        await expect(
          messageHandler.handleDecodedMessage(clickRequest)
        ).rejects.toThrow(/is on https:\/\/elsewhere.test\/checkout, not on/);

        expect(browser.tabs.executeScript).not.toHaveBeenCalled();
      });

      it("refuses an unauthorized tab without saying where it is", async () => {
        (browser.storage.local.get as jest.Mock).mockResolvedValue({
          config: { ...defaultConfig, permissionMode: "allowlist" },
        });
        (browser.tabs.get as jest.Mock).mockResolvedValue({
          id: 123,
          title: "Checkout",
          url: "https://elsewhere.test/checkout",
        });

        await expect(
          messageHandler.handleDecodedMessage(clickRequest)
        ).rejects.toThrow(/has not been authorized/);

        expect(browser.tabs.executeScript).not.toHaveBeenCalled();
      });

      it("asks for the tab once for the origin check, the audit log and the access check", async () => {
        allowTab({ url: "https://example.com/cart" });
        (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
          { target: "button", detail: "Clicked", url: "https://example.com/cart" },
        ]);

        await messageHandler.handleDecodedMessage(clickRequest);

        const before = (browser.tabs.get as jest.Mock).mock.calls.length;
        await messageHandler.handleDecodedMessage({ ...clickRequest });
        expect((browser.tabs.get as jest.Mock).mock.calls.length - before).toBe(2);
      });

      it("acts when the tab is still on the origin that was read", async () => {
        allowTab({ url: "https://example.com/cart" });
        (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
          { target: "button", detail: "Clicked", url: "https://example.com/cart" },
        ]);

        await messageHandler.handleDecodedMessage(clickRequest);

        expect(browser.tabs.executeScript).toHaveBeenCalled();
      });
    });

    describe("background mode", () => {
      const keyRequest: ServerMessageRequest = {
        cmd: "press-key",
        tabId: 123,
        key: "a",
        modifiers: [],
        correlationId: "test-correlation-id",
      };

      const driveKeyPress = async (backgroundMode?: boolean): Promise<void> => {
        (browser.storage.local.get as jest.Mock).mockResolvedValue({
          config:
            backgroundMode === undefined
              ? defaultConfig
              : { ...defaultConfig, backgroundMode },
        });
        allowTab();
        (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
          { target: "input", detail: "Pressed a", url: "https://example.com" },
        ]);

        await messageHandler.handleDecodedMessage(keyRequest);
      };

      it.each([
        [false, true],
        [undefined, false],
      ])("with background mode %s, an interaction brings the tab forward: %s", async (backgroundMode, brought) => {
        await driveKeyPress(backgroundMode);

        const update = expect(browser.tabs.update);
        (brought ? update : update.not).toHaveBeenCalledWith(123, { active: true });
      });
    });

    describe("open-tab command", () => {
      const driveOpen = async (
        request: ServerMessageRequest,
        tabId = 123
      ): Promise<void> => {
        (browser.tabs.executeScript as jest.Mock).mockImplementation(
          (_tabId, details) =>
            String(details.code).includes("__bcmQuietWatch")
              ? Promise.resolve([{ sinceMs: 60_000 }])
              : Promise.resolve([true])
        );
        const url = (request as { url: string }).url;
        const pending = messageHandler.handleDecodedMessage(request);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));
        for (const [listener] of (
          browser.webNavigation.onCommitted.addListener as jest.Mock
        ).mock.calls) {
          listener({ tabId, frameId: 0, url });
        }
        recordPageEvent(tabId, "guard", url);
        await pending;
      };

      beforeEach(() => {
        (browser.tabs.query as jest.Mock).mockResolvedValue([]);
      });

      afterEach(() => {
        (browser.tabs.onUpdated.addListener as jest.Mock).mockClear();
      });

      it("should open a new tab and send the tab ID to the server", async () => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "open-tab",
          url: "https://example.com",
          correlationId: "test-correlation-id",
        };

        const mockTab = { id: 123 };
        (browser.tabs.create as jest.Mock).mockResolvedValue(mockTab);

        // Act
        await driveOpen(request);

        // Assert
        expect(browser.tabs.create).toHaveBeenCalledWith({
          url: "about:blank",
          active: false,
        });
        expect(browser.tabs.update).toHaveBeenCalledWith(123, {
          url: "https://example.com",
        });
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "opened-tab-id",
          correlationId: "test-correlation-id",
          tabId: 123,
        });
        const overlayCalls = (
          browser.tabs.executeScript as jest.Mock
        ).mock.calls.filter(([, details]) =>
          String(details.code).includes("__bcmOverlay")
        );
        expect(overlayCalls.length).toBeGreaterThan(0);
      });

      it("should open the tab in the foreground when background mode is off", async () => {
        // Arrange
        (browser.storage.local.get as jest.Mock).mockResolvedValue({
          config: { ...defaultConfig, backgroundMode: false },
        });

        const request: ServerMessageRequest = {
          cmd: "open-tab",
          url: "https://example.com",
          correlationId: "test-correlation-id",
        };
        (browser.tabs.create as jest.Mock).mockResolvedValue({ id: 123 });

        // Act
        await driveOpen(request);

        // Assert
        expect(browser.tabs.create).toHaveBeenCalledWith({
          url: "about:blank",
          active: true,
        });
      });

      it("opens the tab in a window of its own, centred on the browser window and behind it", async () => {
        mockAgentWindow();

        await driveOpen({
          cmd: "open-tab",
          url: "https://example.com",
          newWindow: true,
          correlationId: "test-correlation-id",
        }, 321);

        expect(browser.windows.getLastFocused).toHaveBeenCalledWith({ windowTypes: ["normal"] });
        expect(browser.windows.create).toHaveBeenCalledWith({
          tabId: 321,
          type: "popup",
          focused: false,
        });
        expect(browser.windows.update).toHaveBeenNthCalledWith(1, 9, { left: 300, top: 70 });
        expect(browser.windows.update).toHaveBeenNthCalledWith(2, 9, { focused: true });
        expect(browser.windows.update).toHaveBeenNthCalledWith(3, 1, { focused: true });
        expect(browser.windows.update).toHaveBeenCalledTimes(3);
        expect(browser.tabs.update).toHaveBeenCalledWith(321, {
          url: "https://example.com",
        });
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "opened-tab-id",
          correlationId: "test-correlation-id",
          tabId: 321,
          agentWindow: true,
        });
      });

      it.each([
        ["autonomous", false, false, false],
        ["existing", false, false, false],
        ["existing", true, false, true],
        ["agent-window", false, true, false],
        ["agent-window", true, true, false],
      ] as const)("opens with %s policy and newWindow %s", async (policy, newWindow, own, ignored) => {
        (browser.storage.local.get as jest.Mock).mockResolvedValue({
          config: { ...defaultConfig, tabOpenPolicy: policy },
        });
        mockAgentWindow();

        await driveOpen({
          cmd: "open-tab",
          url: "https://example.com",
          ...(newWindow ? { newWindow: true } : {}),
          correlationId: "test-correlation-id",
        }, 321);

        expect(browser.windows.create).toHaveBeenCalledTimes(own ? 1 : 0);
        expect(browser.windows.update).toHaveBeenCalledTimes(own ? 3 : 0);
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "opened-tab-id",
          correlationId: "test-correlation-id",
          tabId: 321,
          ...(own ? { agentWindow: true } : {}),
          ...(ignored ? { newWindowIgnored: true } : {}),
        });
      });

      describe("container inheritance", () => {
        afterEach(() => {
          (browser.tabs.query as jest.Mock).mockReset();
        });

        type Inheritance = {
          name: string;
          config: Partial<ExtensionConfig>;
          queryResults: unknown[][];
          requested?: string;
          created: string;
          ignored?: boolean;
          queried?: object;
          lastQueried?: object;
        };

        it.each<Inheritance>([
          {
            name: "inherits the container of the tab on screen, not a hidden one",
            config: {},
            queryResults: [
              [
                { id: 11, hidden: true, cookieStoreId: "firefox-container-9" },
                { id: 12, hidden: false, cookieStoreId: "firefox-container-1" },
              ],
            ],
            created: "firefox-container-1",
            queried: { active: true, lastFocusedWindow: true },
          },
          {
            name: "opens in the container the request names while the policy is auto",
            config: {},
            queryResults: [[{ id: 12, hidden: false, cookieStoreId: "firefox-container-1" }]],
            requested: "firefox-container-6",
            created: "firefox-container-6",
            ignored: false,
          },
          {
            name: "reports the container it asked for as unused while the policy is inherit",
            config: { containerPolicy: "inherit" },
            queryResults: [[{ id: 12, hidden: false, cookieStoreId: "firefox-container-1" }]],
            requested: "firefox-container-6",
            created: "firefox-container-1",
            ignored: true,
          },
          {
            name: "carries a stored default policy over to the default jar",
            config: { containerPolicy: "default" },
            queryResults: [[{ id: 12, hidden: false, cookieStoreId: "firefox-container-1" }]],
            created: "firefox-default",
          },
          {
            name: "carries the retired inheritContainer flag over to the default jar",
            config: { inheritContainer: false },
            queryResults: [[{ id: 12, hidden: false, cookieStoreId: "firefox-container-1" }]],
            created: "firefox-default",
          },
          {
            name: "uses the pinned container whatever the tab in front or the request carries",
            config: { containerPolicy: "fixed", containerFixedId: "firefox-container-7" },
            queryResults: [[{ id: 12, hidden: false, cookieStoreId: "firefox-default" }]],
            requested: "firefox-container-6",
            created: "firefox-container-7",
            ignored: true,
          },
          {
            name: "falls back to any active tab when the focused window reports none",
            config: {},
            queryResults: [
              [],
              [{ id: 21, hidden: false, cookieStoreId: "firefox-container-2" }],
            ],
            created: "firefox-container-2",
            lastQueried: { active: true },
          },
        ])(
          "$name",
          async ({ config, queryResults, requested, created, ignored, queried, lastQueried }) => {
            (browser.storage.local.get as jest.Mock).mockResolvedValue({
              config: { ...defaultConfig, ...config },
            });
            const query = browser.tabs.query as jest.Mock;
            queryResults.slice(0, -1).forEach((results) => query.mockResolvedValueOnce(results));
            query.mockResolvedValue(queryResults[queryResults.length - 1]);
            (browser.tabs.create as jest.Mock).mockResolvedValue({ id: 13 });

            await driveOpen(
              {
                cmd: "open-tab",
                url: "https://example.com",
                ...(requested ? { cookieStoreId: requested } : {}),
                correlationId: "test-correlation-id",
              } as ServerMessageRequest,
              13
            );

            if (queried) {
              expect(query).toHaveBeenCalledWith(queried);
            }
            if (lastQueried) {
              expect(query).toHaveBeenLastCalledWith(lastQueried);
            }
            expect(browser.tabs.create).toHaveBeenCalledWith({
              url: "about:blank",
              cookieStoreId: created,
              active: false,
            });
            if (ignored !== undefined) {
              expect(mockClient.sendResourceToServer).toHaveBeenCalledWith(
                ignored
                  ? expect.objectContaining({ containerIgnored: true })
                  : expect.not.objectContaining({ containerIgnored: true })
              );
            }
          }
        );
      });

      it("should open a new tab in the domain is not in the deny list", async () => {
        // Arrange
        (browser.storage.local.get as jest.Mock).mockResolvedValue({
          config: { ...defaultConfig, domainDenyList: ["example.com", "another.com"] },
        });

        const request: ServerMessageRequest = {
          cmd: "open-tab",
          url: "https://allowed.com",
          correlationId: "test-correlation-id",
        };

        const mockTab = { id: 123 };
        (browser.tabs.create as jest.Mock).mockResolvedValue(mockTab);

        // Act
        await driveOpen(request);

        // Assert
        expect(browser.tabs.create).toHaveBeenCalledWith({
          url: "about:blank",
          active: false,
        });
        expect(browser.tabs.update).toHaveBeenCalledWith(123, {
          url: "https://allowed.com",
        });
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "opened-tab-id",
          correlationId: "test-correlation-id",
          tabId: 123,
        });
      });
    });

    describe("upload-chunk command", () => {
      const allowUploads = () => {
        defaultConfig.toolSettings = {
          ...defaultConfig.toolSettings,
          "upload-files": true,
        };
        allowTab();
      };

      it("stages a chunk in the page and answers with the bytes held so far", async () => {
        allowUploads();
        (browser.tabs.executeScript as jest.Mock).mockImplementation(
          async (_tabId: number, details: { code?: string }) =>
            (details.code ?? "").includes("__bcmUploadParts")
              ? [{ stagedBytes: 3 }]
              : [null]
        );

        await messageHandler.handleDecodedMessage({
          cmd: "upload-chunk",
          correlationId: "test-correlation-id",
          tabId: 123,
          uploadId: "u1",
          base64: "AAAA",
        });

        const staged = (browser.tabs.executeScript as jest.Mock).mock.calls.find(
          ([, details]) => details.code?.includes("__bcmUploadParts")
        );
        expect(staged?.[1].code).toContain('"u1"');
        expect(staged?.[1].code).toContain('"AAAA"');
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith(
          expect.objectContaining({
            resource: "upload-chunk-ack",
            uploadId: "u1",
            stagedBytes: 3,
          })
        );
      });
    });

    describe("fetch-media command", () => {
      it("caps the read at the stored image limit", async () => {
        defaultConfig.toolSettings = {
          ...defaultConfig.toolSettings,
          "get-media-content": true,
        };
        defaultConfig.imageLimitBytes = 20 * 1024 * 1024;
        allowTab();
        (browser.tabs.executeScript as jest.Mock).mockImplementation(
          async (_tabId: number, details: { code?: string }) => {
            const code = details.code ?? "";
            if (code.includes("credentials: 'include'")) {
              return [{ base64: "AA==", mimeType: "image/png", byteLength: 1 }];
            }
            if (code.includes("totalItems")) {
              return [
                {
                  items: [{ url: "https://example.com/a.png", kind: "image" }],
                  totalItems: 1,
                  hiddenItems: 0,
                  isTruncated: false,
                  unreachableFrames: [],
                },
              ];
            }
            return [true];
          }
        );

        await messageHandler.handleDecodedMessage({
          cmd: "get-media",
          tabId: 123,
          correlationId: "list-correlation-id",
        });
        await messageHandler.handleDecodedMessage({
          cmd: "fetch-media",
          tabId: 123,
          url: "https://example.com/a.png",
          correlationId: "fetch-correlation-id",
        });

        const fetchCall = (browser.tabs.executeScript as jest.Mock).mock.calls.find(
          ([, details]) => details.code?.includes("credentials: 'include'")
        );
        expect(fetchCall?.[1].code).toContain(`var maxBytes = ${20 * 1024 * 1024};`);
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith(
          expect.objectContaining({
            resource: "media-content",
            correlationId: "fetch-correlation-id",
            byteLength: 1,
          })
        );
      });
    });

    describe("download-file command", () => {
      const allowDownloads = () => {
        defaultConfig.toolSettings = {
          ...defaultConfig.toolSettings,
          "download-file": true,
        };
        allowTab({ cookieStoreId: "firefox-container-2" });
      };

      const completeOnChange = (id: number) => {
        (browser.downloads.download as jest.Mock).mockImplementation(async () => {
          const listener = (browser.downloads.onChanged.addListener as jest.Mock).mock
            .calls[0][0];
          listener({ id, state: { current: "complete" } });
          return id;
        });
        (browser.downloads.search as jest.Mock).mockResolvedValue([
          { id, filename: "C:\Users\me\Downloads\a.png", fileSize: 1234, mime: "image/png", state: "complete" },
        ]);
      };

      it("downloads the address of a link ref with the tab's container cookies", async () => {
        allowDownloads();
        (browser.tabs.executeScript as jest.Mock).mockImplementation(
          async (_tabId: number, details: { code?: string }) =>
            (details.code ?? "").includes("__bcmResolve")
              ? ["https://example.com/files/a.png"]
              : [null]
        );
        completeOnChange(7);

        await messageHandler.handleDecodedMessage({
          cmd: "download-file",
          correlationId: "test-correlation-id",
          tabId: 123,
          ref: "e3",
        });

        expect(browser.downloads.download).toHaveBeenCalledWith(
          expect.objectContaining({
            url: "https://example.com/files/a.png",
            cookieStoreId: "firefox-container-2",
            saveAs: false,
          })
        );
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith(
          expect.objectContaining({
            resource: "download-result",
            state: "complete",
            path: "C:\Users\me\Downloads\a.png",
            bytes: 1234,
            mimeType: "image/png",
          })
        );
        expect(browser.downloads.onChanged.removeListener).toHaveBeenCalled();
      });

      it("refuses a URL that list-page-media did not list", async () => {
        allowDownloads();

        await expect(
          messageHandler.handleDecodedMessage({
            cmd: "download-file",
            correlationId: "test-correlation-id",
            tabId: 123,
            url: "https://example.com/never-listed.png",
          })
        ).rejects.toThrow("was not listed by list-page-media");
        expect(browser.downloads.download).not.toHaveBeenCalled();
      });
    });

    describe("dialog guard", () => {
      const registration = () => ({
        unregister: jest.fn().mockResolvedValue(undefined),
      });

      const contentResult = [
        {
          items: [{ kind: "text", text: "Page content" }],
          totalElements: 0,
          listedElements: 0,
          hiddenElements: 0,
          elementsTruncated: false,
        },
      ];

      const quietProbeAware = (): void => {
        (browser.tabs.executeScript as jest.Mock).mockImplementation(
          (_tabId, details) =>
            String(details.code).includes("__bcmQuietWatch")
              ? Promise.resolve([{ sinceMs: 60_000 }])
              : Promise.resolve([true])
        );
      };

      const commitTab = (tabId: number, announced = true): void => {
        committedListener()({
          tabId,
          frameId: 0,
          url: "https://example.com/board?id=1",
        });
        if (announced) {
          recordPageEvent(tabId, "guard", "https://example.com/board?id=1");
        }
      };

      const flush = (): Promise<void> =>
        new Promise((resolve) => setTimeout(resolve, 0));

      const startOpen = (): Promise<void> =>
        messageHandler.handleDecodedMessage({
          cmd: "open-tab",
          url: "https://example.com/board?id=1",
          correlationId: "test-correlation-id",
        } as ServerMessageRequest);

      const openExample = async (announced = true): Promise<void> => {
        quietProbeAware();
        const pending = startOpen();
        await flush();
        await flush();
        commitTab(77, announced);
        await pending;
      };

      const guardInjections = () =>
        (browser.tabs.executeScript as jest.Mock).mock.calls.filter(([, details]) =>
          String(details.code).includes("__bcmDialogGuard = true")
        );

      const committedListener = (): ((details: {
        tabId: number;
        frameId: number;
        url?: string;
      }) => void) => {
        const calls = (
          browser.webNavigation.onCommitted.addListener as jest.Mock
        ).mock.calls;
        expect(calls.length).toBeGreaterThan(0);
        return calls[calls.length - 1][0];
      };

      const readFrozenTab = (): Promise<void> => {
        grantTabAuthorization(123, "https://example.com");
        allowTab({ title: "Frozen page" });
        (browser.contentScripts.register as jest.Mock).mockResolvedValue(
          registration()
        );
        (browser.tabs.reload as jest.Mock).mockResolvedValue(undefined);
        return messageHandler.handleDecodedMessage({
          cmd: "read-page",
          tabId: 123,
          correlationId: "test-correlation-id",
        } as ServerMessageRequest);
      };

      beforeEach(() => {
        (browser.tabs.query as jest.Mock).mockResolvedValue([]);
      });

      afterEach(() => {
        (browser.tabs.create as jest.Mock).mockReset();
        (browser.tabs.get as jest.Mock).mockReset();
        (browser.tabs.reload as jest.Mock).mockReset();
        (browser.contentScripts.register as jest.Mock).mockReset();
        (browser.tabs.onUpdated.addListener as jest.Mock).mockClear();
        forgetPageEvents(77);
      });

      it("registers the guard while the tab still sits on about:blank", async () => {
        (browser.contentScripts.register as jest.Mock).mockResolvedValue(
          registration()
        );
        (browser.tabs.create as jest.Mock).mockResolvedValue({ id: 77 });
        (browser.tabs.executeScript as jest.Mock).mockResolvedValue([true]);

        await openExample();

        const options = (browser.contentScripts.register as jest.Mock).mock
          .calls[0][0];
        expect(options.matches).toEqual(["https://example.com/*"]);
        expect(options.runAt).toBe("document_start");
        expect(options.allFrames).toBe(true);
        expect(String(options.js[0].code)).toContain("__bcmDialogGuard");
        expect(browser.tabs.create).toHaveBeenCalledWith(
          expect.objectContaining({ url: "about:blank" })
        );
        expect(
          (browser.contentScripts.register as jest.Mock).mock
            .invocationCallOrder[0]
        ).toBeLessThan(
          (browser.tabs.update as jest.Mock).mock.invocationCallOrder[0]
        );
      });

      it.each([
        [
          "names a document no guard reported itself on",
          false,
          expect.objectContaining({
            resource: "opened-tab-id",
            consoleMessages: [
              expect.stringContaining("https://example.com/board?id=1"),
            ],
          }),
        ],
        [
          "stays quiet when the guard announced the document it loaded in",
          true,
          {
            resource: "opened-tab-id",
            correlationId: "test-correlation-id",
            tabId: 77,
          },
        ],
      ])("%s", async (_name, announced, sent) => {
        (browser.contentScripts.register as jest.Mock).mockResolvedValue(
          registration()
        );
        (browser.tabs.create as jest.Mock).mockResolvedValue({ id: 77 });

        await openExample(announced);

        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith(sent);
      });

      it("keeps the registration only until the document has committed", async () => {
        const handle = registration();
        (browser.contentScripts.register as jest.Mock).mockResolvedValue(
          handle
        );
        (browser.tabs.create as jest.Mock).mockResolvedValue({ id: 77 });
        quietProbeAware();

        const pending = startOpen();
        await flush();
        await flush();
        expect(handle.unregister).not.toHaveBeenCalled();

        commitTab(77);
        await pending;

        expect(handle.unregister).toHaveBeenCalledTimes(1);
      });

      it("carries a dialog raised while the tab was loading", async () => {
        (browser.contentScripts.register as jest.Mock).mockResolvedValue(
          registration()
        );
        (browser.tabs.create as jest.Mock).mockResolvedValue({ id: 77 });
        quietProbeAware();

        const pending = startOpen();
        await flush();
        recordPageEvent(77, "dialog", "alert: closed for maintenance");
        recordPageEvent(77, "console", "console.error: boom");
        commitTab(77);
        await pending;

        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith(
          expect.objectContaining({
            resource: "opened-tab-id",
            dialogs: ["alert: closed for maintenance"],
            consoleMessages: ["console.error: boom"],
          })
        );
      });

      it("falls back to injecting the guard when registration fails", async () => {
        (browser.contentScripts.register as jest.Mock).mockRejectedValue(
          new Error("no host permission")
        );
        (browser.tabs.create as jest.Mock).mockResolvedValue({ id: 77 });
        (browser.tabs.executeScript as jest.Mock).mockResolvedValue([true]);

        await openExample();

        const injected = guardInjections();
        expect(injected).toHaveLength(2);
        expect(injected[0][0]).toBe(77);
        expect(injected[0][1].runAt).toBe("document_start");
      });

      it.each([
        [true, 0],
        [false, 1],
      ])("with a guard already in the page (%s), a command sends the whole guard %i times", async (installed, sent) => {
        allowTab();
        (browser.tabs.executeScript as jest.Mock).mockImplementation(
          async (_tabId: number, details: { code: string }) => [
            details.code === DIALOG_GUARD_PROBE
              ? installed
              : { target: "input", detail: "Pressed a", url: "https://example.com" },
          ]
        );

        await messageHandler.handleDecodedMessage({
          cmd: "press-key",
          tabId: 123,
          key: "a",
          modifiers: [],
          correlationId: "test-correlation-id",
        });

        expect(guardInjections()).toHaveLength(sent);
      });

      it("leaves tabs the session never touched alone", async () => {
        (browser.tabs.executeScript as jest.Mock).mockResolvedValue([true]);

        committedListener()({ tabId: 999, frameId: 0 });
        await Promise.resolve();

        expect(guardInjections()).toHaveLength(0);
      });

      it("ignores sub-frames", async () => {
        (browser.contentScripts.register as jest.Mock).mockResolvedValue(
          registration()
        );
        (browser.tabs.create as jest.Mock).mockResolvedValue({ id: 77 });
        (browser.tabs.executeScript as jest.Mock).mockResolvedValue([true]);

        await openExample();
        (browser.tabs.executeScript as jest.Mock).mockClear();

        committedListener()({ tabId: 77, frameId: 3 });
        await Promise.resolve();

        expect(guardInjections()).toHaveLength(0);
      });

      it("names the dialog instead of reloading the tab out from under the user", async () => {
        jest.useFakeTimers();
        try {
          (browser.tabs.executeScript as jest.Mock).mockImplementation(
            (_tabId, details) =>
              String(details.code).includes("__bcmDialogGuard")
                ? new Promise(() => undefined)
                : Promise.resolve(contentResult)
          );

          const pending = readFrozenTab();
          const settled = expect(pending).rejects.toThrow(
            /Frozen page.*The dialog has to be closed/s
          );

          await jest.advanceTimersByTimeAsync(3000);
          await settled;

          expect(browser.tabs.reload).not.toHaveBeenCalled();
        } finally {
          jest.useRealTimers();
        }
      });
    });

    describe("read-page command", () => {
      it("reads the page and sends text and elements to the server", async () => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "read-page",
          tabId: 123,
          correlationId: "test-correlation-id",
        };

        allowTab();

        const mockScriptResult = [
          {
            url: "https://example.com",
            title: "Example",
            items: [
              { kind: "text", text: "Page content" },
              {
                kind: "element",
                ref: "e1",
                role: "link",
                name: "Page",
                tag: "a",
                selector: "a",
                href: "https://example.com/page",
              },
            ],
            totalElements: 1,
            listedElements: 1,
            hiddenElements: 0,
            elementsTruncated: false,
            scrollY: 0,
            scrollHeight: 100,
            scrollMax: 0,
            collapsed: [],
            unreachableFrames: [],
          },
        ];
        (browser.tabs.executeScript as jest.Mock).mockResolvedValue(
          mockScriptResult
        );

        // Act
        await messageHandler.handleDecodedMessage(request);

        // Assert
        expect(browser.tabs.get).toHaveBeenCalledWith(123);
        expect(browser.permissions.contains).toHaveBeenCalledWith({
          origins: ["https://example.com/*"],
        });
        expect(browser.tabs.executeScript).toHaveBeenCalled();
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "page",
          tabId: 123,
          correlationId: "test-correlation-id",
          url: "https://example.com",
          title: "Example",
          text: 'Page content\n[e1] link "Page"',
          isTruncated: false,
          totalLength: 29,
          totalElements: 1,
          listedElements: 1,
          hiddenElements: 0,
          hiddenListed: false,
          elementsTruncated: false,
          scrollY: 0,
          scrollHeight: 100,
          scrollMax: 0,
          collapsed: [],
          unreachableFrames: [],
        });
      });

      it("says once, until it comes to the front, that the tab sits behind another tab", async () => {
        (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
          { items: [], totalElements: 0, listedElements: 0, hiddenElements: 0 },
        ]);
        const read = async (active: boolean) => {
          allowTab({ active });
          await messageHandler.handleDecodedMessage({
            cmd: "read-page",
            tabId: 123,
            correlationId: "test-correlation-id",
          });
          const sent = mockClient.sendResourceToServer.mock.calls;
          return sent[sent.length - 1][0].tabBehind;
        };

        expect(await read(false)).toBe(true);
        expect(await read(false)).toBeUndefined();
        expect(await read(true)).toBeUndefined();
        expect(await read(false)).toBe(true);
      });

      const readTabContent = async (
        extra: Record<string, unknown> = {}
      ): Promise<void> => {
        allowTab();
        (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
          {
            items: [],
            totalElements: 0,
            listedElements: 0,
            hiddenElements: 0,
            elementsTruncated: false,
          },
        ]);

        await messageHandler.handleDecodedMessage({
          cmd: "read-page",
          tabId: 123,
          correlationId: "test-correlation-id",
          ...extra,
        } as ServerMessageRequest);
      };

      it("injects without waiting for the load event", async () => {
        await readTabContent();

        const runAts = (
          browser.tabs.executeScript as jest.Mock
        ).mock.calls.map(([, details]) => details.runAt);
        expect(runAts.length).toBeGreaterThan(0);
        expect(runAts).not.toContain("document_idle");
        expect(runAts).not.toContain(undefined);
      });

      it.each([
        "view-source:https://example.com/",
        "data:text/html,hello",
        "about:license",
        "file:///C:/notes.txt",
      ])("should not ask for a host permission on %s", async (url) => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "read-page",
          tabId: 123,
          correlationId: "test-correlation-id",
        };

        (browser.tabs.get as jest.Mock).mockResolvedValue({ id: 123, url });
        (browser.permissions.contains as jest.Mock).mockImplementation(
          async (query: { origins?: string[] }) => query.origins?.[0] === "<all_urls>"
        );
        (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
          {
            url,
            title: "",
            items: [],
            totalElements: 0,
            listedElements: 0,
            hiddenElements: 0,
            elementsTruncated: false,
            scrollY: 0,
            scrollHeight: 100,
            scrollMax: 0,
            collapsed: [],
            unreachableFrames: [],
          },
        ]);

        // Act
        await messageHandler.handleDecodedMessage(request);

        // Assert
        expect(browser.permissions.contains).not.toHaveBeenCalledWith({
          origins: ["null/*"],
        });
      });
    });

    describe("capture-screenshot command", () => {
      const request: ServerMessageRequest = {
        cmd: "capture-screenshot",
        tabId: 123,
        correlationId: "test-correlation-id",
      };

      beforeEach(() => {
        revokeTabAuthorization(123);
        (browser.tabs.captureTab as jest.Mock).mockResolvedValue(
          "data:image/jpeg;base64,QUJD"
        );
        (browser.tabs.captureVisibleTab as jest.Mock).mockResolvedValue(
          "data:image/jpeg;base64,QUJD"
        );
      });

      it("should capture without a host permission, since the tool switch is the gate", async () => {
        // Arrange
        (browser.permissions.contains as jest.Mock).mockResolvedValue(false);
        (browser.tabs.get as jest.Mock).mockResolvedValue(tab());

        // Act
        await messageHandler.handleDecodedMessage(request);

        // Assert
        expect(browser.tabs.captureTab).toHaveBeenCalled();
        expect(browser.browserAction.setBadgeText).not.toHaveBeenCalledWith({
          text: "!",
          tabId: 123,
        });
      });

      it("should capture an authorized active tab and send the image to the server", async () => {
        // Arrange
        grantTabAuthorization(123, "https://example.com");
        (browser.tabs.get as jest.Mock).mockResolvedValue(tab());

        // Act
        await messageHandler.handleDecodedMessage(request);

        // Assert
        expect(browser.tabs.captureTab).toHaveBeenCalledWith(123, {
          format: "jpeg",
          quality: 70,
          scale: 1,
        });
        // An already-active tab must not be re-activated
        expect(browser.tabs.update).not.toHaveBeenCalled();
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "screenshot",
          correlationId: "test-correlation-id",
          tabId: 123,
          imageData: "QUJD",
          mimeType: "image/jpeg",
          imageBytes: 3,
        });
      });

      describe("element-scoped capture", () => {
        const box = {
          rect: { x: 8, y: 40, width: 300, height: 200 },
          label: 'div "post list"',
          elementWidth: 284,
          elementHeight: 184,
          clipped: false,
          scrollY: 0,
          scrollHeight: 2000,
        };

        const captureElement = async (): Promise<void> => {
          grantTabAuthorization(123, "https://example.com");
          (browser.tabs.get as jest.Mock).mockResolvedValue(tab());
          (browser.tabs.executeScript as jest.Mock).mockImplementation(
            (_tabId: number, details: { code: string }) =>
              String(details.code).includes("__bcmResolve")
                ? Promise.resolve([box])
                : Promise.resolve([true])
          );

          await messageHandler.handleDecodedMessage({
            cmd: "capture-screenshot",
            tabId: 123,
            correlationId: "test-correlation-id",
            selector: "#list",
            index: 0,
            maxSlices: 1,
          } as ServerMessageRequest);
        };

        it("crops the capture to the targeted element", async () => {
          await captureElement();

          expect(browser.tabs.captureTab).toHaveBeenCalledWith(123, {
            format: "jpeg",
            quality: 70,
            scale: 1,
            rect: { x: 8, y: 40, width: 300, height: 200 },
          });
        });
      });

      it("should capture a background tab without bringing it to the front", async () => {
        // Arrange
        grantTabAuthorization(123, "https://example.com");
        (browser.tabs.get as jest.Mock).mockResolvedValue(tab({ active: false }));
        (browser.tabs.query as jest.Mock).mockResolvedValue([{ id: 456 }]);

        // Act
        await messageHandler.handleDecodedMessage(request);

        // Assert
        expect(browser.tabs.captureTab).toHaveBeenCalledWith(123, {
          format: "jpeg",
          quality: 70,
          scale: 1,
        });
        expect(browser.tabs.update).not.toHaveBeenCalled();
      });

      it("hides the overlay for the shot instead of tearing it down", async () => {
        grantTabAuthorization(123, "https://example.com");
        (browser.tabs.get as jest.Mock).mockResolvedValue(tab());
        (browser.tabs.executeScript as jest.Mock).mockResolvedValue([true]);

        await messageHandler.handleDecodedMessage(request);

        const injected = (
          browser.tabs.executeScript as jest.Mock
        ).mock.calls.map(([, details]) => String(details.code));
        expect(injected.some((code) => code.includes("conceal()"))).toBe(true);
        expect(injected.some((code) => code.includes("reveal()"))).toBe(true);
        expect(injected.some((code) => code.includes("__bcmOverlay.detach()"))).toBe(false);
      });

      it("falls back to the visible tab when captureTab is refused", async () => {
        grantTabAuthorization(123, "https://example.com");
        (browser.tabs.get as jest.Mock).mockResolvedValue(tab({ active: false }));
        (browser.tabs.captureTab as jest.Mock).mockRejectedValue(
          new Error("not supported")
        );
        (browser.tabs.query as jest.Mock).mockResolvedValue([{ id: 456 }]);

        await messageHandler.handleDecodedMessage(request);

        expect(browser.tabs.update).toHaveBeenNthCalledWith(1, 123, {
          active: true,
        });
        expect(browser.tabs.captureVisibleTab).toHaveBeenCalled();
        expect(browser.tabs.update).toHaveBeenLastCalledWith(456, {
          active: true,
        });
      });

      it("reports what the browser refused when both paths fail", async () => {
        grantTabAuthorization(123, "https://example.com");
        (browser.tabs.get as jest.Mock).mockResolvedValue(tab({ active: false }));
        (browser.tabs.captureTab as jest.Mock).mockRejectedValue(
          new Error("not supported")
        );
        (browser.tabs.query as jest.Mock).mockResolvedValue([{ id: 456 }]);
        (browser.tabs.captureVisibleTab as jest.Mock).mockRejectedValue(
          new Error("Missing activeTab permission")
        );

        await expect(
          messageHandler.handleDecodedMessage(request)
        ).rejects.toThrow(
          /Missing activeTab permission.*<all_urls> permission/s
        );
      });
    });
  });
});
