import WebSocket from "ws";
const base = process.argv[2];
function client(name, country) {
  const ws = new WebSocket(base + "/ws");
  const msgs = [];
  const waiters = [];
  ws.on("message", (d) => {
    const m = JSON.parse(d.toString());
    msgs.push(m);
    for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); }
  });
  const opened = new Promise((res, rej) => { ws.on("open", res); ws.on("error", rej); });
  const waitFor = (pred, ms = 15000) => new Promise((resolve, reject) => {
    const hit = msgs.find(pred);
    if (hit) return resolve(hit);
    const t = setTimeout(() => reject(new Error(name + " timeout; got " + JSON.stringify(msgs))), ms);
    waiters.push({ pred, resolve: (m) => { clearTimeout(t); resolve(m); } });
  });
  return { name, country, ws, msgs, opened, waitFor };
}
const a = client("A(Japan)", "JP");
const b = client("B(Canada)", "CA");
try {
  await Promise.all([a.opened, b.opened]);
  a.ws.send(JSON.stringify({ type: "join", country: a.country }));
  await a.waitFor((m) => m.type === "status" && m.state === "searching");
  b.ws.send(JSON.stringify({ type: "join", country: b.country }));
  const am = await a.waitFor((m) => m.type === "status" && m.state === "connected");
  const bm = await b.waitFor((m) => m.type === "status" && m.state === "connected");
  console.log("A matched:", JSON.stringify(am));
  console.log("B matched:", JSON.stringify(bm));
  a.ws.send(JSON.stringify({ type: "message", text: "Hello from Japan (tunnel test)" }));
  const got = await b.waitFor((m) => m.type === "chat");
  console.log("B received:", JSON.stringify(got));
  b.ws.send(JSON.stringify({ type: "message", text: "Hello from Canada (tunnel test)" }));
  const got2 = await a.waitFor((m) => m.type === "chat");
  console.log("A received:", JSON.stringify(got2));
  const ok = am.countryName === "Canada" && bm.countryName === "Japan";
  console.log(ok ? "MATCH_COUNTRIES_OK" : "MATCH_COUNTRIES_UNEXPECTED");
} catch (e) {
  console.log("FAIL", e.message);
  process.exitCode = 1;
} finally {
  for (const c of [a, b]) { try { c.ws.send(JSON.stringify({ type: "leave" })); } catch {} c.ws.close(); }
  await new Promise((r) => setTimeout(r, 1500));
  process.exit();
}
