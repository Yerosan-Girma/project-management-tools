import React, { useState, useEffect, lazy, Suspense } from 'react';
import { Link, NavLink, Outlet, useNavigate, useLocation } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  LayoutDashboard,
  FolderGit2,
  CheckSquare,
  Users,
  Bell,
  Settings,
  LogOut,
  Menu,
  X,
  ChevronDown,
  Plus,
  Moon,
  Sun,
  Layers,
  Kanban,
  ShieldAlert,
  ShieldCheck,
  CalendarDays,
  Home,
} from 'lucide-react';
import { toast } from 'sonner';
import { useAuthStore } from '../../stores/auth-store';
import { useWorkspaceStore } from '../../stores/workspace-store';
import { useUIStore } from '../../stores/ui-store';
import { authService } from '../../features/auth/services/auth.service';
import { workspaceService } from '../../features/workspaces/services/workspace.service';
import { projectService } from '../../features/projects/services/project.service';
import { notificationService } from '../../features/notifications/services/notification.service';
import { useAppBootstrap } from '../../features/system/hooks/use-bootstrap';
import { socketService } from '../../services/socket';
import { Avatar } from '../ui/Avatar';

const CreateProjectModal = lazy(() =>
  import('../../features/projects/components/CreateProjectModal').then((m) => ({
    default: m.CreateProjectModal,
  }))
);
const CreateWorkspaceModal = lazy(() =>
  import('../../features/workspaces/components/CreateWorkspaceModal').then((m) => ({
    default: m.CreateWorkspaceModal,
  }))
);

