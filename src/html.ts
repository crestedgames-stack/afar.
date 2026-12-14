import { languageName } from "./languages.ts";
import { reasonLabel, transcriptSpeaker, type ReportRecord } from "./protocol.ts";
import { banTypeLabel, type BanRecord } from "./store.ts";

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case "\"":
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

export function formatUtc(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.toISOString().replace("T", " ").slice(0, 16)} UTC`;
}

const NOTICES: Record<string, string> = {
  resolved: "Report marked resolved.",
  deleted: "Report deleted.",
  banned: "That IP is banned for 24 hours.",
  banned_permanent: "That IP is banned permanently.",
  lifted: "Ban removed.",
};

export function noticeFromQuery(value: string | null): string | null {
  if (!value) return null;
  return NOTICES[value] ?? null;
}

function shell(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(title)}</title>
<link rel="icon" href="/favicon.svg">
<link rel="stylesheet" href="/styles.css">
</head>
<body>
${body}
</body>
</html>`;
}

export function renderDisabled(): string {
  return shell(
    "Admin · Afar",
    `<main class="admin-gate">
      <p class="eyebrow">Afar</p>
      <h1>Admin is turned off</h1>
      <p>Set <code>ADMIN_PASSWORD</code> on the server to review reports. Until then, this page stays closed.</p>
    </main>`,
  );
}

export function renderLogin(message: string | null): string {
  const alert = message ? `<p class="form-error" role="alert">${escapeHtml(message)}</p>` : "";
  return shell(
    "Admin sign in · Afar",
    `<main class="admin-gate">
      <p class="eyebrow">Afar</p>
      <h1>Admin</h1>
      <p class="quiet">Private page for the site owner.</p>
      ${alert}
      <form method="post" action="/admin/login" class="stack">
        <label for="password">Password</label>
        <input id="password" name="password" type="password" autocomplete="current-password" required>
        <button class="btn primary" type="submit">Sign in</button>
      </form>
    </main>`,
  );
}

function transcript(report: ReportRecord): string {
  if (report.transcript.length === 0) {
    return `<p class="quiet">No messages were sent.</p>`;
  }
  const items = report.transcript.map((line) => {
    const who = transcriptSpeaker(line.from);
    const translated = line.translatedText
      ? `<span class="quiet translated-line">Translated${line.targetLanguage ? ` · ${escapeHtml(languageName(line.targetLanguage))}` : ""}: ${escapeHtml(line.translatedText)}</span>`
      : "";
    return `<li><span class="who">${who}</span><span class="said">${escapeHtml(line.text)}</span>${translated}</li>`;
  }).join("");
  return `<ol class="transcript">${items}</ol>`;
}

export function renderAdmin(input: {
  reports: ReportRecord[];
  bans: BanRecord[];
  notice: string | null;
}): string {
  const notice = input.notice ? `<p class="notice" role="status">${escapeHtml(input.notice)}</p>` : "";
  const bans = input.bans.length === 0
    ? ""
    : `<section class="ban-list">
        <h2>Active bans</h2>
        <ul>
          ${input.bans.map((ban) => `<li>
            <div class="ban-copy">
              <p class="ban-kind">${banTypeLabel(ban)}</p>
              <p class="offender-ip">Offender IP: <code>${escapeHtml(ban.ip)}</code></p>
              <p class="quiet hash-line">IP hash: <code>${escapeHtml(ban.ipHash)}</code></p>
              <p class="quiet">until ${escapeHtml(formatUtc(ban.until))}</p>
            </div>
            <form method="post" action="/admin/bans/lift">
              <input type="hidden" name="ip" value="${escapeHtml(ban.ip)}">
              <button class="btn ghost" type="submit" aria-label="Lift ban for ${escapeHtml(ban.ip)}">Lift ban</button>
            </form>
          </li>`).join("")}
        </ul>
      </section>`;
  const reports = input.reports.length === 0
    ? `<p class="quiet">No reports yet.</p>`
    : input.reports.map((report) => {
        const ban = input.bans.find((item) => item.ip === report.reportedIp);
        const banNote = ban
          ? `<p class="quiet">${banTypeLabel(ban) === "Permanent" ? "Permanent" : "24h"} ban until ${escapeHtml(formatUtc(ban.until))}.</p>`
          : "";
        const resolve = report.status === "open"
          ? `<form method="post" action="/admin/reports/${escapeHtml(report.id)}/resolve"><button class="btn ghost" type="submit">Mark resolved</button></form>`
          : "";
        return `<article class="report">
          <header>
            <div>
              <p class="report-title">${escapeHtml(reasonLabel(report.reason))}</p>
              <p class="quiet">${escapeHtml(formatUtc(report.createdAt))} · Stranger: ${escapeHtml(report.reportedCountryName)} · Reporter: ${escapeHtml(report.reporterCountryName)}</p>
            </div>
            <span class="pill ${report.status}">${report.status === "open" ? "Open" : "Resolved"}</span>
          </header>
          <p>${report.note ? escapeHtml(report.note) : `<span class="quiet">No note</span>`}</p>
          <p class="offender-ip">Offender IP: <code>${escapeHtml(report.reportedIp)}</code></p>
          <p class="quiet hash-line">IP hash: <code>${escapeHtml(report.reportedIpHash)}</code></p>
          ${banNote}
          <details>
            <summary>Transcript (${report.transcript.length})</summary>
            ${transcript(report)}
          </details>
          <div class="admin-actions">
            ${resolve}
            <form method="post" action="/admin/reports/${escapeHtml(report.id)}/ban"><button class="btn ghost" type="submit">Ban 24h</button></form>
            <form method="post" action="/admin/reports/${escapeHtml(report.id)}/ban-permanent"><button class="btn ghost" type="submit">Ban permanently</button></form>
            <form method="post" action="/admin/reports/${escapeHtml(report.id)}/delete"><button class="btn danger" type="submit">Delete</button></form>
          </div>
        </article>`;
      }).join("");
  return shell(
    "Reports · Afar",
    `<main class="admin">
      <header class="admin-bar">
        <div>
          <p class="eyebrow">Afar</p>
          <h1>Reports</h1>
        </div>
        <form method="post" action="/admin/logout"><button class="btn ghost" type="submit">Log out</button></form>
      </header>
      ${notice}
      ${bans}
      <section class="report-list">${reports}</section>
    </main>`,
  );
}
