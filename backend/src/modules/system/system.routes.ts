import { Router } from 'express';
import { SystemController } from './system.controller';
import { authenticate } from '../../middleware/authenticate';
import { requirePlatformRole } from '../../middleware/authorize';
import { PlatformRole } from '../../constants/roles';
import { asyncHandler } from '../../utils/async-handler';

const router = Router();
const controller = new SystemController();

// Public health check
router.get('/health', asyncHandler(controller.health));

// One round trip for the shell + dashboard (workspaces, stats, tasks, projects, activity)
router.get('/bootstrap', authenticate, asyncHandler(controller.bootstrap));

// Admin-only rolling endpoint & DB timing telemetry
router.get(
  '/metrics',
  authenticate,
  requirePlatformRole(PlatformRole.PLATFORM_ADMIN),
  asyncHandler(controller.metrics)
);

// Authenticated system checks
router.get('/email-config', authenticate, asyncHandler(controller.emailConfig));
router.post('/test-email', authenticate, asyncHandler(controller.testEmail));

export default router;