export const AppLayout: React.FC = () => {
  const { user, accessToken, logout } = useAuthStore();
  const { workspaces, currentWorkspace, setCurrentWorkspace, setWorkspaces } = useWorkspaceStore();
  const { theme, toggleTheme } = useUIStore();
  const queryClient = useQueryClient();
  const { isBootstrapping } = useAppBootstrap();

  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [isCreateProjectOpen, setIsCreateProjectOpen] = useState(false);
  const [isCreateWorkspaceOpen, setIsCreateWorkspaceOpen] = useState(false);

  const navigate = useNavigate();
  const location = useLocation();

  // Initialize Socket.IO with Bearer token
  useEffect(() => {
    if (accessToken) {
      socketService.init(accessToken);
    }
  }, [accessToken]);

  // Join active workspace room via socket
  useEffect(() => {
    if (currentWorkspace?.id) {
      socketService.joinWorkspace(currentWorkspace.id);
    }
  }, [currentWorkspace?.id]);

  // Shared cached workspace list & unread notifications (pre-hydrated by bootstrap)
  const { data: fetchedWorkspaces } = useQuery({
    queryKey: ['workspaces'],
    queryFn: () => workspaceService.getWorkspaces(),
    enabled: !isBootstrapping,
    staleTime: 1000 * 60,
  });

  useEffect(() => {
    if (fetchedWorkspaces) {
      setWorkspaces(fetchedWorkspaces);
      if (!currentWorkspace && fetchedWorkspaces.length > 0) {
        setCurrentWorkspace(fetchedWorkspaces[0]);
      }
    }
  }, [fetchedWorkspaces, currentWorkspace, setCurrentWorkspace, setWorkspaces]);

  const { data: unreadCount = 0 } = useQuery({
    queryKey: ['unread-notifications-count'],
    queryFn: () => notificationService.getUnreadCount(),
    enabled: !isBootstrapping,
    staleTime: 1000 * 30,
  });

  // Listen for live notifications and update cached unread badge without polling
  useEffect(() => {
    const handleNewNotification = (data: { title?: string; message?: string }) => {
      queryClient.setQueryData<number>(['unread-notifications-count'], (prev = 0) => prev + 1);
      queryClient.invalidateQueries({ queryKey: ['notifications'] });
      toast.info(data.title || 'New Notification', {
        description: data.message,
      });
    };

    socketService.on('notification:new', handleNewNotification);
    return () => {
      socketService.off('notification:new', handleNewNotification);
    };
  }, [queryClient]);

  // Shared cached sidebar projects (pre-hydrated by bootstrap)
  const { data: workspaceProjects = [] } = useQuery({
    queryKey: ['workspace-projects', currentWorkspace?.id],
    queryFn: () => projectService.getWorkspaceProjects(currentWorkspace!.id),
    enabled: Boolean(currentWorkspace?.id && !isBootstrapping),
    staleTime: 1000 * 30,
  });
  const sidebarProjects = workspaceProjects.slice(0, 6);

  const handleLogout = async () => {
    socketService.disconnect();
    void authService.logout().catch(() => {});
    logout();
    navigate('/login');
  };

  const isGuest =
    currentWorkspace?.role === 'GUEST' ||
    currentWorkspace?.members?.find((m) => m.userId === user?.id)?.role === 'GUEST';

  const mainNavItems = [
    { label: 'Overview', path: '/dashboard', icon: LayoutDashboard },
    { label: 'My Tasks', path: '/my-tasks', icon: CheckSquare },
    { label: 'Projects', path: '/projects', icon: FolderGit2 },
    { label: 'Calendar', path: '/calendar', icon: CalendarDays },
    { label: 'Team', path: '/team', icon: Users },
    ...(!isGuest ? [{ label: 'Workspaces', path: '/workspaces', icon: Layers }] : []),
  ];

  const personalNavItems = [
    { label: 'Notifications', path: '/notifications', icon: Bell, badge: unreadCount },
    { label: 'Settings', path: '/settings', icon: Settings },
  ];

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex flex-col md:flex-row text-slate-900 dark:text-slate-100">
      {/* Mobile Top Navigation */}
      <header className="md:hidden flex items-center justify-between px-4 py-3 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 sticky top-0 z-30">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setSidebarOpen(!sidebarOpen)}
            className="p-1.5 rounded-lg text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            {sidebarOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
          </button>
          <Link to="/dashboard" className="flex items-center gap-2">
            <img src="/logo/teamflow.svg" alt="TeamFlow" className="w-6 h-6" />
            <span className="font-bold text-sm tracking-tight">TeamFlow</span>
          </Link>
        </div>

        <div className="flex items-center gap-1.5">
          <Link
            to="/"
            className="p-1.5 rounded-lg text-slate-500 hover:text-primary-600 hover:bg-slate-100 dark:hover:bg-slate-800 dark:hover:text-primary-400 transition-colors"
            title="Website Home Page"
          >
            <Home className="w-4 h-4" />
          </Link>
          <Link
            to="/notifications"
            className="p-1.5 relative text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg"
          >
            <Bell className="w-4 h-4" />
            {unreadCount > 0 && (
              <span className="absolute top-1 right-1 h-2 w-2 rounded-full bg-primary-600 ring-2 ring-white dark:ring-slate-900" />
            )}
          </Link>
          <button
            type="button"
            onClick={toggleTheme}
            className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
          <Link to="/settings?tab=profile">
            <Avatar src={user?.avatarUrl} name={user?.name} size="xs" />
          </Link>
        </div>
      </header>

      {/* Sidebar Backdrop on Mobile */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 z-40 bg-slate-900/60 backdrop-blur-xs md:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      {/* Main Persistent Sidebar */}
      <aside
        className={`fixed md:sticky top-0 bottom-0 left-0 z-50 md:z-20 w-64 bg-white dark:bg-slate-900 border-r border-slate-200/80 dark:border-slate-800 flex flex-col justify-between transition-transform duration-200 ease-in-out md:translate-x-0 ${
          sidebarOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="flex flex-col h-full overflow-hidden">
          {/* Brand header */}
          <div className="p-4 border-b border-slate-100 dark:border-slate-800/80 flex items-center justify-between shrink-0">
            <Link to="/dashboard" className="flex items-center gap-2.5">
              <img src="/logo/teamflow.svg" alt="TeamFlow" className="w-7 h-7" />
              <span className="font-bold text-lg tracking-tight text-slate-900 dark:text-white">
                Team<span className="text-primary-600">Flow</span>
              </span>
            </Link>
            <div className="hidden md:flex items-center gap-1">
              <Link
                to="/"
                className="p-1.5 rounded-lg text-slate-400 hover:text-primary-600 hover:bg-primary-50 dark:hover:bg-slate-800 dark:hover:text-primary-400 transition-colors"
                title="Go to Website Home Page"
              >
                <Home className="w-4 h-4" />
              </Link>
              <button
                type="button"
                onClick={toggleTheme}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 dark:hover:bg-slate-800 dark:hover:text-slate-300 transition-colors"
                title="Toggle appearance theme"
              >
                {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
              </button>
            </div>
          </div>

          {/* Quick link to Home page */}
          <div className="px-3 pt-2">
            <Link
              to="/"
              onClick={() => setSidebarOpen(false)}
              className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-xs font-medium text-slate-600 dark:text-slate-400 bg-slate-50 dark:bg-slate-800/40 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-primary-600 dark:hover:text-primary-400 border border-slate-200/60 dark:border-slate-800 transition-colors"
            >
              <span className="flex items-center gap-2">
                <Home className="w-3.5 h-3.5 text-primary-600 dark:text-primary-400" />
                <span>Website Home</span>
              </span>
              <span className="text-[10px] text-slate-400 dark:text-slate-500 font-normal">Public Site</span>
            </Link>
          </div>

          {/* WORKSPACE SELECTOR */}
          <div className="p-3 border-b border-slate-100 dark:border-slate-800/80 relative shrink-0">
            <button
              type="button"
              onClick={() => setWorkspaceMenuOpen(!workspaceMenuOpen)}
              className="w-full flex items-center justify-between p-2 rounded-xl border border-slate-200/70 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/60 transition-colors text-left"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-7 h-7 rounded-lg bg-gradient-to-tr from-primary-600 to-indigo-600 text-white flex items-center justify-center font-bold text-xs shrink-0 shadow-xs">
                  {currentWorkspace?.name ? currentWorkspace.name.charAt(0).toUpperCase() : 'W'}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-bold text-slate-900 dark:text-white truncate">
                    {currentWorkspace?.name || 'Select Workspace'}
                  </p>
                  <p className="text-[10px] text-slate-400 truncate">
                    {sidebarProjects.length} project{sidebarProjects.length === 1 ? '' : 's'}
                  </p>
                </div>
              </div>
              <ChevronDown className="w-4 h-4 text-slate-400 shrink-0 ml-1" />
            </button>

            {/* Dropdown Menu */}
            {workspaceMenuOpen && (
              <>
                <div className="fixed inset-0 z-30" onClick={() => setWorkspaceMenuOpen(false)} />
                <div className="absolute left-3 right-3 top-full mt-1 z-40 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xl p-1.5 space-y-1">
                  <div className="max-h-48 overflow-y-auto space-y-0.5">
                    {workspaces.map((ws) => (
                      <button
                        key={ws.id}
                        type="button"
                        onClick={() => {
                          setCurrentWorkspace(ws);
                          setWorkspaceMenuOpen(false);
                        }}
                        className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs font-medium text-left transition-colors ${
                          currentWorkspace?.id === ws.id
                            ? 'bg-primary-50 text-primary-700 dark:bg-primary-950/60 dark:text-primary-300'
                            : 'text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'
                        }`}
                      >
                        <Layers className="w-3.5 h-3.5 text-primary-500 shrink-0" />
                        <span className="truncate flex-1">{ws.name}</span>
                      </button>
                    ))}
                  </div>

                  {!isGuest && (
                    <div className="border-t border-slate-100 dark:border-slate-800 pt-1">
                      <button
                        type="button"
                        onClick={() => {
                          setWorkspaceMenuOpen(false);
                          setIsCreateWorkspaceOpen(true);
                        }}
                        className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs font-medium text-primary-600 hover:bg-primary-50 dark:hover:bg-primary-950/40 transition-colors"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>New Workspace</span>
                      </button>
                    </div>
                  )}
                </div>
              </>
            )}
          </div>

          {/* SCROLLABLE NAVIGATION SECTIONS */}
          <div className="flex-1 px-3 py-3 space-y-6 overflow-y-auto">
            {/* 0. PLATFORM SUPERADMIN CONSOLE LINK (IF PLATFORM_ADMIN) */}
            {user?.platformRole === 'PLATFORM_ADMIN' && (
              <div className="p-2 rounded-2xl bg-purple-50/80 dark:bg-purple-950/40 border border-purple-200/80 dark:border-purple-800/80">
                <span className="px-2 text-[10px] font-bold uppercase tracking-wider text-purple-700 dark:text-purple-300 flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-purple-600" />
                  Platform Admin
                </span>
                <nav className="mt-1 space-y-0.5">
                  <NavLink
                    to="/dashboard?view=PLATFORM_ADMIN"
                    onClick={() => setSidebarOpen(false)}
                    className={`flex items-center gap-2.5 px-2.5 py-2 rounded-xl text-xs font-bold transition-all ${
                      location.pathname === '/dashboard' && location.search.includes('PLATFORM_ADMIN')
                        ? 'bg-purple-600 text-white shadow-xs'
                        : 'text-purple-800 dark:text-purple-200 hover:bg-purple-100/70 dark:hover:bg-purple-900/40'
                    }`}
                  >
                    <ShieldAlert className="w-4 h-4 text-purple-600 shrink-0" />
                    <span>Control Center</span>
                  </NavLink>
                </nav>
              </div>
            )}

            {/* 1. MAIN */}
            <div>
              <span className="px-3 text-[10px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                Main
              </span>
              <nav className="mt-1 space-y-0.5">
                {mainNavItems.map((item) => {
                  const Icon = item.icon;
                  const isActive =
                    item.path === '/dashboard'
                      ? location.pathname === '/dashboard' || location.pathname === '/app'
                      : location.pathname.startsWith(item.path);

                  return (
                    <NavLink
                      key={item.path}
                      to={item.path}
                      onClick={() => setSidebarOpen(false)}
                      className={`flex items-center gap-3 px-3 py-2 rounded-xl text-xs font-semibold transition-all ${
                        isActive
                          ? 'bg-primary-50 text-primary-600 dark:bg-primary-950/60 dark:text-primary-300 font-bold'
                          : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800/80 dark:hover:text-white'
                      }`}
                    >
                      <Icon className="w-4 h-4 shrink-0" />
                      <span>{item.label}</span>
                    </NavLink>
                  );
                })}
              </nav>
            </div>

            {/* 2. WORKSPACE PROJECTS */}
            <div>
              <div className="flex items-center justify-between px-3 mb-1">
                <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                  Projects
                </span>
                {!isGuest && (
                  <button
                    type="button"
                    onClick={() => setIsCreateProjectOpen(true)}
                    title="Create new project"
                    className="p-1 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                  >
                    <Plus className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              <div className="space-y-0.5">
                {sidebarProjects.length === 0 ? (
                  <p className="px-3 py-1.5 text-[11px] text-slate-400 italic">No projects yet</p>
                ) : (
                  sidebarProjects.map((p) => {
                    const isProjActive = location.pathname.includes(`/projects/${p.id}`);
                    return (
                      <NavLink
                        key={p.id}
                        to={`/projects/${p.id}`}
                        onClick={() => setSidebarOpen(false)}
                        className={`flex items-center justify-between px-3 py-1.5 rounded-lg text-xs transition-colors ${
                          isProjActive
                            ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300 font-semibold'
                            : 'text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800/60 dark:hover:text-slate-200'
                        }`}
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="font-mono text-[9px] font-bold px-1.5 py-0.2 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 shrink-0">
                            {p.key}
                          </span>
                          <span className="truncate">{p.name}</span>
                        </div>
                        <Kanban className="w-3 h-3 text-slate-400 opacity-0 group-hover:opacity-100 shrink-0" />
                      </NavLink>
                    );
                  })
                )}
              </div>
            </div>

            {/* 3. PERSONAL */}
            <div>
              <span className="px-3 text-[10px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                Personal
              </span>
              <nav className="mt-1 space-y-0.5">
                {personalNavItems.map((item) => {
                  const Icon = item.icon;
                  const isActive = location.pathname.startsWith(item.path);

                  return (
                    <NavLink
                      key={item.path}
                      to={item.path}
                      onClick={() => setSidebarOpen(false)}
                      className={`flex items-center justify-between px-3 py-2 rounded-xl text-xs font-semibold transition-all ${
                        isActive
                          ? 'bg-primary-50 text-primary-600 dark:bg-primary-950/60 dark:text-primary-300 font-bold'
                          : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800/80 dark:hover:text-white'
                      }`}
                    >
                      <div className="flex items-center gap-3">
                        <Icon className="w-4 h-4 shrink-0" />
                        <span>{item.label}</span>
                      </div>
                      {typeof item.badge === 'number' && item.badge > 0 && (
                        <span className="rounded-full bg-primary-600 text-white text-[10px] font-bold px-1.5 py-0.2 leading-tight">
                          {item.badge}
                        </span>
                      )}
                    </NavLink>
                  );
                })}
              </nav>
            </div>
          </div>

          {/* USER PROFILE FOOTER */}
          <div className="p-3 border-t border-slate-100 dark:border-slate-800/80 relative shrink-0">
            <button
              type="button"
              onClick={() => setUserMenuOpen(!userMenuOpen)}
              className="w-full flex items-center justify-between p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors text-left"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <Avatar src={user?.avatarUrl} name={user?.name} size="sm" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <p className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                      {user?.name || 'Account'}
                    </p>
                    {user?.platformRole === 'PLATFORM_ADMIN' && (
                      <span className="px-1.5 py-0.5 rounded bg-purple-100 dark:bg-purple-950 text-purple-700 dark:text-purple-300 font-extrabold text-[9px] uppercase tracking-wider shrink-0 border border-purple-200 dark:border-purple-800">
                        SUPERADMIN
                      </span>
                    )}
                  </div>
                  <p className="text-[10px] text-slate-400 truncate">{user?.email}</p>
                </div>
              </div>
              <ChevronDown className="w-4 h-4 text-slate-400 shrink-0 ml-1" />
            </button>

            {/* Profile Popover Menu */}
            {userMenuOpen && (
              <>
                <div className="fixed inset-0 z-30" onClick={() => setUserMenuOpen(false)} />
                <div className="absolute left-3 right-3 bottom-full mb-1.5 z-40 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xl p-1.5 space-y-1">
                  <Link
                    to="/"
                    onClick={() => setUserMenuOpen(false)}
                    className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <Home className="w-3.5 h-3.5 text-primary-600 dark:text-primary-400" />
                    <span>Back to Home Page</span>
                  </Link>
                  <Link
                    to="/settings?tab=profile"
                    onClick={() => setUserMenuOpen(false)}
                    className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <Settings className="w-3.5 h-3.5" />
                    <span>Account Settings</span>
                  </Link>
                  <button
                    type="button"
                    onClick={handleLogout}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    <span>Sign Out</span>
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <main className="flex-1 min-w-0 overflow-y-auto">
        <div className="p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto">
          <Outlet />
        </div>
      </main>

      {/* Global Modals for Quick Creation from Sidebar (lazy-loaded on open) */}
      <Suspense fallback={null}>
        {isCreateProjectOpen && (
          <CreateProjectModal
            isOpen={isCreateProjectOpen}
            onClose={() => setIsCreateProjectOpen(false)}
            onCreated={() => {
              if (currentWorkspace?.id) {
                queryClient.invalidateQueries({
                  queryKey: ['workspace-projects', currentWorkspace.id],
                });
              }
            }}
          />
        )}

        {isCreateWorkspaceOpen && (
          <CreateWorkspaceModal
            isOpen={isCreateWorkspaceOpen}
            onClose={() => setIsCreateWorkspaceOpen(false)}
            onCreated={() => {
              queryClient.invalidateQueries({ queryKey: ['workspaces'] });
            }}
          />
        )}
      </Suspense>
    </div>
  );
};

export default AppLayout;
