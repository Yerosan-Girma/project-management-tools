import nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';
import { MailtrapClient } from 'mailtrap';
import { env } from './env';
import { logger } from '../utils/logger';

let transporter: Transporter<any> | null = null;
let mailtrapClient: MailtrapClient | null = null;
let isSimulatedTransport = false;

const DEFAULT_PLACEHOLDER_SENDER = 'noreply@teamflow.app';

/**
 * Returns true when an SMTP username is an SMTP-relay login identifier
 * (such as Brevo's `...@smtp-brevo.com`) rather than a real deliverable sender mailbox.
 */
export function isSmtpRelayLogin(address?: string): boolean {
  if (!address) return false;
  const lower = address.trim().toLowerCase();
  return lower.endsWith('@smtp-brevo.com') || !lower.includes('@');
}

/**
 * Resolves the sender name and email address from SENDER_EMAIL / EMAIL_FROM,
 * falling back to SMTP_USER only when no real sender address is configured and
 * SMTP_USER is itself a valid mailbox address (e.g., direct Gmail SMTP).
 */
export function resolveEmailSender(): { name: string; address: string } {
  const rawFrom = env.EMAIL_FROM?.trim() || '';
  const nameMatch = rawFrom.match(/^"?([^"<]+)"?\s*<[^>]+>$/);
  const senderName = nameMatch?.[1]?.trim() || 'TeamFlow';

  const explicitSenderEmail = env.SENDER_EMAIL?.trim();
  const bracketedEmail = rawFrom.match(/<([^>]+)>/)?.[1]?.trim();
  const plainFromEmail = rawFrom && !rawFrom.includes('<') && rawFrom.includes('@') ? rawFrom : undefined;
  const fromEmail = bracketedEmail || plainFromEmail;

  if (explicitSenderEmail) {
    return { name: senderName, address: explicitSenderEmail };
  }

  if (fromEmail && fromEmail.toLowerCase() !== DEFAULT_PLACEHOLDER_SENDER) {
    return { name: senderName, address: fromEmail };
  }

  const smtpUser = env.SMTP_USER?.trim();
  if (env.EMAIL_PROVIDER === 'smtp' && smtpUser && !isSmtpRelayLogin(smtpUser)) {
    return { name: senderName, address: smtpUser };
  }

  return { name: senderName, address: fromEmail || DEFAULT_PLACEHOLDER_SENDER };
}

