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
  BREVO_API_KEY: env.BREVO_API_KEY,
  APPS_SCRIPT_URL: env.APPS_SCRIPT_URL,
  APPS_SCRIPT_SECRET: env.APPS_SCRIPT_SECRET,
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
    env.BREVO_API_KEY = undefined;
    env.APPS_SCRIPT_URL = undefined;
    env.APPS_SCRIPT_SECRET = undefined;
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

  it('retries via port 2525 and caches working transport when Brevo port 587 times out', async () => {
    env.EMAIL_PROVIDER = 'smtp';
    env.SMTP_HOST = 'smtp-relay.brevo.com';
    env.SMTP_PORT = 587;
    env.SMTP_USER = 'c6bf4c001@smtp-brevo.com';
    env.SMTP_PASS = 'test-smtp-pass';
    env.SENDER_EMAIL = 'yerosang463@gmail.com';

    const primarySendMail = vi.fn().mockRejectedValue(new Error('Connection timeout'));
    const fallbackSendMail = vi.fn().mockResolvedValue({ messageId: '<msg-2525@brevo>' });

    const createTransportSpy = vi
      .spyOn(nodemailer, 'createTransport')
      .mockImplementationOnce(() => ({ sendMail: primarySendMail, close: vi.fn() }) as any)
      .mockImplementationOnce(() => ({ sendMail: fallbackSendMail, close: vi.fn() }) as any);

    const firstResult = await sendEmail({
      to: 'invitee@example.com',
      subject: 'Invite 1',
      html: '<p>Hello 1</p>',
    });

    expect(firstResult.emailSent).toBe(true);
    expect(createTransportSpy).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ host: 'smtp-relay.brevo.com', port: 587 })
    );
    expect(createTransportSpy).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ host: 'smtp-relay.brevo.com', port: 2525, secure: false })
    );

    // Second call should reuse cached port 2525 transport directly
    const secondResult = await sendEmail({
      to: 'invitee2@example.com',
      subject: 'Invite 2',
      html: '<p>Hello 2</p>',
    });
    expect(secondResult.emailSent).toBe(true);
    expect(fallbackSendMail).toHaveBeenCalledTimes(2);
    expect(createTransportSpy).toHaveBeenCalledTimes(2);
  });

  it('sends via Brevo HTTPS API (port 443) when EMAIL_PROVIDER=brevo or BREVO_API_KEY is set', async () => {
    env.EMAIL_PROVIDER = 'brevo';
    env.BREVO_API_KEY = 'xkeysib-test-key';
    env.SENDER_EMAIL = 'yerosang463@gmail.com';

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ messageId: '<brevo-api-1>' }),
    } as Response);

    const result = await sendEmail({
      to: 'invitee@example.com',
      subject: 'Brevo API Invite',
      html: '<p>Join TeamFlow</p>',
    });

    expect(result.emailSent).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.brevo.com/v3/smtp/email',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'api-key': 'xkeysib-test-key' }),
      })
    );
  });

  it('sends via Resend HTTPS API (port 443) when EMAIL_PROVIDER=resend', async () => {
    env.EMAIL_PROVIDER = 'resend';
    env.RESEND_API_KEY = 're_test_key';
    env.SENDER_EMAIL = 'yerosang463@gmail.com';

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ id: 're_msg_1' }),
    } as Response);

    const result = await sendEmail({
      to: 'invitee@example.com',
      subject: 'Resend API Invite',
      html: '<p>Join TeamFlow</p>',
    });

    expect(result.emailSent).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.resend.com/emails',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer re_test_key' }),
      })
    );
  });

  it('sends via Google Apps Script HTTPS relay when EMAIL_PROVIDER=apps_script', async () => {
    env.EMAIL_PROVIDER = 'apps_script';
    env.APPS_SCRIPT_URL = 'https://script.google.com/macros/s/test-deploy/exec';
    env.APPS_SCRIPT_SECRET = 'shared-secret-123';
    env.SENDER_EMAIL = 'yerosang463@gmail.com';

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true }),
    } as Response);

    const result = await sendEmail({
      to: 'teammate@example.com',
      subject: 'Join Project',
      html: '<p>Click the invite link</p>',
    });

    expect(result.emailSent).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://script.google.com/macros/s/test-deploy/exec',
      expect.objectContaining({
        method: 'POST',
        redirect: 'follow',
        body: expect.stringContaining('"secret":"shared-secret-123"'),
      })
    );
  });

  it('surfaces a helpful error if Google Apps Script Web App access is not set to Anyone', async () => {
    env.EMAIL_PROVIDER = 'apps_script';
    env.APPS_SCRIPT_URL = 'https://script.google.com/macros/s/test-deploy/exec';

    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => '<html><title>Sign in - Google Accounts</title></html>',
    } as Response);

    const result = await sendEmail({
      to: 'teammate@example.com',
      subject: 'Join Project',
      html: '<p>Click the invite link</p>',
    });

    expect(result.emailSent).toBe(false);
    expect(result.errorMessage).toContain('Who has access: Anyone');
  });
});
