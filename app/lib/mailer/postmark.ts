import { opsMailMuted } from "@/lib/alerts/opsMail";
import type {
  MailSendResult,
  Mailer,
  RawEmailInput,
  StockXMilestoneEmailInput,
} from "@/app/lib/mailer/types";
import { buildOrderStepMail } from "@/app/lib/mailer/templates/orderSteps";

type PostmarkSendResponse = {
  MessageID?: string;
  ErrorCode?: number;
  Message?: string;
};

export function createPostmarkMailer(): Mailer {
  const token = process.env.POSTMARK_SERVER_TOKEN || "";
  const from = process.env.POSTMARK_FROM_EMAIL || "";
  const fromName = (process.env.POSTMARK_FROM_NAME || "Resell Lausanne").trim();
  const fromHeader = fromName ? `${fromName} <${from}>` : from;
  const messageStreamRaw = process.env.POSTMARK_MESSAGE_STREAM || "";
  const messageStream = messageStreamRaw.trim() || undefined;

  return {
    async sendStockXMilestoneEmail(input: StockXMilestoneEmailInput): Promise<MailSendResult> {
      const overrideTo = (process.env.POSTMARK_OVERRIDE_TO || "").trim();
      const to = input.ignoreOverride ? input.to : overrideTo || input.to;

      if (!token || !from) {
        return {
          ok: false,
          provider: "postmark",
          to,
          skipped: true,
          error:
            "Postmark not configured (missing POSTMARK_SERVER_TOKEN and/or POSTMARK_FROM_EMAIL).",
        };
      }

      // Rendered in the repo (app/lib/mailer/templates): the Postmark-hosted templates are retired.
      const mail = buildOrderStepMail(input);

      const res = await fetch("https://api.postmarkapp.com/email", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-Postmark-Server-Token": token,
        },
        body: JSON.stringify({
          From: fromHeader,
          To: to,
          Subject: mail.subject,
          HtmlBody: mail.html,
          TextBody: mail.text,
          MessageStream: messageStream,
        }),
      });

      const json = (await res.json().catch(() => null)) as PostmarkSendResponse | null;

      if (!res.ok) {
        return {
          ok: false,
          provider: "postmark",
          to,
          error: `Postmark HTTP ${res.status}: ${JSON.stringify(json)}`,
        };
      }

      return {
        ok: true,
        provider: "postmark",
        to,
        providerMessageId: json?.MessageID,
      };
    },

    async sendRawEmail(input: RawEmailInput): Promise<MailSendResult> {
      const overrideTo = (process.env.POSTMARK_OVERRIDE_TO || "").trim();
      const to = input.ignoreOverride ? input.to : overrideTo || input.to;

      // Reported as sent so that callers do not retry.
      if (opsMailMuted(input.subject)) return { ok: true, provider: "postmark", to };

      if (!token || !from) {
        return {
          ok: false,
          provider: "postmark",
          to,
          skipped: true,
          error:
            "Postmark not configured (missing POSTMARK_SERVER_TOKEN and/or POSTMARK_FROM_EMAIL).",
        };
      }
      if (!to) {
        return { ok: false, provider: "postmark", to: "", skipped: true, error: "No recipient" };
      }

      const res = await fetch("https://api.postmarkapp.com/email", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-Postmark-Server-Token": token,
        },
        body: JSON.stringify({
          From: fromHeader,
          To: to,
          Subject: input.subject,
          TextBody: input.textBody,
          ...(input.htmlBody ? { HtmlBody: input.htmlBody } : {}),
          MessageStream: messageStream,
        }),
      });

      const json = (await res.json().catch(() => null)) as PostmarkSendResponse | null;
      if (!res.ok) {
        return {
          ok: false,
          provider: "postmark",
          to,
          error: `Postmark HTTP ${res.status}: ${JSON.stringify(json)}`,
        };
      }
      return { ok: true, provider: "postmark", to, providerMessageId: json?.MessageID };
    },
  };
}

