import { TasksRepository } from './tasks.repository';
import { prisma } from '../../config/database';
import { AppError } from '../../utils/app-error';
import { PriorityLevel, NotificationType } from '../../constants/status';
import {
  CreateTaskInput,
  UpdateTaskInput,
  MoveTaskInput,
  AssignUsersInput,
  TaskLabelsInput,
  TaskQueryInput
} from './tasks.schema';

export class TasksService {
  constructor(private readonly tasksRepo: TasksRepository = new TasksRepository()) {}

  async createTask(userId: string, input: CreateTaskInput) {
    // 1. Validate project, column, and baseline task count concurrently
    const [project, column, existingCount] = await Promise.all([
      prisma.project.findFirst({
        relationLoadStrategy: 'join',
        where: { id: input.projectId, deletedAt: null },
        select: {
          id: true,
          workspaceId: true,
          members: { select: { userId: true } }
        }
      }),
      prisma.boardColumn.findUnique({
        relationLoadStrategy: 'join',
        where: { id: input.boardColumnId },
        select: {
          id: true,
          board: { select: { projectId: true } }
        }
      }),
      input.position === undefined
        ? prisma.task.count({
            where: { boardColumnId: input.boardColumnId, deletedAt: null }
          })
        : Promise.resolve(0)
    ]);

    if (!project) {
      throw AppError.notFound('Project not found.');
    }

    if (!column || column.board.projectId !== input.projectId) {
      throw AppError.badRequest('Destination column does not belong to this project.');
    }

    // 2. Validate assignees are project members
    if (input.assigneeIds && input.assigneeIds.length > 0) {
      const projectMemberIds = new Set(project.members.map((m) => m.userId));
      for (const aId of input.assigneeIds) {
        if (!projectMemberIds.has(aId)) {
          throw AppError.badRequest(`User ${aId} is not a member of this project.`);
        }
      }
    }

    // 3. Determine task position
    const position = input.position ?? (existingCount + 1) * 1000;

    const task = await this.tasksRepo.createTask({
      projectId: input.projectId,
      boardColumnId: input.boardColumnId,
      title: input.title,
      description: input.description,
      priority: input.priority as PriorityLevel,
      position,
      dueDate: input.dueDate ? new Date(input.dueDate) : null,
      startDate: input.startDate ? new Date(input.startDate) : null,
      createdById: userId,
      assigneeIds: input.assigneeIds,
      labelIds: input.labelIds
    });

    // 4. Create Activity Log & Assignee Notifications in parallel
    const recipientIds = [...new Set((input.assigneeIds ?? []).filter((id) => id !== userId))];
    await Promise.all([
      prisma.activityLog.create({
        data: {
          actorId: userId,
          workspaceId: project.workspaceId,
          projectId: project.id,
          resourceType: 'task',
          resourceId: task.id,
          action: 'TASK_CREATED',
          metadata: { title: task.title, columnId: input.boardColumnId }
        }
      }),
      ...(recipientIds.length > 0
        ? [
            prisma.notification.createMany({
              data: recipientIds.map((recipientId) => ({
                recipientId,
                type: NotificationType.TASK_ASSIGNED,
                title: 'New Task Assignment',
                message: `You were assigned to "${task.title}".`,
                resourceType: 'task',
                resourceId: task.id
              }))
            })
          ]
        : [])
    ]);

    return task;
  }

  async getTaskDetails(taskId: string) {
    const task = await this.tasksRepo.findById(taskId);
    if (!task) {
      throw AppError.notFound('Task not found.');
    }
    return task;
  }

  async listProjectTasks(projectId: string, filters: TaskQueryInput, skip: number = 0, take: number = 50) {
    return this.tasksRepo.listProjectTasks(projectId, filters, skip, take);
  }

  async listMyAssignedTasks(userId: string, workspaceId?: string, skip?: number, take?: number) {
    return this.tasksRepo.listMyAssignedTasks(userId, workspaceId, skip, take);
  }

  async updateTask(taskId: string, userId: string, input: UpdateTaskInput) {
    const [task, targetColumn] = await Promise.all([
      this.tasksRepo.findSummaryById(taskId),
      input.boardColumnId
        ? prisma.boardColumn.findUnique({
            relationLoadStrategy: 'join',
            where: { id: input.boardColumnId },
            select: {
              id: true,
              isCompletedColumn: true,
              board: { select: { projectId: true } }
            }
          })
        : Promise.resolve(null)
    ]);
    if (!task) {
      throw AppError.notFound('Task not found.');
    }

    if (input.boardColumnId) {
      if (!targetColumn) {
        throw AppError.notFound('Destination column not found.');
      }
      if (targetColumn.board.projectId !== task.projectId) {
        throw AppError.badRequest('Destination column must belong to the same project as the task.');
      }
    }

    const updated = await this.tasksRepo.updateTask(taskId, {
      ...(input.title !== undefined && { title: input.title }),
      ...(input.description !== undefined && { description: input.description }),
      ...(input.priority !== undefined && { priority: input.priority as PriorityLevel }),
      ...(input.boardColumnId !== undefined && {
        boardColumnId: input.boardColumnId,
        completedAt: targetColumn?.isCompletedColumn ? new Date() : null
      }),
      ...(input.isArchived !== undefined && { isArchived: input.isArchived }),
      ...(input.dueDate !== undefined && {
        dueDate: input.dueDate ? new Date(input.dueDate) : null
      }),
      ...(input.startDate !== undefined && {
        startDate: input.startDate ? new Date(input.startDate) : null
      })
    });

    await prisma.activityLog.create({
      data: {
        actorId: userId,
        workspaceId: task.project.workspaceId,
        projectId: task.projectId,
        resourceType: 'task',
        resourceId: task.id,
        action: 'TASK_UPDATED',
        metadata: input
      }
    });

    return updated;
  }

