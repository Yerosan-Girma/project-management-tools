import crypto from 'crypto';
import { InvitationsRepository } from './invitations.repository';
import { prisma } from '../../config/database';
import { AppError } from '../../utils/app-error';
import { InvitationDeliveryStatus, InvitationStatus } from '@prisma/client';
import { WorkspaceRole, PlatformRole, ProjectRole } from '../../constants/roles';
import { sendEmail } from '../../config/email';
import { env } from '../../config/env';
import { logger } from '../../utils/logger';
import { InviteMemberInput } from './invitations.schema';
import { authorizationService } from '../authorization/authorization.service';
import { NotificationJob } from '../../jobs/notification.job';
import { NotificationType } from '../../constants/status';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderInvitationEmailHtml(params: {
  subtitle: string;
  heading: string;
  bodyHtml: string;
  ctaLabel: string;
  ctaUrl: string;
  footerNoteHtml: string;
}): string {
  const safeSubtitle = escapeHtml(params.subtitle);
  const safeHeading = escapeHtml(params.heading);
  const safeCtaLabel = escapeHtml(params.ctaLabel);
  const safeCtaUrl = escapeHtml(params.ctaUrl);

  return `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 32px 24px; border: 1px solid #e2e8f0; border-radius: 12px; background-color: #ffffff;">
      <div style="text-align: center; margin-bottom: 24px;">
        <h1 style="color: #4f46e5; margin: 0; font-size: 24px; font-weight: 700;">TeamFlow</h1>
        <p style="color: #64748b; font-size: 14px; margin-top: 4px;">${safeSubtitle}</p>
      </div>
      <div style="border-top: 1px solid #f1f5f9; padding-top: 20px;">
        <h2 style="color: #1e293b; font-size: 18px; margin-bottom: 12px;">${safeHeading}</h2>
        ${params.bodyHtml}
        <div style="text-align: center; margin-bottom: 28px;">
          <a href="${safeCtaUrl}" style="background-color: #4f46e5; color: #ffffff; padding: 12px 28px; border-radius: 8px; text-decoration: none; font-weight: 600; font-size: 15px; display: inline-block;">
            ${safeCtaLabel}
          </a>
        </div>
        <p style="color: #94a3b8; font-size: 12px; line-height: 1.4; border-top: 1px solid #f1f5f9; padding-top: 16px;">
          Or paste this link into your browser:<br/>
          <a href="${safeCtaUrl}" style="color: #6366f1; word-break: break-all;">${safeCtaUrl}</a>
        </p>
        <p style="color: #94a3b8; font-size: 12px; margin-top: 8px;">
          ${params.footerNoteHtml}
        </p>
      </div>
    </div>
  `;
}

export class InvitationsService {
  constructor(private readonly invitationsRepo: InvitationsRepository = new InvitationsRepository()) {}

  private async updateDeliveryStatus(
    invitationId: string,
    emailSent: boolean,
    errorMessage?: string
  ) {
    const updateData = emailSent
      ? {
          deliveryStatus: InvitationDeliveryStatus.SENT,
          lastSentAt: new Date(),
          emailError: null,
          retryCount: { increment: 1 },
        }
      : {
          deliveryStatus: InvitationDeliveryStatus.FAILED,
          emailError: errorMessage || 'Email delivery failed.',
          retryCount: { increment: 1 },
        };

    return this.invitationsRepo.updateInvitation(invitationId, updateData);
  }

  private async deliverAndTrackInvitationEmail<T extends { id: string }>(
    invitation: T,
    dispatchFn: () => Promise<{ emailSent: boolean; errorMessage?: string }>
  ) {
    try {
      const { emailSent, errorMessage } = await dispatchFn();
      const updated = await this.updateDeliveryStatus(invitation.id, emailSent, errorMessage).catch(() => null);
      return {
        ...(updated || invitation),
        deliveryStatus:
          updated?.deliveryStatus ||
          (emailSent ? InvitationDeliveryStatus.SENT : InvitationDeliveryStatus.FAILED),
        emailError: updated ? updated.emailError : emailSent ? null : errorMessage || null,
        emailSent,
      };
    } catch (err: any) {
      const errorMessage = err?.message || 'Unknown email dispatch error';
      logger.warn(`Invitation email dispatch error: ${errorMessage}`);
      const updated = await this.updateDeliveryStatus(invitation.id, false, errorMessage).catch(() => null);
      return {
        ...(updated || invitation),
        deliveryStatus: updated?.deliveryStatus || InvitationDeliveryStatus.FAILED,
        emailError: updated ? updated.emailError : errorMessage,
        emailSent: false,
      };
    }
  }

