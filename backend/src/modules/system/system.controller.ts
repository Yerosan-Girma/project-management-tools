import { Request, Response } from 'express';
import { prisma } from '../../config/database';
import { env } from '../../config/env';
import { getEmailTransporter, isSmtpRelayLogin, resolveEmailSender } from '../../config/email';
import { ApiResponse } from '../../utils/api-response';
import { BootstrapService } from './bootstrap.service';
import { getMetricsSnapshot } from '../../utils/metrics';

export class SystemController {
  constructor(private readonly bootstrapService: BootstrapService = new BootstrapService()) {}

  metrics = async (_req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Performance metrics snapshot.', getMetricsSnapshot());
  };

  bootstrap = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : undefined;
    const data = await this.bootstrapService.load(
      req.user!.id,
      req.user!.email,
      req.user!.role,
      workspaceId
    );
    ApiResponse.success(res, 'Application bootstrap loaded.', data);
  };

  health = async (req: Request, res: Response): Promise<void> => {
    try {
      // Check database
      await prisma.$queryRaw`SELECT 1`;
      const dbStatus = 'healthy';

      ApiResponse.success(res, 'System is healthy', {
        status: 'ok',
        database: dbStatus,
        environment: env.NODE_ENV,
        timestamp: new Date().toISOString(),
      });
    } catch (error: any) {
      ApiResponse.error(res, 'System unhealthy', 500, 'INTERNAL_SERVER_ERROR', {
        status: 'error',
        database: 'unhealthy',
        error: error.message,
      });
    }
  };

  emailConfig = async (req: Request, res: Response): Promise<void> => {
    try {
      const transporter = getEmailTransporter();
      const sender = resolveEmailSender();
      const usesHttpApi =
        env.EMAIL_PROVIDER === 'mailtrap' ||
        env.EMAIL_PROVIDER === 'brevo' ||
        env.EMAIL_PROVIDER === 'apps_script' ||
        env.EMAIL_PROVIDER === 'resend' ||
        (env.EMAIL_PROVIDER === 'smtp' && Boolean(env.BREVO_API_KEY?.trim() || env.SMTP_PASS?.trim().startsWith('xkeysib-')));

      ApiResponse.success(res, 'Email configuration status', {
        email_provider: env.EMAIL_PROVIDER,
        apps_script_url: env.APPS_SCRIPT_URL ? 'SET' : 'NOT SET',
        apps_script_secret: env.APPS_SCRIPT_SECRET ? 'SET' : 'NOT SET',
        smtp_host: env.SMTP_HOST,
        smtp_port: env.SMTP_PORT,
        smtp_user: env.SMTP_USER ? 'SET' : 'NOT SET',
        smtp_pass: env.SMTP_PASS ? 'SET' : 'NOT SET',
        brevo_api_key: env.BREVO_API_KEY ? 'SET' : 'NOT SET',
        resend_api_key: env.RESEND_API_KEY ? 'SET' : 'NOT SET',
        sender_email: env.SENDER_EMAIL || null,
        mailtrap_token: env.MAILTRAP_TOKEN ? 'SET' : 'NOT SET',
        email_from: env.EMAIL_FROM,
        resolved_sender: `${sender.name} <${sender.address}>`,
        transporter_type: usesHttpApi ? 'http-api' : transporter ? 'configured' : 'not configured',
        environment: env.NODE_ENV,
      });
    } catch (error: any) {
      ApiResponse.error(res, 'Failed to check email configuration', 500, 'INTERNAL_SERVER_ERROR', {
        error: error.message,
      });
    }
  };

  testEmail = async (req: Request, res: Response): Promise<void> => {
    try {
      const { sendEmail } = await import('../../config/email');
      const sender = resolveEmailSender();
      const defaultRecipient =
        sender.address !== 'noreply@teamflow.app'
          ? sender.address
          : (!isSmtpRelayLogin(env.SMTP_USER) && env.SMTP_USER) || 'yerosang463@gmail.com';
      const targetEmail = req.body.to || defaultRecipient;

      const result = await sendEmail({
        to: targetEmail,
        subject: 'TeamFlow Email Test',
        text: 'This is a test email from TeamFlow.',
        html: `
          <div style="font-family: Arial, sans-serif; padding: 20px;">
            <h1 style="color: #4f46e5;">TeamFlow Email Test</h1>
            <p>This is a test email from TeamFlow.</p>
            <p>Timestamp: ${new Date().toISOString()}</p>
            <p>Environment: ${env.NODE_ENV}</p>
          </div>
        `,
      });

      if (result.emailSent) {
        ApiResponse.success(res, 'Email sent successfully', {
          sent: true,
          to: targetEmail,
        });
      } else {
        ApiResponse.error(res, 'Email failed to send', 500, 'EMAIL_SEND_FAILED', {
          sent: false,
          error: result.errorMessage,
        });
      }
    } catch (error: any) {
      ApiResponse.error(res, 'Email test failed', 500, 'INTERNAL_SERVER_ERROR', {
        error: error.message,
      });
    }
  };
}
