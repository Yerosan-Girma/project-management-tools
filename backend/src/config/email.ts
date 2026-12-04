import nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';
import { MailtrapClient } from 'mailtrap';
import { env } from './env';
import { logger } from '../utils/logger';

let transporter: Transporter<any> | null = null;
let activeSmtpPort: number | null = null;
let mailtrapClient: MailtrapClient | null = null;
let isSimulatedTransport = false;

const DEFAULT_PLACEHOLDER_SENDER = 'noreply@teamflow.app';
const SMTP_CONNECT_TIMEOUT_MS = 10000;
const SMTP_SOCKET_TIMEOUT_MS = 15000;
const HTTP_API_TIMEOUT_MS = 15000;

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

function isNetworkTimeoutOrBlockedError(error: any): boolean {
  const code = String(error?.code || '').toUpperCase();
  const message = String(error?.message || '').toLowerCase();
  return (
    code === 'ETIMEDOUT' ||
    code === 'ECONNREFUSED' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH' ||
    code === 'ECONNRESET' ||
    code === 'ESOCKET' ||
    message.includes('timeout') ||
    message.includes('timed out') ||
    message.includes('econnrefused')
  );
}

function getEffectiveBrevoApiKey(): string | undefined {
  const apiKey = env.BREVO_API_KEY?.trim();
  if (apiKey) return apiKey;
  const smtpPass = env.SMTP_PASS?.trim();
  if (smtpPass && smtpPass.startsWith('xkeysib-')) return smtpPass;
  return undefined;
}

function createSmtpTransporter(host: string, port: number, user: string, pass: string): Transporter<any> {
  return nodemailer.createTransport({
    host: host.trim(),
    port,
    secure: port === 465,
    auth: { user, pass },
    connectionTimeout: SMTP_CONNECT_TIMEOUT_MS,
    greetingTimeout: SMTP_CONNECT_TIMEOUT_MS,
    socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
  });
}

