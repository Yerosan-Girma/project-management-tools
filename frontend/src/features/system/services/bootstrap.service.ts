import { api } from '../../../services/api';
import { ApiResponse, PaginatedResponse } from '../../../types/api.types';
import { Workspace, WorkspaceMember, WorkspaceInvitation } from '../../../types/workspace.types';
import { Project } from '../../../types/project.types';
import { ActivityLog } from '../../../types/activity.types';
import { UserDashboardStats } from '../../../types/analytics.types';
import { Task } from '../../../types/task.types';
import { queryClient } from '../../../app/query-client';

export interface BootstrapPayload {
  workspaces: Workspace[];
  activeWorkspaceId: string | null;
  unreadCount: number;
  projects: Project[];
  members: PaginatedResponse<WorkspaceMember>;
  activities: PaginatedResponse<ActivityLog>;
  stats: UserDashboardStats;
  tasks: Task[];
  pendingInvitations: WorkspaceInvitation[];
}

export const bootstrapService = {
  async fetchBootstrap(workspaceId?: string): Promise<BootstrapPayload> {
    const response = await api.get<ApiResponse<BootstrapPayload>>('/system/bootstrap', {
      params: workspaceId ? { workspaceId } : undefined,
    });
    return response.data.data;
  },

  hydrateCache(data: BootstrapPayload): void {
    queryClient.setQueryData(['workspaces'], data.workspaces);
    queryClient.setQueryData(['unread-notifications-count'], data.unreadCount);
    queryClient.setQueryData(['pending-invitations'], data.pendingInvitations);

    const workspaceKey = data.activeWorkspaceId ?? 'none';
    queryClient.setQueryData(['dashboard-stats', workspaceKey], data.stats);
    queryClient.setQueryData(['my-tasks', workspaceKey], data.tasks);

    if (data.workspaces.length <= 1) {
      queryClient.setQueryData(['my-tasks', 'all'], data.tasks);
    }

    if (data.activeWorkspaceId) {
      queryClient.setQueryData(['workspace-projects', data.activeWorkspaceId], data.projects);
      queryClient.setQueryData(['workspace-members', data.activeWorkspaceId, 12], data.members);
      const totalMembers =
        data.members.pagination?.total ??
        (data.members as unknown as { total?: number }).total ??
        data.members.items.length;
      if (data.members.items.length >= totalMembers) {
        queryClient.setQueryData(['workspace-members', data.activeWorkspaceId], data.members);
      }
      queryClient.setQueryData(
        ['workspace-activities', data.activeWorkspaceId, 8],
        data.activities
      );
    }
  },
};
