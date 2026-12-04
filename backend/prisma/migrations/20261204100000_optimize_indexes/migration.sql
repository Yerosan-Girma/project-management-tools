-- Remove redundant single-column indexes that duplicate @unique constraints or leading composite keys
DROP INDEX IF EXISTS "board_columns_boardId_idx";
DROP INDEX IF EXISTS "boards_projectId_idx";
DROP INDEX IF EXISTS "comments_taskId_idx";
DROP INDEX IF EXISTS "email_verification_tokens_tokenHash_idx";
DROP INDEX IF EXISTS "password_reset_tokens_tokenHash_idx";
DROP INDEX IF EXISTS "project_members_projectId_idx";
DROP INDEX IF EXISTS "refresh_tokens_tokenHash_idx";
DROP INDEX IF EXISTS "refresh_tokens_userId_idx";
DROP INDEX IF EXISTS "task_assignees_taskId_idx";
DROP INDEX IF EXISTS "task_dependencies_taskId_idx";
DROP INDEX IF EXISTS "task_labels_taskId_idx";
DROP INDEX IF EXISTS "tasks_boardColumnId_idx";
DROP INDEX IF EXISTS "tasks_completedAt_idx";
DROP INDEX IF EXISTS "tasks_deletedAt_idx";
DROP INDEX IF EXISTS "tasks_dueDate_idx";
DROP INDEX IF EXISTS "tasks_isArchived_idx";
DROP INDEX IF EXISTS "tasks_position_idx";
DROP INDEX IF EXISTS "tasks_priority_idx";
DROP INDEX IF EXISTS "tasks_projectId_idx";
DROP INDEX IF EXISTS "users_email_idx";
DROP INDEX IF EXISTS "workspace_invitations_email_status_idx";
DROP INDEX IF EXISTS "workspace_invitations_token_idx";
DROP INDEX IF EXISTS "workspace_members_workspaceId_idx";
DROP INDEX IF EXISTS "workspaces_slug_idx";

-- Create targeted composite indexes for high-frequency query patterns
CREATE INDEX IF NOT EXISTS "board_columns_boardId_position_idx" ON "board_columns"("boardId", "position");
CREATE INDEX IF NOT EXISTS "boards_projectId_isArchived_position_idx" ON "boards"("projectId", "isArchived", "position");
CREATE INDEX IF NOT EXISTS "comments_taskId_deletedAt_createdAt_idx" ON "comments"("taskId", "deletedAt", "createdAt");
CREATE INDEX IF NOT EXISTS "refresh_tokens_userId_isRevoked_expiresAt_idx" ON "refresh_tokens"("userId", "isRevoked", "expiresAt");
CREATE INDEX IF NOT EXISTS "tasks_deletedAt_isArchived_completedAt_dueDate_idx" ON "tasks"("deletedAt", "isArchived", "completedAt", "dueDate");
CREATE INDEX IF NOT EXISTS "workspace_invitations_email_status_expiresAt_idx" ON "workspace_invitations"("email", "status", "expiresAt");
CREATE INDEX IF NOT EXISTS "workspace_members_workspaceId_joinedAt_idx" ON "workspace_members"("workspaceId", "joinedAt");
CREATE INDEX IF NOT EXISTS "workspaces_deletedAt_createdAt_idx" ON "workspaces"("deletedAt", "createdAt" DESC);
