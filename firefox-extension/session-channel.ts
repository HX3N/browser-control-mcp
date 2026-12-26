import type {
  ExtensionMessage,
  ServerMessageRequest,
} from "@browser-control-mcp/common";
import type { WebsocketClient } from "./client";
import type { MessageHandler } from "./message-handler";

export const SESSION_GRACE_MS = 30000;

// A server that serves one session sends no id, so its port stands in for one.
function portSessionId(port: number): string {
  return `port:${port}`;
}

export class SessionChannel {
  private client: WebsocketClient;

  constructor(client: WebsocketClient) {
    this.client = client;
  }

  public moveTo(client: WebsocketClient): void {
    this.client = client;
  }

  public sendResourceToServer(resource: ExtensionMessage): Promise<void> {
    return this.client.sendResourceToServer(resource);
  }

  public sendErrorToServer(
    correlationId: string,
    errorMessage: string,
    seen?: { dialogs?: string[]; consoleMessages?: string[] }
  ): Promise<void> {
    return this.client.sendErrorToServer(correlationId, errorMessage, seen);
  }
}

interface Session {
  channel: SessionChannel;
  handler: MessageHandler;
  client: WebsocketClient | null;
  orphanTimer: number | undefined;
}

export class SessionRegistry {
  private readonly sessions = new Map<string, Session>();

  constructor(
    private readonly createHandler: (channel: SessionChannel) => MessageHandler
  ) {}

  public forCommand(
    client: WebsocketClient,
    request: ServerMessageRequest
  ): Session {
    return this.attach(
      request.sessionId ?? portSessionId(client.getPort()),
      client
    );
  }

  public sync(client: WebsocketClient, open: string[]): void {
    for (const sessionId of open) {
      this.attach(sessionId, client);
    }
    for (const [sessionId, session] of this.sessions) {
      if (session.client === client && !open.includes(sessionId)) {
        this.end(sessionId, session);
      }
    }
  }

  public connectionClosed(client: WebsocketClient): void {
    for (const [sessionId, session] of this.sessions) {
      if (session.client !== client) {
        continue;
      }
      if (sessionId === portSessionId(client.getPort())) {
        this.end(sessionId, session);
      } else {
        session.client = null;
        session.orphanTimer = window.setTimeout(
          () => this.end(sessionId, session),
          SESSION_GRACE_MS
        );
      }
    }
  }

  public endSessionsOf(client: WebsocketClient): void {
    for (const [sessionId, session] of this.sessions) {
      if (session.client === client) {
        this.end(sessionId, session);
      }
    }
  }

  public countOf(client: WebsocketClient): number {
    return [...this.sessions.values()].filter(
      (session) => session.client === client
    ).length;
  }

  public handlers(): MessageHandler[] {
    return [...this.sessions.values()].map((session) => session.handler);
  }

  private attach(sessionId: string, client: WebsocketClient): Session {
    let session = this.sessions.get(sessionId);
    if (!session) {
      const channel = new SessionChannel(client);
      session = {
        channel,
        handler: this.createHandler(channel),
        client,
        orphanTimer: undefined,
      };
      this.sessions.set(sessionId, session);
    }
    window.clearTimeout(session.orphanTimer);
    session.client = client;
    session.channel.moveTo(client);
    return session;
  }

  private end(sessionId: string, session: Session): void {
    window.clearTimeout(session.orphanTimer);
    this.sessions.delete(sessionId);
    session.handler
      .releaseAllTabs()
      .catch((error) => {
        console.error("Failed to release tabs after the session ended:", error);
      })
      .finally(() => session.handler.dispose());
  }
}