  async inviteMember(
    workspaceId: string,
    inviterId: string,
    input: InviteMemberInput
  ) {
    const cleanEmail = input.email.trim().toLowerCase();

    // 1. Parallelize workspace, inviter, target user, and pending invitation lookups (1 round trip)
    const [workspace, inviterMember, inviterUser, existingUser, pendingInvitation] = await Promise.all([
      prisma.workspace.findUnique({
        where: { id: workspaceId, deletedAt: null },
        select: { id: true, name: true }
      }),
      prisma.workspaceMember.findUnique({
        where: {
          workspaceId_userId: { workspaceId, userId: inviterId }
        },
        select: { role: true }
      }),
      prisma.user.findUnique({
        where: { id: inviterId },
        select: { platformRole: true }
      }),
      prisma.user.findUnique({
        where: { email: cleanEmail },
        select: {
          id: true,
          email: true,
          name: true,
          workspaceMemberships: {
            where: { workspaceId },
            select: { id: true }
          }
        }
      }),
      this.invitationsRepo.findPendingInvitation(workspaceId, cleanEmail)
    ]);

    if (!workspace) {
      throw AppError.notFound('Workspace not found.');
    }

    // 2. Check inviter's role & permissions guardrail
    const isPlatformAdmin = inviterUser?.platformRole === PlatformRole.PLATFORM_ADMIN;
    authorizationService.canInviteWithRole({
      operatorRole: (inviterMember?.role as WorkspaceRole) || WorkspaceRole.GUEST,
      invitedRole: input.role as WorkspaceRole,
      isPlatformAdmin,
    });

    // 3. Check if user is already a member
    if (existingUser && existingUser.workspaceMemberships.length > 0) {
      throw AppError.conflict('User is already a member of this workspace.');
    }

    // 4. Handle existing pending invitation - refresh token and resend email
    if (pendingInvitation) {
      const token = crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days

      const updatedInvitation = await this.invitationsRepo.updateInvitation(pendingInvitation.id, {
        inviterId,
        role: input.role as any,
        token,
        expiresAt,
        status: InvitationStatus.PENDING,
        deliveryStatus: InvitationDeliveryStatus.RETRYING,
      });

      const [trackedInvitation] = await Promise.all([
        this.deliverAndTrackInvitationEmail(updatedInvitation, () =>
          this.dispatchInvitationEmail(workspace.name, cleanEmail, input.role, token)
        ),
        existingUser
          ? NotificationJob.createAndDispatch({
              recipientId: existingUser.id,
              type: NotificationType.WORKSPACE_INVITATION,
              title: `Workspace Invitation: ${workspace.name}`,
              message: `You were invited to join workspace "${workspace.name}" as ${input.role}.`,
              resourceType: 'invitation',
              resourceId: token,
            }).catch(() => {})
          : Promise.resolve(),
        authorizationService.recordAuditLog({
          actorId: inviterId,
          workspaceId,
          resourceType: 'workspace_invitation',
          resourceId: updatedInvitation.id,
          action: 'INVITATION_RESENT',
          metadata: {
            inviteeEmail: cleanEmail,
            assignedRole: input.role,
          },
        }).catch(() => {}),
      ]);

      logger.info(`📧 Pending invitation refreshed for ${cleanEmail} in workspace ${workspace.name} (emailSent=${trackedInvitation.emailSent})`);

      return trackedInvitation;
    }

    // 5. Generate secure token & create invitation
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days

    const invitation = await this.invitationsRepo.createInvitation({
      workspaceId,
      inviterId,
      email: cleanEmail,
      role: input.role as any,
      token,
      expiresAt,
    });

    // 6. Dispatch email, in-app notification, and audit log concurrently
    const [trackedInvitation] = await Promise.all([
      this.deliverAndTrackInvitationEmail(invitation, () =>
        this.dispatchInvitationEmail(workspace.name, cleanEmail, input.role, token)
      ),
      existingUser
        ? NotificationJob.createAndDispatch({
            recipientId: existingUser.id,
            type: NotificationType.WORKSPACE_INVITATION,
            title: `Workspace Invitation: ${workspace.name}`,
            message: `You have been invited to join workspace "${workspace.name}" as ${input.role}.`,
            resourceType: 'invitation',
            resourceId: token,
          }).catch(() => {})
        : Promise.resolve(),
      authorizationService.recordAuditLog({
        actorId: inviterId,
        workspaceId,
        resourceType: 'workspace_invitation',
        resourceId: invitation.id,
        action: 'INVITATION_SENT',
        metadata: {
          inviteeEmail: cleanEmail,
          assignedRole: input.role,
        },
      }).catch(() => {}),
    ]);

    return trackedInvitation;
  }