function htmlToPlainText(html: string): string {
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function getEmailTransporter(): Transporter<any> {
  if (transporter) return transporter;

  switch (env.EMAIL_PROVIDER) {
    case 'smtp': {
      const smtpUser = env.SMTP_USER?.trim();
      const smtpPass = env.SMTP_PASS?.trim().replace(/\s+/g, '');
      if (Boolean(smtpUser) !== Boolean(smtpPass)) {
        throw new Error('Both SMTP_USER and SMTP_PASS must be configured to send email through SMTP.');
      }
      if (!smtpUser || !smtpPass) {
        throw new Error('SMTP email provider requires SMTP_USER and SMTP_PASS.');
      }

      const port = env.SMTP_PORT;
      transporter = nodemailer.createTransport({
        host: env.SMTP_HOST.trim(),
        port,
        secure: port === 465,
        auth: { user: smtpUser, pass: smtpPass },
        connectionTimeout: 15000,
        greetingTimeout: 15000,
        socketTimeout: 25000,
      });
      logger.info(`📧 SMTP email transport configured via ${env.SMTP_HOST}:${port}`);
      break;
    }
    case 'mailtrap': {
      if (!env.MAILTRAP_TOKEN) {
        throw new Error('Mailtrap email provider requires MAILTRAP_TOKEN.');
      }
      // Use Mailtrap SDK for proper API integration
      mailtrapClient = new MailtrapClient({
        token: env.MAILTRAP_TOKEN,
      });
      logger.info('📧 Mailtrap Email API Client configured successfully');
      break;
    }
    case 'resend': {
      if (!env.RESEND_API_KEY) {
        throw new Error('Resend email provider requires RESEND_API_KEY.');
      }
      transporter = nodemailer.createTransport({
        host: 'smtp.resend.com',
        port: 465,
        secure: true,
        auth: { user: 'resend', pass: env.RESEND_API_KEY },
      });
      logger.info('📧 Resend SMTP transport configured successfully');
      break;
    }
    case 'console': {
      if (env.NODE_ENV === 'production') {
        throw new Error('The console email provider cannot be used in production.');
      }
      transporter = nodemailer.createTransport({
        streamTransport: true,
        newline: 'windows',
        buffer: true,
      });
      isSimulatedTransport = true;
      logger.warn('⚠️ Console email provider is enabled; messages will not be delivered.');
      break;
    }
  }

  // For mailtrap, we don't use nodemailer transporter
  if (env.EMAIL_PROVIDER !== 'mailtrap' && !transporter) {
    throw new Error(`Unsupported email provider: ${env.EMAIL_PROVIDER}`);
  }

  return transporter!;
}

export function resetEmailTransporter(): void {
  if (transporter) {
    try {
      transporter.close();
    } catch {
      // Ignored
    }
  }
  transporter = null;
  mailtrapClient = null;
  isSimulatedTransport = false;
}

export interface SendEmailOptions {
  to: string | string[];
  subject: string;
  text?: string;
  html: string;
  category?: string;
}

export async function sendEmail({ to, subject, text, html, category }: SendEmailOptions): Promise<{ emailSent: boolean; errorMessage?: string }> {
  try {
    const sender = resolveEmailSender();
    const plainText = text || htmlToPlainText(html);

    // Handle Mailtrap API using SDK
    if (env.EMAIL_PROVIDER === 'mailtrap') {
      if (!mailtrapClient) {
        mailtrapClient = new MailtrapClient({ token: env.MAILTRAP_TOKEN! });
      }

      const recipients = Array.isArray(to) ? to.map(email => ({ email })) : [{ email: to }];

      const mailOptions: any = {
        from: {
          email: sender.address,
          name: sender.name,
        },
        to: recipients,
        subject,
        text: plainText,
        html,
      };

      if (category) {
        mailOptions.category = category;
      }

      const response = await mailtrapClient.send(mailOptions);

      logger.info(`✉️ Email successfully dispatched via Mailtrap to: ${Array.isArray(to) ? to.join(', ') : to} (MessageIds: ${response.message_ids?.join(', ') || 'ok'})`);
      return { emailSent: true };
    }

    // Handle other providers using nodemailer
    const transport = getEmailTransporter();

    const mailOptions: Record<string, any> = {
      from: {
        name: sender.name,
        address: sender.address,
      },
      replyTo: sender.address,
      to,
      subject,
      text: plainText,
      html,
      headers: {
        'X-Priority': '3',
        'X-Mailer': 'TeamFlow App Mailer',
        'List-Unsubscribe': `<mailto:${sender.address}?subject=unsubscribe>`,
      },
    };

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => reject(new Error('Email send timeout after 30 seconds')), 30000);
    });
    let info: any;
    try {
      info = await Promise.race([transport.sendMail(mailOptions as any), timeout]);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }

    if (isSimulatedTransport) {
      logger.warn(`📨 [SIMULATED EMAIL NOT SENT] To: ${Array.isArray(to) ? to.join(', ') : to} | Subject: "${subject}"`);
      return { emailSent: false };
    }

    logger.info(`✉️ Email successfully dispatched to: ${Array.isArray(to) ? to.join(', ') : to} (MessageId: ${info?.messageId || 'ok'})`);
    return { emailSent: true };
  } catch (error: any) {
    // Reset transporter on connection/auth errors so subsequent attempts can reconnect fresh
    resetEmailTransporter();
    const errorMessage = error.message || 'Unknown error';
    logger.error(`❌ Failed to deliver email to ${Array.isArray(to) ? to.join(', ') : to}: ${errorMessage}`);
    return { emailSent: false, errorMessage };
  }
}
