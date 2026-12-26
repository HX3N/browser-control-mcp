import { MessageHandler } from "../message-handler";
import { WebsocketClient } from "../client";
import { SessionChannel } from "../session-channel";

jest.mock("../client", () => ({
  WebsocketClient: jest.fn().mockImplementation(() => ({
    sendResourceToServer: jest.fn().mockResolvedValue(undefined),
    sendErrorToServer: jest.fn().mockResolvedValue(undefined),
  })),
}));

type Internals = {
  claimedTabs: Map<number, ReturnType<typeof setTimeout>>;
  busyTabs: Map<number, number>;
  attendedTabId: number | undefined;
  attendTab(tabId: number): Promise<void>;
  dispatch(req: unknown): Promise<void>;
};

function internalsOf(handler: MessageHandler): Internals {
  return handler as unknown as Internals;
}

function claim(handler: Internals, tabId: number) {
  const timer = setTimeout(() => undefined, 0);
  clearTimeout(timer);
  handler.claimedTabs.set(tabId, timer);
}

describe("attended tab with commands in flight on several tabs", () => {
  let handler: MessageHandler;

  beforeEach(() => {
    jest.clearAllMocks();
    (browser.tabs.executeScript as jest.Mock).mockResolvedValue([undefined]);
    handler = new MessageHandler(
      new SessionChannel(new WebsocketClient(8089, "secret"))
    );
  });

  it("rests the tab it leaves when nothing runs there", async () => {
    const inner = internalsOf(handler);
    claim(inner, 1);
    inner.attendedTabId = 1;

    await inner.attendTab(2);

    expect(browser.tabs.executeScript).toHaveBeenCalledWith(1, expect.anything());
    expect(inner.attendedTabId).toBe(2);
  });

  it("leaves a tab that still runs a command drawn as working", async () => {
    const inner = internalsOf(handler);
    claim(inner, 1);
    inner.attendedTabId = 1;
    inner.busyTabs.set(1, 1);

    await inner.attendTab(2);

    expect(browser.tabs.executeScript).not.toHaveBeenCalled();
    expect(inner.attendedTabId).toBe(2);
  });

  it("counts a tab as busy only while its commands run", async () => {
    const inner = internalsOf(handler);
    let release = () => undefined as void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    jest.spyOn(inner, "dispatch").mockImplementation(() => gate);

    const running = Promise.all([
      handler.handleDecodedMessage({ cmd: "scroll-page", tabId: 7, correlationId: "a" } as never),
      handler.handleDecodedMessage({ cmd: "scroll-page", tabId: 7, correlationId: "b" } as never),
    ]);
    expect(inner.busyTabs.get(7)).toBe(2);
    release();
    await running;

    expect(inner.busyTabs.has(7)).toBe(false);
  });

  it("clears the busy mark when a command fails", async () => {
    const inner = internalsOf(handler);
    jest.spyOn(inner, "dispatch").mockRejectedValue(new Error("boom"));

    await expect(
      handler.handleDecodedMessage({ cmd: "scroll-page", tabId: 9, correlationId: "c" } as never)
    ).rejects.toThrow("boom");

    expect(inner.busyTabs.has(9)).toBe(false);
  });
});
