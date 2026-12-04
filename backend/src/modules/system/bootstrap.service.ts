import { WorkspaceRole } from '../../constants/roles';
import { WorkspacesService } from '../workspaces/workspaces.service';
import { ProjectsService } from '../projects/projects.service';
import { TasksService } from '../tasks/tasks.service';
import { AnalyticsService } from '../analytics/analytics.service';
import { ActivitiesService } from '../activities/activities.service';
import { NotificationsService } from '../notifications/notifications.service';
import { InvitationsService } from '../invitations/invitations.service';

/**
 * One payload for the app shell and dashboard.
 * The browser is far from the API, so six separate calls cost six round trips.
 * This runs those lookups together on the server, where the database is close.
 */
export class BootstrapService {
  constructor(
    private readonly workspacesService: WorkspacesService = new WorkspacesService(),
    private readonly projectsService: ProjectsService = new ProjectsService(),
    private readonly tasksService: TasksService = new TasksService(),
    private readonly analyticsService: AnalyticsService = new AnalyticsService(),
    private readonly activitiesService: ActivitiesService = new ActivitiesService(),
    private readonly notificationsService: NotificationsService = new NotificationsService(),
    private readonly invitationsService: InvitationsService = new InvitationsService()
  ) {}

  async load(userId: string, email: string, platformRole: string | undefined, requestedWorkspaceId?: string) {
    const [workspaces, unread, pendingInvitations] = await Promise.all([
      this.workspacesService.listUserWorkspaces(userId, platformRole),
      this.notificationsService.getUnreadCount(userId).then((result) => result.unreadCount).catch(() => 0),
      this.invitationsService.getMyPendingInvitations(email).catch(() => [])
    ]);

    const activeWorkspace =
      (requestedWorkspaceId
        ? workspaces.find((workspace) => workspace.id === requestedWorkspaceId)
        : undefined) ?? workspaces[0];
    const activeWorkspaceId = activeWorkspace?.id || null;
    const activeWorkspaceRole = activeWorkspace?.role as WorkspaceRole | undefined;

    const [stats, projects, members, activities, tasks] = await Promise.all([
      this.analyticsService.getUserDashboardStats(userId, activeWorkspaceId || undefined),
      activeWorkspaceId
        ? this.projectsService
            .listWorkspaceProjects(activeWorkspaceId, userId, undefined, undefined, activeWorkspaceRole)
            .catch(() => [])
        : Promise.resolve([]),
      activeWorkspaceId
        ? this.workspacesService.listMembers(activeWorkspaceId, undefined, undefined, 0, 12).catch(() => ({
            total: 0,
            items: []
          }))
        : Promise.resolve({ total: 0, items: [] }),
      activeWorkspaceId
        ? this.activitiesService.listWorkspaceActivities(activeWorkspaceId, 0, 8).catch(() => ({
            total: 0,
            items: []
          }))
        : Promise.resolve({ total: 0, items: [] }),
      this.tasksService.listMyAssignedTasks(userId, activeWorkspaceId || undefined, 0, 100).catch(() => [])
    ]);

    return {
      workspaces,
      activeWorkspaceId,
      unreadCount: unread,
      projects,
      members,
      activities,
      stats,
      tasks,
      pendingInvitations
    };
  }
}
