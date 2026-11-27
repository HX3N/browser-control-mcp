import { readNetworkLog, setNetworkLogEnabled } from "../network-log";

type Listener = (details: Record<string, unknown>) => void;

function webRequestEvent() {
  const listeners = new Set<Listener>();
  return {
    listeners,
    addListener: jest.fn((listener: Listener) => listeners.add(listener)),
    removeListener: jest.fn((listener: Listener) => listeners.delete(listener)),
  };
}

describe("network log", () => {
  const events = {
    onBeforeRequest: webRequestEvent(),
    onCompleted: webRequestEvent(),
    onErrorOccurred: webRequestEvent(),
  };

  beforeAll(() => {
    (browser as unknown as { webRequest: typeof events }).webRequest = events;
  });

  const request = (requestId: string) => {
    for (const listener of events.onBeforeRequest.listeners) {
      listener({ requestId, tabId: 5, method: "GET", url: `https://a.test/${requestId}`, type: "xmlhttprequest", timeStamp: 0 });
    }
  };

  it("listens only while the network tool is on, and forgets what it held when switched off", () => {
    setNetworkLogEnabled(false);
    expect(events.onBeforeRequest.addListener).not.toHaveBeenCalled();

    setNetworkLogEnabled(true);
    setNetworkLogEnabled(true);
    expect(events.onBeforeRequest.addListener).toHaveBeenCalledTimes(1);
    request("r1");
    expect(readNetworkLog(5, {}).total).toBe(1);

    setNetworkLogEnabled(false);
    expect(events.onBeforeRequest.listeners.size).toBe(0);
    expect(events.onCompleted.listeners.size).toBe(0);
    expect(events.onErrorOccurred.listeners.size).toBe(0);
    expect(readNetworkLog(5, {}).total).toBe(0);
  });
});
