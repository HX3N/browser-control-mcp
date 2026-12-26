import { webcrypto, createHmac } from "crypto";
import { TextEncoder } from "util";
import { WebsocketClient } from "../client";

const SECRET = "shared-secret";

function sign(text: string, secret = SECRET): string {
  return createHmac("sha256", secret).update(text).digest("hex");
}

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static all: FakeSocket[] = [];

  readyState = FakeSocket.CONNECTING;
  sent: any[] = [];
  private listeners: Record<string, ((event: any) => void)[]> = {};

  constructor(public url: string) {
    FakeSocket.all.push(this);
  }

  addEventListener(type: string, listener: (event: any) => void) {
    (this.listeners[type] ??= []).push(listener);
  }

  send(data: string) {
    this.sent.push(JSON.parse(data));
  }

  close() {
    if (this.readyState === FakeSocket.CLOSED) {
      return;
    }
    this.readyState = FakeSocket.CLOSED;
    this.emit("close", {});
  }

  open() {
    this.readyState = FakeSocket.OPEN;
    this.emit("open", {});
  }

  receive(frame: unknown) {
    this.emit("message", { data: JSON.stringify(frame) });
  }

  private emit(type: string, event: unknown) {
    for (const listener of this.listeners[type] ?? []) {
      listener(event);
    }
  }
}

const realTimers = jest.requireActual("timers");

async function until(done: () => boolean) {
  for (let waited = 0; !done(); waited += 5) {
    if (waited > 3000) {
      throw new Error("condition not reached");
    }
    await new Promise((resolve) => realTimers.setTimeout(resolve, 5));
  }
}

async function settle() {
  await new Promise((resolve) => realTimers.setTimeout(resolve, 100));
}

async function openAndGreet(client: WebsocketClient, secret = SECRET) {
  const before = FakeSocket.all.length;
  client.connect();
  await until(() => FakeSocket.all.length > before);
  const socket = FakeSocket.all[FakeSocket.all.length - 1];
  socket.open();
  await until(() => socket.sent.some((frame) => frame.control === "hello"));
  const hello = socket.sent.find((frame) => frame.control === "hello");
  socket.receive({
    control: "welcome",
    nonce: hello.nonce,
    signature: sign(`welcome:${hello.nonce}`, secret),
  });
  await until(
    () => client.isConnected() || socket.readyState === FakeSocket.CLOSED
  );
  return { socket, hello };
}

beforeAll(() => {
  Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
  Object.defineProperty(globalThis, "TextEncoder", { value: TextEncoder, configurable: true });
  Object.defineProperty(globalThis, "WebSocket", { value: FakeSocket, configurable: true });
});

beforeEach(() => {
  FakeSocket.all = [];
  Object.defineProperty(globalThis, "fetch", {
    value: jest.fn().mockResolvedValue({ status: 426 }),
    configurable: true,
    writable: true,
  });
  jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick"] });
});

afterEach(() => {
  jest.useRealTimers();
});

