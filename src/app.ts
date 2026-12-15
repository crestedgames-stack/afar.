import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { createMailer, type EmailEnv, type Mailer } from "./email.ts";
import { escapeHtml, renderAdmin, renderDisabled, renderLogin, noticeFromQuery } from "./html.ts";
import { Matchmaker } from "./matchmaker.ts";
import { clientIp } from "./net.ts";
import type { ServerMessage } from "./protocol.ts";
import { openStore, type ReportStore, type StorageKind } from "./store.ts";
import {
  createMinuteLimiter,
  GEMINI_TRANSLATE_MAX,
  TRANSLATE_PER_MINUTE,
  geminiApiKey,
  geminiModel,
  translateWithGemini,
} from "./gemini.ts";
import { MYMEMORY_ORIGIN, translateContactEmail, type FetchLike } from "./mymemory.ts";
import { createTranslator, type Translator } from "./translate.ts";

export interface CreateAppOptions {
  dataDir: string;
  publicDir: string;
  adminPassword?: string;
  trustProxy?: boolean;
  env?: EmailEnv;
  mailer?: Mailer;
  now?: () => number;
  translator?: Translator;
  geminiFetch?: FetchLike;
  translatePerMinute?: number;
}

export interface RunningApp {
  server: ReturnType<typeof createServer>;
  store: ReportStore;
  storage: StorageKind;
  close: () => Promise<void>;
}

