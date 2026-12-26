/**
 * @jest-environment node
 * @jest-environment-options {"window": {}}
 */
// The window above is for setup.ts, which installs the page lib on it in every environment.
import { createHmac, randomUUID } from "crypto";
import type WsModule from "../../mcp-server/node_modules/@types/ws";
import { BrowserAPI } from "../../mcp-server/browser-api";
import { PORT_SCAN_RANGE } from "../../mcp-server/limits";
import { isPortInUse } from "../../mcp-server/util";

const WebSocket: typeof WsModule = require("../../mcp-server/node_modules/ws");

const SECRET = "shared-secret";

jest.setTimeout(15000);

function sign(text: string, secret = SECRET): string {
  return createHmac("sha256", secret).update(text).digest("hex");
}

async function until(done: () => boolean) {
  for (let waited = 0; !done(); waited += 10) {
    if (waited > 5000) {
      throw new Error("condition not reached");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

class FakeExtension {
  sessionLists: string[][] = [];
  held: (() => void)[] = [];
  private socket!: WsModule;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;

  constructor(private readonly port: number) {
    this.connect();
  }

  private connect() {
    const socket = new WebSocket(`ws://127.0.0.1:${this.port}`);
    this.socket = socket;
    socket.on("error", () => {});
    socket.on("open", () => {
      const nonce = randomUUID();
      socket.send(JSON.stringify({ control: "hello", nonce, signature: sign(`hello:${nonce}`) }));
    });
    socket.on("close", () => {
      if (!this.stopped) {
        this.retry = setTimeout(() => this.connect(), 50);
      }
    });
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString());
      if (frame.control === "sessions") {
        this.sessionLists.push(frame.open);
      }
      if (!frame.payload) {
        return;
      }
      const { cmd, correlationId, sessionId } = frame.payload;
      const answer = (payload: object) =>
        socket.send(JSON.stringify({ payload, signature: sign(JSON.stringify(payload)) }));
      if (cmd === "get-tab-list") {
        answer({ resource: "tabs", correlationId, tabs: [{ title: sessionId }] });
      } else if (cmd === "get-browser-recent-history") {
        this.held.push(() => answer({ resource: "history", correlationId, historyItems: [] }));
      }
    });
  }

  listed(...ids: string[]): boolean {
    const last = this.sessionLists[this.sessionLists.length - 1];
    return last !== undefined && [...last].sort().join() === [...ids].sort().join();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retry);
    this.socket.terminate();
  }
}

let port: number;
let sessions: BrowserAPI[] = [];
let extension: FakeExtension | undefined;
let blockers: WsModule.Server[] = [];

async function freeBasePort(): Promise<number> {
  for (;;) {
    const base = 20000 + Math.floor(Math.random() * 25000);
    const taken = await Promise.all(
      Array.from({ length: PORT_SCAN_RANGE }, (_, offset) => isPortInUse(base + offset))
    );
    if (!taken.includes(true)) {
      return base;
    }
  }
}

async function session(secret = SECRET): Promise<BrowserAPI> {
  process.env.EXTENSION_PORT = String(port);
  process.env.EXTENSION_SECRET = secret;
  const api = new BrowserAPI();
  sessions.push(api);
  await api.init();
  return api;
}

async function idOf(api: BrowserAPI): Promise<string> {
  return (await api.getTabList())[0].title!;
}

async function block(taken: number): Promise<WsModule.Server> {
  const server = new WebSocket.Server({ host: "127.0.0.1", port: taken });
  await new Promise((resolve) => server.once("listening", resolve));
  blockers.push(server);
  return server;
}

function unblock(server: WsModule.Server): Promise<unknown> {
  for (const client of server.clients) {
    client.terminate();
  }
  return new Promise((resolve) => server.close(resolve));
}

beforeAll(() => {
  jest.spyOn(console, "error").mockImplementation(() => {});
});

beforeEach(async () => {
  port = await freeBasePort();
});

afterEach(async () => {
  extension?.stop();
  extension = undefined;
  await Promise.all(sessions.map((api) => api.close()));
  await Promise.all(blockers.map(unblock));
  sessions = [];
  blockers = [];
});

describe("sessions sharing one port", () => {
  it("serves sessions started together on the base port, each with its own answer", async () => {
    const apis = await Promise.all([session(), session(), session()]);
    expect(apis.map((api) => api.getSelectedPort())).toEqual([port, port, port]);
    extension = new FakeExtension(port);

    const ids = await Promise.all(apis.map(idOf));

    expect(new Set(ids).size).toBe(3);
    expect(await Promise.all(apis.map(idOf))).toEqual(ids);
  });

  it("does not hold one session back behind another's slow command", async () => {
    const hub = await session();
    const peer = await session();
    extension = new FakeExtension(port);
    let answered = false;
    const slow = hub.getBrowserRecentHistory().then(() => {
      answered = true;
    });
    await until(() => extension!.held.length === 1);

    await peer.getTabList();

    expect(answered).toBe(false);
    extension.held[0]();
    await slow;
  });

  it("hands over when the hub leaves", async () => {
    const hub = await session();
    const second = await session();
    const third = await session();
    extension = new FakeExtension(port);
    const ids = [await idOf(second), await idOf(third)];
    const pending = expect(second.getBrowserRecentHistory()).rejects.toMatch(
      "dropped before it answered"
    );
    await until(() => extension!.held.length === 1);

    await hub.close();
    await pending;

    expect([await idOf(second), await idOf(third)]).toEqual(ids);
    expect(second.getSelectedPort()).toBe(port);
    expect(third.getSelectedPort()).toBe(port);
  });

  it("refuses a session signed with another secret", async () => {
    await session();
    const socket = new WebSocket(`ws://127.0.0.1:${port}`);
    const received: string[] = [];
    socket.on("message", (data) => received.push(data.toString()));
    socket.on("open", () =>
      socket.send(
        JSON.stringify({
          control: "join",
          sessionId: "stranger",
          nonce: "n",
          signature: sign("join:stranger:n", "other-secret"),
        })
      )
    );
    await new Promise((resolve) => socket.on("close", resolve));
    expect(received).toEqual([]);

    const other = await session("other-secret");
    expect(other.getSelectedPort()).toBe(port + 1);
  });

  it("rejects a call while the range is full and recovers once a port frees", async () => {
    for (let offset = 0; offset < PORT_SCAN_RANGE; offset++) {
      await block(port + offset);
    }
    const api = await session();
    await expect(api.getTabList()).rejects.toThrow("The next tool call tries again.");

    await unblock(blockers.shift()!);
    const call = api.getTabList();
    extension = new FakeExtension(port);

    await expect(call).resolves.toHaveLength(1);
    expect(api.getSelectedPort()).toBe(port);
  });

  it("tells the extension which sessions are open as they join and leave", async () => {
    const hub = await session();
    extension = new FakeExtension(port);
    const own = await idOf(hub);
    expect(extension.listed(own)).toBe(true);

    const leaving = await session();
    const gone = await idOf(leaving);
    await until(() => extension!.listed(own, gone));
    await leaving.close();
    await until(() => extension!.listed(own));

    const staying = await session();
    const left = await idOf(staying);
    await until(() => extension!.listed(own, left));
    const before = extension.sessionLists.length;
    await hub.close();
    await until(() => extension!.sessionLists.length > before);
    expect(extension.sessionLists[before]).toEqual([left]);
  });
});
