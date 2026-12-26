import WebSocket from "ws";
import * as crypto from "crypto";
import type {
  ConnectionHello,
  ServerControlFrame,
} from "@browser-control-mcp/common";
import { isPortInUse } from "./util";
import { IMAGE_LIMIT_MB_RANGE, PORT_SCAN_RANGE } from "./limits";

// The largest file the popup lets an image read carry, as base64, plus room for the frame
// around it. ws would otherwise cut the socket at its own 100MiB default.
const MAX_FRAME_BYTES = Math.ceil((IMAGE_LIMIT_MB_RANGE.max * 1024 * 1024 * 4) / 3) + 1024 * 1024;
const JOIN_TIMEOUT_MS = 1000;
const PING_INTERVAL_MS = 2000;
const PONG_TIMEOUT_MS = 10000;
const RESCAN_JITTER_MS = 150;
const CLOSE_TIMEOUT_MS = 200;
// Above the longest response budget, so only a request nobody waits for anymore is dropped.
const ROUTE_TTL_MS = 5 * 60 * 1000;

export type PeerFrame =
  | { control: "join"; sessionId: string; nonce: string; signature: string }
  | { control: "ping" };

export type HubFrame =
  | { control: "joined"; nonce: string; signature: string }
  | { control: "extension"; connected: boolean }
  | { control: "pong" };

export interface SessionHubOptions {
  secret: string;
  basePort: number;
  sessionId: string;
  onFrame: (text: string) => void;
  onExtension: (connected: boolean) => void;
}

interface Upstream {
  socket: WebSocket;
  port: number;
  extension: boolean;
  lastPongAt: number;
}

interface Route {
  peer: WebSocket | null;
  at: number;
}

export function createSignature(secret: string, payload: string): string {
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

function sendFrame(
  socket: WebSocket,
  frame: ServerControlFrame | PeerFrame | HubFrame
) {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(frame));
  }
}

export class SessionHub {
  private servers: WebSocket.Server[] = [];
  private upstream: Upstream | null = null;
  private extension: WebSocket | null = null;
  private readonly peers = new Map<WebSocket, string>();
  private readonly routes = new Map<string, Route>();
  private boundPort: number | null = null;
  private scanning: Promise<void> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private closing: Promise<void> | null = null;
  private closed = false;

  constructor(private readonly options: SessionHubOptions) {}

  get port(): number | undefined {
    return this.boundPort ?? undefined;
  }

  get connected(): boolean {
    if (this.upstream) {
      return this.upstream.extension && this.upstream.socket.readyState === WebSocket.OPEN;
    }
    return this.extension?.readyState === WebSocket.OPEN;
  }

  join(): Promise<void> {
    if (!this.scanning && (this.upstream || this.servers.length)) {
      return Promise.resolve();
    }
    return this.startScan(0);
  }

  send(correlationId: string, text: string) {
    if (this.upstream) {
      this.upstream.socket.send(text);
    } else {
      this.forward(null, correlationId, text);
    }
  }

  close(): Promise<void> {
    this.closing ??= this.shutDown();
    return this.closing;
  }