const STATIC: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
  "/styles.css": { file: "styles.css", type: "text/css; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/favicon.svg": { file: "favicon.svg", type: "image/svg+xml" },
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_CONNECTIONS = 5000;
const SESSION_MS = 24 * 60 * 60 * 1000;

function passwordsMatch(input: string, expected: string): boolean {
  const actual = createHash("sha256").update(input).digest();
  const wanted = createHash("sha256").update(expected).digest();
  return timingSafeEqual(actual, wanted);
}

function tokensMatch(input: string, expected: string): boolean {
  const actual = Buffer.from(input);
  const wanted = Buffer.from(expected);
  if (actual.length !== wanted.length) return false;
  return timingSafeEqual(actual, wanted);
}

function readCookie(req: IncomingMessage, name: string): string | null {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function originAllowed(req: IncomingMessage): boolean {
  // no-referrer makes browsers send Origin: null on same-site form posts.
  // Sec-Fetch-Site still identifies real cross-site requests.
  if (headerValue(req.headers["sec-fetch-site"]) === "cross-site") return false;
  const origin = headerValue(req.headers.origin);
  if (!origin || origin === "null") return true;
  let host: string;
  try {
    host = new URL(origin).host;
  } catch {
    return false;
  }
  const candidates = [headerValue(req.headers.host), headerValue(req.headers["x-forwarded-host"])];
  return candidates.some((candidate) => candidate?.split(",")[0]?.trim() === host);
}

function readBody(req: IncomingMessage, max = 16_384): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) {
        reject(Object.assign(new Error("too_large"), { code: "too_large" }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function applySecurity(res: ServerResponse) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self' ${MYMEMORY_ORIGIN}; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
  );
}

function send(res: ServerResponse, status: number, body: string, type: string, extra?: Record<string, string>) {
  applySecurity(res);
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", ...extra });
  res.end(body);
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  send(res, status, JSON.stringify(body), "application/json; charset=utf-8");
}

function redirect(res: ServerResponse, location: string) {
  applySecurity(res);
  res.writeHead(303, { Location: location, "Cache-Control": "no-store" });
  res.end();
}

export async function createApp(options: CreateAppOptions): Promise<RunningApp> {
  const adminPassword = options.adminPassword?.trim() || undefined;
  const trustProxy = options.trustProxy ?? false;
  const mailer = options.mailer ?? createMailer(options.env ?? {});
  const opened = await openStore({
    dataDir: options.dataDir,
    salt: options.env?.IP_HASH_SALT,
    databaseUrl: options.env?.DATABASE_URL,
  });
  const store = opened.store;
  const now = options.now ?? (() => Date.now());
  const translateEmail = translateContactEmail(options.env?.TRANSLATE_CONTACT_EMAIL);
  const geminiKey = geminiApiKey({
    GEMINI_API_KEY: options.env?.GEMINI_API_KEY,
    GOOGLE_GENERATIVE_AI_API_KEY: options.env?.GOOGLE_GENERATIVE_AI_API_KEY,
  });
  const model = geminiModel({ GEMINI_MODEL: options.env?.GEMINI_MODEL });
  const allowTranslate = createMinuteLimiter(options.translatePerMinute ?? TRANSLATE_PER_MINUTE);
  const translateSessions = new Map<string, { ip: string; socket: WebSocket }>();
  const sessions = new Map<string, number>();
  const loginFails = new Map<string, { count: number; resetAt: number }>();
  const sockets = new Map<string, WebSocket>();

  const translator = options.translator ?? createTranslator({
    deeplApiKey: options.env?.DEEPL_API_KEY,
  });
  const matchmaker = new Matchmaker({
    now,
    isBanned: (ip) => store.isBanned(ip, now()),
    clientTranslate: translator.clientTranslate,
    translate: translator.clientTranslate ? undefined : (text, from, to) => translator.translate(text, from, to),
    onReport: async (input) => {
      const saved = await store.addReport(input, new Date(now()));
      void mailer.send(saved).then((result) => {
        if (!result.sent && result.reason === "failed") console.error("report email failed");
      }).catch(() => {
        console.error("report email failed");
      });
    },
  });

  function broadcastOnline() {
    const payload = JSON.stringify({ type: "online", count: sockets.size } satisfies ServerMessage);
    for (const socket of sockets.values()) {
      if (socket.readyState === WebSocket.OPEN) socket.send(payload);
    }
  }

  function kickIp(ip: string) {
    const ids = matchmaker.idsForIp(ip);
    for (const id of ids) {
      matchmaker.kickBanned(id);
      sockets.get(id)?.close(4003, "banned");
    }
  }

  function secureCookie(req: IncomingMessage): boolean {
    return req.headers["x-forwarded-proto"] === "https" || Boolean((req.socket as { encrypted?: boolean }).encrypted);
  }

  function writeSession(res: ServerResponse, req: IncomingMessage, token: string | null) {
    const parts = [
      `afar_admin=${token ? encodeURIComponent(token) : ""}`,
      "HttpOnly",
      "SameSite=Lax",
      "Path=/",
      token ? "Max-Age=86400" : "Max-Age=0",
    ];
    if (secureCookie(req)) parts.push("Secure");
    res.setHeader("Set-Cookie", parts.join("; "));
  }

  function authenticated(req: IncomingMessage): boolean {
    if (!adminPassword) return false;
    const token = readCookie(req, "afar_admin");
    if (!token) return false;
    for (const [known, createdAt] of sessions) {
      if (now() - createdAt > SESSION_MS) sessions.delete(known);
    }
    for (const [known, createdAt] of sessions) {
      if (!tokensMatch(token, known)) continue;
      if (now() - createdAt > SESSION_MS) return false;
      return true;
    }
    return false;
  }

  function tooManyLogins(ip: string): boolean {
    const row = loginFails.get(ip);
    if (!row || row.resetAt < now()) return false;
    return row.count >= 8;
  }

  function recordFailure(ip: string) {
    const row = loginFails.get(ip);
    if (!row || row.resetAt < now()) {
      loginFails.set(ip, { count: 1, resetAt: now() + 15 * 60 * 1000 });
      return;
    }
    row.count += 1;
  }

  async function login(req: IncomingMessage, res: ServerResponse, wantsJson: boolean) {
    if (!adminPassword) {
      if (wantsJson) sendJson(res, 403, { error: "admin_disabled" });
      else send(res, 403, renderDisabled(), "text/html; charset=utf-8");
      return;
    }
    if (!originAllowed(req)) {
      sendJson(res, 403, { error: "forbidden" });
      return;
    }
    const ip = clientIp(req, trustProxy);
    if (tooManyLogins(ip)) {
      if (wantsJson) sendJson(res, 429, { error: "rate_limited" });
      else send(res, 429, renderLogin("Too many tries. Wait a few minutes and try again."), "text/html; charset=utf-8");
      return;
    }
    let password = "";
    try {
      const text = await readBody(req);
      const type = req.headers["content-type"] ?? "";
      if (type.includes("application/json")) {
        const parsed = JSON.parse(text) as { password?: unknown };
        password = typeof parsed.password === "string" ? parsed.password : "";
      } else {
        password = new URLSearchParams(text).get("password") ?? "";
      }
    } catch {
      if (wantsJson) sendJson(res, 400, { error: "bad_request" });
      else send(res, 400, renderLogin("That password is not right."), "text/html; charset=utf-8");
      return;
    }
    if (!passwordsMatch(password, adminPassword)) {
      recordFailure(ip);
      if (wantsJson) sendJson(res, 401, { error: "unauthorized" });
      else send(res, 401, renderLogin("That password is not right."), "text/html; charset=utf-8");
      return;
    }
    loginFails.delete(ip);
    const token = randomBytes(32).toString("hex");
    sessions.set(token, now());
    writeSession(res, req, token);
    if (wantsJson) sendJson(res, 200, { ok: true });
    else redirect(res, "/admin");
  }

  function requireAdmin(req: IncomingMessage, res: ServerResponse, wantsJson: boolean): boolean {
    if (!adminPassword) {
      if (wantsJson) sendJson(res, 403, { error: "admin_disabled" });
      else send(res, 200, renderDisabled(), "text/html; charset=utf-8");
      return false;
    }
    if (!authenticated(req)) {
      if (wantsJson) sendJson(res, 401, { error: "unauthorized" });
      else redirect(res, "/admin/login");
      return false;
    }
    if (!originAllowed(req) && req.method !== "GET" && req.method !== "HEAD") {
      sendJson(res, 403, { error: "forbidden" });
      return false;
    }
    return true;
  }

  async function serveStatic(res: ServerResponse, pathname: string) {
    const known = STATIC[pathname];
    let filePath: string | null = null;
    let type = "application/octet-stream";
    if (known) {
      filePath = path.join(options.publicDir, known.file);
      type = known.type;
    } else if (pathname.startsWith("/fonts/")) {
      const base = path.basename(pathname);
      if (!/^[\w.-]+\.woff2$/.test(base)) {
        send(res, 404, "Not found", "text/plain; charset=utf-8");
        return;
      }
      const fontsDir = path.join(options.publicDir, "fonts");
      const candidate = path.join(fontsDir, base);
      if (!candidate.startsWith(fontsDir + path.sep)) {
        send(res, 404, "Not found", "text/plain; charset=utf-8");
        return;
      }
      filePath = candidate;
      type = "font/woff2";
    }
    if (!filePath) {
      send(res, 404, "Not found", "text/plain; charset=utf-8");
      return;
    }
    try {
      const body = await readFile(filePath);
      applySecurity(res);
      const cache = type.startsWith("font/") || pathname === "/favicon.svg" ? "public, max-age=86400" : "no-cache";
      res.writeHead(200, { "Content-Type": type, "Cache-Control": cache });
      if (pathname === "/" || pathname === "/index.html") {
        res.end(body.toString("utf8").replaceAll("__AFAR_TRANSLATE_EMAIL__", escapeHtml(translateEmail)));
        return;
      }
      res.end(body);
    } catch {
      send(res, 404, "Not found", "text/plain; charset=utf-8");
    }
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname;
    if (req.method === "GET" && pathname === "/health") {
      sendJson(res, 200, { ok: true, connections: sockets.size });
      return;
    }
    if (pathname === "/api/translate" && req.method === "POST") {
      if (!originAllowed(req)) {
        sendJson(res, 403, { error: "forbidden" });
        return;
      }
      const token = headerValue(req.headers["x-afar-session"])?.trim() ?? "";
      const live = translateSessions.get(token);
      if (!token || !live || live.socket.readyState !== WebSocket.OPEN) {
        sendJson(res, 401, { error: "no_session" });
        return;
      }
      let body: { text?: unknown; source?: unknown; target?: unknown };
      try {
        body = JSON.parse(await readBody(req)) as { text?: unknown; source?: unknown; target?: unknown };
      } catch {
        sendJson(res, 400, { error: "bad_request" });
        return;
      }
      const text = typeof body.text === "string" ? body.text : "";
      const source = typeof body.source === "string" ? body.source : "";
      const target = typeof body.target === "string" ? body.target : "";
      if (!text.trim() || !source.trim() || !target.trim() || source.length > 16 || target.length > 16) {
        sendJson(res, 400, { error: "bad_request" });
        return;
      }
      if ([...text].length > GEMINI_TRANSLATE_MAX || !allowTranslate(live.ip, now())) {
        sendJson(res, 200, { text, translated: false });
        return;
      }
      const result = await translateWithGemini({
        text,
        source,
        target,
        apiKey: geminiKey,
        model,
        fetchImpl: options.geminiFetch,
      });
      sendJson(res, 200, result);
      return;
    }
    if (pathname === "/admin/login" && req.method === "GET") {
      if (!adminPassword) {
        send(res, 200, renderDisabled(), "text/html; charset=utf-8");
        return;
      }
      if (authenticated(req)) {
        redirect(res, "/admin");
        return;
      }
      send(res, 200, renderLogin(null), "text/html; charset=utf-8");
      return;
    }
    if ((pathname === "/admin/login" || pathname === "/admin/api/login") && req.method === "POST") {
      await login(req, res, pathname.startsWith("/admin/api/"));
      return;
    }
    if (pathname === "/admin/logout" && req.method === "POST") {
      if (!originAllowed(req)) {
        sendJson(res, 403, { error: "forbidden" });
        return;
      }
      const token = readCookie(req, "afar_admin");
      if (token) {
        for (const known of sessions.keys()) {
          if (tokensMatch(token, known)) sessions.delete(known);
        }
      }
      writeSession(res, req, null);
      redirect(res, "/admin/login");
      return;
    }
    const apiAction = pathname.match(/^\/admin\/api\/reports\/([0-9a-f-]{36})\/(resolve|ban-permanent|ban|delete)$/i);
    const formAction = pathname.match(/^\/admin\/reports\/([0-9a-f-]{36})\/(resolve|ban-permanent|ban|delete)$/i);
    if ((pathname === "/admin/api/reports" || apiAction || pathname === "/admin/api/bans/lift") && (req.method === "GET" || req.method === "POST" || req.method === "DELETE")) {
      if (!requireAdmin(req, res, true)) return;
      if (pathname === "/admin/api/reports" && req.method === "GET") {
        sendJson(res, 200, { reports: store.listReports(), bans: store.listBans(now()) });
        return;
      }
      if (pathname === "/admin/api/bans/lift" && req.method === "POST") {
        const text = await readBody(req);
        const parsed = JSON.parse(text) as { ip?: unknown };
        if (typeof parsed.ip !== "string" || parsed.ip.length === 0 || parsed.ip.length > 80) {
          sendJson(res, 400, { error: "bad_request" });
          return;
        }
        const lifted = await store.liftBan(parsed.ip);
        sendJson(res, lifted ? 200 : 404, { ok: lifted });
        return;
      }
      if (apiAction && UUID.test(apiAction[1] ?? "")) {
        const id = (apiAction[1] ?? "").toLowerCase();
        const action = apiAction[2];
        if (req.method !== "POST" && !(req.method === "DELETE" && action === "delete")) {
          sendJson(res, 405, { error: "method_not_allowed" });
          return;
        }
        if (action === "resolve") {
          const report = await store.resolveReport(id, new Date(now()));
          if (!report) sendJson(res, 404, { error: "not_found" });
          else sendJson(res, 200, { report });
          return;
        }
        if (action === "delete") {
          const deleted = await store.deleteReport(id);
          sendJson(res, deleted ? 200 : 404, { ok: deleted });
          return;
        }
        const ban = await store.banReportedIp(id, now(), action === "ban-permanent" ? "permanent" : "day");
        if (!ban) {
          sendJson(res, 404, { error: "not_found" });
          return;
        }
        kickIp(ban.ip);
        sendJson(res, 200, { ban });
        return;
      }
      sendJson(res, 404, { error: "not_found" });
      return;
    }
    if (pathname === "/admin" && req.method === "GET") {
      if (!requireAdmin(req, res, false)) return;
      send(res, 200, renderAdmin({
        reports: store.listReports(),
        bans: store.listBans(now()),
        notice: noticeFromQuery(url.searchParams.get("notice")),
      }), "text/html; charset=utf-8");
      return;
    }
    if (pathname === "/admin/bans/lift" && req.method === "POST") {
      if (!requireAdmin(req, res, false)) return;
      const ip = new URLSearchParams(await readBody(req)).get("ip") ?? "";
      if (ip) await store.liftBan(ip);
      redirect(res, "/admin?notice=lifted");
      return;
    }
    if (formAction && req.method === "POST" && UUID.test(formAction[1] ?? "")) {
      if (!requireAdmin(req, res, false)) return;
      const id = (formAction[1] ?? "").toLowerCase();
      const action = formAction[2];
      if (action === "resolve") {
        await store.resolveReport(id, new Date(now()));
        redirect(res, "/admin?notice=resolved");
        return;
      }
      if (action === "delete") {
        await store.deleteReport(id);
        redirect(res, "/admin?notice=deleted");
        return;
      }
      const permanent = action === "ban-permanent";
      const ban = await store.banReportedIp(id, now(), permanent ? "permanent" : "day");
      if (ban) kickIp(ban.ip);
      redirect(res, permanent ? "/admin?notice=banned_permanent" : "/admin?notice=banned");
      return;
    }
    if (req.method === "GET" || req.method === "HEAD") {
      await serveStatic(res, pathname);
      return;
    }
    send(res, 404, "Not found", "text/plain; charset=utf-8");
  }

  const server = createServer((req, res) => {
    void route(req, res).catch((error) => {
      if (res.headersSent) return;
      const code = (error as { code?: string }).code;
      if (code === "too_large") send(res, 413, "Too large", "text/plain; charset=utf-8");
      else send(res, 500, "Something went wrong", "text/plain; charset=utf-8");
    });
  });
  server.on("clientError", (_error, socket) => {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });

  const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 16 * 1024 });
  wss.on("connection", (socket, req) => {
    if (sockets.size >= MAX_CONNECTIONS) {
      socket.send(JSON.stringify({ type: "error", code: "full", text: "Afar is full right now. Try again soon." }));
      socket.close(1013, "full");
      return;
    }
    const ip = clientIp(req, trustProxy);
    const id = randomBytes(16).toString("hex");
    const result = matchmaker.connect({ id, ip, ipHash: store.hashIp(ip) }, (message) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
    });
    if (result.banned) {
      socket.close(4003, "banned");
      return;
    }
    const sessionToken = randomBytes(16).toString("hex");
    translateSessions.set(sessionToken, { ip, socket });
    socket.send(JSON.stringify({
      type: "hello",
      session: sessionToken,
      translateEmail,
    } satisfies ServerMessage));
    sockets.set(id, socket);
    broadcastOnline();
    let recent: number[] = [];
    socket.on("message", (data, isBinary) => {
      if (isBinary) return;
      const stamp = Date.now();
      recent = recent.filter((item) => stamp - item < 1000);
      if (recent.length >= 40) {
        socket.close(1008, "slow down");
        return;
      }
      recent.push(stamp);
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object") return;
      const message = parsed as {
        type?: unknown;
        country?: unknown;
        preferredCountries?: unknown;
        text?: unknown;
        active?: unknown;
        reason?: unknown;
        note?: unknown;
        language?: unknown;
        autoTranslate?: unknown;
        enabled?: unknown;
      };
      if (message.type === "join") {
        matchmaker.join(id, message.country, message.preferredCountries, message.language, message.autoTranslate);
      } else if (message.type === "message") matchmaker.message(id, message.text);
      else if (message.type === "typing") matchmaker.typing(id, message.active === true);
      else if (message.type === "skip") matchmaker.skip(id);
      else if (message.type === "next") matchmaker.next(id);
      else if (message.type === "leave") matchmaker.leave(id);
      else if (message.type === "next_question") matchmaker.nextQuestion(id);
      else if (message.type === "auto_translate") matchmaker.setAutoTranslate(id, message.enabled === true);
      else if (message.type === "report") {
        void matchmaker.report(id, message.reason, message.note).catch(() => {
          console.error("report failed");
        });
      }
    });
    socket.on("close", () => {
      translateSessions.delete(sessionToken);
      const known = sockets.delete(id);
      matchmaker.disconnect(id);
      if (known) broadcastOnline();
    });
    socket.on("error", () => {
      socket.close();
    });
  });

  let closed = false;
  return {
    server,
    store,
    storage: opened.kind,
    async close() {
      if (closed) return;
      closed = true;
      matchmaker.close();
      for (const socket of sockets.values()) socket.close(1001, "server shutting down");
      await new Promise<void>((resolve, reject) => {
        wss.close((error) => (error ? reject(error) : resolve()));
      });
      if (!server.listening) return;
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}