  private async dispatchInvitationEmail(
    workspaceName: string,
    email: string,
    role: string,
    token: string
  ): Promise<{ emailSent: boolean; errorMessage?: string }> {
    const inviteUrl = `${env.FRONTEND_URL}/invitations/${token}`;
    const safeWorkspaceName = escapeHtml(workspaceName);
    const safeRole = escapeHtml(role);
    const textContent = `You have been invited to join ${workspaceName} as ${role} on TeamFlow.\n\nClick the link below to accept your invitation and join the team:\n${inviteUrl}\n\nThis invitation link expires in 7 days. If you did not expect this email, you can safely ignore it.`;

    try {
      const result = await sendEmail({
        to: email,
        subject: `You've been invited to join ${workspaceName} as ${role} on TeamFlow`,
        text: textContent,
        category: 'workspace_invitation',
        html: renderInvitationEmailHtml({
          subtitle: 'Collaborative Workspace Platform',
          heading: "You've Been Invited!",
          ctaLabel: 'Accept Invitation & Join',
          ctaUrl: inviteUrl,
          bodyHtml: `
            <p style="color: #475569; font-size: 15px; line-height: 1.5; margin-bottom: 16px;">
              You have been invited to join <strong>${safeWorkspaceName}</strong> with the role of
              <span style="background-color: #e0e7ff; color: #3730a3; padding: 2px 8px; border-radius: 4px; font-weight: 600; font-size: 13px;">${safeRole}</span>.
            </p>
            <p style="color: #475569; font-size: 14px; line-height: 1.5; margin-bottom: 24px;">
              As an invited member, you'll be able to collaborate on projects, track tasks, and participate in team boards.
            </p>
          `,
          footerNoteHtml: 'This invitation link expires in 7 days. If you did not expect this email, you can safely ignore it.',
        }),
      });
      return result;
    } catch (err: any) {
      const errorMessage = err.message || 'Unknown error';
      logger.warn(`Invitation email send failed: ${errorMessage}`);
      return { emailSent: false, errorMessage };
    }
  }

  private async dispatchProjectInvitationEmail(
    workspaceName: string,
    projectName: string,
    email: string,
    projectRole: string,
    token: string
  ): Promise<{ emailSent: boolean; errorMessage?: string }> {
    const inviteUrl = `${env.FRONTEND_URL}/invitations/${token}`;
    const safeWorkspaceName = escapeHtml(workspaceName);
    const safeProjectName = escapeHtml(projectName);
    const safeProjectRole = escapeHtml(projectRole);
    const textContent = `You have been invited to collaborate on the project "${projectName}" inside the "${workspaceName}" workspace as a ${projectRole} on TeamFlow.\n\nClick the link below to accept your project invitation and join the board:\n${inviteUrl}\n\nThis invitation link expires in 7 days. If you did not expect this email, you can safely ignore it.`;

    try {
      const result = await sendEmail({
        to: email,
        subject: `You've been invited to project "${projectName}" on TeamFlow`,
        text: textContent,
        category: 'project_invitation',
        html: renderInvitationEmailHtml({
          subtitle: 'Project Deliverables & Kanban',
          heading: "You've Been Invited to a Project!",
          ctaLabel: 'Accept Project Invitation & Join',
          ctaUrl: inviteUrl,
          bodyHtml: `
            <p style="color: #475569; font-size: 15px; line-height: 1.5; margin-bottom: 16px;">
              You have been invited to join the project <strong>${safeProjectName}</strong> inside the <strong>${safeWorkspaceName}</strong> workspace with the role of
              <span style="background-color: #e0e7ff; color: #3730a3; padding: 2px 8px; border-radius: 4px; font-weight: 600; font-size: 13px;">${safeProjectRole}</span>.
            </p>
            <p style="color: #475569; font-size: 14px; line-height: 1.5; margin-bottom: 24px;">
              As a project collaborator, you can manage tasks, organize cards on the Kanban board, and collaborate directly with your team.
            </p>
          `,
          footerNoteHtml: 'This invitation link expires in 7 days. If you did not expect this email, you can safely ignore it.',
        }),
      });
      return result;
    } catch (err: any) {
      const errorMessage = err.message || 'Unknown error';
      logger.warn(`Project invitation email send failed: ${errorMessage}`);
      return { emailSent: false, errorMessage };
    }
  }

