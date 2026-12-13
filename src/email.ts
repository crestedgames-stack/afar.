import { languageName } from "./languages.ts";
import { reasonLabel, transcriptSpeaker, type ReportRecord } from "./protocol.ts";
import { sendSmtp } from "./smtp.ts";

export type EmailResult =
  | { sent: true }
  | { sent: false; reason: "not_configured" }
  | { sent: false; reason: "failed"; error: string };

export interface Mailer {
  send(report: ReportRecord): Promise<EmailResult>;
}

export interface EmailEnv {
  [key: string]: string | undefined;
  RESEND_API_KEY?: string;
  REPORT_TO_EMAIL?: string;
  REPORT_FROM_EMAIL?: string;
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  SMTP_USER?: string;
  SMTP_PASS?: string;
  SMTP_SECURE?: string;
  IP_HASH_SALT?: string;
}

export function mailerMode(env: EmailEnv): "resend" | "smtp" | "off" {
  const to = env.REPORT_TO_EMAIL?.trim() ?? "";
  const from = env.REPORT_FROM_EMAIL?.trim() ?? "";
  if (!to.includes("@") || !from.includes("@")) return "off";
  if (env.RESEND_API_KEY?.trim()) return "resend";
  if (env.SMTP_HOST?.trim()) return "smtp";
  return "off";
}

export function emailSubject(report: ReportRecord): string {
  return `[Afar] ${reasonLabel(report.reason)} · ${report.reportedCountryName}`.replace(/[\r\n]+/g, " ");
}

export function emailText(report: ReportRecord): string {
  const lines = [
    `Reason: ${reasonLabel(report.reason)}`,
    `Stranger's country: ${report.reportedCountryName} (${report.reportedCountry})`,
    `Reporter's country: ${report.reporterCountryName} (${report.reporterCountry})`,
    `When: ${report.createdAt}`,
    `Note: ${report.note || "(none)"}`,
    "",
    `Offender IP: ${report.reportedIp}`,
    `Offender IP hash: ${report.reportedIpHash}`,
    `Reporter IP hash: ${report.reporterIpHash}`,
    "",
    "Transcript (from the reporter's side):",
  ];
  if (report.transcript.length === 0) {
    lines.push("(no messages)");
  } else {
    for (const line of report.transcript) {
      lines.push(`${transcriptSpeaker(line.from)}: ${line.text}`);
      if (line.translatedText) {
        const into = line.targetLanguage ? languageName(line.targetLanguage) : "translation";
        lines.push(`  Translated (${into}): ${line.translatedText}`);
      }
    }
  }
  return lines.join("\n");
}

function smtpSecure(env: EmailEnv): boolean {
  const flag = env.SMTP_SECURE?.trim().toLowerCase();
  return flag === "1" || flag === "true" || env.SMTP_PORT === "465";
}

export function createMailer(env: EmailEnv, deps?: { fetchImpl?: typeof fetch }): Mailer {
  const mode = mailerMode(env);
  const to = env.REPORT_TO_EMAIL?.trim() ?? "";
  const from = env.REPORT_FROM_EMAIL?.trim() ?? "";
  return {
    async send(report) {
      if (mode === "off") return { sent: false, reason: "not_configured" };
      const subject = emailSubject(report);
      const text = emailText(report);
      try {
        if (mode === "resend") {
          const fetchImpl = deps?.fetchImpl ?? fetch;
          const response = await fetchImpl("https://api.resend.com/emails", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${env.RESEND_API_KEY?.trim() ?? ""}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ from, to: [to], subject, text }),
          });
          if (!response.ok) throw new Error(`Resend returned ${response.status}`);
          return { sent: true };
        }
        await sendSmtp({
          host: env.SMTP_HOST?.trim() ?? "",
          port: Number(env.SMTP_PORT) > 0 ? Number(env.SMTP_PORT) : 587,
          secure: smtpSecure(env),
          user: env.SMTP_USER?.trim() || undefined,
          pass: env.SMTP_PASS ?? "",
          from,
          to,
          subject,
          text,
        });
        return { sent: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : "send failed";
        return { sent: false, reason: "failed", error: message };
      }
    },
  };
}
