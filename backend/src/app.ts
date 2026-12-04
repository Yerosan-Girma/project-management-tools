import crypto from 'crypto';
import express, { Application, Request, Response } from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import compression from 'compression';
import pinoHttp from 'pino-http';
import swaggerUi from 'swagger-ui-express';
import { corsMiddleware } from './config/cors';
import { logger } from './utils/logger';
import { env } from './config/env';
import { generalLimiter } from './middleware/rate-limiter';
import { notFoundHandler } from './middleware/not-found';
import { errorHandler } from './middleware/error-handler';
import { openApiSpec } from './docs/openapi';
import { requestContextStorage } from './utils/request-context';
import { recordRequestMetrics } from './utils/metrics';

// Route imports
import authRoutes from './modules/auth/auth.routes';
import usersRoutes from './modules/users/users.routes';
import workspacesRoutes from './modules/workspaces/workspaces.routes';
import invitationsRoutes from './modules/invitations/invitations.routes';
import projectsRoutes from './modules/projects/projects.routes';
import boardsRoutes from './modules/boards/boards.routes';
import columnsRoutes from './modules/columns/columns.routes';
import tasksRoutes from './modules/tasks/tasks.routes';
import labelsRoutes from './modules/labels/labels.routes';
import commentsRoutes from './modules/comments/comments.routes';
import notificationsRoutes from './modules/notifications/notifications.routes';
import activitiesRoutes from './modules/activities/activities.routes';
import analyticsRoutes from './modules/analytics/analytics.routes';
import contactRoutes from './modules/contact/contact.routes';
import systemRoutes from './modules/system/system.routes';

export function createApp(): Application {
  const app = express();

  // 0. Trust proxy headers for Render/Cloudflare (required for rate limiter to work correctly)
  // In production, trust the proxy chain (Render + Cloudflare)
  app.set('trust proxy', env.NODE_ENV === 'production' ? 2 : false);

  // 1. Security HTTP Headers
  app.use(
    helmet({
      contentSecurityPolicy: env.NODE_ENV === 'production' ? undefined : false
    })
  );

  // 2. Strict CORS
  app.use(corsMiddleware);

  // 2.1 HTTP Response Compression (Gzip/Deflate)
  app.use(compression());

  // 3. Body & Cookie Parsing
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));
  app.use(cookieParser());

  // 4. Performance Monitoring: Request ID, AsyncLocalStorage DB timing, Server-Timing, and Metrics
  app.use((req, res, next) => {
    const incomingId = req.headers['x-request-id'];
    const requestId =
      typeof incomingId === 'string' && incomingId.trim().length > 0 && incomingId.length <= 64
        ? incomingId.trim()
        : crypto.randomUUID();

    const perfCtx = {
      requestId,
      startedAt: performance.now(),
      dbDurationMs: 0,
      dbQueryCount: 0
    };

    res.setHeader('X-Request-Id', requestId);

    const originalSend = res.send;
    res.send = function (body) {
      if (!res.headersSent) {
        const durationMs = (performance.now() - perfCtx.startedAt).toFixed(1);
        const timingParts = [`app;dur=${durationMs};desc="App Server Response"`];
        if (perfCtx.dbQueryCount > 0) {
          timingParts.push(
            `db;dur=${perfCtx.dbDurationMs.toFixed(1)};desc="DB (${perfCtx.dbQueryCount} q)"`
          );
        }
        res.setHeader('Server-Timing', timingParts.join(', '));
      }
      return originalSend.call(this, body);
    };

    res.on('finish', () => {
      const durationMs = Math.round(performance.now() - perfCtx.startedAt);
      const dbDurationMs = Math.round(perfCtx.dbDurationMs * 10) / 10;
      recordRequestMetrics({
        method: req.method,
        path: req.baseUrl ? `${req.baseUrl}${req.path}` : req.path,
        statusCode: res.statusCode,
        durationMs,
        dbDurationMs,
        dbQueryCount: perfCtx.dbQueryCount,
        slowThresholdMs: env.SLOW_REQUEST_THRESHOLD_MS
      });

      if (durationMs >= env.SLOW_REQUEST_THRESHOLD_MS && env.NODE_ENV !== 'test') {
        logger.warn(
          {
            requestId,
            method: req.method,
            path: req.path,
            statusCode: res.statusCode,
            durationMs,
            dbDurationMs,
            dbQueryCount: perfCtx.dbQueryCount
          },
          'Slow HTTP request'
        );
      }
    });

    requestContextStorage.run(perfCtx, () => next());
  });

  // 4.1 Structured Request Logging (skip in test environment)
  if (env.NODE_ENV !== 'test') {
    app.use(
      pinoHttp({
        logger,
        genReqId: () => requestContextStorage.getStore()?.requestId || crypto.randomUUID(),
        customSuccessObject: (_req, _res, val) => {
          const ctx = requestContextStorage.getStore();
          return ctx
            ? {
                ...val,
                requestId: ctx.requestId,
                dbQueries: ctx.dbQueryCount,
                dbDurationMs: Math.round(ctx.dbDurationMs * 10) / 10
              }
            : val;
        },
        customErrorObject: (_req, _res, _err, val) => {
          const ctx = requestContextStorage.getStore();
          return ctx
            ? {
                ...val,
                requestId: ctx.requestId,
                dbQueries: ctx.dbQueryCount,
                dbDurationMs: Math.round(ctx.dbDurationMs * 10) / 10
              }
            : val;
        },
        customLogLevel: (_req, res, error) => {
          if (error || res.statusCode >= 500) return 'error';
          if (res.statusCode >= 400) return 'warn';
          return 'info';
        },
        autoLogging: {
          ignore: (req) => req.url === '/health' || Boolean(req.url?.startsWith('/api/docs'))
        },
        serializers: {
          req: (req) => ({ method: req.method, path: req.url?.split('?')[0] }),
          res: (res) => ({ statusCode: res.statusCode })
        }
      })
    );
  }

  // 5. General Rate Limiter (skip in test environment)
  if (env.NODE_ENV !== 'test') {
    app.use('/api', generalLimiter);
  }

  // 6. Swagger API Documentation
  app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));
  app.get('/api/docs.json', (_req: Request, res: Response) => {
    res.json(openApiSpec);
  });

  // 7. Health Check
  app.get('/health', (_req: Request, res: Response) => {
    res.status(200).json({
      status: 'healthy',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      environment: env.NODE_ENV
    });
  });

  // 8. REST API v1 Routes
  app.use('/api/v1/auth', authRoutes);
  app.use('/api/v1/users', usersRoutes);
  app.use('/api/v1/workspaces', workspacesRoutes);
  app.use('/api/v1/invitations', invitationsRoutes);
  app.use('/api/v1/projects', projectsRoutes);
  app.use('/api/v1/boards', boardsRoutes);
  app.use('/api/v1/columns', columnsRoutes);
  app.use('/api/v1/tasks', tasksRoutes);
  app.use('/api/v1/labels', labelsRoutes);
  app.use('/api/v1', commentsRoutes); // Handles /api/v1/tasks/:taskId/comments and /api/v1/comments/:commentId
  app.use('/api/v1/notifications', notificationsRoutes);
  app.use('/api/v1/activities', activitiesRoutes);
  app.use('/api/v1/analytics', analyticsRoutes);
  app.use('/api/v1/contact', contactRoutes);
  app.use('/api/v1/system', systemRoutes);

  // 9. 404 Handler
  app.use(notFoundHandler);

  // 10. Centralized Error Handler
  app.use(errorHandler);

  return app;
}
