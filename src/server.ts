import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.ts";
import { mailerMode } from "./email.ts";

async function loadEnvFile() {
  try {
    const text = await readFile(".env", "utf8");
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq < 0) continue;
      const key = trimmed.slice(0, eq).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      let value = trimmed.slice(eq + 1).trim();
      if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = value;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

await loadEnvFile();

const parsedPort = Number(process.env.PORT);
const port = Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 8080;
const dataDir = process.env.DATA_DIR?.trim() || "./data";
const publicDir = process.env.PUBLIC_DIR?.trim() || fileURLToPath(new URL("./public/", import.meta.url));

const app = await createApp({
  dataDir,
  publicDir,
  adminPassword: process.env.ADMIN_PASSWORD,
  trustProxy: process.env.TRUST_PROXY === "1",
  env: process.env,
});

await new Promise<void>((resolve) => {
  app.server.listen(port, "0.0.0.0", () => resolve());
});

console.log(`Afar listening on ${port}`);
console.log(process.env.ADMIN_PASSWORD?.trim() ? "Admin: enabled" : "Admin: disabled");
console.log(`Email: ${mailerMode(process.env)}`);

let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  console.log(`Shutting down (${signal})`);
  const timer = setTimeout(() => process.exit(1), 10_000);
  timer.unref();
  try {
    await app.close();
    process.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Shutdown failed");
    process.exit(1);
  }
}

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
process.on("SIGINT", () => {
  void shutdown("SIGINT");
});
