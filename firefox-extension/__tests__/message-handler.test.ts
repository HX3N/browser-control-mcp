import { MessageHandler } from "../message-handler";
import { WebsocketClient } from "../client";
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
    // Clear all mocks before each test
    jest.clearAllMocks();

    // Create a new instance of WebsocketClient and MessageHandler
    mockClient = new WebsocketClient(
      8080,
      "test-secret"
    ) as jest.Mocked<WebsocketClient>;
    messageHandler = new MessageHandler(mockClient);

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

  describe("handleDecodedMessage", () => {
    it("should throw an error if command is not allowed", async () => {
      // Arrange
      const configWithDisabledOpenTab: ExtensionConfig = {
        secret: "test-secret",
        toolSettings: {
          "open-browser-tab": false, // Disable open-tab command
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
        config: configWithDisabledOpenTab,
      });

      const request: ServerMessageRequest = {
        cmd: "open-tab",
        url: "https://example.com",
        correlationId: "test-correlation-id",
      };

      // Act & Assert
      await expect(
        messageHandler.handleDecodedMessage(request)
      ).rejects.toThrow(
        "Command 'open-tab' is disabled in extension settings: 'toolOpenBrowserTabName' in the extension popup is off."
      );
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

      it("resizes and moves the popup window of a tab this session opened", async () => {
        (
          messageHandler as unknown as { openedTabs: Set<number> }
        ).openedTabs.add(5);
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

      it("refuses the session's popup window once the agent window is switched off", async () => {
        (browser.storage.local.get as jest.Mock).mockResolvedValue({
          config: {
            ...defaultConfig,
            toolSettings: { ...defaultConfig.toolSettings, "resize-browser-window": false },
            agentWindow: false,
          },
        });
        (
          messageHandler as unknown as { openedTabs: Set<number> }
        ).openedTabs.add(5);
        (browser.windows.get as jest.Mock).mockResolvedValue({ type: "popup" });

        await expect(
          messageHandler.handleDecodedMessage(resizeRequest(5))
        ).rejects.toThrow("is disabled in extension settings");
        expect(browser.windows.update).not.toHaveBeenCalled();
      });

      it("allows the session's popup window with the agent-window policy", async () => {
        (browser.storage.local.get as jest.Mock).mockResolvedValue({
          config: {
            ...defaultConfig,
            toolSettings: { ...defaultConfig.toolSettings, "resize-browser-window": false },
            tabOpenPolicy: "agent-window",
          },
        });
        (messageHandler as unknown as { openedTabs: Set<number> }).openedTabs.add(5);
        (browser.windows.get as jest.Mock).mockResolvedValue({ type: "popup" });

        await messageHandler.handleDecodedMessage(resizeRequest(5));

        expect(browser.windows.update).toHaveBeenCalledWith(9, {
          width: 800,
          left: 10,
          state: "normal",
        });
      });

      it("refuses a window the user owns", async () => {
        (browser.windows.get as jest.Mock).mockResolvedValue({ type: "normal" });

        await expect(
          messageHandler.handleDecodedMessage(resizeRequest(6))
        ).rejects.toThrow("is disabled in extension settings");
        expect(browser.windows.update).not.toHaveBeenCalled();
      });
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

      it("keeps a tab this session opened after its hold runs out", async () => {
        internals().openedTabs.add(5);
        internals().touchTab(5, 100);

        await runOutHold();

        expect(internals().openedTabs.has(5)).toBe(true);
        expect(internals().claimedTabs.has(5)).toBe(false);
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

      it("gives a user's tab back completely after its hold runs out", async () => {
        internals().touchTab(6, 100);

        await runOutHold();

        expect(internals().claimedTabs.has(6)).toBe(false);
        expect(internals().openedTabs.has(6)).toBe(false);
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
        (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
        (browser.tabs.get as jest.Mock).mockResolvedValue({
          id: 123,
          url: "https://example.com/cart",
        });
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
        (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
        (browser.tabs.get as jest.Mock).mockResolvedValue({
          id: 123,
          url: "https://example.com",
        });
        (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
          { target: "input", detail: "Pressed a", url: "https://example.com" },
        ]);

        await messageHandler.handleDecodedMessage(keyRequest);
      };

      it("brings the tab forward for an interaction once background mode is off", async () => {
        await driveKeyPress(false);

        expect(browser.tabs.update).toHaveBeenCalledWith(123, { active: true });
      });

      it("leaves the tab where it is while background mode is on", async () => {
        await driveKeyPress(true);

        expect(browser.tabs.update).not.toHaveBeenCalledWith(123, {
          active: true,
        });
      });

      it("stays in the background by default", async () => {
        await driveKeyPress();

        expect(browser.tabs.update).not.toHaveBeenCalledWith(123, {
          active: true,
        });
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

      afterEach(() => {
        (browser.tabs.executeScript as jest.Mock).mockReset();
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
      });

      it("marks the tab it opened with the overlay", async () => {
        const request: ServerMessageRequest = {
          cmd: "open-tab",
          url: "https://example.com",
          correlationId: "test-correlation-id",
        };
        (browser.tabs.create as jest.Mock).mockResolvedValue({ id: 123 });

        await driveOpen(request);

        const overlayCalls = (
          browser.tabs.executeScript as jest.Mock
        ).mock.calls.filter(([, details]) =>
          String(details.code).includes("__bcmOverlay")
        );
        expect(overlayCalls.length).toBeGreaterThan(0);
      });

      it("should open the tab in the foreground when background mode is off", async () => {
        // Arrange
        const foregroundConfig: ExtensionConfig = {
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
          backgroundMode: false,
        };
        (browser.storage.local.get as jest.Mock).mockResolvedValue({
          config: foregroundConfig,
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
        (browser.tabs.create as jest.Mock).mockResolvedValue({ id: 321 });
        (browser.windows.getLastFocused as jest.Mock).mockResolvedValue({
          id: 1, left: 100, top: 20, width: 2000, height: 1000, focused: false,
        });
        (browser.windows.create as jest.Mock).mockResolvedValue({ id: 9, width: 1600, height: 900 });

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
        ["autonomous", true, true, false],
        ["existing", false, false, false],
        ["existing", true, false, true],
        ["agent-window", false, true, false],
        ["agent-window", true, true, false],
      ] as const)("opens with %s policy and newWindow %s", async (policy, newWindow, own, ignored) => {
        (browser.storage.local.get as jest.Mock).mockResolvedValue({
          config: { ...defaultConfig, tabOpenPolicy: policy },
        });
        (browser.tabs.create as jest.Mock).mockResolvedValue({ id: 321 });
        (browser.windows.getLastFocused as jest.Mock).mockResolvedValue({
          id: 1, left: 100, top: 20, width: 2000, height: 1000,
        });
        (browser.windows.create as jest.Mock).mockResolvedValue({ id: 9, width: 1600, height: 900 });
        (browser.tabs.query as jest.Mock).mockResolvedValue([]);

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

      it("leaves an agent window in front when display is front", async () => {
        (browser.storage.local.get as jest.Mock).mockResolvedValue({
          config: { ...defaultConfig, tabOpenPolicy: "agent-window", agentWindowDisplay: "front" },
        });
        (browser.tabs.create as jest.Mock).mockResolvedValue({ id: 321 });
        (browser.windows.getLastFocused as jest.Mock).mockResolvedValue({
          id: 1, left: 100, top: 20, width: 2000, height: 1000,
        });
        (browser.windows.create as jest.Mock).mockResolvedValue({ id: 9, width: 1600, height: 900 });
        (browser.tabs.query as jest.Mock).mockResolvedValue([]);

        await driveOpen({
          cmd: "open-tab",
          url: "https://example.com",
          correlationId: "test-correlation-id",
        }, 321);

        expect(browser.windows.update).toHaveBeenCalledTimes(1);
        expect(browser.windows.update).toHaveBeenCalledWith(9, { left: 300, top: 70 });
      });

      describe("container inheritance", () => {
        afterEach(() => {
          (browser.tabs.query as jest.Mock).mockReset();
        });

        it("inherits the container of the tab on screen, not a hidden one", async () => {
          (browser.tabs.query as jest.Mock).mockResolvedValue([
            { id: 11, hidden: true, cookieStoreId: "firefox-container-9" },
            { id: 12, hidden: false, cookieStoreId: "firefox-container-1" },
          ]);
          (browser.tabs.create as jest.Mock).mockResolvedValue({ id: 13 });

          await driveOpen(
            {
              cmd: "open-tab",
              url: "https://example.com",
              correlationId: "test-correlation-id",
            } as ServerMessageRequest,
            13
          );

          expect(browser.tabs.query).toHaveBeenCalledWith({
            active: true,
            lastFocusedWindow: true,
          });
          expect(browser.tabs.create).toHaveBeenCalledWith({
            url: "about:blank",
            cookieStoreId: "firefox-container-1",
            active: false,
          });
        });

        it("opens in the container the request names while the policy is auto", async () => {
          (browser.tabs.query as jest.Mock).mockResolvedValue([
            { id: 12, hidden: false, cookieStoreId: "firefox-container-1" },
          ]);
          (browser.tabs.create as jest.Mock).mockResolvedValue({ id: 13 });

          await driveOpen(
            {
              cmd: "open-tab",
              url: "https://example.com",
              cookieStoreId: "firefox-container-6",
              correlationId: "test-correlation-id",
            } as ServerMessageRequest,
            13
          );

          expect(browser.tabs.create).toHaveBeenCalledWith({
            url: "about:blank",
            cookieStoreId: "firefox-container-6",
            active: false,
          });
          expect(mockClient.sendResourceToServer).toHaveBeenCalledWith(
            expect.not.objectContaining({ containerIgnored: true })
          );
        });

        it("reports the container it asked for as unused while the policy is inherit", async () => {
          (browser.storage.local.get as jest.Mock).mockResolvedValue({
            config: { ...defaultConfig, containerPolicy: "inherit" },
          });
          (browser.tabs.query as jest.Mock).mockResolvedValue([
            { id: 12, hidden: false, cookieStoreId: "firefox-container-1" },
          ]);
          (browser.tabs.create as jest.Mock).mockResolvedValue({
            id: 13,
            cookieStoreId: "firefox-container-1",
          });

          await driveOpen(
            {
              cmd: "open-tab",
              url: "https://example.com",
              cookieStoreId: "firefox-container-6",
              correlationId: "test-correlation-id",
            } as ServerMessageRequest,
            13
          );

          expect(browser.tabs.create).toHaveBeenCalledWith({
            url: "about:blank",
            cookieStoreId: "firefox-container-1",
            active: false,
          });
          expect(mockClient.sendResourceToServer).toHaveBeenCalledWith(
            expect.objectContaining({ containerIgnored: true })
          );
        });

        it("carries a stored default policy over to the default jar", async () => {
          (browser.storage.local.get as jest.Mock).mockResolvedValue({
            config: { ...defaultConfig, containerPolicy: "default" },
          });
          (browser.tabs.query as jest.Mock).mockResolvedValue([
            { id: 12, hidden: false, cookieStoreId: "firefox-container-1" },
          ]);
          (browser.tabs.create as jest.Mock).mockResolvedValue({ id: 13 });

          await driveOpen(
            {
              cmd: "open-tab",
              url: "https://example.com",
              correlationId: "test-correlation-id",
            } as ServerMessageRequest,
            13
          );

          expect(browser.tabs.create).toHaveBeenCalledWith({
            url: "about:blank",
            active: false,
            cookieStoreId: "firefox-default",
          });
        });

        it("carries the retired inheritContainer flag over to the default jar", async () => {
          (browser.storage.local.get as jest.Mock).mockResolvedValue({
            config: { ...defaultConfig, inheritContainer: false },
          });
          (browser.tabs.query as jest.Mock).mockResolvedValue([
            { id: 12, hidden: false, cookieStoreId: "firefox-container-1" },
          ]);
          (browser.tabs.create as jest.Mock).mockResolvedValue({ id: 13 });

          await driveOpen(
            {
              cmd: "open-tab",
              url: "https://example.com",
              correlationId: "test-correlation-id",
            } as ServerMessageRequest,
            13
          );

          expect(browser.tabs.create).toHaveBeenCalledWith({
            url: "about:blank",
            active: false,
            cookieStoreId: "firefox-default",
          });
        });

        it("uses the pinned container whatever the tab in front or the request carries", async () => {
          (browser.storage.local.get as jest.Mock).mockResolvedValue({
            config: {
              ...defaultConfig,
              containerPolicy: "fixed",
              containerFixedId: "firefox-container-7",
            },
          });
          (browser.tabs.query as jest.Mock).mockResolvedValue([
            { id: 12, hidden: false, cookieStoreId: "firefox-default" },
          ]);
          (browser.tabs.create as jest.Mock).mockResolvedValue({ id: 13 });

          await driveOpen(
            {
              cmd: "open-tab",
              url: "https://example.com",
              cookieStoreId: "firefox-container-6",
              correlationId: "test-correlation-id",
            } as ServerMessageRequest,
            13
          );

          expect(browser.tabs.create).toHaveBeenCalledWith({
            url: "about:blank",
            cookieStoreId: "firefox-container-7",
            active: false,
          });
          expect(mockClient.sendResourceToServer).toHaveBeenCalledWith(
            expect.objectContaining({ containerIgnored: true })
          );
        });

        it("falls back to any active tab when the focused window reports none", async () => {
          (browser.tabs.query as jest.Mock)
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([
              { id: 21, hidden: false, cookieStoreId: "firefox-container-2" },
            ]);
          (browser.tabs.create as jest.Mock).mockResolvedValue({ id: 22 });

          await driveOpen(
            {
              cmd: "open-tab",
              url: "https://example.com",
              correlationId: "test-correlation-id",
            } as ServerMessageRequest,
            22
          );

          expect(browser.tabs.query).toHaveBeenLastCalledWith({ active: true });
          expect(browser.tabs.create).toHaveBeenCalledWith({
            url: "about:blank",
            cookieStoreId: "firefox-container-2",
            active: false,
          });
        });
      });

      it("should throw an error if the URL is out of the configured scope", async () => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "open-tab",
          url: "http://example.com",
          correlationId: "test-correlation-id",
        };

        // Act & Assert
        await expect(
          messageHandler.handleDecodedMessage(request)
        ).rejects.toThrow("HTTPS pages and http:// on localhost only");
        expect(browser.tabs.create).not.toHaveBeenCalled();
      });

      it("should throw an error if domain is in deny list", async () => {
        // Arrange
        const configWithDenyList: ExtensionConfig = {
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
          domainDenyList: ["example.com", "another.com"],
          ports: [8089],
          auditLog: [],
        };
        (browser.storage.local.get as jest.Mock).mockResolvedValue({
          config: configWithDenyList,
        });

        const request: ServerMessageRequest = {
          cmd: "open-tab",
          url: "https://example.com",
          correlationId: "test-correlation-id",
        };

        // Act & Assert
        await expect(
          messageHandler.handleDecodedMessage(request)
        ).rejects.toThrow("Domain in user defined deny list");
        expect(browser.tabs.create).not.toHaveBeenCalled();
      });

      it("should open a new tab in the domain is not in the deny list", async () => {
        // Arrange
        const configWithDenyList: ExtensionConfig = {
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
          domainDenyList: ["example.com", "another.com"],
          ports: [8089],
          auditLog: [],
        };
        (browser.storage.local.get as jest.Mock).mockResolvedValue({
          config: configWithDenyList,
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

    describe("close-tabs command", () => {
      it("should close tabs and send confirmation to the server", async () => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "close-tabs",
          tabIds: [123, 456],
          correlationId: "test-correlation-id",
        };

        (browser.tabs.remove as jest.Mock).mockResolvedValue(undefined);

        // Act
        await messageHandler.handleDecodedMessage(request);

        // Assert
        expect(browser.tabs.remove).toHaveBeenCalledWith([123, 456]);
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "tabs-closed",
          correlationId: "test-correlation-id",
        });
      });
    });

    describe("get-tab-list command", () => {
      it("should get tabs and send them to the server", async () => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "get-tab-list",
          correlationId: "test-correlation-id",
        };

        const mockTabs = [{ id: 123, url: "https://example.com" }];
        (browser.tabs.query as jest.Mock).mockResolvedValue(mockTabs);

        // Act
        await messageHandler.handleDecodedMessage(request);

        // Assert
        expect(browser.tabs.query).toHaveBeenCalledWith({});
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "tabs",
          correlationId: "test-correlation-id",
          tabs: [{ id: 123, url: "https://example.com", held: false }],
        });
      });
    });

    describe("upload-chunk command", () => {
      const allowUploads = () => {
        defaultConfig.toolSettings = {
          ...defaultConfig.toolSettings,
          "upload-files": true,
        };
        (browser.tabs.get as jest.Mock).mockResolvedValue({
          id: 123,
          url: "https://example.com",
        });
        (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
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

      it("is rejected while the upload switch is off", async () => {
        defaultConfig.toolSettings = {
          ...defaultConfig.toolSettings,
          "upload-files": false,
        };

        await expect(
          messageHandler.handleDecodedMessage({
            cmd: "upload-chunk",
            correlationId: "test-correlation-id",
            tabId: 123,
            uploadId: "u1",
            base64: "AAAA",
          })
        ).rejects.toThrow("Command 'upload-chunk' is disabled in extension settings");
      });
    });

    describe("fetch-media command", () => {
      it("caps the read at the stored image limit", async () => {
        defaultConfig.toolSettings = {
          ...defaultConfig.toolSettings,
          "get-media-content": true,
        };
        defaultConfig.imageLimitBytes = 20 * 1024 * 1024;
        (browser.tabs.get as jest.Mock).mockResolvedValue({
          id: 123,
          url: "https://example.com",
        });
        (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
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

    describe("overlay attention", () => {
      const overlayCallsOn = (tabId: number) =>
        (browser.tabs.executeScript as jest.Mock).mock.calls
          .filter(([id, details]) => id === tabId && String(details.code).includes("__bcmOverlay"))
          .map(([, details]) => String(details.code));

      beforeEach(() => {
        defaultConfig.toolSettings = {
          ...defaultConfig.toolSettings,
          "execute-javascript": true,
        };
        (browser.tabs.get as jest.Mock).mockImplementation(async (id: number) => ({
          id,
          url: "https://example.com",
        }));
        (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
        (browser.tabs.executeScript as jest.Mock).mockImplementation(
          async (_tabId: number, details: { code?: string }) => {
            const code = details.code ?? "";
            if (code.includes("__bcmOverlay.attach")) {
              return [null];
            }
            if (code.includes("__bcmOverlay.rest")) {
              return [true];
            }
            return [
              {
                result: "ok",
                isTruncated: false,
                target: "a",
                detail: "d",
                url: "https://example.com",
                scrollY: 0,
                scrollHeight: 0,
                scrollMax: 0,
              },
            ];
          }
        );
      });

      const runJs = (tabId: number) =>
        messageHandler.handleDecodedMessage({
          cmd: "execute-js",
          correlationId: `js-${tabId}`,
          tabId,
          code: "document.title",
        });

      it("rests the tab it left when a command lands on another tab", async () => {
        await runJs(123);
        expect(overlayCallsOn(123).some((code) => code.includes("__bcmOverlay.rest()"))).toBe(false);

        await runJs(456);
        expect(overlayCallsOn(123).some((code) => code.includes("__bcmOverlay.rest()"))).toBe(true);
        expect(overlayCallsOn(456).some((code) => code.includes("__bcmOverlay.rest()"))).toBe(false);
      });

      it("does not rest a tab that is already the one being worked in", async () => {
        await runJs(123);
        await runJs(123);
        expect(overlayCallsOn(123).some((code) => code.includes("__bcmOverlay.rest()"))).toBe(false);
      });

      it("hands the whole script to the overlay panel", async () => {
        await messageHandler.handleDecodedMessage({
          cmd: "execute-js",
          correlationId: "js",
          tabId: 123,
          code: "const a = 1;\nconsole.log('it\\'s \"here\"');",
        });
        const attach = overlayCallsOn(123).find((code) => code.includes("__bcmOverlay.attach"));
        expect(attach).toContain(
          `detail: ${JSON.stringify("const a = 1;\nconsole.log('it\\'s \"here\"');")}`
        );
      });

      it("leaves the script on screen until the next command", async () => {
        await runJs(123);
        const attach = overlayCallsOn(123).find((code) => code.includes("__bcmOverlay.attach"));
        expect(attach).toContain("resetAfterMs: 0");
      });

      it("hands the scroll direction to the overlay", async () => {
        await messageHandler.handleDecodedMessage({
          cmd: "scroll-page",
          correlationId: "scroll",
          tabId: 123,
          direction: "bottom",
        });
        const attach = overlayCallsOn(123).find((code) => code.includes("__bcmOverlay.attach"));
        expect(attach).toContain('swipe: "bottom"');
      });

      it("draws the drop target of a drag", async () => {
        await messageHandler.handleDecodedMessage({
          cmd: "drag-element",
          correlationId: "drag",
          tabId: 123,
          ref: "e1",
          to: { ref: "e2" },
        });
        const attach = overlayCallsOn(123).find((code) => code.includes("__bcmOverlay.attach"));
        expect(attach).toContain("__bcmOverlay.showDrag(el, __bcmResolve(drop))");
        expect(attach).toContain('"ref":"e2"');
      });
    });

    describe("download-file command", () => {
      const allowDownloads = () => {
        defaultConfig.toolSettings = {
          ...defaultConfig.toolSettings,
          "download-file": true,
        };
        (browser.tabs.get as jest.Mock).mockResolvedValue({
          id: 123,
          url: "https://example.com",
          cookieStoreId: "firefox-container-2",
        });
        (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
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

      it("is rejected while the download switch is off", async () => {
        defaultConfig.toolSettings = {
          ...defaultConfig.toolSettings,
          "download-file": false,
        };

        await expect(
          messageHandler.handleDecodedMessage({
            cmd: "download-file",
            correlationId: "test-correlation-id",
            tabId: 123,
            ref: "e3",
          })
        ).rejects.toThrow("Command 'download-file' is disabled in extension settings");
        expect(browser.downloads.download).not.toHaveBeenCalled();
      });
    });

    describe("get-browser-recent-history command", () => {
      it("should get history items and send them to the server", async () => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "get-browser-recent-history",
          searchQuery: "test",
          correlationId: "test-correlation-id",
        };

        const mockHistoryItems = [
          { url: "https://example.com", title: "Example" },
          { url: "https://test.com", title: "Test" },
        ];
        (browser.history.search as jest.Mock).mockResolvedValue(
          mockHistoryItems
        );

        // Act
        await messageHandler.handleDecodedMessage(request);

        // Assert
        expect(browser.history.search).toHaveBeenCalledWith({
          text: "test",
          maxResults: 200,
          startTime: 0,
        });
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "history",
          correlationId: "test-correlation-id",
          historyItems: mockHistoryItems,
        });
      });

      it("should use empty string for search query if not provided", async () => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "get-browser-recent-history",
          correlationId: "test-correlation-id",
        };

        const mockHistoryItems = [
          { url: "https://example.com", title: "Example" },
        ];
        (browser.history.search as jest.Mock).mockResolvedValue(
          mockHistoryItems
        );

        // Act
        await messageHandler.handleDecodedMessage(request);

        // Assert
        expect(browser.history.search).toHaveBeenCalledWith({
          text: "",
          maxResults: 200,
          startTime: 0,
        });
      });

      it("should filter out history items without URLs", async () => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "get-browser-recent-history",
          correlationId: "test-correlation-id",
        };

        const mockHistoryItems = [
          { url: "https://example.com", title: "Example" },
          { title: "No URL" }, // This should be filtered out
        ];
        (browser.history.search as jest.Mock).mockResolvedValue(
          mockHistoryItems
        );

        // Act
        await messageHandler.handleDecodedMessage(request);

        // Assert
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "history",
          correlationId: "test-correlation-id",
          historyItems: [{ url: "https://example.com", title: "Example" }],
        });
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

      const openExample = async (): Promise<void> => {
        quietProbeAware();
        const pending = startOpen();
        await flush();
        await flush();
        commitTab(77);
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
        (browser.tabs.get as jest.Mock).mockResolvedValue({
          id: 123,
          url: "https://example.com",
          title: "Frozen page",
        });
        (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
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

      afterEach(() => {
        (browser.tabs.executeScript as jest.Mock).mockReset();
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

      const openWithCommit = async (announced: boolean): Promise<void> => {
        (browser.contentScripts.register as jest.Mock).mockResolvedValue(
          registration()
        );
        (browser.tabs.create as jest.Mock).mockResolvedValue({ id: 77 });
        quietProbeAware();

        const pending = startOpen();
        await flush();
        await flush();
        committedListener()({
          tabId: 77,
          frameId: 0,
          url: "https://example.com/board?id=1",
        });
        if (announced) {
          recordPageEvent(77, "guard", "https://example.com/board?id=1");
        }
        await pending;
      };

      it("names a document no guard reported itself on", async () => {
        await openWithCommit(false);

        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith(
          expect.objectContaining({
            resource: "opened-tab-id",
            consoleMessages: [
              expect.stringContaining("https://example.com/board?id=1"),
            ],
          })
        );
      });

      it("stays quiet when the guard announced the document it loaded in", async () => {
        await openWithCommit(true);

        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "opened-tab-id",
          correlationId: "test-correlation-id",
          tabId: 77,
        });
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

        const mockTab = { id: 123, url: "https://example.com" };
        (browser.tabs.get as jest.Mock).mockResolvedValue(mockTab);
        (browser.permissions.contains as jest.Mock).mockResolvedValue(true);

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
        (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
        (browser.tabs.executeScript as jest.Mock).mockResolvedValue([
          { items: [], totalElements: 0, listedElements: 0, hiddenElements: 0 },
        ]);
        const read = async (active: boolean) => {
          (browser.tabs.get as jest.Mock).mockResolvedValue({
            id: 123,
            url: "https://example.com",
            active,
          });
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

      it("does not spend the behind-another-tab notice on an upload chunk ack", async () => {
        defaultConfig.toolSettings = {
          ...defaultConfig.toolSettings,
          "upload-files": true,
        };
        (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
        (browser.tabs.get as jest.Mock).mockResolvedValue({
          id: 123,
          url: "https://example.com",
          active: false,
        });
        (browser.tabs.executeScript as jest.Mock).mockImplementation(
          async (_tabId: number, details: { code?: string }) =>
            (details.code ?? "").includes("__bcmUploadParts")
              ? [{ stagedBytes: 3 }]
              : [{ items: [], totalElements: 0, listedElements: 0, hiddenElements: 0 }]
        );

        await messageHandler.handleDecodedMessage({
          cmd: "upload-chunk",
          correlationId: "test-correlation-id",
          tabId: 123,
          uploadId: "u1",
          base64: "AAAA",
        });
        expect(mockClient.sendResourceToServer).toHaveBeenLastCalledWith(
          expect.objectContaining({ resource: "upload-chunk-ack" })
        );
        expect(mockClient.sendResourceToServer.mock.calls[0][0].tabBehind).toBeUndefined();

        await messageHandler.handleDecodedMessage({
          cmd: "read-page",
          tabId: 123,
          correlationId: "test-correlation-id",
        });
        const sent = mockClient.sendResourceToServer.mock.calls;
        expect(sent[sent.length - 1][0].tabBehind).toBe(true);
      });

      const injectedCode = (needle: string): string => {
        const calls = (browser.tabs.executeScript as jest.Mock).mock.calls;
        const call = calls.find(([, details]) =>
          String(details.code).includes(needle)
        );
        expect(call).toBeDefined();
        return String(call![1].code);
      };

      const readTabContent = async (
        extra: Record<string, unknown> = {}
      ): Promise<void> => {
        (browser.tabs.get as jest.Mock).mockResolvedValue({
          id: 123,
          url: "https://example.com",
        });
        (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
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

      it("reads the whole body when no element is targeted", async () => {
        await readTabContent();

        const code = injectedCode("__bcmIsBlock");
        expect(() => new Function(code)).not.toThrow();
        expect(code).toContain("var scopeRoot = null");
        expect(code).not.toContain("__bcmResolve({");
      });

      it("reads only the targeted element when a selector is given", async () => {
        await readTabContent({ selector: "#list", index: 0 });

        const code = injectedCode("__bcmIsBlock");
        expect(() => new Function(code)).not.toThrow();
        expect(code).toContain('var scopeRoot = __bcmResolve({"selector":"#list","index":0})');
      });

      it("highlights the targeted element while reading it", async () => {
        await readTabContent({ selector: "#list", index: 0 });

        const overlay = injectedCode("__bcmOverlay.attach");
        expect(() => new Function(overlay)).not.toThrow();
        expect(overlay).toContain('{"selector":"#list","index":0}');
        expect(overlay).toContain("overlayReadingElement");
      });

      it("does not highlight any element on a whole-page read", async () => {
        await readTabContent();

        const overlay = injectedCode("__bcmOverlay.attach");
        expect(overlay).toContain("overlayReadingContent");
      });

      it("leaves a read marked until the next command replaces it", async () => {
        await readTabContent();

        const overlay = injectedCode("__bcmOverlay.attach");
        expect(overlay).toContain("resetAfterMs: 0");
      });

      it("carries the configured palette into the overlay", async () => {
        await readTabContent();

        const overlay = injectedCode("__bcmOverlay.attach");
        expect(overlay).toContain('"read":"#00dfd8"');
        expect(overlay).toContain(
          'aurora: ["#ff007f","#7928ca","#00dfd8","#ffac1c"]'
        );
      });

      it("should throw an error if tab URL domain is in deny list", async () => {
        // Arrange
        const configWithDenyList: ExtensionConfig = {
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
          domainDenyList: ["example.com"], // Add example.com to deny list
          ports: [8089],
          auditLog: [],
        };
        (browser.storage.local.get as jest.Mock).mockResolvedValue({
          config: configWithDenyList,
        });

        const request: ServerMessageRequest = {
          cmd: "read-page",
          tabId: 123,
          correlationId: "test-correlation-id",
        };

        const mockTab = { id: 123, url: "https://example.com" };
        (browser.tabs.get as jest.Mock).mockResolvedValue(mockTab);

        // Act & Assert
        await expect(
          messageHandler.handleDecodedMessage(request)
        ).rejects.toThrow("Domain in tab URL is in the deny list");
        expect(browser.tabs.executeScript).not.toHaveBeenCalled();
      });

      it("should throw an error if permissions are denied", async () => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "read-page",
          tabId: 123,
          correlationId: "test-correlation-id",
        };

        const mockTab = { id: 123, url: "https://example.com" };
        (browser.tabs.get as jest.Mock).mockResolvedValue(mockTab);
        (browser.permissions.contains as jest.Mock).mockResolvedValue(false);

        // Act & Assert
        await expect(
          messageHandler.handleDecodedMessage(request)
        ).rejects.toThrow('not yet granted permission to access the domain "https://example.com"');
        expect(browser.tabs.executeScript).not.toHaveBeenCalled();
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

        // Act
        await messageHandler.handleDecodedMessage(request);

        // Assert
        expect(browser.permissions.contains).not.toHaveBeenCalledWith({
          origins: ["null/*"],
        });
      });
    });

    describe("find-highlight command", () => {
      it("should find and highlight text in a tab", async () => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "find-highlight",
          tabId: 123,
          queryPhrase: "test",
          correlationId: "test-correlation-id",
        };

        const mockFindResults = { count: 5 };
        (browser.find.find as jest.Mock).mockResolvedValue(mockFindResults);
        (browser.tabs.get as jest.Mock).mockResolvedValue({
          id: 123,
          url: "https://example.com",
        });
        (browser.tabs.update as jest.Mock).mockResolvedValue(undefined);
        (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
        const located = [{ ref: "e3", tag: "p", context: "a test here" }];
        (browser.tabs.executeScript as jest.Mock).mockImplementation(
          (_tabId: number, details: { code: string }) =>
            Promise.resolve(
              details.code.includes("createTreeWalker") ? [{ matches: located }] : [true]
            )
        );

        // Act
        await messageHandler.handleDecodedMessage(request);

        // Assert
        expect(browser.find.find).toHaveBeenCalledWith("test", {
          tabId: 123,
          caseSensitive: false,
        });
        expect(browser.tabs.update).not.toHaveBeenCalled();
        expect(browser.find.highlightResults).toHaveBeenCalledWith({
          tabId: 123,
        });
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "find-highlight-result",
          correlationId: "test-correlation-id",
          noOfResults: 5,
          hiddenListed: false,
          matches: located,
        });
      });

      it("should activate the tab when background mode is off", async () => {
        // Arrange
        const foregroundConfig: ExtensionConfig = {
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
          backgroundMode: false,
        };
        (browser.storage.local.get as jest.Mock).mockResolvedValue({
          config: foregroundConfig,
        });

        const request: ServerMessageRequest = {
          cmd: "find-highlight",
          tabId: 123,
          queryPhrase: "test",
          correlationId: "test-correlation-id",
        };
        (browser.find.find as jest.Mock).mockResolvedValue({ count: 5 });
        (browser.tabs.update as jest.Mock).mockResolvedValue(undefined);
        (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
        (browser.tabs.executeScript as jest.Mock).mockResolvedValue([{ matches: [] }]);

        // Act
        await messageHandler.handleDecodedMessage(request);

        // Assert
        expect(browser.tabs.update).toHaveBeenCalledWith(123, { active: true });
      });

      it("should not highlight or activate tab if no results found", async () => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "find-highlight",
          tabId: 123,
          queryPhrase: "test",
          correlationId: "test-correlation-id",
        };

        const mockFindResults = { count: 0 };
        const mockTab = { id: 123, url: "https://example.com" };
        (browser.tabs.get as jest.Mock).mockResolvedValue(mockTab);
        (browser.find.find as jest.Mock).mockResolvedValue(mockFindResults);
        (browser.permissions.contains as jest.Mock).mockResolvedValue(true);

        // Act
        await messageHandler.handleDecodedMessage(request);

        // Assert
        expect(browser.tabs.update).not.toHaveBeenCalled();
        expect(browser.find.highlightResults).not.toHaveBeenCalled();
        expect(mockClient.sendResourceToServer).toHaveBeenCalledWith({
          resource: "find-highlight-result",
          correlationId: "test-correlation-id",
          noOfResults: 0,
          hiddenListed: false,
          matches: [],
        });
      });

      it("should throw an error if permissions are denied", async () => {
        // Arrange
        const request: ServerMessageRequest = {
          cmd: "find-highlight",
          tabId: 123,
          queryPhrase: "test",
          correlationId: "test-correlation-id",
        };

        const mockTab = { id: 123, url: "https://example.com" };
        (browser.tabs.get as jest.Mock).mockResolvedValue(mockTab);
        (browser.permissions.contains as jest.Mock).mockResolvedValue(false);

        // Act & Assert
        await expect(
          messageHandler.handleDecodedMessage(request)
        ).rejects.toThrow("not yet granted permission for the following operations: find");
        expect(browser.find.find).not.toHaveBeenCalled();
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
        const mockTab = {
          id: 123,
          url: "https://example.com",
          title: "Example",
          windowId: 1,
          active: true,
        };
        (browser.tabs.get as jest.Mock).mockResolvedValue(mockTab);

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
        const mockTab = {
          id: 123,
          url: "https://example.com",
          title: "Example",
          windowId: 1,
          active: true,
        };
        (browser.tabs.get as jest.Mock).mockResolvedValue(mockTab);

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

        const captureElement = async (
          override: Partial<typeof box> = {}
        ): Promise<void> => {
          grantTabAuthorization(123, "https://example.com");
          (browser.tabs.get as jest.Mock).mockResolvedValue({
            id: 123,
            url: "https://example.com",
            title: "Example",
            windowId: 1,
            active: true,
          });
          (browser.tabs.executeScript as jest.Mock).mockImplementation(
            (_tabId: number, details: { code: string }) =>
              String(details.code).includes("__bcmResolve")
                ? Promise.resolve([{ ...box, ...override }])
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

        it("reports what was captured so a clipped element can be followed up", async () => {
          await captureElement({ clipped: true, elementHeight: 1800 });

          expect(mockClient.sendResourceToServer).toHaveBeenCalledWith(
            expect.objectContaining({
              resource: "screenshot",
              captured: expect.objectContaining({
                label: 'div "post list"',
                width: 300,
                height: 200,
                elementHeight: 1800,
                clipped: true,
                scrollHeight: 2000,
              }),
            })
          );
        });

        it("measures the element before the shutter, not after", async () => {
          await captureElement();

          const measured = (
            browser.tabs.executeScript as jest.Mock
          ).mock.invocationCallOrder[
            (browser.tabs.executeScript as jest.Mock).mock.calls.findIndex(
              ([, details]) => String(details.code).includes("__bcmResolve")
            )
          ];
          const shot = (browser.tabs.captureTab as jest.Mock).mock
            .invocationCallOrder[0];
          expect(measured).toBeLessThan(shot);
        });
      });

      it("should capture a background tab without bringing it to the front", async () => {
        // Arrange
        grantTabAuthorization(123, "https://example.com");
        const mockTab = {
          id: 123,
          url: "https://example.com",
          title: "Example",
          windowId: 1,
          active: false,
        };
        (browser.tabs.get as jest.Mock).mockResolvedValue(mockTab);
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
        (browser.tabs.get as jest.Mock).mockResolvedValue({
          id: 123,
          url: "https://example.com",
          title: "Example",
          windowId: 1,
          active: true,
        });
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
        (browser.tabs.get as jest.Mock).mockResolvedValue({
          id: 123,
          url: "https://example.com",
          title: "Example",
          windowId: 1,
          active: false,
        });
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
        (browser.tabs.get as jest.Mock).mockResolvedValue({
          id: 123,
          url: "https://example.com",
          title: "Example",
          windowId: 1,
          active: false,
        });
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

      it("should throw an error if tab URL domain is in deny list", async () => {
        // Arrange
        grantTabAuthorization(123, "https://example.com");
        const configWithDenyList: ExtensionConfig = {
          secret: "test-secret",
          permissionMode: "denylist" as const,
          domainDenyList: ["example.com"],
          ports: [8089],
          auditLog: [],
        };
        (browser.storage.local.get as jest.Mock).mockResolvedValue({
          config: configWithDenyList,
        });

        const mockTab = {
          id: 123,
          url: "https://example.com",
          title: "Example",
          windowId: 1,
          active: true,
        };
        (browser.tabs.get as jest.Mock).mockResolvedValue(mockTab);

        // Act & Assert
        await expect(
          messageHandler.handleDecodedMessage(request)
        ).rejects.toThrow("Domain in tab URL is in the deny list");
        expect(browser.tabs.captureVisibleTab).not.toHaveBeenCalled();
      });

      it("should throw an error if the tool is disabled in settings", async () => {
        // Arrange
        grantTabAuthorization(123, "https://example.com");
        (browser.storage.local.get as jest.Mock).mockResolvedValue({
          config: {
            secret: "test-secret",
            toolSettings: { "capture-tab-screenshot": false },
            permissionMode: "denylist" as const,
            domainDenyList: [],
            ports: [8089],
            auditLog: [],
          } as ExtensionConfig,
        });

        // Act & Assert
        await expect(
          messageHandler.handleDecodedMessage(request)
        ).rejects.toThrow(
          "Command 'capture-screenshot' is disabled in extension settings: 'toolCaptureTabScreenshotName' in the extension popup is off."
        );
        expect(browser.tabs.captureVisibleTab).not.toHaveBeenCalled();
      });
    });
  });
});
