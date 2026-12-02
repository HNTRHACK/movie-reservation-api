import nodemailer, { type Transporter } from 'nodemailer';
import { config, type Config } from '../config';
import { logger } from '../logger';

export interface Email {
  to: string;
  subject: string;
  text: string;
}

/** Anything that can deliver an email. Throwing means "not delivered, retry later". */
export interface Mailer {
  send(email: Email): Promise<void>;
}

/** Default: writes the email to the log instead of sending it. */
export class ConsoleMailer implements Mailer {
  async send(email: Email) {
    logger.info({ email }, 'email (ConsoleMailer, not sent)');
  }
}

export class SmtpMailer implements Mailer {
  private readonly transport: Transporter;
  private readonly from: string;

  constructor(cfg: Pick<Config, 'SMTP_HOST' | 'SMTP_PORT' | 'SMTP_SECURE' | 'SMTP_USER' | 'SMTP_PASSWORD' | 'MAIL_FROM'>) {
    this.from = cfg.MAIL_FROM;
    this.transport = nodemailer.createTransport({
      host: cfg.SMTP_HOST,
      port: cfg.SMTP_PORT,
      secure: cfg.SMTP_SECURE,
      auth: cfg.SMTP_USER ? { user: cfg.SMTP_USER, pass: cfg.SMTP_PASSWORD } : undefined,
    });
  }

  async send(email: Email) {
    await this.transport.sendMail({ from: this.from, ...email });
  }
}

/** SMTP only when SMTP_HOST is configured; the console otherwise. */
export const createMailer = (cfg: Config = config): Mailer => (cfg.SMTP_HOST ? new SmtpMailer(cfg) : new ConsoleMailer());

let current: Mailer | undefined;
export const mailer = () => (current ??= createMailer());
/** Tests swap in a fake; pass undefined to go back to the configured one. */
export const setMailer = (m: Mailer | undefined) => {
  current = m;
};
