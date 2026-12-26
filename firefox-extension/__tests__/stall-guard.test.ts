import { MessageHandler } from "../message-handler";
import { WebsocketClient } from "../client";
import { SessionChannel } from "../session-channel";
import type { ServerMessageRequest } from "@browser-control-mcp/common";
import { ExtensionConfig } from "../extension-config";
import {
  grantTabAuthorization,
  revokeTabAuthorization,
} from "../tab-authorization";
import { forgetPageEvents, recordPageEvent } from "../page-events";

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

const TAB_ID = 123;
const SUPPORT_MARKERS = [
  "__bcmDialogGuard",
  "__bcmOverlay.attach",
  "__bcmOverlay.rest",
  "__bcmOverlay.conceal",
  "__bcmOverlay.reveal",
  "__bcmOverlay.showRegions",
  "__bcmOverlay.reclaimTabMark",
  "__bcmOverlay.detach",
];

const ANY_RESULT = [
  {
    target: "e1",
    detail: "did something",
    url: "https://example.com",
    scrollY: 0,
    scrollHeight: 1000,
    title: "Example",
    elements: [],
    totalElements: 0,
    hiddenElements: 0,
    isTruncated: false,
    links: [],
    fullText: "text",
    totalLength: 4,
    result: "ok",
    matchCount: 1,
    satisfied: true,
  },
];

const config: ExtensionConfig = {
  secret: "test-secret",
  toolSettings: {
    "get-tab-web-content": true,
    "interact-click": true,
    "interact-type": true,
    "execute-javascript": true,
  },
  permissionMode: "denylist" as const,
  domainDenyList: [],
  ports: [8089],
  auditLog: [],
};

// The guard and the overlay still answer so that the command reaches its own injection: a page
// frozen from the very first script would prove nothing about the call sites under test.
function freezeCommandScripts(): void {
  (browser.tabs.executeScript as jest.Mock).mockImplementation(
    (_tabId, details) =>
      SUPPORT_MARKERS.some((marker) => String(details.code).includes(marker))
        ? Promise.resolve(ANY_RESULT)
        : new Promise(() => undefined)
  );
}