  private async dispatchProjectAddedEmail(
    workspaceName: string,
    projectName: string,
    email: string,
    projectRole: string,
    projectId: string
  ): Promise<{ emailSent: boolean; errorMessage?: string }> {
    const projectUrl = `${env.FRONTEND_URL}/projects/${projectId}`;
    const safeWorkspaceName = escapeHtml(workspaceName);
    const safeProjectName = escapeHtml(projectName);
    const safeProjectRole = escapeHtml(projectRole);
    const textContent = `You have been added directly to project "${projectName}" inside the "${workspaceName}" workspace as a ${projectRole} on TeamFlow.\n\nOpen your project board now:\n${projectUrl}\n\nSince you are already a member of this workspace, your access has been granted immediately!`;

    try {
      const result = await sendEmail({
        to: email,
        subject: `You've been added to project "${projectName}" on TeamFlow`,
        text: textContent,
        category: 'project_member_added',
        html: renderInvitationEmailHtml({
          subtitle: 'Project Deliverables & Kanban',
          heading: "You've Been Added to a Project!",
          ctaLabel: 'Go to Project Board',
          ctaUrl: projectUrl,
          bodyHtml: `
            <p style="color: #475569; font-size: 15px; line-height: 1.5; margin-bottom: 16px;">
              You have been added to the project <strong>${safeProjectName}</strong> in workspace <strong>${safeWorkspaceName}</strong> as a
              <span style="background-color: #e0e7ff; color: #3730a3; padding: 2px 8px; border-radius: 4px; font-weight: 600; font-size: 13px;">${safeProjectRole}</span>.
            </p>
            <p style="color: #475569; font-size: 14px; line-height: 1.5; margin-bottom: 24px;">
              Because you are already a member of this workspace, your access has been granted immediately. You can view tasks and start collaborating right away!
            </p>
          `,
          footerNoteHtml: 'If you did not expect this notification, please check with your workspace administrator.',
        }),
      });
      return result;
    } catch (err: any) {
      const errorMessage = err.message || 'Unknown error';
      logger.warn(`Project added notification email send failed: ${errorMessage}`);
      return { emailSent: false, errorMessage };
    }
  }

  async listWorkspaceInvitations(workspaceId: string) {
    return this.invitationsRepo.listWorkspaceInvitations(workspaceId);
  }

  async getInvitationByToken(token: string) {
    const invitation = await this.invitationsRepo.findByToken(token);
    if (!invitation) {
      throw AppError.notFound('Invitation not found.');
    }

    if (invitation.status !== InvitationStatus.PENDING) {
      throw AppError.badRequest(`Invitation has already been ${invitation.status.toLowerCase()}.`);
    }

    if (new Date() > invitation.expiresAt) {
      throw AppError.badRequest('This invitation has expired.');
    }

    return invitation;
  }

  async acceptInvitation(token: string, userId: string, userEmail: string) {
    const invitation = await this.getInvitationByToken(token);

    if (invitation.email.toLowerCase() !== userEmail.toLowerCase()) {
      throw AppError.forbidden('This invitation was sent to a different email address.');
    }

    // Accept invitation and grant membership to the authenticated user holding the valid token
    const membership = await this.invitationsRepo.acceptInvitation(
      invitation.id,
      invitation.workspaceId,
      userId,
      invitation.role
    );

    // Record Audit Log with complete attribution
    await authorizationService.recordAuditLog({
      actorId: userId,
      workspaceId: invitation.workspaceId,
      resourceType: 'workspace_invitation',
      resourceId: invitation.id,
      action: 'INVITATION_ACCEPTED',
      metadata: {
        invitedEmail: invitation.email,
        acceptedByEmail: userEmail,
        role: invitation.role,
        emailMatched: invitation.email.toLowerCase() === userEmail.toLowerCase(),
      },
    });

    logger.info(
      `🎉 User ${userEmail} accepted invitation (sent to ${invitation.email}) for workspace ${invitation.workspaceId} as ${invitation.role}`
    );

    // Mark corresponding in-app invitation notification as read
    await prisma.notification.updateMany({
      where: {
        recipientId: userId,
        resourceType: 'invitation',
        resourceId: token,
      },
      data: {
        isRead: true,
        readAt: new Date(),
      },
    }).catch(() => {});

    return membership;
  }

