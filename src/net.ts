import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";

export function normalizeIp(ip: string): string {
  const trimmed = ip.trim();
  if (trimmed.startsWith("::ffff:")) return trimmed.slice(7);
  return trimmed;
}

export function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  const fallback = normalizeIp(req.socket.remoteAddress || "0.0.0.0");
  if (!trustProxy) return fallback;
  const header = req.headers["x-forwarded-for"];
  const raw = Array.isArray(header) ? header.join(",") : header;
  const first = raw?.split(",")[0]?.trim() ?? "";
  if (!first) return fallback;
  const candidate = normalizeIp(first);
  // Leftmost address is the original client on Render. Ignore it when it is
  // not an IP, and do not fall through to a later proxy hop.
  if (!isIP(candidate)) return fallback;
  return candidate;
}