describe("connection handshake", () => {
  it("dials no socket while nothing answers on the port", async () => {
    (globalThis.fetch as jest.Mock).mockRejectedValue(new TypeError("refused"));
    const client = new WebsocketClient(8089, SECRET);
    client.connect();
    await settle();

    expect(FakeSocket.all.length).toBe(0);
    client.disconnect();
  });

  it("dials once the port answers", async () => {
    (globalThis.fetch as jest.Mock).mockResolvedValue({ status: 426 });
    const client = new WebsocketClient(8089, SECRET);
    client.connect();
    await until(() => FakeSocket.all.length === 1);

    expect(FakeSocket.all[0].url).toBe("ws://localhost:8089");
    client.disconnect();
  });

  it("dials nothing when disconnected before the probe answers", async () => {
    let answer: (response: { status: number }) => void = () => {};
    (globalThis.fetch as jest.Mock).mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      })
    );
    const client = new WebsocketClient(8089, SECRET);
    client.connect();
    client.disconnect();
    answer({ status: 426 });
    await settle();

    expect(FakeSocket.all.length).toBe(0);
  });

  it("opens with a hello signed over its own nonce", async () => {
    const client = new WebsocketClient(8089, SECRET);
    client.connect();
    await until(() => FakeSocket.all.length > 0);
    FakeSocket.all[0].open();
    await until(() => FakeSocket.all[0].sent.length > 0);

    const hello = FakeSocket.all[0].sent[0];
    expect(hello.control).toBe("hello");
    expect(hello.signature).toBe(sign(`hello:${hello.nonce}`));
    expect(client.isConnected()).toBe(false);
    expect(client.isConnecting()).toBe(true);
    client.disconnect();
  });

  it("counts the server as connected once its welcome checks out", async () => {
    const client = new WebsocketClient(8089, SECRET);
    const { socket } = await openAndGreet(client);

    expect(client.isConnected()).toBe(true);
    expect(client.getLastConnectedAt()).not.toBeNull();
    expect(socket.readyState).toBe(FakeSocket.OPEN);
    client.disconnect();
  });

  it("drops a server that signs its welcome with another secret", async () => {
    const client = new WebsocketClient(8089, SECRET);
    const { socket } = await openAndGreet(client, "stale-secret");

    expect(client.isConnected()).toBe(false);
    expect(socket.readyState).toBe(FakeSocket.CLOSED);
    client.disconnect();
  });

  it("drops a server that echoes the hello signature as its welcome", async () => {
    const client = new WebsocketClient(8089, SECRET);
    client.connect();
    await until(() => FakeSocket.all.length > 0);
    const socket = FakeSocket.all[0];
    socket.open();
    await until(() => socket.sent.length > 0);
    const hello = socket.sent[0];
    socket.receive({ control: "welcome", nonce: hello.nonce, signature: hello.signature });
    await until(() => socket.readyState === FakeSocket.CLOSED);

    expect(client.isConnected()).toBe(false);
    expect(socket.readyState).toBe(FakeSocket.CLOSED);
    client.disconnect();
  });

  it("ignores commands that arrive before the welcome", async () => {
    const client = new WebsocketClient(8089, SECRET);
    const received = jest.fn();
    client.addMessageListener(received);
    client.connect();
    await until(() => FakeSocket.all.length > 0);
    const socket = FakeSocket.all[0];
    socket.open();
    await until(() => socket.sent.length > 0);
    const payload = { cmd: "get-tab-list", correlationId: "a1" };
    socket.receive({ payload, signature: sign(JSON.stringify(payload)) });
    await settle();

    expect(received).not.toHaveBeenCalled();
    client.disconnect();
  });

  it("passes signed commands on after the welcome", async () => {
    const client = new WebsocketClient(8089, SECRET);
    const received = jest.fn();
    client.addMessageListener(received);
    const { socket } = await openAndGreet(client);
    const payload = { cmd: "get-tab-list", correlationId: "a2" };
    socket.receive({ payload, signature: sign(JSON.stringify(payload)) });
    await until(() => received.mock.calls.length > 0);

    expect(received).toHaveBeenCalledWith(payload);
    client.disconnect();
  });

  it("ignores a sessions frame that arrives before the welcome", async () => {
    const client = new WebsocketClient(8089, SECRET);
    const listed = jest.fn();
    client.addSessionsListener(listed);
    client.connect();
    await until(() => FakeSocket.all.length > 0);
    const socket = FakeSocket.all[0];
    socket.open();
    await until(() => socket.sent.length > 0);
    socket.receive({ control: "sessions", open: ["s1"] });
    await settle();

    expect(listed).not.toHaveBeenCalled();
    client.disconnect();
  });

  it("passes the sessions frame on after the welcome", async () => {
    const client = new WebsocketClient(8089, SECRET);
    const listed = jest.fn();
    client.addSessionsListener(listed);
    const { socket } = await openAndGreet(client);
    socket.receive({ control: "sessions", open: ["s1", "s2"] });
    await until(() => listed.mock.calls.length > 0);

    expect(listed).toHaveBeenCalledWith(["s1", "s2"]);
    client.disconnect();
  });

  it("gives up on a server that never welcomes and dials again", async () => {
    const client = new WebsocketClient(8089, SECRET);
    client.connect();
    await until(() => FakeSocket.all.length > 0);
    FakeSocket.all[0].open();
    await until(() => FakeSocket.all[0].sent.length > 0);

    jest.advanceTimersByTime(6000);
    await until(() => FakeSocket.all.length === 2);

    expect(FakeSocket.all[0].readyState).toBe(FakeSocket.CLOSED);
    expect(FakeSocket.all.length).toBe(2);
    client.disconnect();
  });
});

describe("liveness ping", () => {
  it("pings a connected server on every reconnect tick", async () => {
    const client = new WebsocketClient(8089, SECRET);
    const { socket } = await openAndGreet(client);

    jest.advanceTimersByTime(2000);

    expect(socket.sent.filter((frame) => frame.control === "ping")).toHaveLength(1);
    client.disconnect();
  });

  it("keeps a server that answers its pings", async () => {
    const client = new WebsocketClient(8089, SECRET);
    const { socket } = await openAndGreet(client);

    for (let tick = 0; tick < 10; tick++) {
      jest.advanceTimersByTime(2000);
      socket.receive({ control: "pong" });
    }
    await settle();

    expect(client.isConnected()).toBe(true);
    client.disconnect();
  });

  it("drops a server that stops answering, ends its session and dials again", async () => {
    const client = new WebsocketClient(8089, SECRET);
    const ended = jest.fn();
    client.addCloseListener(ended);
    const { socket } = await openAndGreet(client);

    jest.advanceTimersByTime(12000);
    await until(() => FakeSocket.all.length === 2);

    expect(socket.readyState).toBe(FakeSocket.CLOSED);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(client.isConnected()).toBe(false);
    expect(FakeSocket.all.length).toBe(2);
    client.disconnect();
  });
});