async function sendMailWithTimeout(transport: Transporter<any>, mailOptions: Record<string, any>): Promise<any> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(
      () => reject(new Error(`Email send timeout after ${SMTP_SOCKET_TIMEOUT_MS / 1000} seconds`)),
      SMTP_SOCKET_TIMEOUT_MS
    );
  });
  try {
    return await Promise.race([transport.sendMail(mailOptions as any), timeout]);
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Request timeout after ${timeoutMs / 1000} seconds`)), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function sendViaBrevoApi(params: {
  apiKey: string;
  sender: { name: string; address: string };
  to: string | string[];
  subject: string;
  text: string;
  html: string;
}): Promise<string | undefined> {
  const recipients = (Array.isArray(params.to) ? params.to : [params.to]).map((email) => ({ email }));
  const response = await fetchWithTimeout(
    'https://api.brevo.com/v3/smtp/email',
    {
      method: 'POST',
      headers: {
        'api-key': params.apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        sender: { name: params.sender.name, email: params.sender.address },
        replyTo: { name: params.sender.name, email: params.sender.address },
        to: recipients,
        subject: params.subject,
        textContent: params.text,
        htmlContent: params.html,
      }),
    },
    HTTP_API_TIMEOUT_MS
  );

  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    let detail = bodyText;
    try {
      const parsed = JSON.parse(bodyText);
      detail = parsed?.message || parsed?.code || bodyText;
    } catch {
      // Keep raw text
    }
    throw new Error(`Brevo API error (${response.status}): ${detail || response.statusText}`);
  }

  const data: any = await response.json().catch(() => ({}));
  return data?.messageId;
}

async function sendViaResendApi(params: {
  apiKey: string;
  sender: { name: string; address: string };
  to: string | string[];
  subject: string;
  text: string;
  html: string;
}): Promise<string | undefined> {
  const response = await fetchWithTimeout(
    'https://api.resend.com/emails',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: `${params.sender.name} <${params.sender.address}>`,
        reply_to: params.sender.address,
        to: Array.isArray(params.to) ? params.to : [params.to],
        subject: params.subject,
        text: params.text,
        html: params.html,
      }),
    },
    HTTP_API_TIMEOUT_MS
  );

  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    let detail = bodyText;
    try {
      const parsed = JSON.parse(bodyText);
      detail = parsed?.message || bodyText;
    } catch {
      // Keep raw text
    }
    throw new Error(`Resend API error (${response.status}): ${detail || response.statusText}`);
  }

  const data: any = await response.json().catch(() => ({}));
  return data?.id;
}

async function sendViaAppsScript(params: {
  webhookUrl: string;
  secret?: string;
  sender: { name: string; address: string };
  senderName?: string;
  to: string | string[];
  subject: string;
  text: string;
  html: string;
}): Promise<void> {
  const response = await fetchWithTimeout(
    params.webhookUrl,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        secret: params.secret || '',
        to: params.to,
        subject: params.subject,
        text: params.text,
        html: params.html,
        senderName: params.senderName || params.sender.name,
      }),
      redirect: 'follow',
    },
    HTTP_API_TIMEOUT_MS
  );

  const rawText = await response.text().catch(() => '');
  let parsed: any;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(
      `Apps Script returned non-JSON response (HTTP ${response.status}). Ensure the Web App is deployed with "Execute as: Me" and "Who has access: Anyone".`
    );
  }

  if (!response.ok || !parsed?.ok) {
    throw new Error(`Apps Script email error: ${parsed?.error || response.statusText || 'Unknown error'}`);
  }
}

export function getEmailTransporter(): Transporter<any> {
  if (transporter) return transporter;

  switch (env.EMAIL_PROVIDER) {
    case 'smtp': {
      if (getEffectiveBrevoApiKey()) {
        logger.info('📧 Brevo HTTPS API configured (port 443)');
        break;
      }

      const smtpUser = env.SMTP_USER?.trim();
      const smtpPass = env.SMTP_PASS?.trim().replace(/\s+/g, '');
      if (Boolean(smtpUser) !== Boolean(smtpPass)) {
        throw new Error('Both SMTP_USER and SMTP_PASS must be configured to send email through SMTP.');
      }
      if (!smtpUser || !smtpPass) {
        throw new Error('SMTP email provider requires SMTP_USER and SMTP_PASS.');
      }

      const port = activeSmtpPort ?? env.SMTP_PORT;
      transporter = createSmtpTransporter(env.SMTP_HOST, port, smtpUser, smtpPass);
      activeSmtpPort = port;
      logger.info(`📧 SMTP email transport configured via ${env.SMTP_HOST}:${port}`);
      break;
    }
    case 'brevo': {
      if (!getEffectiveBrevoApiKey()) {
        throw new Error('Brevo email provider requires BREVO_API_KEY.');
      }
      logger.info('📧 Brevo HTTPS API provider configured (port 443)');
      break;
    }
    case 'apps_script': {
      if (!env.APPS_SCRIPT_URL) {
        throw new Error('Google Apps Script email provider requires APPS_SCRIPT_URL.');
      }
      logger.info('📧 Google Apps Script HTTPS relay configured (port 443)');
      break;
    }
    case 'mailtrap': {
      if (!env.MAILTRAP_TOKEN) {
        throw new Error('Mailtrap email provider requires MAILTRAP_TOKEN.');
      }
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
      logger.info('📧 Resend HTTPS API provider configured (port 443)');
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

  const usesHttpApi =
    env.EMAIL_PROVIDER === 'mailtrap' ||
    env.EMAIL_PROVIDER === 'brevo' ||
    env.EMAIL_PROVIDER === 'apps_script' ||
    env.EMAIL_PROVIDER === 'resend' ||
    (env.EMAIL_PROVIDER === 'smtp' && Boolean(getEffectiveBrevoApiKey()));

  if (!usesHttpApi && !transporter) {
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
  activeSmtpPort = null;
  mailtrapClient = null;
  isSimulatedTransport = false;
}

export interface SendEmailOptions {
  to: string | string[];
  subject: string;
  text?: string;
  html: string;
  category?: string;
  senderName?: string;
}

export async function sendEmail({ to, subject, text, html, category, senderName }: SendEmailOptions): Promise<{ emailSent: boolean; errorMessage?: string }> {
  try {
    const baseSender = resolveEmailSender();
    const sender = senderName ? { ...baseSender, name: senderName } : baseSender;
    const plainText = text || htmlToPlainText(html);
    const recipientDisplay = Array.isArray(to) ? to.join(', ') : to;

    // 0. Google Apps Script HTTPS Relay (port 443, works on Render Free Tier without a custom domain)
    if (env.EMAIL_PROVIDER === 'apps_script') {
      if (!env.APPS_SCRIPT_URL) {
        throw new Error('Google Apps Script email provider requires APPS_SCRIPT_URL.');
      }
      await sendViaAppsScript({
        webhookUrl: env.APPS_SCRIPT_URL,
        secret: env.APPS_SCRIPT_SECRET,
        sender,
        senderName: sender.name,
        to,
        subject,
        text: plainText,
        html,
      });
      logger.info(`✉️ Email successfully dispatched via Google Apps Script to: ${recipientDisplay}`);
      return { emailSent: true };
    }

    // 1. Brevo HTTPS API (port 443) when EMAIL_PROVIDER=brevo or BREVO_API_KEY / xkeysib- is provided
    const brevoApiKey = getEffectiveBrevoApiKey();
    if (env.EMAIL_PROVIDER === 'brevo' || (env.EMAIL_PROVIDER === 'smtp' && brevoApiKey)) {
      if (!brevoApiKey) {
        throw new Error('Brevo email provider requires BREVO_API_KEY.');
      }
      const messageId = await sendViaBrevoApi({
        apiKey: brevoApiKey,
        sender,
        to,
        subject,
        text: plainText,
        html,
      });
      logger.info(`✉️ Email successfully dispatched via Brevo HTTPS API to: ${recipientDisplay} (MessageId: ${messageId || 'ok'})`);
      return { emailSent: true };
    }

    // 2. Resend HTTPS API (port 443)
    if (env.EMAIL_PROVIDER === 'resend') {
      if (!env.RESEND_API_KEY) {
        throw new Error('Resend email provider requires RESEND_API_KEY.');
      }
      const messageId = await sendViaResendApi({
        apiKey: env.RESEND_API_KEY,
        sender,
        to,
        subject,
        text: plainText,
        html,
      });
      logger.info(`✉️ Email successfully dispatched via Resend HTTPS API to: ${recipientDisplay} (MessageId: ${messageId || 'ok'})`);
      return { emailSent: true };
    }

    // 3. Mailtrap API using SDK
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

      logger.info(`✉️ Email successfully dispatched via Mailtrap to: ${recipientDisplay} (MessageIds: ${response.message_ids?.join(', ') || 'ok'})`);
      return { emailSent: true };
    }

    // 4. SMTP or Console via Nodemailer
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

    let info: any;
    try {
      info = await sendMailWithTimeout(transport, mailOptions);
    } catch (primaryErr: any) {
      const currentPort = activeSmtpPort ?? env.SMTP_PORT;
      const canFallbackTo2525 =
        env.EMAIL_PROVIDER === 'smtp' &&
        env.SMTP_HOST.toLowerCase().includes('brevo.com') &&
        currentPort !== 2525 &&
        isNetworkTimeoutOrBlockedError(primaryErr);

      if (!canFallbackTo2525) {
        throw primaryErr;
      }

      logger.warn(`⚠️ SMTP on ${env.SMTP_HOST}:${currentPort} failed (${primaryErr.message}); retrying via port 2525...`);
      const smtpUser = env.SMTP_USER!.trim();
      const smtpPass = env.SMTP_PASS!.trim().replace(/\s+/g, '');
      const fallbackTransport = createSmtpTransporter(env.SMTP_HOST, 2525, smtpUser, smtpPass);

      try {
        info = await sendMailWithTimeout(fallbackTransport, mailOptions);
        // Cache working port 2525 transport so subsequent requests do not stall on blocked port 587
        try {
          transporter?.close();
        } catch {
          // Ignored
        }
        transporter = fallbackTransport;
        activeSmtpPort = 2525;
      } catch (fallbackErr: any) {
        try {
          fallbackTransport.close();
        } catch {
          // Ignored
        }
        throw new Error(
          `SMTP connection timed out on ports ${currentPort} and 2525 (outbound SMTP is likely blocked by hosting firewall; set BREVO_API_KEY and EMAIL_PROVIDER=brevo to use HTTPS port 443).`
        );
      }
    }

    if (isSimulatedTransport) {
      logger.warn(`📨 [SIMULATED EMAIL NOT SENT] To: ${recipientDisplay} | Subject: "${subject}"`);
      return { emailSent: false };
    }

    logger.info(`✉️ Email successfully dispatched to: ${recipientDisplay} (MessageId: ${info?.messageId || 'ok'})`);
    return { emailSent: true };
  } catch (error: any) {
    // Reset transporter on connection/auth errors so subsequent attempts can reconnect fresh
    resetEmailTransporter();
    const errorMessage = error.message || 'Unknown error';
    logger.error(`❌ Failed to deliver email to ${Array.isArray(to) ? to.join(', ') : to}: ${errorMessage}`);
    return { emailSent: false, errorMessage };
  }
}