  async rejectInvitation(token: string) {
    const invitation = await this.getInvitationByToken(token);
    await this.invitationsRepo.rejectInvitation(invitation.id);

    // Mark corresponding in-app invitation notification as read
    await prisma.notification.updateMany({
      where: {
        resourceType: 'invitation',
        resourceId: token,
      },
      data: {
        isRead: true,
        readAt: new Date(),
      },
    }).catch(() => {});

    return true;
  }

  async cancelInvitation(invitationId: string, workspaceId: string, operatorUserId?: string) {
    await this.invitationsRepo.cancelInvitation(invitationId);

    if (operatorUserId) {
      await authorizationService.recordAuditLog({
        actorId: operatorUserId,
        workspaceId,
        resourceType: 'workspace_invitation',
        resourceId: invitationId,
        action: 'INVITATION_CANCELLED',
      });
    }

    return true;
  }

  async resendInvitation(workspaceId: string, invitationId: string, operatorUserId: string) {
    const invitation = await this.invitationsRepo.findById(invitationId);
    if (!invitation || invitation.workspaceId !== workspaceId) {
      throw AppError.notFound('Invitation not found.');
    }

    if (invitation.status !== InvitationStatus.PENDING) {
      throw AppError.badRequest(`Cannot resend an invitation that is ${invitation.status.toLowerCase()}.`);
    }

    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days

    const updatedInvitation = await this.invitationsRepo.updateInvitation(invitationId, {
      inviterId: operatorUserId,
      token,
      expiresAt,
      status: InvitationStatus.PENDING,
      deliveryStatus: InvitationDeliveryStatus.RETRYING,
    });

    const [trackedInvitation] = await Promise.all([
      this.deliverAndTrackInvitationEmail(updatedInvitation, () =>
        this.dispatchInvitationEmail(
          invitation.workspace.name,
          invitation.email,
          invitation.role,
          token
        )
      ),
      authorizationService.recordAuditLog({
        actorId: operatorUserId,
        workspaceId,
        resourceType: 'workspace_invitation',
        resourceId: invitationId,
        action: 'INVITATION_RESENT',
        metadata: {
          inviteeEmail: invitation.email,
          assignedRole: invitation.role,
        },
      }).catch(() => {}),
    ]);

    logger.info(`📧 Invitation resend processed for ${invitation.email} in workspace ${invitation.workspace.name} (emailSent=${trackedInvitation.emailSent})`);
    return trackedInvitation;
  }

