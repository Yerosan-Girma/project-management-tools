import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import nodemailer from 'nodemailer';
import { env } from '../../src/config/env';
import {
  isSmtpRelayLogin,
  resetEmailTransporter,
  resolveEmailSender,
  sendEmail,
} from '../../src/config/email';

const originalEnv = {
  NODE_ENV: env.NODE_ENV,
  EMAIL_PROVIDER: env.EMAIL_PROVIDER,
  SMTP_HOST: env.SMTP_HOST,
  SMTP_PORT: env.SMTP_PORT,
  SMTP_USER: env.SMTP_USER,
  SMTP_PASS: env.SMTP_PASS,
  SENDER_EMAIL: env.SENDER_EMAIL,
  EMAIL_FROM: env.EMAIL_FROM,
  MAILTRAP_TOKEN: env.MAILTRAP_TOKEN,
  RESEND_API_KEY: env.RESEND_API_KEY,
};

describe('Email delivery configuration', () => {
  beforeEach(() => {
    resetEmailTransporter();
    env.NODE_ENV = 'test';
    env.EMAIL_PROVIDER = 'console';
    env.SMTP_HOST = 'smtp.gmail.com';
    env.SMTP_PORT = 587;
    env.SMTP_USER = undefined;
    env.SMTP_PASS = undefined;
    env.SENDER_EMAIL = undefined;
    env.EMAIL_FROM = 'TeamFlow <noreply@teamflow.app>';
    env.MAILTRAP_TOKEN = undefined;
    env.RESEND_API_KEY = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetEmailTransporter();
    Object.assign(env, originalEnv);
  });

  it('does not report simulated email as delivered', async () => {
    const result = await sendEmail({
      to: 'invitee@example.com',
      subject: 'Invitation',
      html: '<p>Join the workspace</p>',
    });
    expect(result.emailSent).toBe(false);
  });

  it('does not simulate email in production when no provider is configured', async () => {
    env.NODE_ENV = 'production';
    env.EMAIL_PROVIDER = 'smtp';

    const result = await sendEmail({
      to: 'invitee@example.com',
      subject: 'Invitation',
      html: '<p>Join the workspace</p>',
    });
    expect(result.emailSent).toBe(false);
  });

  it('identifies SMTP relay logins such as Brevo SMTP_USER', () => {
    expect(isSmtpRelayLogin('c6bf4c001@smtp-brevo.com')).toBe(true);
    expect(isSmtpRelayLogin('yerosang463@gmail.com')).toBe(false);
  });

  it('uses SENDER_EMAIL instead of Brevo SMTP_USER as the From and Reply-To address', async () => {
    env.EMAIL_PROVIDER = 'smtp';
    env.SMTP_HOST = 'smtp-relay.brevo.com';
    env.SMTP_PORT = 587;
    env.SMTP_USER = 'c6bf4c001@smtp-brevo.com';
    env.SMTP_PASS = 'test-smtp-pass';
    env.SENDER_EMAIL = 'yerosang463@gmail.com';

    const sendMailMock = vi.fn().mockResolvedValue({ messageId: '<msg-123@brevo>' });
    const createTransportSpy = vi.spyOn(nodemailer, 'createTransport').mockReturnValue({
      sendMail: sendMailMock,
      close: vi.fn(),
    } as any);

    const result = await sendEmail({
      to: 'invitee@example.com',
      subject: 'Workspace Invite',
      html: '<p>Hello</p>',
    });

    expect(result.emailSent).toBe(true);
    expect(createTransportSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        host: 'smtp-relay.brevo.com',
        port: 587,
        secure: false,
        auth: {
          user: 'c6bf4c001@smtp-brevo.com',
          pass: 'test-smtp-pass',
        },
      })
    );
    expect(sendMailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        from: { name: 'TeamFlow', address: 'yerosang463@gmail.com' },
        replyTo: 'yerosang463@gmail.com',
        to: 'invitee@example.com',
      })
    );
  });

  it('falls back to SMTP_USER only when SENDER_EMAIL/EMAIL_FROM are default and SMTP_USER is a real mailbox', () => {
    env.EMAIL_PROVIDER = 'smtp';
    env.SMTP_USER = 'direct.sender@gmail.com';
    expect(resolveEmailSender()).toEqual({ name: 'TeamFlow', address: 'direct.sender@gmail.com' });

    env.SMTP_USER = 'c6bf4c001@smtp-brevo.com';
    expect(resolveEmailSender()).toEqual({ name: 'TeamFlow', address: 'noreply@teamflow.app' });
  });
});
