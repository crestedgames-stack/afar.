import net from "node:net";
import tls from "node:tls";

export interface SmtpOptions {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  from: string;
  to: string;
  subject: string;
  text: string;
}

export function envelopeAddress(value: string): string {
  const match = value.match(/<([^>]+)>/);
  const email = (match?.[1] ?? value).trim();
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) {
    throw new Error("Invalid email address");
  }
  return email;
}

class SmtpConnection {
  private socket: net.Socket;
  private buffer = "";
  private received: string[] = [];
  private pending: string[][] = [];
  private waiters: Array<{ resolve: (lines: string[]) => void; reject: (error: Error) => void }> = [];
  private closed: Error | null = null;

  constructor(socket: net.Socket) {
    this.socket = socket;
    this.attach(socket);
    socket.setTimeout(15_000);
    socket.on("timeout", () => {
      socket.destroy(new Error("SMTP timeout"));
    });
  }

  private attach(socket: net.Socket) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      this.drain();
    });
    socket.on("error", (error) => {
      this.fail(error);
    });
    socket.on("end", () => {
      if (!this.closed) this.fail(new Error("SMTP connection closed"));
    });
  }

  private fail(error: Error) {
    this.closed = error;
    while (this.waiters.length) {
      this.waiters.shift()?.reject(error);
    }
  }

  private drain() {
    while (true) {
      const idx = this.buffer.indexOf("\r\n");
      if (idx < 0) break;
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      this.received.push(line);
      if (/^\d{3} /.test(line)) {
        const response = this.received;
        this.received = [];
        const waiter = this.waiters.shift();
        if (waiter) waiter.resolve(response);
        else this.pending.push(response);
      }
    }
  }

  private read(): Promise<string[]> {
    const queued = this.pending.shift();
    if (queued) return Promise.resolve(queued);
    if (this.closed) return Promise.reject(this.closed);
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  write(line: string) {
    this.socket.write(`${line}\r\n`);
  }

  writeRaw(chunk: string) {
    this.socket.write(chunk);
  }

  async expect(code: number): Promise<string[]> {
    const lines = await this.read();
    const status = Number(lines.at(-1)?.slice(0, 3));
    if (status !== code) {
      throw new Error(`SMTP expected ${code} and got ${lines.join(" | ")}`);
    }
    return lines;
  }

  async upgrade(host: string): Promise<void> {
    this.write("STARTTLS");
    await this.expect(220);
    this.socket.pause();
    this.socket.removeAllListeners("data");
    this.socket.removeAllListeners("error");
    this.socket.removeAllListeners("end");
    this.socket.removeAllListeners("timeout");
    if (this.buffer.length > 0) {
      throw new Error("Unexpected SMTP data before TLS");
    }
    const plain = this.socket;
    const secure = tls.connect({ socket: plain, servername: host });
    await new Promise<void>((resolve, reject) => {
      secure.once("secureConnect", () => resolve());
      secure.once("error", reject);
    });
    this.socket = secure;
    this.received = [];
    this.attach(secure);
    secure.setTimeout(15_000);
    secure.on("timeout", () => {
      secure.destroy(new Error("SMTP timeout"));
    });
  }

  end() {
    this.socket.end();
  }
}

function capabilities(lines: string[]): string[] {
  return lines.map((line) => line.slice(4).trim().toUpperCase());
}

export async function sendSmtp(options: SmtpOptions): Promise<void> {
  const socket = options.secure
    ? tls.connect({ host: options.host, port: options.port, servername: options.host })
    : net.connect({ host: options.host, port: options.port });
  const smtp = new SmtpConnection(socket);
  try {
    if (options.secure) {
      await new Promise<void>((resolve, reject) => {
        socket.once("secureConnect", () => resolve());
        socket.once("error", reject);
      });
    } else {
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", () => resolve());
        socket.once("error", reject);
      });
    }
    await smtp.expect(220);
    smtp.write("EHLO afar");
    const caps = capabilities(await smtp.expect(250));
    if (!options.secure && caps.some((cap) => cap.startsWith("STARTTLS"))) {
      await smtp.upgrade(options.host);
      smtp.write("EHLO afar");
      await smtp.expect(250);
    }
    if (options.user) {
      smtp.write("AUTH LOGIN");
      await smtp.expect(334);
      smtp.write(Buffer.from(options.user).toString("base64"));
      await smtp.expect(334);
      smtp.write(Buffer.from(options.pass ?? "").toString("base64"));
      await smtp.expect(235);
    }
    const from = envelopeAddress(options.from);
    const to = envelopeAddress(options.to);
    smtp.write(`MAIL FROM:<${from}>`);
    await smtp.expect(250);
    smtp.write(`RCPT TO:<${to}>`);
    await smtp.expect(250);
    smtp.write("DATA");
    await smtp.expect(354);
    const subject = options.subject.replace(/[\r\n]+/g, " ");
    const body = options.text.replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
    smtp.writeRaw(
      [
        `From: ${options.from.replace(/[\r\n]+/g, " ")}`,
        `To: ${options.to.replace(/[\r\n]+/g, " ")}`,
        `Subject: ${subject}`,
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "",
        body,
        ".",
        "",
      ].join("\r\n"),
    );
    await smtp.expect(250);
    smtp.write("QUIT");
    await smtp.expect(221);
  } finally {
    smtp.end();
  }
}
