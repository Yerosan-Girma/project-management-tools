import crypto from 'crypto';
import argon2 from 'argon2';
import jwt from 'jsonwebtoken';
import { AuthRepository } from './auth.repository';
import { InvitationsRepository } from '../invitations/invitations.repository';
import { prisma } from '../../config/database';
import { InvitationStatus } from '@prisma/client';
import { env } from '../../config/env';
import { AppError, ErrorCode } from '../../utils/app-error';
import { UserStatus } from '../../constants/status';
import { sendEmail } from '../../config/email';
import { logger } from '../../utils/logger';
import { invalidateAuthUserCache } from '../../middleware/authenticate';
import {
  RegisterInput,
  LoginInput,
  ForgotPasswordInput,
  ResetPasswordInput,
  GoogleAuthInput
} from './auth.schema';

export const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19456, // 19 MiB (OWASP recommended Argon2id baseline; avoids memory/CPU thrash on 512MB containers)
  timeCost: 2,
  parallelism: 1
} as const;

export class AuthService {
  constructor(
    private readonly authRepo: AuthRepository = new AuthRepository(),
    private readonly invitationsRepo: InvitationsRepository = new InvitationsRepository()
  ) {}

  // Hash password using Argon2id
  async hashPassword(password: string): Promise<string> {
    return argon2.hash(password, ARGON2_OPTIONS);
  }

  // Verify password using Argon2id
  async verifyPassword(hash: string, plain: string): Promise<boolean> {
    try {
      return await argon2.verify(hash, plain);
    } catch {
      return false;
    }
  }

  // Hash arbitrary secret token (refresh token, reset token, verification token) using SHA-256
  hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  // Generate short-lived JWT access token
  generateAccessToken(user: { id: string; email: string; platformRole: string }, sessionId?: string): string {
    return jwt.sign(
      {
        userId: user.id,
        email: user.email,
        role: user.platformRole,
        sessionId
      },
      env.JWT_ACCESS_SECRET,
      { expiresIn: env.ACCESS_TOKEN_EXPIRES_IN as any }
    );
  }

  // Generate cryptographically random refresh token
  generateRawRefreshToken(): string {
    return crypto.randomBytes(40).toString('hex');
  }

