import type {
  ExtensionMessage,
  ExtensionError,
  ExtensionControlFrame,
  ServerMessageRequest,
} from "@browser-control-mcp/common";
import { getMessageSignature } from "./auth";

const RECONNECT_INTERVAL = 2000; // 2 seconds
const PONG_TIMEOUT_MS = 10000;
const PROBE_TIMEOUT_MS = 1500;

function randomNonce(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export class WebsocketClient {
  private socket: WebSocket | null = null;
  private readonly port: number;
  private readonly secret: string;
  private reconnectTimer: number | null = null;
  private connectionAttempts: number = 0;
  private messageCallback: ((data: ServerMessageRequest) => void) | null = null;
  private closeCallback: (() => void) | null = null;
  private sessionsCallback: ((open: string[]) => void) | null = null;
  private lastConnectedAt: number | null = null;
  private nonce: string | null = null;
  private established = false;
  private pendingWelcome: Promise<void> | null = null;
  private lastPongAt = 0;
  private probing = false;
  private stopped = false;

  constructor(port: number, secret: string) {
    this.port = port;
    this.secret = secret;
  }

  public getPort(): number {
    return this.port;
  }

  public isConnected(): boolean {
    return (
      this.established &&
      this.socket !== null &&
      this.socket.readyState === WebSocket.OPEN
    );
  }

  public isConnecting(): boolean {
    if (this.socket === null) {
      return false;
    }
    return (
      this.socket.readyState === WebSocket.CONNECTING ||
      (this.socket.readyState === WebSocket.OPEN && !this.established)
    );
  }

  public getLastConnectedAt(): number | null {
    return this.lastConnectedAt;
  }

  public connect(): void {
    console.log("Connecting to WebSocket server at port", this.port);
    this.stopped = false;

    if (!this.probing) {
      this.probing = true;
      const controller = new AbortController();
      const abortTimer = window.setTimeout(
        () => controller.abort(),
        PROBE_TIMEOUT_MS
      );
      // Firefox delays every WebSocket to a host:port that refused one, up to 60 s, and dials one
      // localhost socket at a time; a plain request is not delayed, so only a live port gets a socket.
      fetch(`http://localhost:${this.port}/`, { signal: controller.signal })
        .then(
          () => {
            if (
              !this.stopped &&
              (this.socket === null ||
                this.socket.readyState === WebSocket.CLOSED)
            ) {
              this.openSocket();
            }
          },
          () => {}
        )
        .finally(() => {
          window.clearTimeout(abortTimer);
          this.probing = false;
        });
    }

    // Start reconnection timer if not already running
    if (this.reconnectTimer === null) {
      this.startReconnectTimer();
    }
  }

  private openSocket(): void {
    const socket = new WebSocket(`ws://localhost:${this.port}`);
    this.socket = socket;
    this.established = false;
    this.pendingWelcome = null;
    this.nonce = null;

    socket.addEventListener("open", async () => {
      if (this.socket !== socket) {
        return;
      }
      console.log("Connected to WebSocket server at port", this.port);
      const nonce = randomNonce();
      this.nonce = nonce;
      this.sendControl({
        control: "hello",
        nonce,
        signature: await getMessageSignature(`hello:${nonce}`, this.secret),
      });
    });

    socket.addEventListener("close", () => {
      if (this.socket !== socket) {
        return;
      }
      console.log("WebSocket connection closed event at port", this.port);
      this.endSession();
    });

    socket.addEventListener("error", (event) => {
      console.error("WebSocket error:", event);
    });

    socket.addEventListener("message", async (event) => {
      if (this.socket !== socket) {
        return;
      }
      try {
        const frame = JSON.parse(event.data);
        if (frame.control === "welcome") {
          this.pendingWelcome = this.acceptWelcome(
            socket,
            frame.nonce,
            frame.signature
          );
          await this.pendingWelcome;
          return;
        }
        if (frame.control === "pong") {
          this.lastPongAt = Date.now();
          return;
        }
        if (this.pendingWelcome !== null) {
          await this.pendingWelcome;
          if (this.socket !== socket) {
            return;
          }
        }
        if (!this.established) {
          return;
        }
        if (frame.control === "sessions") {
          this.sessionsCallback?.(frame.open);
          return;
        }
        if (this.messageCallback === null) {
          return;
        }
        const messageSig = await getMessageSignature(
          JSON.stringify(frame.payload),
          this.secret
        );
        if (messageSig.length === 0 || messageSig !== frame.signature) {
          console.error("Invalid message signature");
          await this.sendErrorToServer(
            frame.payload.correlationId,
            "Invalid message signature - extension and server not in sync"
          );
          return;
        }
        this.messageCallback(frame.payload);
      } catch (error) {
        console.error("Failed to parse message:", error);
      }
    });
  }

  private async acceptWelcome(
    socket: WebSocket,
    nonce: unknown,
    signature: unknown
  ): Promise<void> {
    const expected =
      this.nonce === null
        ? ""
        : await getMessageSignature(`welcome:${this.nonce}`, this.secret);
    if (this.socket !== socket) {
      return;
    }
    if (nonce !== this.nonce || expected.length === 0 || signature !== expected) {
      console.error("Server at port", this.port, "does not share this secret key");
      this.abandonSocket();
      return;
    }
    this.established = true;
    this.connectionAttempts = 0;
    this.lastConnectedAt = Date.now();
    this.lastPongAt = Date.now();
  }

  private sendControl(frame: ExtensionControlFrame): void {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(frame));
    }
  }

  private endSession(): void {
    this.connectionAttempts = 0;
    this.established = false;
    this.pendingWelcome = null;
    this.nonce = null;
    const hadSession = this.lastConnectedAt !== null;
    this.lastConnectedAt = null;
    if (hadSession && this.closeCallback) {
      this.closeCallback();
    }
  }

  private abandonSocket(): void {
    const socket = this.socket;
    this.socket = null;
    this.endSession();
    socket?.close();
  }

  public addMessageListener(
    callback: (data: ServerMessageRequest) => void
  ): void {
    this.messageCallback = callback;
  }

  public addCloseListener(callback: () => void): void {
    this.closeCallback = callback;
  }

  public addSessionsListener(callback: (open: string[]) => void): void {
    this.sessionsCallback = callback;
  }

  private startReconnectTimer(): void {
    this.reconnectTimer = window.setInterval(() => {
      if (this.isConnecting()) {
        this.connectionAttempts++;

        if (this.connectionAttempts > 2) {
          // Avoid long retry backoff periods by resetting the connection
          this.abandonSocket();
        }
      } else if (this.isConnected()) {
        if (Date.now() - this.lastPongAt > PONG_TIMEOUT_MS) {
          console.error("Server at port", this.port, "stopped answering pings");
          this.abandonSocket();
        } else {
          this.sendControl({ control: "ping" });
        }
      }

      if (!this.socket || this.socket.readyState === WebSocket.CLOSED) {
        this.connect();
      }
    }, RECONNECT_INTERVAL);
  }

  public async sendResourceToServer(resource: ExtensionMessage): Promise<void> {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      console.error("Socket is not open");
      return;
    }
    const signedMessage = {
      payload: resource,
      signature: await getMessageSignature(
        JSON.stringify(resource),
        this.secret
      ),
    };
    this.socket.send(JSON.stringify(signedMessage));
  }

  public async sendErrorToServer(
    correlationId: string,
    errorMessage: string,
    seen?: { dialogs?: string[]; consoleMessages?: string[] }
  ): Promise<void> {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      console.error("Socket is not open", this.socket);
      return;
    }
    const extensionError: ExtensionError = {
      correlationId,
      errorMessage: errorMessage,
    };
    if (seen?.dialogs?.length) {
      extensionError.dialogs = seen.dialogs;
    }
    if (seen?.consoleMessages?.length) {
      extensionError.consoleMessages = seen.consoleMessages;
    }
    this.socket.send(JSON.stringify(extensionError));
  }

  public disconnect(): void {
    this.stopped = true;
    if (this.reconnectTimer !== null) {
      window.clearInterval(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.abandonSocket();
  }
}
