import { useQuery } from '@tanstack/react-query';
import { bootstrapService } from '../services/bootstrap.service';
import { useAuthStore } from '../../../stores/auth-store';
import { useWorkspaceStore } from '../../../stores/workspace-store';

export function useAppBootstrap() {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const userId = useAuthStore((s) => s.user?.id);

  const query = useQuery({
    queryKey: ['app-bootstrap', userId],
    queryFn: async () => {
      const preferredWorkspaceId = useWorkspaceStore.getState().currentWorkspace?.id;
      const data = await bootstrapService.fetchBootstrap(preferredWorkspaceId);
      bootstrapService.hydrateCache(data);

      const wsStore = useWorkspaceStore.getState();
      wsStore.setWorkspaces(data.workspaces);

      const latestSelected = useWorkspaceStore.getState().currentWorkspace;
      const targetWorkspace =
        (latestSelected && data.workspaces.find((w) => w.id === latestSelected.id)) ||
        (data.activeWorkspaceId &&
          data.workspaces.find((w) => w.id === data.activeWorkspaceId)) ||
        data.workspaces[0] ||
        null;

      if (targetWorkspace && targetWorkspace.id !== latestSelected?.id) {
        wsStore.setCurrentWorkspace(targetWorkspace);
      } else if (!targetWorkspace && latestSelected) {
        wsStore.setCurrentWorkspace(null);
      }

      return data;
    },
    enabled: Boolean(isAuthenticated && userId),
    staleTime: 1000 * 60 * 5,
    gcTime: 1000 * 60 * 10,
  });

  return {
    ...query,
    isBootstrapping: Boolean(isAuthenticated && userId && query.isLoading),
  };
}
