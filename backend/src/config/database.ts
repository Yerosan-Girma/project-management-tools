import { PrismaClient } from '@prisma/client';
import { performance } from 'node:perf_hooks';
import { logger } from '../utils/logger';
import { env, tuneDatabaseUrl } from './env';
import { recordDbTiming } from '../utils/request-context';

if (process.env.DATABASE_URL) {
  process.env.DATABASE_URL = tuneDatabaseUrl(process.env.DATABASE_URL);
}

const createBasePrismaClient = () => {
  const client = new PrismaClient({
    log:
      env.NODE_ENV === 'development'
        ? [
            { emit: 'event', level: 'query' },
            { emit: 'stdout', level: 'error' },
            { emit: 'stdout', level: 'warn' }
          ]
        : [{ emit: 'stdout', level: 'error' }],
    datasources: {
      db: {
        url: env.DATABASE_URL
      }
    }
  });

  // Query events are enabled only in development. Turning them on in production
  // makes Prisma serialize every statement, adding overhead on remote connections.
  if (env.NODE_ENV === 'development') {
    client.$on('query', (event) => {
      if (event.duration >= env.SLOW_QUERY_THRESHOLD_MS) {
        logger.warn(
          { durationMs: event.duration, thresholdMs: env.SLOW_QUERY_THRESHOLD_MS },
          'Slow database query'
        );
      }
    });
  }

  return client;
};

const createExtendedPrismaClient = () => {
  const base = createBasePrismaClient();
  return base.$extends({
    query: {
      $allOperations: async ({ args, query }) => {
        const startedAt = performance.now();
        try {
          return await query(args);
        } finally {
          recordDbTiming(performance.now() - startedAt);
        }
      }
    }
  });
};

type ExtendedPrismaClient = ReturnType<typeof createExtendedPrismaClient>;

declare global {
  var prismaGlobal: undefined | ExtendedPrismaClient;
}

export const prisma: ExtendedPrismaClient = globalThis.prismaGlobal ?? createExtendedPrismaClient();

if (env.NODE_ENV !== 'production') {
  globalThis.prismaGlobal = prisma;
}

export async function connectDatabase(): Promise<void> {
  try {
    await prisma.$connect();
    logger.info('🐘 Connected to PostgreSQL database via Prisma ORM successfully.');
  } catch (error: any) {
    logger.error(`❌ Failed to connect to PostgreSQL: ${error.message}`);
    process.exit(1);
  }
}

export async function disconnectDatabase(): Promise<void> {
  try {
    await prisma.$disconnect();
    logger.info('🐘 Disconnected from PostgreSQL database.');
  } catch (error: any) {
    logger.error(`❌ Error disconnecting Prisma: ${error.message}`);
  }
}
