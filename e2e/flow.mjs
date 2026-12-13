import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
import { chromium } from "playwright";

const artifacts = "/opt/cursor/artifacts";
const dataDir = await mkdtemp(path.join(tmpdir(), "afar-e2e-"));
const videoDir = path.join(tmpdir(), "afar-e2e-video");
await mkdir(videoDir, { recursive: true });
await mkdir(artifacts, { recursive: true });

const port = await new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.listen(0, "127.0.0.1", () => {
    const address = probe.address();
    const value = address && typeof address === "object" ? address.port : 0;
    probe.close((error) => (error ? reject(error) : resolve(value)));
  });
});

const server = spawn(process.execPath, ["dist/server.js"], {
  env: {
    ...process.env,
    PORT: String(port),
    DATA_DIR: dataDir,
    ADMIN_PASSWORD: "e2e-admin-password",
    IP_HASH_SALT: "e2e-salt",
    TRUST_PROXY: "0",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (chunk) => {
  serverLog += chunk.toString();
});
server.stderr.on("data", (chunk) => {
  serverLog += chunk.toString();
});

const base = `http://127.0.0.1:${port}`;
const failures = [];

try {
  await waitForHealth(base);
  const browser = await chromium.launch({ headless: true });
  const mobile = await browser.newContext({
    viewport: { width: 390, height: 844 },
    colorScheme: "light",
    recordVideo: { dir: videoDir, size: { width: 390, height: 844 } },
  });
  const desktop = await browser.newContext({
    viewport: { width: 1100, height: 800 },
    colorScheme: "dark",
    recordVideo: { dir: videoDir, size: { width: 1100, height: 800 } },
  });
  const phone = await mobile.newPage();
  const desk = await desktop.newPage();
  for (const page of [phone, desk]) {
    page.on("pageerror", (error) => failures.push(error.message));
    page.on("dialog", () => failures.push("unexpected browser dialog"));
  }

  await phone.goto(base);
  await desk.goto(base);
  await phone.getByTestId("online").getByText("2 online").waitFor({ timeout: 5000 }).catch(async () => {
    await phone.getByTestId("online").waitFor();
  });
  const online = await phone.getByTestId("online").textContent();
  if (online !== "2 online" || (await desk.getByTestId("online").textContent()) !== "2 online") {
    throw new Error(`expected 2 real connections, saw phone=${online} desk=${await desk.getByTestId("online").textContent()}`);
  }
  const guidelines = await phone.getByTestId("guidelines").innerText();
  if (guidelines !== "Be respectful · No harassment or explicit content") {
    throw new Error(`guidelines copy: ${guidelines}`);
  }
  const landingText = await phone.locator("body").innerText();
  if (/18\+|under-18|NSFW|dating/i.test(landingText)) throw new Error("landing copy drifted");

  await pickCountry(phone, "japa", "Japan");
  if (!(await phone.getByTestId("preferred-anywhere-chip").innerText()).includes("Anywhere")) {
    throw new Error("Anywhere is not the default");
  }
  await pickPreferred(phone, "cana", "Canada");
  await phone.reload();
  if (!(await phone.getByTestId("country-button").innerText()).includes("Japan")) {
    throw new Error("country was not remembered");
  }
  if (!(await phone.getByTestId("preferred-chip").innerText()).includes("Canada")) {
    throw new Error("chat-with country was not remembered");
  }
  await phone.screenshot({ path: path.join(artifacts, "landing_mobile.png") });
  await phone.getByTestId("start").click();
  await phone.getByTestId("status").getByText("Looking for a stranger…").waitFor();

  await pickCountry(desk, "cana", "Canada");
  await pickPreferred(desk, "japa", "Japan");
  await desk.getByTestId("start").click();
  await phone.getByTestId("status").getByText("Connected with a stranger · Canada").waitFor();
  await desk.getByTestId("status").getByText("Connected with a stranger · Japan").waitFor();

  await phone.getByTestId("message-input").pressSequentially("Hello from the north", { delay: 40 });
  await desk.getByTestId("typing").getByText("Stranger is typing…").waitFor({ timeout: 3000 });
  await desk.screenshot({ path: path.join(artifacts, "typing_desktop.png") });
  await phone.getByTestId("send").click();
  await desk.getByText("Hello from the north").waitFor();

  const payload = "Hi <script>alert(1)</script>";
  await desk.getByTestId("message-input").fill(payload);
  await desk.getByTestId("send").click();
  await phone.getByText(payload).waitFor();
  await phone.screenshot({ path: path.join(artifacts, "chat_mobile.png") });
  await desk.screenshot({ path: path.join(artifacts, "chat_desktop.png") });

  await phone.keyboard.press("Escape");
  if ((await phone.getByTestId("skip").innerText()) !== "Sure?") throw new Error("first Escape did not ask for confirmation");
  await phone.keyboard.press("Escape");
  await phone.getByTestId("messages").getByText("You disconnected").waitFor();
  await desk.getByTestId("messages").getByText("Stranger disconnected").waitFor();
  if ((await desk.getByTestId("skip").innerText()) !== "Next") throw new Error("ended chat did not offer Next");
  await desk.screenshot({ path: path.join(artifacts, "stranger_left_desktop.png") });

  await desk.getByTestId("report").click();
  await desk.getByRole("dialog").waitFor();
  await desk.getByLabel("Harassment").check();
  await desk.getByTestId("report-note").fill("they were rude");
  await desk.screenshot({ path: path.join(artifacts, "report_dialog.png") });
  await desk.getByTestId("report-submit").click();
  await desk.getByText("Report sent. Thank you.").waitFor();

  await desk.getByTestId("skip").click();
  await desk.getByTestId("status").getByText("Connected with a stranger · Japan").waitFor();
  await phone.getByTestId("status").getByText("Connected with a stranger · Canada").waitFor();
  await phone.getByTestId("skip").click();
  if ((await phone.getByTestId("skip").innerText()) !== "Sure?") throw new Error("Skip did not ask Sure?");
  await phone.screenshot({ path: path.join(artifacts, "skip_confirm_mobile.png") });
  await phone.getByTestId("skip").click();
  await desk.getByTestId("messages").getByText("Stranger disconnected").waitFor();

  await desk.goto(`${base}/admin`);
  await desk.getByLabel("Password").fill("e2e-admin-password");
  await desk.getByRole("button", { name: "Sign in" }).click();
  await desk.waitForLoadState("networkidle");
  await desk.getByRole("heading", { name: "Reports" }).waitFor();
  await desk.getByText("Transcript").click();
  await desk.getByText("Hello from the north").waitFor();
  await desk.getByText("Stranger: Japan").waitFor();
  await desk.getByText("Reporter: Canada").waitFor();
  await desk.getByText("they were rude").waitFor();
  await desk.getByText("127.0.0.1").waitFor();
  await desk.screenshot({ path: path.join(artifacts, "admin_report.png"), fullPage: true });

  if (failures.length) throw new Error(failures.join("\n"));

  const phoneVideo = phone.video();
  const deskVideo = desk.video();
  await mobile.close();
  await desktop.close();
  await browser.close();
  if (phoneVideo) await copyFile(await phoneVideo.path(), path.join(artifacts, "mobile_chat_flow.webm"));
  if (deskVideo) await copyFile(await deskVideo.path(), path.join(artifacts, "desktop_chat_flow.webm"));
  console.log("e2e ok");
} catch (error) {
  await new Promise((resolve) => setTimeout(resolve, 100));
  console.error("SERVER LOG:\n", serverLog);
  throw error;
} finally {
  server.kill("SIGTERM");
  await rm(dataDir, { recursive: true, force: true });
}

async function pickPreferred(page, query, name) {
  const search = page.getByTestId("preferred-search");
  await search.click();
  await search.fill(query);
  await page.getByTestId("preferred-option").filter({ hasText: name }).click();
  if ((await page.getByTestId("preferred-chip").filter({ hasText: name }).count()) !== 1) {
    throw new Error(`failed to add ${name}`);
  }
  await page.keyboard.press("Escape");
}

async function pickCountry(page, query, name) {
  await page.getByTestId("country-button").click();
  await page.getByTestId("country-search").fill(query);
  await page.getByRole("option", { name, exact: true }).click();
  if (!(await page.getByTestId("country-button").innerText()).includes(name)) {
    throw new Error(`failed to select ${name}`);
  }
}

async function waitForHealth(url) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`${url}/health`);
      if (response.ok) return;
    } catch {
      /* server still booting */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`server did not start\n${serverLog}`);
}