  async inviteProjectMember(
    projectId: string,
    inviterId: string,
    input: { email: string; role: ProjectRole }
  ) {
    const cleanEmail = input.email.trim().toLowerCase();

    const project = await prisma.project.findUnique({
      where: { id: projectId, deletedAt: null },
      include: {
        workspace: { select: { id: true, name: true, deletedAt: true } },
      },
    });
    if (!project || project.workspace.deletedAt) {
      throw AppError.notFound('Project not found.');
    }

    const workspaceId = project.workspaceId;

    // Check permissions
    const inviterUser = await prisma.user.findUnique({ where: { id: inviterId } });
    const isPlatformAdmin = inviterUser?.platformRole === PlatformRole.PLATFORM_ADMIN;

    const { allowed } = await authorizationService.hasProjectPermission(
      inviterId,
      projectId,
      'project:members:manage',
      isPlatformAdmin
    );
    if (!allowed) {
      throw AppError.forbidden('You do not have permission to invite members to this project.');
    }

    // Check if user is already a project member
    const existingUser = await prisma.user.findUnique({
      where: { email: cleanEmail },
    });
    if (existingUser) {
      const existingProjectMember = await prisma.projectMember.findUnique({
        where: {
          projectId_userId: { projectId, userId: existingUser.id },
        },
      });
      if (existingProjectMember) {
        throw AppError.conflict('User is already a member of this project.');
      }

      // Check if user is already a member of this workspace
      const existingWorkspaceMember = await prisma.workspaceMember.findUnique({
        where: {
          workspaceId_userId: { workspaceId, userId: existingUser.id },
        },
      });

      if (existingWorkspaceMember) {
        // Direct addition: user is already in the workspace!
        const member = await prisma.projectMember.create({
          data: {
            projectId,
            userId: existingUser.id,
            role: input.role,
          },
          include: {
            user: { select: { id: true, name: true, email: true, avatarUrl: true } },
          },
        });

        const [emailResult] = await Promise.all([
          this.dispatchProjectAddedEmail(
            project.workspace.name,
            project.name,
            existingUser.email,
            input.role,
            projectId
          ),
          authorizationService.recordAuditLog({
            actorId: inviterId,
            workspaceId,
            projectId,
            resourceType: 'project_member',
            resourceId: member.id,
            action: 'PROJECT_MEMBER_ADDED',
            metadata: {
              userId: existingUser.id,
              email: existingUser.email,
              role: input.role,
              directAdded: true,
            },
          }).catch(() => {}),
          NotificationJob.createAndDispatch({
            recipientId: existingUser.id,
            type: NotificationType.PROJECT_MEMBER_ADDED,
            title: `Added to project "${project.name}"`,
            message: `You were directly added to project "${project.name}" in workspace "${project.workspace.name}" as ${input.role}.`,
            resourceType: 'project',
            resourceId: projectId,
          }).catch(() => {}),
        ]);

        logger.info(`✨ User ${existingUser.email} is already in workspace ${project.workspace.name}; directly added to project ${project.name} (emailSent=${emailResult.emailSent})`);

        return {
          directAdded: true,
          member,
          emailSent: emailResult.emailSent,
          emailError: emailResult.errorMessage || null,
          message: `${existingUser.name || cleanEmail} is already a member of this workspace and was directly added to the project.`,
        };
      }
    }

    // Check for existing pending invitation for this project
    const pendingInvitation = await this.invitationsRepo.findPendingProjectInvitation(projectId, cleanEmail);
    if (pendingInvitation) {
      const token = crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

      const updatedInvitation = await this.invitationsRepo.updateInvitation(pendingInvitation.id, {
        inviterId,
        projectRole: input.role,
        token,
        expiresAt,
        status: InvitationStatus.PENDING,
        deliveryStatus: InvitationDeliveryStatus.RETRYING,
      });

      const [trackedInvitation] = await Promise.all([
        this.deliverAndTrackInvitationEmail(updatedInvitation, () =>
          this.dispatchProjectInvitationEmail(
            project.workspace.name,
            project.name,
            cleanEmail,
            input.role,
            token
          )
        ),
        authorizationService.recordAuditLog({
          actorId: inviterId,
          workspaceId,
          projectId,
          resourceType: 'project_invitation',
          resourceId: updatedInvitation.id,
          action: 'PROJECT_INVITATION_RESENT',
          metadata: {
            inviteeEmail: cleanEmail,
            projectRole: input.role,
            projectName: project.name,
          },
        }).catch(() => {}),
        existingUser
          ? NotificationJob.createAndDispatch({
              recipientId: existingUser.id,
              type: NotificationType.WORKSPACE_INVITATION,
              title: `Project Invitation: ${project.name}`,
              message: `You were invited to collaborate on project "${project.name}" in workspace "${project.workspace.name}" as ${input.role}.`,
              resourceType: 'invitation',
              resourceId: token,
            }).catch(() => {})
          : Promise.resolve(),
      ]);

      logger.info(`📧 Project invitation refreshed for ${cleanEmail} in project ${project.name} (emailSent=${trackedInvitation.emailSent})`);
      return trackedInvitation;
    }

    // Create new project invitation
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days

    const invitation = await this.invitationsRepo.createInvitation({
      workspaceId,
      projectId,
      inviterId,
      email: cleanEmail,
      role: WorkspaceRole.GUEST,
      projectRole: input.role,
      token,
      expiresAt,
    });

    const [trackedInvitation] = await Promise.all([
      this.deliverAndTrackInvitationEmail(invitation, () =>
        this.dispatchProjectInvitationEmail(
          project.workspace.name,
          project.name,
          cleanEmail,
          input.role,
          token
        )
      ),
      authorizationService.recordAuditLog({
        actorId: inviterId,
        workspaceId,
        projectId,
        resourceType: 'project_invitation',
        resourceId: invitation.id,
        action: 'PROJECT_INVITATION_SENT',
        metadata: {
          inviteeEmail: cleanEmail,
          projectRole: input.role,
          projectName: project.name,
        },
      }).catch(() => {}),
      existingUser
        ? NotificationJob.createAndDispatch({
            recipientId: existingUser.id,
            type: NotificationType.WORKSPACE_INVITATION,
            title: `Project Invitation: ${project.name}`,
            message: `You were invited to collaborate on project "${project.name}" in workspace "${project.workspace.name}" as ${input.role}.`,
            resourceType: 'invitation',
            resourceId: token,
          }).catch(() => {})
        : Promise.resolve(),
    ]);

    return trackedInvitation;
  }

