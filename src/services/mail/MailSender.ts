import nodemailer, { type Transporter } from "nodemailer";
import { logger } from "../../config/logger";

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface MailSender {
  send(message: MailMessage): Promise<void>;
}

/**
 * SMTP-backed MailSender (Mailpit in local dev; swappable for SES in production).
 */
export class SmtpMailSender implements MailSender {
  private readonly transporter: Transporter;
  private readonly from: string;

  constructor(smtpUrl: string, from: string) {
    this.transporter = nodemailer.createTransport(smtpUrl);
    this.from = from;
  }

  async send(message: MailMessage): Promise<void> {
    await this.transporter.sendMail({
      from: this.from,
      to: message.to,
      subject: message.subject,
      text: message.text,
      html: message.html,
    });
  }
}

export class InMemoryMailSender implements MailSender {
  public readonly sent: MailMessage[] = [];

  async send(message: MailMessage): Promise<void> {
    this.sent.push(message);
  }

  clear(): void {
    this.sent.length = 0;
  }
}

class NoopLogMailSender implements MailSender {
  async send(message: MailMessage): Promise<void> {
    logger.warn(
      { subject: message.subject },
      "SMTP_URL not configured; skipping email delivery"
    );
  }
}

export function createDefaultMailSender(): MailSender {
  if (process.env.NODE_ENV === "test") {
    return new InMemoryMailSender();
  }
  const smtpUrl = process.env.SMTP_URL?.trim();
  const from = process.env.SES_FROM?.trim() || "no-reply@reposphere.local";
  if (smtpUrl) {
    return new SmtpMailSender(smtpUrl, from);
  }
  return new NoopLogMailSender();
}

let activeMailSender: MailSender | null = null;

export function getMailSender(): MailSender {
  if (!activeMailSender) {
    activeMailSender = createDefaultMailSender();
  }
  return activeMailSender;
}

export function setMailSender(sender: MailSender | null): void {
  activeMailSender = sender;
}