function setup(title: string): {
  messageHandler: MessageHandler;
  mockClient: jest.Mocked<WebsocketClient>;
} {
  jest.clearAllMocks();
  const mockClient = new WebsocketClient(
    8080,
    "test-secret"
  ) as jest.Mocked<WebsocketClient>;
  (browser.storage.local.get as jest.Mock).mockResolvedValue({ config });
  (browser.tabs.get as jest.Mock).mockResolvedValue({
    id: TAB_ID,
    url: "https://example.com",
    title,
    windowId: 1,
  });
  (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
  grantTabAuthorization(TAB_ID, "https://example.com");
  return { messageHandler: new MessageHandler(new SessionChannel(mockClient)), mockClient };
}

function teardown(): void {
  revokeTabAuthorization(TAB_ID);
  (browser.tabs.executeScript as jest.Mock).mockReset();
  (browser.tabs.get as jest.Mock).mockReset();
}

describe("stalled pages", () => {
  let messageHandler: MessageHandler;
  let mockClient: jest.Mocked<WebsocketClient>;

  beforeEach(() => {
    ({ messageHandler, mockClient } = setup("Frozen page"));
    (browser.tabs.reload as jest.Mock).mockResolvedValue(undefined);
  });

  afterEach(() => {
    teardown();
    forgetPageEvents(TAB_ID);
    (browser.tabs.reload as jest.Mock).mockReset();
    jest.useRealTimers();
  });

  const FROZEN = /The dialog has to be closed/;

  it("read-page gives up on a frozen page instead of hanging", async () => {
    jest.useFakeTimers();
    freezeCommandScripts();

    const pending = messageHandler.handleDecodedMessage({
      cmd: "read-page",
      tabId: TAB_ID,
      correlationId: "c7",
    } as ServerMessageRequest);
    const settled = Promise.all(
      [FROZEN, /Tab 123 \("Frozen page"\)/].map((message) =>
        expect(pending).rejects.toThrow(message)
      )
    );

    await jest.advanceTimersByTimeAsync(12_500);
    await settled;

    expect(browser.tabs.reload).not.toHaveBeenCalled();
    expect(mockClient.sendResourceToServer).not.toHaveBeenCalled();
  });

  it("wait-for-page outlives probes stalled by a page still loading", async () => {
    jest.useFakeTimers();
    let commandCalls = 0;
    (browser.tabs.executeScript as jest.Mock).mockImplementation(
      (_tabId, details) => {
        if (
          SUPPORT_MARKERS.some((marker) => String(details.code).includes(marker))
        ) {
          return Promise.resolve(ANY_RESULT);
        }
        commandCalls++;
        return commandCalls === 1
          ? new Promise(() => undefined)
          : Promise.resolve([{ matchCount: 1, satisfied: true }]);
      }
    );

    const pending = messageHandler.handleDecodedMessage({
      cmd: "wait-for-page",
      tabId: TAB_ID,
      correlationId: "c14",
      selector: "#done",
      state: "visible",
      timeoutMs: 10_000,
    } as ServerMessageRequest);

    await jest.advanceTimersByTimeAsync(5_000);
    await pending;

    expect(mockClient.sendResourceToServer).toHaveBeenCalledWith(
      expect.objectContaining({ resource: "page-wait-result", found: true })
    );
  });

  it("wait-for-page falls back to a plain probe when a watch is cut short", async () => {
    jest.useFakeTimers();
    const commands: string[] = [];
    (browser.tabs.executeScript as jest.Mock).mockImplementation(
      (_tabId, details) => {
        const code = String(details.code);
        if (SUPPORT_MARKERS.some((marker) => code.includes(marker))) {
          return Promise.resolve(ANY_RESULT);
        }
        const kind = code.includes("var watchMs = 0;") ? "probe" : "watch";
        commands.push(kind);
        if (kind === "watch") {
          return Promise.reject(new Error("Message manager disconnected"));
        }
        return Promise.resolve([{ matchCount: 0, satisfied: commands.length > 2 }]);
      }
    );

    const pending = messageHandler.handleDecodedMessage({
      cmd: "wait-for-page",
      tabId: TAB_ID,
      correlationId: "c15",
      selector: "#done",
      state: "visible",
      timeoutMs: 10_000,
    } as ServerMessageRequest);

    await jest.advanceTimersByTimeAsync(2_000);
    await pending;

    expect(commands).toEqual(["probe", "watch", "probe"]);
    expect(mockClient.sendResourceToServer).toHaveBeenCalledWith(
      expect.objectContaining({ resource: "page-wait-result", found: true })
    );
  });

  it("reports a page still parsing as loading, not as frozen", async () => {
    jest.useFakeTimers();
    (browser.tabs.executeScript as jest.Mock).mockImplementation(
      (_tabId, details) =>
        SUPPORT_MARKERS.some((marker) => String(details.code).includes(marker))
          ? Promise.resolve(ANY_RESULT)
          : String(details.code) === "document.readyState"
          ? Promise.resolve(["loading"])
          : new Promise(() => undefined)
    );

    const pending = messageHandler.handleDecodedMessage({
      cmd: "read-page",
      tabId: TAB_ID,
      correlationId: "c11",
    } as ServerMessageRequest);
    const settled = expect(pending).rejects.toThrow(
      /still loading \(readyState "loading"\)/
    );

    await jest.advanceTimersByTimeAsync(12_500);
    await settled;
  });

  it("reports a loaded page whose script runs long as slow, not as loading", async () => {
    jest.useFakeTimers();
    (browser.tabs.executeScript as jest.Mock).mockImplementation(
      (_tabId, details) =>
        SUPPORT_MARKERS.some((marker) => String(details.code).includes(marker))
          ? Promise.resolve(ANY_RESULT)
          : String(details.code) === "document.readyState"
          ? Promise.resolve(["complete"])
          : new Promise(() => undefined)
    );

    const pending = messageHandler.handleDecodedMessage({
      cmd: "execute-js",
      tabId: TAB_ID,
      correlationId: "c15",
      code: "await new Promise(() => undefined);",
    } as ServerMessageRequest);
    const settled = expect(pending).rejects.toThrow(
      /script did not finish within 10 seconds/
    );

    await jest.advanceTimersByTimeAsync(12_500);
    await settled;
  });

  it("carries the dialogs and console messages out on the failure", async () => {
    jest.useFakeTimers();
    recordPageEvent(TAB_ID, "dialog", "confirm: leave this page?");
    recordPageEvent(TAB_ID, "console", "TypeError: undefined is not a function");
    freezeCommandScripts();

    const pending = messageHandler.handleDecodedMessage({
      cmd: "press-key",
      tabId: TAB_ID,
      correlationId: "c12",
      key: "m",
      modifiers: ["Control", "Shift"],
    } as ServerMessageRequest);
    const settled = expect(pending).rejects.toMatchObject({
      dialogs: ["confirm: leave this page?"],
      consoleMessages: ["TypeError: undefined is not a function"],
    });

    await jest.advanceTimersByTimeAsync(12_500);
    await settled;
  });

  it("leaves the error bare when the page said nothing", async () => {
    jest.useFakeTimers();
    freezeCommandScripts();

    const pending = messageHandler.handleDecodedMessage({
      cmd: "press-key",
      tabId: TAB_ID,
      correlationId: "c13",
      key: "m",
      modifiers: ["Control"],
    } as ServerMessageRequest);
    const settled = pending.catch((error) => error);

    await jest.advanceTimersByTimeAsync(12_500);
    const error = await settled;

    expect(error.dialogs).toBeUndefined();
    expect(error.consoleMessages).toBeUndefined();
  });

  it("still answers when the page is healthy", async () => {
    (browser.tabs.executeScript as jest.Mock).mockResolvedValue(ANY_RESULT);

    await messageHandler.handleDecodedMessage({
      cmd: "press-key",
      tabId: TAB_ID,
      correlationId: "c11",
      key: "a",
      modifiers: ["Control"],
    } as ServerMessageRequest);

    expect(mockClient.sendResourceToServer).toHaveBeenCalledWith(
      expect.objectContaining({ resource: "interaction-result" })
    );
  });
});
