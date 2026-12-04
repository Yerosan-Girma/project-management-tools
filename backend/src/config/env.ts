import path from 'path';
import dotenv from 'dotenv';
import { z } from 'zod';

// Load .env files only if NODE_ENV is not already set (e.g., by Render)
// This ensures production environment variables are not overridden
if (!process.env.NODE_ENV) {
  dotenv.config();
  dotenv.config({ path: path.resolve(__dirname, '../../.env') });
  dotenv.config({ path: path.resolve(__dirname, '../../../.env') });
}

export function tuneDatabaseUrl(raw: string): string {
  try {
    const url = new URL(raw);
    const isNeonPooler = url.hostname.includes('neon.tech') && url.hostname.includes('-pooler');
    // Neon's PgBouncer supports protocol-level prepared statements; forcing pgbouncer=true
    // causes Prisma to wrap every statement in BEGIN / DEALLOCATE ALL / COMMIT, tripling round trips.
    if (isNeonPooler && url.searchParams.get('pgbouncer') === 'true') {
      url.searchParams.delete('pgbouncer');
    }
    if (!url.searchParams.has('connection_limit')) {
      url.searchParams.set('connection_limit', '8');
    }
    if (!url.searchParams.has('pool_timeout')) {
      url.searchParams.set('pool_timeout', '20');
    }
    if (!url.searchParams.has('connect_timeout')) {
      url.searchParams.set('connect_timeout', '15');
    }
    return url.toString();
  } catch {
    return raw;
  }
}

const emptyToUndefined = (val?: string) => {
  const trimmed = val?.trim();
  return trimmed ? trimmed : undefined;
};

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.string().transform((val) => parseInt(val, 10)).default('5000'),
  APP_URL: z.string().default('https://project-management-tools-tee6.onrender.com').transform((val) => val.replace(/\/+$/, '')),
  FRONTEND_URL: z.string().default('https://project-management-tool-peach-xi.vercel.app').transform((val) => val.replace(/\/+$/, '')),

  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required').transform(tuneDatabaseUrl),
  DIRECT_URL: z.string().optional(),

  JWT_ACCESS_SECRET: z.string().min(16, 'JWT_ACCESS_SECRET must be at least 16 characters'),
  JWT_REFRESH_SECRET: z.string().min(16, 'JWT_REFRESH_SECRET must be at least 16 characters'),
  ACCESS_TOKEN_EXPIRES_IN: z.string().default('15m'),
  REFRESH_TOKEN_EXPIRES_IN: z.string().default('7d'),

  REDIS_URL: z.string().optional(),

  SMTP_HOST: z.string().optional().transform((val) => val?.trim() || 'smtp.gmail.com'),
  SMTP_PORT: z.preprocess(
    (val) => (val === undefined || val === null || String(val).trim() === '' ? '587' : String(val).trim()),
    z.string().transform((val) => parseInt(val, 10)).pipe(z.number().int().positive())
  ),
  SMTP_USER: z.string().optional().transform(emptyToUndefined),
  SMTP_PASS: z.string().optional().transform((val) => {
    const cleaned = val?.trim().replace(/\s+/g, '');
    return cleaned ? cleaned : undefined;
  }),
  SENDER_EMAIL: z.string().optional().transform(emptyToUndefined),
  BREVO_API_KEY: z.string().optional().transform(emptyToUndefined),
  APPS_SCRIPT_URL: z.string().optional().transform(emptyToUndefined),
  APPS_SCRIPT_SECRET: z.string().optional().transform(emptyToUndefined),
  MAILTRAP_TOKEN: z.string().optional().transform(emptyToUndefined),
  RESEND_API_KEY: z.string().optional().transform(emptyToUndefined),
  EMAIL_PROVIDER: z.preprocess(
    (val) => (val === undefined || val === null || String(val).trim() === '' ? 'smtp' : String(val).trim().toLowerCase()),
    z.enum(['smtp', 'brevo', 'apps_script', 'mailtrap', 'resend', 'console'])
  ),
  EMAIL_FROM: z.string().optional().transform(emptyToUndefined),

  STORAGE_ENDPOINT: z.string().optional(),
  STORAGE_BUCKET: z.string().default('teamflow-attachments'),
  STORAGE_ACCESS_KEY: z.string().optional(),
  STORAGE_SECRET_KEY: z.string().optional(),

  GOOGLE_CLIENT_ID: z.string().optional().transform((val) => {
    if (!val) return undefined;
    const match = val.match(/([0-9]+-[a-z0-9_]+\.apps\.googleusercontent\.com)/i);
    return match ? match[1].trim() : val.trim().replace(/^["']|["']$/g, '');
  }),
  GOOGLE_CLIENT_SECRET: z.string().optional().transform((val) => {
    if (!val) return undefined;
    const match = val.match(/(GOCSPX-[a-zA-Z0-9_-]+)/);
    return match ? match[1].trim() : val.trim().replace(/^["']|["']$/g, '');
  }),

  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  SLOW_QUERY_THRESHOLD_MS: z.coerce.number().int().positive().default(250),
  SLOW_REQUEST_THRESHOLD_MS: z.coerce.number().int().positive().default(1000)
});

const parseEnv = () => {
  const result = envSchema.safeParse(process.env);
  if (!result.success) {
    console.error('❌ Environment validation failed:');
    console.error(result.error.format());
    process.exit(1);
  }
  const data = result.data;
  const resolvedEmailFrom =
    data.EMAIL_FROM ||
    (data.SENDER_EMAIL ? `TeamFlow <${data.SENDER_EMAIL}>` : 'TeamFlow <noreply@teamflow.app>');

  return {
    ...data,
    EMAIL_FROM: resolvedEmailFrom,
  };
};

export const env = parseEnv();
export type Env = ReturnType<typeof parseEnv>;