  async moveTask(taskId: string, userId: string, input: MoveTaskInput) {
    // 1. Fetch task summary and destination column in parallel
    const [task, destColumn] = await Promise.all([
      this.tasksRepo.findSummaryById(taskId),
      prisma.boardColumn.findUnique({
        relationLoadStrategy: 'join',
        where: { id: input.destinationColumnId },
        select: {
          id: true,
          isCompletedColumn: true,
          board: { select: { projectId: true } }
        }
      })
    ]);
    if (!task) {
      throw AppError.notFound('Task not found.');
    }

    if (!destColumn) {
      throw AppError.notFound('Destination column not found.');
    }

    // 2. Strict verification: destination column must belong to the SAME project!
    if (destColumn.board.projectId !== task.projectId) {
      throw AppError.badRequest('Destination column must belong to the same project as the task.');
    }

    const oldColumnId = task.boardColumnId;
    const moved = await this.tasksRepo.moveTask(
      taskId,
      input.destinationColumnId,
      input.newPosition,
      destColumn.isCompletedColumn
    );

    // 3. Record Activity
    await prisma.activityLog.create({
      data: {
        actorId: userId,
        workspaceId: task.project.workspaceId,
        projectId: task.projectId,
        resourceType: 'task',
        resourceId: task.id,
        action: 'TASK_MOVED',
        metadata: {
          fromColumnId: oldColumnId,
          toColumnId: input.destinationColumnId,
          newPosition: input.newPosition,
          isCompleted: destColumn.isCompletedColumn
        }
      }
    });

    return moved;
  }

  async assignUsers(taskId: string, operatorUserId: string, input: AssignUsersInput) {
    const task = await this.tasksRepo.findSummaryById(taskId);
    if (!task) {
      throw AppError.notFound('Task not found.');
    }

    // Check project membership of target users
    const projectMembers = await prisma.projectMember.findMany({
      where: {
        projectId: task.projectId,
        userId: { in: input.userIds }
      },
      select: { userId: true }
    });
    const allowedUserIds = new Set(projectMembers.map((m) => m.userId));

    for (const uId of input.userIds) {
      if (!allowedUserIds.has(uId)) {
        throw AppError.badRequest(`User ${uId} is not a member of project "${task.project.name}".`);
      }
    }

    await this.tasksRepo.addAssignees(taskId, input.userIds, operatorUserId);

    const recipientIds = [...new Set(input.userIds.filter((uId) => uId !== operatorUserId))];
    await Promise.all([
      ...(recipientIds.length > 0
        ? [
            prisma.notification.createMany({
              data: recipientIds.map((recipientId) => ({
                recipientId,
                type: NotificationType.TASK_ASSIGNED,
                title: 'Task Assigned',
                message: `You were assigned to "${task.title}".`,
                resourceType: 'task',
                resourceId: task.id
              }))
            })
          ]
        : []),
      prisma.activityLog.create({
        data: {
          actorId: operatorUserId,
          workspaceId: task.project.workspaceId,
          projectId: task.projectId,
          resourceType: 'task',
          resourceId: task.id,
          action: 'TASK_ASSIGNED',
          metadata: { userIds: input.userIds }
        }
      })
    ]);

    return this.getTaskDetails(taskId);
  }

  async unassignUser(taskId: string, targetUserId: string, operatorUserId: string) {
    const task = await this.tasksRepo.findSummaryById(taskId);
    if (!task) {
      throw AppError.notFound('Task not found.');
    }

    await this.tasksRepo.removeAssignee(taskId, targetUserId);

    await prisma.activityLog.create({
      data: {
        actorId: operatorUserId,
        workspaceId: task.project.workspaceId,
        projectId: task.projectId,
        resourceType: 'task',
        resourceId: task.id,
        action: 'TASK_UNASSIGNED',
        metadata: { userId: targetUserId }
      }
    });

    return true;
  }

  async setTaskLabels(taskId: string, input: TaskLabelsInput) {
    const task = await this.tasksRepo.findSummaryById(taskId);
    if (!task) {
      throw AppError.notFound('Task not found.');
    }

    await this.tasksRepo.setTaskLabels(taskId, input.labelIds);
    return this.getTaskDetails(taskId);
  }

  async archiveTask(taskId: string, userId: string) {
    return this.updateTask(taskId, userId, { isArchived: true });
  }
}
