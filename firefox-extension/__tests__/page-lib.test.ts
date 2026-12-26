import { MessageHandler } from "../message-handler";
import { WebsocketClient } from "../client";
import { SessionChannel } from "../session-channel";
import type { ServerMessageRequest } from "@browser-control-mcp/common";
import { DEFAULT_OVERLAY_COLORS, ExtensionConfig } from "../extension-config";
import { grantTabAuthorization, revokeTabAuthorization } from "../tab-authorization";
import { forgetPageEvents } from "../page-events";
import { buildClickCode } from "../interaction-scripts";
import { buildAttachOverlayCode, OVERLAY_INSTALL_CODE } from "../highlight-overlay";
import { overlayRuntime } from "../overlay-runtime";
import { LIB_INSTALL_CODE } from "../injected-common";
import markSvg from "../assets/claude_icon.svg";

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

const page = window as unknown as Record<string, any>;

function restoreLib(): void {
  delete page.__bcmLib;
  new Function(LIB_INSTALL_CODE)();
}

describe("page helper library", () => {
  describe("a builder without the library", () => {
    let clicked: jest.Mock;

    beforeEach(() => {
      document.body.innerHTML = '<button id="go">Go</button>';
      clicked = jest.fn();
      document.getElementById("go")!.addEventListener("click", clicked);
    });

    afterEach(() => {
      restoreLib();
      document.body.innerHTML = "";
    });

    const code = () =>
      buildClickCode({ cmd: "click-element", selector: "#go" } as Parameters<typeof buildClickCode>[0]);
    const run = () => new Function(`return ${code()}`)();

    it("asks for the library and does nothing when it is missing", () => {
      run();
      expect(clicked).toHaveBeenCalledTimes(1);
      clicked.mockClear();
      delete page.__bcmLib;

      expect(run()).toBe("__bcmNeeds:lib");
      expect(clicked).not.toHaveBeenCalled();
    });
  });

  describe("runScript", () => {
    const TAB_ID = 123;
    const config: ExtensionConfig = {
      secret: "test-secret",
      toolSettings: { "interact-key": true },
      permissionMode: "denylist" as const,
      domainDenyList: [],
      ports: [8089],
      auditLog: [],
    };
    const keyRequest = {
      cmd: "press-key",
      tabId: TAB_ID,
      correlationId: "c1",
      key: "a",
      modifiers: [],
    } as ServerMessageRequest;
    const PRESSED = [{ target: "input", detail: "Pressed a", url: "https://example.com" }];

    let messageHandler: MessageHandler;
    let keyScripts: string[];

    function answerKeyScript(answers: (call: number) => unknown): void {
      keyScripts = [];
      (browser.tabs.executeScript as jest.Mock).mockImplementation((_tabId, details) => {
        const code = String(details.code);
        if (!code.includes("__bcmKeyEvents(el, key, modifiers)")) {
          return Promise.resolve(PRESSED);
        }
        keyScripts.push(code);
        return Promise.resolve(answers(keyScripts.length));
      });
    }

    beforeEach(() => {
      jest.clearAllMocks();
      const client = new WebsocketClient(8080, "test-secret") as jest.Mocked<WebsocketClient>;
      messageHandler = new MessageHandler(new SessionChannel(client));
      (browser.storage.local.get as jest.Mock).mockResolvedValue({ config });
      (browser.tabs.get as jest.Mock).mockResolvedValue({ id: TAB_ID, url: "https://example.com", windowId: 1 });
      (browser.permissions.contains as jest.Mock).mockResolvedValue(true);
      grantTabAuthorization(TAB_ID, "https://example.com");
    });

    afterEach(() => {
      revokeTabAuthorization(TAB_ID);
      forgetPageEvents(TAB_ID);
      (browser.tabs.executeScript as jest.Mock).mockReset();
      (browser.tabs.get as jest.Mock).mockReset();
    });

    it("installs the library once and retries the same script", async () => {
      answerKeyScript((call) => (call === 1 ? ["__bcmNeeds:lib"] : PRESSED));

      await messageHandler.handleDecodedMessage(keyRequest);

      expect(keyScripts).toHaveLength(2);
      expect(keyScripts[0].startsWith(LIB_INSTALL_CODE)).toBe(false);
      expect(keyScripts[1].startsWith(LIB_INSTALL_CODE)).toBe(true);
      expect(keyScripts[1].endsWith(keyScripts[0])).toBe(true);
    });

    it("fails when the library is still missing after the install", async () => {
      answerKeyScript(() => ["__bcmNeeds:lib"]);

      await expect(messageHandler.handleDecodedMessage(keyRequest)).rejects.toThrow(
        "The page helpers could not be installed in this document."
      );
      expect(keyScripts).toHaveLength(2);
    });

    it("does not retry an injection into every frame", async () => {
      (browser.tabs.executeScript as jest.Mock).mockResolvedValue(["__bcmNeeds:lib"]);

      const results = await (messageHandler as any).runScript(TAB_ID, { code: "x", allFrames: true });

      expect(results).toEqual(["__bcmNeeds:lib"]);
      expect(browser.tabs.executeScript).toHaveBeenCalledTimes(1);
    });
  });

  describe("overlay install", () => {
    afterEach(() => {
      if (page.__bcmOverlay) {
        page.__bcmOverlay.detach();
      }
      delete page.__bcmOverlay;
    });

    it("keeps a current overlay and replaces one of another version", () => {
      new Function(OVERLAY_INSTALL_CODE)();
      const first = page.__bcmOverlay;
      expect(first).toBeDefined();

      new Function(OVERLAY_INSTALL_CODE)();
      expect(page.__bcmOverlay).toBe(first);

      const detach = jest.spyOn(first, "detach");
      first.v = "stale";
      new Function(OVERLAY_INSTALL_CODE)();

      expect(detach).toHaveBeenCalledTimes(1);
      expect(page.__bcmOverlay).not.toBe(first);
      expect(page.__bcmOverlay.v).not.toBe("stale");
    });
  });

  describe("attach script", () => {
    it("carries neither the overlay runtime nor the mark", () => {
      const code = buildAttachOverlayCode({
        status: "Clicking",
        state: "click",
        markTab: true,
        showAurora: true,
        showFocus: true,
        showBadge: true,
        idleStatus: "Claude connected",
        resetAfterMs: 0,
        sweepMs: 2000,
        accents: DEFAULT_OVERLAY_COLORS.accents,
        aurora: DEFAULT_OVERLAY_COLORS.aurora,
        target: { ref: "e1" },
      });

      expect(code).not.toContain(overlayRuntime.toString());
      expect(code).not.toContain(markSvg);
      expect(code.length).toBeLessThan(6000);
    });
  });
});