  // Register a new user
  async register(input: RegisterInput, ip?: string, userAgent?: string) {
    const existingAny = await this.authRepo.findAnyUserByEmail(input.email);
    let user;
    const passwordHash = await this.hashPassword(input.password);

    if (existingAny) {
      if (!existingAny.deletedAt) {
        throw AppError.conflict('An account with this email address already exists.');
      }
      // Re-activate previously soft-deleted account with updated credentials
      user = await this.authRepo.updateUser(existingAny.id, {
        name: input.name,
        passwordHash,
        deletedAt: null,
        status: UserStatus.ACTIVE,
        emailVerifiedAt: new Date()
      });
    } else {
      user = await this.authRepo.createUser({
        name: input.name,
        email: input.email,
        passwordHash
      });
    }

    // Create session & tokens
    const rawRefreshToken = this.generateRawRefreshToken();
    const tokenHash = this.hashToken(rawRefreshToken);
    const family = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days

    const session = await this.authRepo.createRefreshToken({
      tokenHash,
      userId: user.id,
      family,
      expiresAt,
      ipAddress: ip,
      userAgent
    });

    const accessToken = this.generateAccessToken(user, session.id);

    // Create Email Verification Token
    const rawVerifyToken = crypto.randomBytes(32).toString('hex');
    await this.authRepo.createEmailVerificationToken({
      tokenHash: this.hashToken(rawVerifyToken),
      userId: user.id,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
    });

    // Non-blocking email sending
    const verifyUrl = `${env.FRONTEND_URL}/verify-email?token=${rawVerifyToken}`;
    sendEmail({
      to: user.email,
      subject: 'Verify your TeamFlow account',
      html: `
        <h2>Welcome to TeamFlow, ${user.name}!</h2>
        <p>Please click the link below to verify your email address:</p>
        <p><a href="${verifyUrl}">${verifyUrl}</a></p>
        <p>This link expires in 24 hours.</p>
      `
    }).then((result) => {
      if (!result.emailSent) {
        logger.warn(`Email send failed: ${result.errorMessage}`);
      }
    }).catch((err) => logger.warn(`Email send failed: ${err.message}`));

    // Process pending invitation if inviteToken is provided or if pending invitation exists for this email
    let joinedWorkspace: any = null;
    let assignedRole: string | null = null;

    let targetInvitation: any = null;
    if (input.inviteToken) {
      targetInvitation = await prisma.workspaceInvitation.findUnique({
        where: { token: input.inviteToken },
        include: { workspace: { select: { id: true, name: true, slug: true } } }
      });
    }

    if (!targetInvitation) {
      targetInvitation = await prisma.workspaceInvitation.findFirst({
        where: {
          email: user.email.toLowerCase(),
          status: InvitationStatus.PENDING,
          expiresAt: { gt: new Date() }
        },
        include: { workspace: { select: { id: true, name: true, slug: true } } }
      });
    }

    if (
      targetInvitation &&
      targetInvitation.status === InvitationStatus.PENDING &&
      new Date() <= targetInvitation.expiresAt &&
      (Boolean(input.inviteToken) || targetInvitation.email.toLowerCase() === user.email.toLowerCase())
    ) {
      // Accept invitation using repo transaction which handles WorkspaceMember AND ProjectMember enrollment
      await this.invitationsRepo.acceptInvitation(
        targetInvitation.id,
        targetInvitation.workspaceId,
        user.id,
        targetInvitation.role
      );

      await prisma.user.update({
        where: { id: user.id },
        data: { emailVerifiedAt: new Date() }
      });

      joinedWorkspace = targetInvitation.workspace;
      assignedRole = targetInvitation.projectRole || targetInvitation.role;
      user.emailVerifiedAt = new Date();

      await prisma.activityLog.create({
        data: {
          actorId: user.id,
          workspaceId: targetInvitation.workspaceId,
          resourceType: 'workspace_invitation',
          resourceId: targetInvitation.id,
          action: 'INVITATION_ACCEPTED',
          metadata: {
            userEmail: user.email,
            role: targetInvitation.role,
            projectRole: targetInvitation.projectRole || null,
            projectId: targetInvitation.projectId || null,
            flow: 'auto_registered'
          }
        }
      });

      logger.info(`🎉 User ${user.email} auto-joined workspace ${targetInvitation.workspace.name} as ${targetInvitation.projectRole || targetInvitation.role}`);
    }

    return {
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        avatarUrl: user.avatarUrl,
        platformRole: user.platformRole,
        status: user.status,
        emailVerifiedAt: user.emailVerifiedAt,
        createdAt: user.createdAt
      },
      tokens: {
        accessToken,
        refreshToken: rawRefreshToken,
        expiresIn: env.ACCESS_TOKEN_EXPIRES_IN
      },
      joinedWorkspace,
      assignedRole,
      projectId: targetInvitation?.projectId || null,
      projectRole: targetInvitation?.projectRole || null
    };
  }

  // Login
  async login(input: LoginInput, ip?: string, userAgent?: string) {
    const user = await this.authRepo.findUserByEmail(input.email);
    if (!user) {
      throw AppError.unauthenticated('Invalid email or password.');
    }

    const isValidPassword = await this.verifyPassword(user.passwordHash, input.password);
    if (!isValidPassword) {
      throw AppError.unauthenticated('Invalid email or password.');
    }

    // Transparently upgrade legacy heavier hashes to current OWASP Argon2id parameters
    // without blocking this login response (skip in test runs to avoid post-teardown DB writes).
    if (env.NODE_ENV !== 'test' && argon2.needsRehash(user.passwordHash, ARGON2_OPTIONS)) {
      void this.hashPassword(input.password)
        .then((upgradedHash) => this.authRepo.updateUser(user.id, { passwordHash: upgradedHash }))
        .catch(() => {});
    }

    if (user.status === UserStatus.SUSPENDED) {
      throw new AppError('Your account has been suspended. Please contact support.', 403, ErrorCode.FORBIDDEN);
    }

    if (user.status === UserStatus.INACTIVE) {
      throw new AppError('Your account is currently inactive. Please contact support.', 403, ErrorCode.FORBIDDEN);
    }

    // Issue tokens
    const rawRefreshToken = this.generateRawRefreshToken();
    const tokenHash = this.hashToken(rawRefreshToken);
    const family = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    const session = await this.authRepo.createRefreshToken({
      tokenHash,
      userId: user.id,
      family,
      expiresAt,
      ipAddress: ip,
      userAgent
    });

    const accessToken = this.generateAccessToken(user, session.id);

    return {
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        avatarUrl: user.avatarUrl,
        platformRole: user.platformRole,
        status: user.status,
        emailVerifiedAt: user.emailVerifiedAt,
        createdAt: user.createdAt
      },
      tokens: {
        accessToken,
        refreshToken: rawRefreshToken,
        expiresIn: env.ACCESS_TOKEN_EXPIRES_IN
      }
    };
  }

  // Google OAuth Login & Registration
  async loginWithGoogle(input: GoogleAuthInput, ip?: string, userAgent?: string) {
    let googleUser: {
      email: string;
      name: string;
      picture?: string;
      emailVerified?: boolean;
    };

    if (input.idToken) {
      // 1. Verify Google ID token via Google's tokeninfo API
      const tokenInfoUrl = `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(input.idToken)}`;
      const response = await fetch(tokenInfoUrl);
      if (!response.ok) {
        throw AppError.unauthenticated('Invalid or expired Google token.');
      }
      const data: any = await response.json();

      // Verify audience matches if GOOGLE_CLIENT_ID is configured
      const normalizeId = (val?: string) => {
        if (!val) return '';
        const match = val.match(/([0-9]+-[a-z0-9_]+\.apps\.googleusercontent\.com)/i);
        return match ? match[1].toLowerCase() : val.trim().replace(/^["']|["']$/g, '').toLowerCase();
      };

      const configuredId = normalizeId(env.GOOGLE_CLIENT_ID);
      const tokenAud = normalizeId(data.aud);
      const tokenAzp = normalizeId(data.azp);

      if (configuredId) {
        const isMatch = tokenAud === configuredId || tokenAzp === configuredId;
        if (!isMatch) {
          logger.warn(`Google token audience mismatch. Configured="${configuredId}", token.aud="${data.aud}", token.azp="${data.azp}"`);
          throw AppError.unauthenticated('Google token audience mismatch.');
        }
      }

      if (!data.email) {
        throw AppError.badRequest('No email address provided by Google account.');
      }

      googleUser = {
        email: data.email.toLowerCase(),
        name: data.name || data.email.split('@')[0],
        picture: data.picture,
        emailVerified: data.email_verified === 'true' || data.email_verified === true
      };
    } else if (input.code) {
      // 2. Exchange authorization code for tokens
      if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
        throw AppError.badRequest('Google OAuth credentials not configured on server.');
      }

      const redirectUri = input.redirectUri || `${env.FRONTEND_URL}/auth/google/callback`;

      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: input.code,
          client_id: env.GOOGLE_CLIENT_ID,
          client_secret: env.GOOGLE_CLIENT_SECRET,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code'
        })
      });

      if (!tokenRes.ok) {
        const errText = await tokenRes.text().catch(() => '');
        logger.error(`Failed to exchange Google OAuth code: ${errText}`);
        throw AppError.unauthenticated('Failed to exchange authorization code with Google.');
      }

      const tokenData: any = await tokenRes.json();
      const profileRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${tokenData.access_token}` }
      });

      if (!profileRes.ok) {
        throw AppError.unauthenticated('Failed to fetch user profile from Google.');
      }

      const profileData: any = await profileRes.json();
      googleUser = {
        email: profileData.email.toLowerCase(),
        name: profileData.name || profileData.email.split('@')[0],
        picture: profileData.picture,
        emailVerified: profileData.email_verified === true
      };
    } else {
      throw AppError.badRequest('Either idToken or authorization code is required.');
    }

    // Look up user in database
    let user = await this.authRepo.findAnyUserByEmail(googleUser.email);

    if (user) {
      if (user.status === UserStatus.SUSPENDED) {
        throw new AppError('Your account has been suspended. Please contact support.', 403, ErrorCode.FORBIDDEN);
      }
      if (user.status === UserStatus.INACTIVE) {
        throw new AppError('Your account is currently inactive. Please contact support.', 403, ErrorCode.FORBIDDEN);
      }

      // Re-activate soft-deleted account if any
      const updateData: any = {};
      if (user.deletedAt) {
        updateData.deletedAt = null;
        updateData.status = UserStatus.ACTIVE;
      }
      if (!user.avatarUrl && googleUser.picture) {
        updateData.avatarUrl = googleUser.picture;
      }
      if (!user.emailVerifiedAt && googleUser.emailVerified) {
        updateData.emailVerifiedAt = new Date();
      }

      if (Object.keys(updateData).length > 0) {
        user = await this.authRepo.updateUser(user.id, updateData);
      }
    } else {
      // Create new user with random Argon2id password hash
      const randomSecret = crypto.randomBytes(32).toString('hex');
      const passwordHash = await this.hashPassword(randomSecret);

      user = await this.authRepo.createUser({
        name: googleUser.name,
        email: googleUser.email,
        passwordHash,
        avatarUrl: googleUser.picture
      });

      if (googleUser.emailVerified) {
        user = await this.authRepo.updateUser(user.id, { emailVerifiedAt: new Date() });
      }

      // Create a default workspace for the newly registered user
      const slugBase = googleUser.name.toLowerCase().replace(/[^a-z0-9]/g, '-').slice(0, 20) || 'workspace';
      const workspaceSlug = `${slugBase}-${crypto.randomBytes(3).toString('hex')}`;

      await prisma.workspace.create({
        data: {
          name: `${googleUser.name}'s Workspace`,
          slug: workspaceSlug,
          ownerId: user.id,
          members: {
            create: {
              userId: user.id,
              role: 'OWNER'
            }
          }
        }
      });
    }

    // Check for pending invitation to auto-join
    let joinedWorkspace: any = null;
    let assignedRole: string | null = null;
    let targetInvitation: any = null;

    if (input.inviteToken) {
      targetInvitation = await prisma.workspaceInvitation.findUnique({
        where: { token: input.inviteToken },
        include: { workspace: { select: { id: true, name: true, slug: true } } }
      });
    }

    if (!targetInvitation) {
      targetInvitation = await prisma.workspaceInvitation.findFirst({
        where: {
          email: user.email.toLowerCase(),
          status: InvitationStatus.PENDING,
          expiresAt: { gt: new Date() }
        },
        include: { workspace: { select: { id: true, name: true, slug: true } } }
      });
    }

    if (
      targetInvitation &&
      targetInvitation.status === InvitationStatus.PENDING &&
      new Date() <= targetInvitation.expiresAt &&
      (Boolean(input.inviteToken) || targetInvitation.email.toLowerCase() === user.email.toLowerCase())
    ) {
      await this.invitationsRepo.acceptInvitation(
        targetInvitation.id,
        targetInvitation.workspaceId,
        user.id,
        targetInvitation.role
      );
      joinedWorkspace = targetInvitation.workspace;
      assignedRole = targetInvitation.projectRole || targetInvitation.role;
    }

    // Issue tokens
    const rawRefreshToken = this.generateRawRefreshToken();
    const tokenHash = this.hashToken(rawRefreshToken);
    const family = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    const session = await this.authRepo.createRefreshToken({
      tokenHash,
      userId: user.id,
      family,
      expiresAt,
      ipAddress: ip,
      userAgent
    });

    const accessToken = this.generateAccessToken(user, session.id);

    return {
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        avatarUrl: user.avatarUrl,
        platformRole: user.platformRole,
        status: user.status,
        emailVerifiedAt: user.emailVerifiedAt,
        createdAt: user.createdAt
      },
      tokens: {
        accessToken,
        refreshToken: rawRefreshToken,
        expiresIn: env.ACCESS_TOKEN_EXPIRES_IN
      },
      joinedWorkspace,
      assignedRole
    };
  }

  // Refresh tokens with rotation and reuse detection
  async refreshTokens(rawRefreshToken: string, ip?: string, userAgent?: string) {
    if (!rawRefreshToken) {
      throw AppError.unauthenticated('Session expired. Please log in again.');
    }

    const tokenHash = this.hashToken(rawRefreshToken);
    const existingToken = await this.authRepo.findRefreshTokenByHash(tokenHash);

    if (!existingToken) {
      throw new AppError('Invalid refresh token.', 401, ErrorCode.INVALID_TOKEN);
    }

    // Check if revoked: REUSE DETECTION!
    if (existingToken.isRevoked) {
      logger.warn(`⚠️ Revoked token reused for user ${existingToken.userId}! Revoking token family ${existingToken.family}`);
      await this.authRepo.revokeTokenFamily(existingToken.family);
      throw new AppError('Token compromise detected. Session revoked. Please log in again.', 403, ErrorCode.FORBIDDEN);
    }

    // Check expiration
    if (new Date() > existingToken.expiresAt) {
      await this.authRepo.revokeRefreshToken(existingToken.id);
      throw new AppError('Refresh token has expired. Please log in again.', 401, ErrorCode.TOKEN_EXPIRED);
    }

    const user = existingToken.user;
    if (user.status !== UserStatus.ACTIVE || user.deletedAt) {
      throw new AppError('Account is not active.', 403, ErrorCode.FORBIDDEN);
    }

    // Revoke old token
    await this.authRepo.revokeRefreshToken(existingToken.id);

    // Rotate: Issue new token in same family
    const nextRawRefreshToken = this.generateRawRefreshToken();
    const nextTokenHash = this.hashToken(nextRawRefreshToken);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    const newSession = await this.authRepo.createRefreshToken({
      tokenHash: nextTokenHash,
      userId: user.id,
      family: existingToken.family,
      expiresAt,
      ipAddress: ip,
      userAgent
    });

    const accessToken = this.generateAccessToken(user, newSession.id);

    return {
      tokens: {
        accessToken,
        refreshToken: nextRawRefreshToken,
        expiresIn: env.ACCESS_TOKEN_EXPIRES_IN
      }
    };
  }

  // Logout
  async logout(rawRefreshToken?: string, userId?: string) {
    if (rawRefreshToken) {
      const tokenHash = this.hashToken(rawRefreshToken);
      const token = await this.authRepo.findRefreshTokenByHash(tokenHash);
      if (token) {
        await this.authRepo.revokeRefreshToken(token.id);
      }
    } else if (userId) {
      await this.authRepo.revokeAllUserTokens(userId);
    }
    return true;
  }

  // Verify Email
  async verifyEmail(rawToken: string) {
    const tokenHash = this.hashToken(rawToken);
    const tokenRecord = await this.authRepo.findEmailVerificationToken(tokenHash);

    if (!tokenRecord || tokenRecord.usedAt) {
      throw AppError.badRequest('Invalid or already used verification token.');
    }

    if (new Date() > tokenRecord.expiresAt) {
      throw AppError.badRequest('Verification token has expired.');
    }

    await this.authRepo.updateUser(tokenRecord.userId, {
      emailVerifiedAt: new Date()
    });
    invalidateAuthUserCache(tokenRecord.userId);

    await this.authRepo.markEmailVerificationTokenUsed(tokenRecord.id);

    return true;
  }

  // Forgot password
  async forgotPassword(input: ForgotPasswordInput) {
    const user = await this.authRepo.findUserByEmail(input.email);
    if (!user) {
      // Return success without revealing user existence
      return true;
    }

    const rawResetToken = crypto.randomBytes(32).toString('hex');
    await this.authRepo.createPasswordResetToken({
      tokenHash: this.hashToken(rawResetToken),
      userId: user.id,
      expiresAt: new Date(Date.now() + 1 * 60 * 60 * 1000) // 1 hour
    });

    const resetUrl = `${env.FRONTEND_URL}/reset-password?token=${rawResetToken}`;
    sendEmail({
      to: user.email,
      subject: 'Reset your TeamFlow password',
      html: `
        <h2>Password Reset Request</h2>
        <p>Hello ${user.name},</p>
        <p>You requested to reset your password. Click the link below to set a new password:</p>
        <p><a href="${resetUrl}">${resetUrl}</a></p>
        <p>This link expires in 1 hour. If you did not request this, you can safely ignore this email.</p>
      `
    }).then((result) => {
      if (!result.emailSent) {
        logger.warn(`Password reset email failed: ${result.errorMessage}`);
      }
    }).catch((err) => logger.warn(`Password reset email failed: ${err.message}`));

    return true;
  }

  // Reset password
  async resetPassword(input: ResetPasswordInput) {
    const tokenHash = this.hashToken(input.token);
    const tokenRecord = await this.authRepo.findPasswordResetToken(tokenHash);

    if (!tokenRecord || tokenRecord.usedAt) {
      throw AppError.badRequest('Invalid or already used reset token.');
    }

    if (new Date() > tokenRecord.expiresAt) {
      throw AppError.badRequest('Password reset token has expired.');
    }

    const passwordHash = await this.hashPassword(input.password);

    await this.authRepo.updateUser(tokenRecord.userId, {
      passwordHash
    });
    invalidateAuthUserCache(tokenRecord.userId);

    await this.authRepo.markPasswordResetTokenUsed(tokenRecord.id);

    // Invalidate all active sessions for security
    await this.authRepo.revokeAllUserTokens(tokenRecord.userId);

    return true;
  }

  // Get current user profile
  async getCurrentUserProfile(userId: string) {
    const user = await this.authRepo.findUserById(userId);
    if (!user) {
      throw AppError.notFound('User not found.');
    }

    return {
      id: user.id,
      name: user.name,
      email: user.email,
      avatarUrl: user.avatarUrl,
      platformRole: user.platformRole,
      status: user.status,
      emailVerifiedAt: user.emailVerifiedAt,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt
    };
  }

  // List sessions
  async listSessions(userId: string, currentSessionId?: string) {
    const sessions = await this.authRepo.listUserSessions(userId);
    return sessions.map((s) => ({
      id: s.id,
      userAgent: s.userAgent || 'Unknown device',
      ipAddress: s.ipAddress || 'Unknown IP',
      createdAt: s.createdAt,
      expiresAt: s.expiresAt,
      isCurrent: s.id === currentSessionId
    }));
  }

  // Revoke session
  async revokeSession(userId: string, sessionId: string) {
    const sessions = await this.authRepo.listUserSessions(userId);
    const target = sessions.find((s) => s.id === sessionId);
    if (!target) {
      throw AppError.notFound('Session not found or already revoked.');
    }

    await this.authRepo.revokeRefreshToken(target.id);
    return true;
  }
}
