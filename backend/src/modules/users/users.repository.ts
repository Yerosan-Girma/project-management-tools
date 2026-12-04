import { prisma } from '../../config/database';
import { User, PlatformRole, UserStatus } from '@prisma/client';

export class UsersRepository {
  async findById(id: string): Promise<User | null> {
    return prisma.user.findFirst({
      where: { id, deletedAt: null }
    });
  }

  async update(id: string, data: Partial<User>): Promise<User> {
    return prisma.user.update({
      where: { id },
      data
    });
  }

  async listPlatformUsers(params?: {
    search?: string;
    role?: PlatformRole;
    status?: UserStatus;
    skip?: number;
    take?: number;
  }) {
    const where: any = { deletedAt: null };
    if (params?.role) where.platformRole = params.role;
    if (params?.status) where.status = params.status;
    if (params?.search) {
      where.OR = [
        { name: { contains: params.search, mode: 'insensitive' } },
        { email: { contains: params.search, mode: 'insensitive' } }
      ];
    }

    const [total, items] = await Promise.all([
      prisma.user.count({ where }),
      prisma.user.findMany({
        where,
        select: {
          id: true,
          name: true,
          email: true,
          avatarUrl: true,
          platformRole: true,
          status: true,
          emailVerifiedAt: true,
          createdAt: true,
          updatedAt: true,
          _count: {
            select: {
              workspaceMemberships: true,
              projectMemberships: true,
              taskAssignments: true
            }
          }
        },
        orderBy: { createdAt: 'desc' },
        skip: params?.skip || 0,
        take: params?.take || 20
      })
    ]);

    return { total, items };
  }

  async deleteUser(userId: string) {
    return prisma.$transaction(async (tx) => {
      // 1. Revoke all user tokens
      await tx.refreshToken.deleteMany({ where: { userId } });
      await tx.passwordResetToken.deleteMany({ where: { userId } });
      await tx.emailVerificationToken.deleteMany({ where: { userId } });

      // 2. Remove memberships and task assignments
      await tx.workspaceMember.deleteMany({ where: { userId } });
      await tx.projectMember.deleteMany({ where: { userId } });
      await tx.taskAssignee.deleteMany({ where: { userId } });

      // 3. Mark user as soft-deleted and suspended
      return tx.user.update({
        where: { id: userId },
        data: {
          deletedAt: new Date(),
          status: UserStatus.SUSPENDED,
          platformRole: PlatformRole.USER
        }
      });
    });
  }

  async searchUsers(query: string, currentUserId: string): Promise<Pick<User, 'id' | 'name' | 'email' | 'avatarUrl'>[]> {
    return prisma.user.findMany({
      where: {
        AND: [
          { id: { not: currentUserId } },
          { deletedAt: null },
          {
            OR: [
              { name: { contains: query, mode: 'insensitive' } },
              { email: { contains: query, mode: 'insensitive' } }
            ]
          }
        ]
      },
      select: {
        id: true,
        name: true,
        email: true,
        avatarUrl: true
      },
      take: 20
    });
  }

  async getPlatformStats() {
    const [countsRows, recentAuditLogs] = await Promise.all([
      prisma.$queryRawUnsafe<Array<{
        totalUsers: number;
        activeUsers: number;
        suspendedUsers: number;
        platformAdminsCount: number;
        totalWorkspaces: number;
        totalProjects: number;
        totalTasks: number;
      }>>(`
        SELECT
          (SELECT COUNT(*)::int FROM users WHERE "deletedAt" IS NULL) AS "totalUsers",
          (SELECT COUNT(*)::int FROM users WHERE "deletedAt" IS NULL AND status = 'ACTIVE') AS "activeUsers",
          (SELECT COUNT(*)::int FROM users WHERE "deletedAt" IS NULL AND status = 'SUSPENDED') AS "suspendedUsers",
          (SELECT COUNT(*)::int FROM users WHERE "deletedAt" IS NULL AND "platformRole" = 'PLATFORM_ADMIN') AS "platformAdminsCount",
          (SELECT COUNT(*)::int FROM workspaces WHERE "deletedAt" IS NULL) AS "totalWorkspaces",
          (SELECT COUNT(*)::int FROM projects WHERE "deletedAt" IS NULL) AS "totalProjects",
          (SELECT COUNT(*)::int FROM tasks WHERE "deletedAt" IS NULL) AS "totalTasks"
      `),
      prisma.activityLog.findMany({
        relationLoadStrategy: 'join',
        orderBy: { createdAt: 'desc' },
        take: 12,
        include: {
          actor: { select: { id: true, name: true, email: true, avatarUrl: true } }
        }
      })
    ]);

    const counts = countsRows[0] || {
      totalUsers: 0,
      activeUsers: 0,
      suspendedUsers: 0,
      platformAdminsCount: 0,
      totalWorkspaces: 0,
      totalProjects: 0,
      totalTasks: 0
    };

    return {
      ...counts,
      recentAuditLogs
    };
  }
}
