import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { createApp, type RunningApp } from "../src/app.ts";
import type { Mailer } from "../src/email.ts";
import type { ClientMessage, ServerMessage } from "../src/protocol.ts";
import type { FetchLike } from "../src/mymemory.ts";
import type { Translator } from "../src/translate.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

export interface TestServer {
  app: RunningApp;
  dataDir: string;
  url: string;
  wsUrl: string;
  close: () => Promise<void>;
}

export async function startTestServer(options?: {
  password?: string;
  mailer?: Mailer;
  env?: Record<string, string | undefined>;
  trustProxy?: boolean;
  translator?: Translator;
  geminiFetch?: FetchLike;
  translatePerMinute?: number;
}): Promise<TestServer> {
  const dataDir = await mkdtemp(path.join(tmpdir(), "afar-"));
  const app = await createApp({
    dataDir,
    publicDir: path.join(root, "src/client"),
    adminPassword: options?.password,
    trustProxy: options?.trustProxy ?? false,
    env: { IP_HASH_SALT: "test-salt", ...options?.env },
    mailer: options?.mailer,
    translator: options?.translator,
    geminiFetch: options?.geminiFetch,
    translatePerMinute: options?.translatePerMinute,
  });
  await new Promise<void>((resolve) => {
    app.server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  return {
    app,
    dataDir,
    url: `http://127.0.0.1:${address.port}`,
    wsUrl: `ws://127.0.0.1:${address.port}/ws`,
    async close() {
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

export class Sock {
  readonly log: ServerMessage[] = [];
  private readonly used = new Set<number>();
  private readonly waiters: Array<{ pred: (message: ServerMessage) => boolean; resolve: (message: ServerMessage) => void; reject: (error: Error) => void }> = [];
  readonly ws: WebSocket;

  constructor(url: string, headers?: Record<string, string>) {
    this.ws = new WebSocket(url, headers ? { headers } : undefined);
    this.ws.on("message", (data) => {
      const message = JSON.parse(data.toString()) as ServerMessage;
      this.log.push(message);
      const index = this.log.length - 1;
      for (let i = 0; i < this.waiters.length; i += 1) {
        const waiter = this.waiters[i];
        if (!waiter || !waiter.pred(message)) continue;
        this.waiters.splice(i, 1);
        this.used.add(index);
        waiter.resolve(message);
        break;
      }
    });
  }

  opened(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.ws.once("open", () => resolve());
      this.ws.once("error", reject);
    });
  }

  send(message: ClientMessage) {
    this.ws.send(JSON.stringify(message));
  }

  next(pred: (message: ServerMessage) => boolean, timeoutMs = 2000): Promise<ServerMessage> {
    for (let i = 0; i < this.log.length; i += 1) {
      const message = this.log[i];
      if (!message || this.used.has(i) || !pred(message)) continue;
      this.used.add(i);
      return Promise.resolve(message);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const summary = this.log.map((message) => message.type === "status" ? `status:${message.state}` : message.type).join(",");
        reject(new Error(`timed out waiting for a message; saw ${summary}`));
      }, timeoutMs);
      this.waiters.push({
        pred,
        resolve: (message) => {
          clearTimeout(timer);
          resolve(message);
        },
        reject,
      });
    });
  }

  async untilClosed(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      this.ws.once("close", () => resolve());
    });
  }

  close() {
    this.ws.close();
  }
}

export function cookieHeader(response: Response): string {
  const cookies = response.headers.getSetCookie();
  const raw = cookies.find((item) => item.startsWith("afar_admin="));
  if (!raw) throw new Error(`missing session cookie: ${cookies.join(" | ")}`);
  return raw.split(";")[0] ?? "";
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}
