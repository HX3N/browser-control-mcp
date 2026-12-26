import type { WebsocketClient } from "../client";
import type { MessageHandler } from "../message-handler";
import {
  SESSION_GRACE_MS,
  SessionChannel,
  SessionRegistry,
} from "../session-channel";

function fakeClient(port = 8089) {
  return {
    getPort: () => port,
    sendResourceToServer: jest.fn().mockResolvedValue(undefined),
    sendErrorToServer: jest.fn().mockResolvedValue(undefined),
  } as unknown as jest.Mocked<WebsocketClient>;
}

function fakeHandler(_channel: SessionChannel) {
  return {
    releaseAllTabs: jest.fn().mockResolvedValue([]),
    dispose: jest.fn(),
  } as unknown as jest.Mocked<MessageHandler>;
}

function command(sessionId?: string) {
  return { cmd: "get-tab-list" as const, correlationId: "c1", sessionId };
}

describe("session registry", () => {
  let registry: SessionRegistry;

  beforeEach(() => {
    jest.useFakeTimers();
    registry = new SessionRegistry(fakeHandler);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("gives two sessions on one client separate handlers", () => {
    const client = fakeClient();
    const first = registry.forCommand(client, command("a"));
    const second = registry.forCommand(client, command("b"));

    expect(first.handler).not.toBe(second.handler);
    expect(registry.forCommand(client, command("a")).handler).toBe(first.handler);
    expect(registry.countOf(client)).toBe(2);
  });

  it("releases a session the sessions frame no longer lists", async () => {
    const client = fakeClient();
    registry.sync(client, ["a", "b"]);
    const [first, second] = registry.handlers();

    registry.sync(client, ["b"]);
    await jest.runAllTimersAsync();

    expect(first.releaseAllTabs).toHaveBeenCalledTimes(1);
    expect(first.dispose).toHaveBeenCalledTimes(1);
    expect(second.releaseAllTabs).not.toHaveBeenCalled();
    expect(registry.handlers()).toEqual([second]);
  });

  it("keeps a session that returns on another client within the grace", async () => {
    const gone = fakeClient(8089);
    const next = fakeClient(8090);
    const before = registry.forCommand(gone, command("a"));

    registry.connectionClosed(gone);
    registry.sync(gone, []);
    await jest.advanceTimersByTimeAsync(SESSION_GRACE_MS - 1);
    registry.sync(next, ["a"]);
    await jest.advanceTimersByTimeAsync(SESSION_GRACE_MS);

    expect(registry.handlers()).toEqual([before.handler]);
    expect(before.handler.releaseAllTabs).not.toHaveBeenCalled();

    await before.channel.sendResourceToServer({
      resource: "tabs",
      correlationId: "c1",
      tabs: [],
    });
    await before.channel.sendErrorToServer("c2", "failed");

    expect(next.sendResourceToServer).toHaveBeenCalledTimes(1);
    expect(next.sendErrorToServer).toHaveBeenCalledWith("c2", "failed", undefined);
    expect(gone.sendResourceToServer).not.toHaveBeenCalled();
    expect(gone.sendErrorToServer).not.toHaveBeenCalled();
  });

  it("releases a session once when the grace runs out", async () => {
    const client = fakeClient();
    const { handler } = registry.forCommand(client, command("a"));

    registry.connectionClosed(client);
    await jest.advanceTimersByTimeAsync(SESSION_GRACE_MS - 1);
    expect(handler.releaseAllTabs).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    registry.connectionClosed(client);
    registry.endSessionsOf(client);
    await jest.advanceTimersByTimeAsync(SESSION_GRACE_MS);

    expect(handler.releaseAllTabs).toHaveBeenCalledTimes(1);
    expect(handler.dispose).toHaveBeenCalledTimes(1);
    expect(registry.handlers()).toEqual([]);
  });

  it("releases a request without a session id as soon as its port closes", async () => {
    const client = fakeClient(8091);
    const { handler } = registry.forCommand(client, command());

    expect(registry.forCommand(client, command("port:8091")).handler).toBe(handler);
    registry.connectionClosed(client);
    await jest.advanceTimersByTimeAsync(0);

    expect(handler.releaseAllTabs).toHaveBeenCalledTimes(1);
    expect(registry.handlers()).toEqual([]);
  });

  it("releases at once when the port is switched off", async () => {
    const off = fakeClient(8089);
    const other = fakeClient(8090);
    const ended = registry.forCommand(off, command("a"));
    const kept = registry.forCommand(other, command("b"));

    registry.endSessionsOf(off);
    await jest.advanceTimersByTimeAsync(0);

    expect(ended.handler.releaseAllTabs).toHaveBeenCalledTimes(1);
    expect(kept.handler.releaseAllTabs).not.toHaveBeenCalled();
    expect(registry.handlers()).toEqual([kept.handler]);
  });
});