  private async shutDown(): Promise<void> {
    this.closed = true;
    clearInterval(this.pingTimer);
    this.sendSessions();
    const sockets = this.servers.flatMap((server) => [...server.clients]);
    if (this.upstream) {
      sockets.push(this.upstream.socket);
    }
    for (const server of this.servers) {
      server.close();
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(
        sockets.map(
          (socket) =>
            new Promise((resolve) => {
              socket.once("close", resolve);
              socket.close();
            })
        )
      ),
      new Promise((resolve) => {
        timer = setTimeout(resolve, CLOSE_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
    for (const socket of sockets) {
      socket.terminate();
    }
  }

  private startScan(delayMs: number): Promise<void> {
    this.scanning ??= new Promise((resolve) => setTimeout(resolve, delayMs))
      .then(() => this.scan())
      .finally(() => {
        this.scanning = null;
      });
    return this.scanning;
  }

  private async scan(): Promise<void> {
    const { basePort } = this.options;

    rescan: while (!this.closed) {
      const attempts = Array.from(
        { length: Math.min(PORT_SCAN_RANGE, 65536 - basePort) },
        (_, offset) => this.probe(basePort + offset)
      );
      const free: number[] = [];

      // Read in port order, so the lowest hub wins without waiting for the ports above it.
      for (const [offset, attempt] of attempts.entries()) {
        const found = await attempt;
        if (found === "free") {
          free.push(basePort + offset);
        } else if (found !== "taken") {
          for (const other of attempts) {
            void other.then((link) => {
              if (typeof link === "object" && link !== found) {
                link.socket.terminate();
              }
            });
          }
          if (this.closed) {
            found.socket.terminate();
            return;
          }
          if (found.socket.readyState !== WebSocket.OPEN) {
            continue rescan;
          }
          this.follow(found);
          return;
        }
      }

      for (const port of free) {
        try {
          await this.claim(port);
          return;
        } catch (error) {
          // Another session got there first: join its hub instead of binding past it.
          if ((error as NodeJS.ErrnoException).code === "EADDRINUSE" && (await isPortInUse(port))) {
            continue rescan;
          }
          console.error(`Could not listen on port ${port}:`, error);
        }
      }

      throw new Error(
        `No free port for the extension connection between ${basePort} and ${
          basePort + PORT_SCAN_RANGE - 1
        }. Close some sessions, or set EXTENSION_PORT to another base port. The next tool ` +
          "call tries again."
      );
    }
  }

  private async probe(port: number): Promise<Upstream | "free" | "taken"> {
    if (!(await isPortInUse(port))) {
      return "free";
    }
    // The holder may have left while the join was under way, so a failed one checks again.
    return (await this.tryJoin(port)) ?? ((await isPortInUse(port)) ? "taken" : "free");
  }

  // Servers of older versions ignore the join frame, so only the timeout gets past them.
  private tryJoin(port: number): Promise<Upstream | null> {
    return new Promise((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}`, { maxPayload: MAX_FRAME_BYTES });
      const link: Upstream = { socket, port, extension: false, lastPongAt: 0 };
      const nonce = crypto.randomUUID();
      let joined = false;
      const timer = setTimeout(() => {
        resolve(null);
        socket.terminate();
      }, JOIN_TIMEOUT_MS);
      const fail = () => {
        clearTimeout(timer);
        resolve(null);
      };

      socket.on("error", fail);
      socket.on("close", fail);
      socket.on("open", () => {
        const { sessionId } = this.options;
        sendFrame(socket, {
          control: "join",
          sessionId,
          nonce,
          signature: this.sign(`join:${sessionId}:${nonce}`),
        });
      });
      socket.on("message", (data) => {
        try {
          const text = data.toString();
          const frame = JSON.parse(text);
          if (!joined) {
            if (frame.control !== "joined") {
              return;
            }
            if (frame.nonce !== nonce || frame.signature !== this.sign(`joined:${nonce}`)) {
              socket.terminate();
              return;
            }
            joined = true;
            clearTimeout(timer);
            resolve(link);
          } else if (frame.control === "extension") {
            // Kept on the link too: this can arrive before the scan has adopted it.
            link.extension = frame.connected;
            if (this.upstream === link) {
              this.options.onExtension(link.extension);
            }
          } else if (frame.control === "pong") {
            link.lastPongAt = Date.now();
          } else {
            this.options.onFrame(text);
          }
        } catch (error) {
          console.error("Failed to handle a message from the session hub:", error);
        }
      });
    });
  }

  private follow(link: Upstream) {
    this.upstream = link;
    this.boundPort = link.port;
    link.lastPongAt = Date.now();
    this.pingTimer = setInterval(() => {
      if (Date.now() - link.lastPongAt > PONG_TIMEOUT_MS) {
        link.socket.terminate();
      } else {
        sendFrame(link.socket, { control: "ping" });
      }
    }, PING_INTERVAL_MS);
    link.socket.on("close", () => this.loseUpstream());
    console.error("Joined the session hub on port", link.port);
    if (link.extension) {
      this.options.onExtension(true);
    }
  }

  private loseUpstream() {
    if (this.closed) {
      return;
    }
    clearInterval(this.pingTimer);
    this.upstream = null;
    this.options.onExtension(false);
    this.startScan(Math.random() * RESCAN_JITTER_MS).catch((error) =>
      console.error((error as Error).message)
    );
  }

  private listen(host: string, port: number): Promise<WebSocket.Server> {
    return new Promise((resolve, reject) => {
      const server = new WebSocket.Server({ host, port, maxPayload: MAX_FRAME_BYTES });
      const onError = (error: Error) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        server.on("error", (error) => {
          console.error(`WebSocket server error on port ${port}:`, error);
        });
        resolve(server);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.on("connection", (connection) => this.accept(connection));
    });
  }

  // Two sessions can see the same port as free at the same moment, so a successful bind is
  // the only reliable claim. Every host has to bind the same port or the pair is unusable.
  private async claim(port: number): Promise<void> {
    // Bind explicitly to both loopback addresses so Firefox connects regardless of how
    // it resolves "localhost". On Linux, getaddrinfo("localhost") often returns ::1
    // before 127.0.0.1; binding only to "localhost" then yields an IPv6-only listener
    // and IPv4 connect attempts get refused. Listening on 127.0.0.1 *and* ::1 keeps
    // the server loopback-only (unlike "::"/"0.0.0.0", which would expose external
    // interfaces), while accepting both IPv4 and IPv6 clients.
    try {
      for (const host of ["127.0.0.1", "::1"]) {
        this.servers.push(await this.listen(host, port));
      }
    } catch (error) {
      this.release();
      throw error;
    }
    if (this.closed) {
      this.release();
      return;
    }
    this.boundPort = port;
    console.error(`WebSocket server listening on port ${port}`);
  }

  private release() {
    for (const server of this.servers) {
      for (const client of server.clients) {
        client.terminate();
      }
      server.close();
    }
    this.servers = [];
  }

  private accept(connection: WebSocket) {
    let greeted = false;
    connection.on("error", (error) => console.error("WebSocket connection error:", error));
    connection.on("close", () => {
      if (this.peers.delete(connection)) {
        for (const [correlationId, route] of this.routes) {
          if (route.peer === connection) {
            this.routes.delete(correlationId);
          }
        }
        this.sendSessions();
      } else if (this.extension === connection) {
        this.extension = null;
        this.publishExtension(false);
      }
    });
    connection.on("message", (data) => {
      // Anything thrown here escapes into the socket's own data handler and takes the
      // connection down, which surfaces on the next command as a dropped extension.
      try {
        const text = data.toString();
        const frame = JSON.parse(text);
        if (frame.control === "hello") {
          greeted = this.answerHello(connection, frame);
        } else if (frame.control === "join") {
          this.answerJoin(connection, frame);
        } else if (greeted || this.peers.has(connection)) {
          if (frame.control === "ping") {
            sendFrame(connection, { control: "pong" });
          } else if (greeted) {
            this.deliver(frame, text);
          } else {
            this.forward(connection, frame.payload.correlationId, text);
          }
        }
      } catch (error) {
        console.error("Failed to handle a message:", error);
      }
    });
  }

  private answerHello(connection: WebSocket, hello: ConnectionHello): boolean {
    if (
      typeof hello.nonce !== "string" ||
      hello.signature !== this.sign(`hello:${hello.nonce}`)
    ) {
      console.error("Rejected an extension connection signed with another secret key");
      connection.close();
      return false;
    }
    sendFrame(connection, {
      control: "welcome",
      nonce: hello.nonce,
      signature: this.sign(`welcome:${hello.nonce}`),
    });
    // A replaced connection never answers what was sent over it.
    if (this.extension && this.extension !== connection) {
      this.publishExtension(false);
    }
    this.extension = connection;
    this.sendSessions();
    console.error("Extension connected on port", this.boundPort);
    this.publishExtension(true);
    return true;
  }

  private answerJoin(
    connection: WebSocket,
    { sessionId, nonce, signature }: Extract<PeerFrame, { control: "join" }>
  ) {
    if (
      typeof sessionId !== "string" ||
      typeof nonce !== "string" ||
      signature !== this.sign(`join:${sessionId}:${nonce}`)
    ) {
      console.error("Rejected a session signed with another secret key");
      connection.close();
      return;
    }
    this.peers.set(connection, sessionId);
    sendFrame(connection, {
      control: "joined",
      nonce,
      signature: this.sign(`joined:${nonce}`),
    });
    sendFrame(connection, { control: "extension", connected: this.connected });
    this.sendSessions();
  }

  private publishExtension(connected: boolean) {
    if (!connected) {
      this.routes.clear();
    }
    for (const peer of this.peers.keys()) {
      sendFrame(peer, { control: "extension", connected });
    }
    this.options.onExtension(connected);
  }

  private sendSessions() {
    if (!this.extension) {
      return;
    }
    const own = this.closed ? [] : [this.options.sessionId];
    sendFrame(this.extension, { control: "sessions", open: [...own, ...this.peers.values()] });
  }

  private forward(peer: WebSocket | null, correlationId: string, text: string) {
    const now = Date.now();
    // Insertion order is age order.
    for (const [id, route] of this.routes) {
      if (now - route.at < ROUTE_TTL_MS) {
        break;
      }
      this.routes.delete(id);
    }
    this.routes.set(correlationId, { peer, at: now });
    this.extension?.send(text);
  }

  private deliver(
    frame: { correlationId?: string; payload?: { correlationId: string } },
    text: string
  ) {
    const correlationId = (frame.payload?.correlationId ?? frame.correlationId)!;
    const route = this.routes.get(correlationId);
    if (!route) {
      return;
    }
    this.routes.delete(correlationId);
    if (route.peer) {
      route.peer.send(text);
    } else {
      this.options.onFrame(text);
    }
  }

  private sign(payload: string): string {
    return createSignature(this.options.secret, payload);
  }
}