  async listProjectInvitations(projectId: string) {
    return this.invitationsRepo.listProjectInvitations(projectId);
  }

  async resendProjectInvitation(projectId: string, invitationId: string, operatorUserId: string) {
    const invitation = await this.invitationsRepo.findById(invitationId);
    if (!invitation || invitation.projectId !== projectId) {
      throw AppError.notFound('Project invitation not found.');
    }

    if (invitation.status !== InvitationStatus.PENDING) {
      throw AppError.badRequest(`Cannot resend an invitation that is ${invitation.status.toLowerCase()}.`);
    }

    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    const updatedInvitation = await this.invitationsRepo.updateInvitation(invitationId, {
      inviterId: operatorUserId,
      token,
      expiresAt,
      status: InvitationStatus.PENDING,
      deliveryStatus: InvitationDeliveryStatus.RETRYING,
    });

    const targetUser = await prisma.user.findUnique({
      where: { email: invitation.email.toLowerCase() },
      select: { id: true }
    });

    const [trackedInvitation] = await Promise.all([
      this.deliverAndTrackInvitationEmail(updatedInvitation, () =>
        this.dispatchProjectInvitationEmail(
          invitation.workspace.name,
          invitation.project?.name || 'Project',
          invitation.email,
          invitation.projectRole || 'MEMBER',
          token
        )
      ),
      authorizationService.recordAuditLog({
        actorId: operatorUserId,
        workspaceId: invitation.workspaceId,
        projectId,
        resourceType: 'project_invitation',
        resourceId: invitationId,
        action: 'PROJECT_INVITATION_RESENT',
        metadata: {
          inviteeEmail: invitation.email,
          projectRole: invitation.projectRole,
          projectName: invitation.project?.name,
        },
      }).catch(() => {}),
      targetUser
        ? NotificationJob.createAndDispatch({
            recipientId: targetUser.id,
            type: NotificationType.WORKSPACE_INVITATION,
            title: `Project Invitation Resent: ${invitation.project?.name || 'Project'}`,
            message: `Your invitation to join project "${invitation.project?.name || 'Project'}" in workspace "${invitation.workspace.name}" was resent.`,
            resourceType: 'invitation',
            resourceId: token,
          }).catch(() => {})
        : Promise.resolve(),
    ]);

    logger.info(`📧 Project invitation resend processed for ${invitation.email} in project ${invitation.project?.name} (emailSent=${trackedInvitation.emailSent})`);
    return trackedInvitation;
  }

  async getMyPendingInvitations(userEmail: string) {
    return prisma.workspaceInvitation.findMany({
      relationLoadStrategy: 'join',
      where: {
        email: { equals: userEmail.toLowerCase(), mode: 'insensitive' },
        status: InvitationStatus.PENDING,
        expiresAt: { gt: new Date() },
      },
      include: {
        workspace: {
          select: {
            id: true,
            name: true,
            slug: true,
            description: true,
          },
        },
        project: {
          select: {
            id: true,
            name: true,
            key: true,
            description: true,
          },
        },
        inviter: {
          select: {
            id: true,
            name: true,
            email: true,
            avatarUrl: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async cancelProjectInvitation(projectId: string, invitationId: string, operatorUserId: string) {
    const invitation = await this.invitationsRepo.findById(invitationId);
    if (!invitation || invitation.projectId !== projectId) {
      throw AppError.notFound('Project invitation not found.');
    }

    await this.invitationsRepo.cancelInvitation(invitationId);

    await authorizationService.recordAuditLog({
      actorId: operatorUserId,
      workspaceId: invitation.workspaceId,
      projectId,
      resourceType: 'project_invitation',
      resourceId: invitationId,
      action: 'PROJECT_INVITATION_CANCELLED',
      metadata: {
        inviteeEmail: invitation.email,
      },
    });

    return true;
  }
}
