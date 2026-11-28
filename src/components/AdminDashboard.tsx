import React, { useEffect, useMemo, useState } from 'react';
import {
  collection,
  deleteDoc,
  doc,
  onSnapshot,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import {
  Activity,
  ArrowLeft,
  CheckCircle2,
  Crown,
  HardDrive,
  Lock,
  Search,
  Server,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  UserCheck,
  UserX,
  Users,
} from 'lucide-react';
import { auth, db, handleFirestoreError, OperationType } from '../firebase';
import { resolveApiUrl } from '../lib/backend';
import type {
  AdminRoleDoc,
  AssignableRole,
  ReportDoc,
  ReportStatus,
  SystemConfigDoc,
  UserDirectoryEntry,
  UserRole,
} from '../types';
import { ADMIN_EMAIL } from '../types';

interface AdminDashboardProps {
  currentUid: string;
  userRole: UserRole;
  onExit: () => void;
}

interface ServerHealth {
  ok: boolean;
  uptimeSeconds?: number;
  memoryUsageMb?: number;
  activeUsersConnected?: number;
  activeWsSockets?: number;
  pushSubscribersCount?: number;
  uploadsCount?: number;
  uploadsStorageMb?: number;
  turnConfigured?: boolean;
  nodeVersion?: string;
}

export const AdminDashboard: React.FC<AdminDashboardProps> = ({
  currentUid,
  userRole,
  onExit,
}) => {
  const [users, setUsers] = useState<UserDirectoryEntry[]>([]);
  const [adminRoles, setAdminRoles] = useState<AdminRoleDoc[]>([]);
  const [reports, setReports] = useState<ReportDoc[]>([]);
  const [health, setHealth] = useState<ServerHealth | null>(null);
  const [userFilter, setUserFilter] = useState('');
  const [roleBusyUid, setRoleBusyUid] = useState<string | null>(null);
  const [roleFeedback, setRoleFeedback] = useState<string | null>(null);

  const [maxFileSizeMb, setMaxFileSizeMb] = useState(25);
  const [stunServerUrl, setStunServerUrl] = useState('stun:stun.l.google.com:19302');
  const [turnServerUrl, setTurnServerUrl] = useState('');
  const [e2eeDefault, setE2eeDefault] = useState(true);
  const [rateLimitPerMin, setRateLimitPerMin] = useState(40);
  const [maintenanceMode, setMaintenanceMode] = useState(false);
  const [screenProtectionEnabled, setScreenProtectionEnabled] = useState(false);
  const [configSaved, setConfigSaved] = useState(false);

  const isPrimaryAdmin = userRole === 'primary_admin';
  const canManageConfig = userRole === 'primary_admin' || userRole === 'admin';

  useEffect(() => {
    const unsubUsers = onSnapshot(
      collection(db, 'userDirectory'),
      (snap) => {
        setUsers(snap.docs.map((d) => d.data() as UserDirectoryEntry));
      },
      (err) => {
        if (!auth.currentUser) return;
        handleFirestoreError(err, OperationType.LIST, 'userDirectory');
      }
    );

    const unsubAdmins = onSnapshot(
      collection(db, 'admins'),
      (snap) => {
        setAdminRoles(snap.docs.map((d) => d.data() as AdminRoleDoc));
      },
      () => {
        // Ignore if moderator permissions restrict list
      }
    );

    const unsubReports = onSnapshot(
      collection(db, 'reports'),
      (snap) => {
        setReports(snap.docs.map((d) => d.data() as ReportDoc));
      },
      (err) => {
        if (!auth.currentUser) return;
        handleFirestoreError(err, OperationType.LIST, 'reports');
      }
    );

    const unsubConfig = onSnapshot(
      doc(db, 'systemConfig', 'global'),
      (snap) => {
        if (snap.exists()) {
          const cfg = snap.data() as SystemConfigDoc;
          setMaxFileSizeMb(cfg.maxFileSizeMb);
          setStunServerUrl(cfg.stunServerUrl);
          setTurnServerUrl(cfg.turnServerUrl || '');
          setE2eeDefault(cfg.e2eeDefault);
          setRateLimitPerMin(cfg.rateLimitPerMin);
          setMaintenanceMode(cfg.maintenanceMode);
          setScreenProtectionEnabled(Boolean(cfg.screenProtectionEnabled));
        }
      },
      (err) => {
        if (!auth.currentUser) return;
        handleFirestoreError(err, OperationType.GET, 'systemConfig/global');
      }
    );

    return () => {
      unsubUsers();
      unsubAdmins();
      unsubReports();
      unsubConfig();
    };
  }, []);

  useEffect(() => {
    let active = true;
    const fetchHealth = async () => {
      const token = await auth.currentUser?.getIdToken();
      if (!token) return;
      const res = await fetch(resolveApiUrl('/api/health'), {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok && active) {
        setHealth((await res.json()) as ServerHealth);
      }
    };
    void fetchHealth();
    const timer = window.setInterval(() => void fetchHealth(), 10000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);

  const roleByUid = useMemo(() => {
    const map = new Map<string, AdminRoleDoc>();
    for (const r of adminRoles) {
      map.set(r.uid, r);
    }
    return map;
  }, [adminRoles]);

  const userByUid = useMemo(() => {
    const map = new Map<string, UserDirectoryEntry>();
    for (const u of users) {
      map.set(u.uid, u);
    }
    return map;
  }, [users]);

  const handleAssignRole = async (
    target: UserDirectoryEntry,
    nextRole: AssignableRole | 'user'
  ) => {
    if (!isPrimaryAdmin || target.uid === currentUid) return;
    setRoleBusyUid(target.uid);
    setRoleFeedback(null);
    try {
      const existingRole = roleByUid.get(target.uid);
      if (nextRole === 'user') {
        if (existingRole) {
          await deleteDoc(doc(db, 'admins', target.uid));
        }
        setRoleFeedback(`Removed elevated role for @${target.username}.`);
      } else if (existingRole) {
        await updateDoc(doc(db, 'admins', target.uid), {
          role: nextRole,
          email: (target.discoverableEmail || target.username || target.uid).slice(0, 160),
          assignedBy: currentUid,
          updatedAt: serverTimestamp(),
        });
        setRoleFeedback(`Updated @${target.username} to ${nextRole}.`);
      } else {
        await setDoc(doc(db, 'admins', target.uid), {
          uid: target.uid,
          email: (target.discoverableEmail || target.username || target.uid).slice(0, 160),
          role: nextRole,
          assignedBy: currentUid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        setRoleFeedback(`Appointed @${target.username} as ${nextRole}.`);
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `admins/${target.uid}`);
    } finally {
      setRoleBusyUid(null);
      window.setTimeout(() => setRoleFeedback(null), 3500);
    }
  };

  const handleToggleAccountStatus = async (target: UserDirectoryEntry) => {
    const nextStatus = target.accountStatus === 'active' ? 'suspended' : 'active';
    try {
      await updateDoc(doc(db, 'userDirectory', target.uid), {
        accountStatus: nextStatus,
        updatedAt: serverTimestamp(),
      });
      await updateDoc(doc(db, 'users', target.uid), {
        accountStatus: nextStatus,
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${target.uid}`);
    }
  };

  const handleUpdateReport = async (report: ReportDoc, nextStatus: ReportStatus) => {
    try {
      await updateDoc(doc(db, 'reports', report.reportId), {
        status: nextStatus,
        adminNotes: `Updated to ${nextStatus} by ${userRole}`,
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `reports/${report.reportId}`);
    }
  };

  const saveSystemConfig = async (
    nextMaintenance: boolean,
    nextScreenProtection: boolean
  ) => {
    if (!canManageConfig) return;
    try {
      await setDoc(doc(db, 'systemConfig', 'global'), {
        maxFileSizeMb: Number(maxFileSizeMb),
        stunServerUrl: stunServerUrl.trim() || 'stun:stun.l.google.com:19302',
        turnServerUrl: turnServerUrl.trim(),
        e2eeDefault,
        rateLimitPerMin: Number(rateLimitPerMin),
        maintenanceMode: nextMaintenance,
        screenProtectionEnabled: nextScreenProtection,
        updatedAt: serverTimestamp(),
        updatedBy: currentUid,
      });
      setConfigSaved(true);
      setTimeout(() => setConfigSaved(false), 2000);
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'systemConfig/global');
    }
  };

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    await saveSystemConfig(maintenanceMode, screenProtectionEnabled);
  };

  const handleQuickToggleMaintenance = async () => {
    if (!canManageConfig) return;
    const next = !maintenanceMode;
    setMaintenanceMode(next);
    await saveSystemConfig(next, screenProtectionEnabled);
  };

  const handleQuickToggleScreenProtection = async () => {
    if (!canManageConfig) return;
    const next = !screenProtectionEnabled;
    setScreenProtectionEnabled(next);
    await saveSystemConfig(maintenanceMode, next);
  };

  const activeUsersCount = users.filter((u) => u.accountStatus === 'active').length;
  const suspendedUsersCount = users.filter((u) => u.accountStatus === 'suspended').length;
  const onlineNowCount = users.filter((u) => {
    if (u.onlineStatus !== 'online') return false;
    const ms = u.lastSeen?.toMillis?.();
    return !ms || Date.now() - ms <= 70_000;
  }).length;
  const pendingReportsCount = reports.filter((r) => r.status === 'pending').length;

  const filteredUsers = useMemo(() => {
    const q = userFilter.trim().toLowerCase();
    const list = q
      ? users.filter(
          (u) =>
            u.fullName.toLowerCase().includes(q) ||
            u.usernameLower.includes(q) ||
            (u.discoverableEmail || '').toLowerCase().includes(q) ||
            (u.discoverablePhone || '').toLowerCase().includes(q)
        )
      : users;

    return [...list].sort((a, b) => {
      const rank = (u: UserDirectoryEntry) => {
        if ((u.discoverableEmail || '').toLowerCase() === ADMIN_EMAIL) return 0;
        const r = roleByUid.get(u.uid)?.role;
        if (r === 'admin') return 1;
        if (r === 'moderator') return 2;
        return 3;
      };
      return rank(a) - rank(b) || a.fullName.localeCompare(b.fullName);
    });
  }, [roleByUid, userFilter, users]);

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-[#0B1120] text-slate-900 dark:text-slate-100">
      {/* Top Bar */}
      <header className="h-16 px-6 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between sticky top-0 z-20">
        <div className="flex items-center gap-4">
          <button
            type="button"
            onClick={onExit}
            className="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium flex items-center gap-1.5 hover:bg-slate-50 dark:hover:bg-slate-800"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back to App</span>
          </button>
          <h1 className="font-display font-bold text-lg">Voxa Admin Operations</h1>
        </div>
        <div className="flex items-center gap-2 text-xs">
          {maintenanceMode && (
            <span className="px-2.5 py-1 rounded-lg bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 font-semibold inline-flex items-center gap-1">
              <Lock className="w-3.5 h-3.5" />
              <span>Maintenance ON</span>
            </span>
          )}
          <span className="px-2.5 py-1 rounded-lg bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 font-semibold">
            {isPrimaryAdmin
              ? 'Main Admin'
              : userRole === 'admin'
                ? 'Appointed Admin'
                : 'Moderator'}
          </span>
        </div>
      </header>

      <main className="max-w-7xl mx-auto p-6 space-y-6">
        {/* Global Controls: Maintenance Mode & Anti-Screenshot/Screen-Share */}
        {canManageConfig && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div
              className={`rounded-2xl border p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                maintenanceMode
                  ? 'bg-amber-50 dark:bg-amber-950/30 border-amber-300 dark:border-amber-800'
                  : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800'
              }`}
            >
              <div className="flex items-start gap-3">
                <div
                  className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                    maintenanceMode
                      ? 'bg-amber-500 text-white'
                      : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                  }`}
                >
                  <Lock className="w-5 h-5" />
                </div>
                <div>
                  <div className="font-semibold text-sm">
                    Maintenance Mode: {maintenanceMode ? 'ACTIVE' : 'OFF'}
                  </div>
                  <p className="text-xs text-slate-600 dark:text-slate-300 mt-0.5">
                    Locks out non-admin users in real time; only Administrators can access Voxa.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void handleQuickToggleMaintenance()}
                className={`px-4 py-2 rounded-xl text-xs font-semibold shrink-0 transition-colors ${
                  maintenanceMode
                    ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
                    : 'bg-amber-600 hover:bg-amber-700 text-white'
                }`}
              >
                {maintenanceMode ? 'Turn OFF' : 'Turn ON'}
              </button>
            </div>

            <div
              className={`rounded-2xl border p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                screenProtectionEnabled
                  ? 'bg-blue-50 dark:bg-blue-950/30 border-blue-300 dark:border-blue-800'
                  : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800'
              }`}
            >
              <div className="flex items-start gap-3">
                <div
                  className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                    screenProtectionEnabled
                      ? 'bg-blue-600 text-white'
                      : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                  }`}
                >
                  <Shield className="w-5 h-5" />
                </div>
                <div>
                  <div className="font-semibold text-sm">
                    Screen &amp; Screenshot Lock: {screenProtectionEnabled ? 'ON (Protected)' : 'OFF'}
                  </div>
                  <p className="text-xs text-slate-600 dark:text-slate-300 mt-0.5">
                    Blocks screenshots, screen sharing, screen recording, PiP, and capture across the entire app, website, and live calls.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void handleQuickToggleScreenProtection()}
                className={`px-4 py-2 rounded-xl text-xs font-semibold shrink-0 transition-colors ${
                  screenProtectionEnabled
                    ? 'bg-rose-600 hover:bg-rose-700 text-white'
                    : 'bg-blue-600 hover:bg-blue-700 text-white'
                }`}
              >
                {screenProtectionEnabled ? 'Turn OFF' : 'Turn ON'}
              </button>
            </div>
          </div>
        )}

        {/* KPI Row */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 mb-2">
              <span>Registered Accounts</span>
              <Users className="w-4 h-4 text-blue-600" />
            </div>
            <div className="text-2xl font-display font-bold tabular-nums">{users.length}</div>
            <div className="text-xs text-slate-500 mt-1 tabular-nums">
              {activeUsersCount} active · {suspendedUsersCount} suspended
            </div>
          </div>

          <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 mb-2">
              <span>Online &amp; Signaling</span>
              <Activity className="w-4 h-4 text-emerald-600" />
            </div>
            <div className="text-2xl font-display font-bold tabular-nums">{onlineNowCount}</div>
            <div className="text-xs text-slate-500 mt-1 tabular-nums">
              {health?.activeWsSockets ?? 0} live WS · {health?.pushSubscribersCount ?? 0} push
            </div>
          </div>

          <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 mb-2">
              <span>Abuse Reports</span>
              <ShieldAlert className="w-4 h-4 text-amber-600" />
            </div>
            <div className="text-2xl font-display font-bold tabular-nums">{pendingReportsCount}</div>
            <div className="text-xs text-slate-500 mt-1 tabular-nums">
              Pending review ({reports.length} total)
            </div>
          </div>

          <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 mb-2">
              <span>Media Storage</span>
              <HardDrive className="w-4 h-4 text-blue-600" />
            </div>
            <div className="text-2xl font-display font-bold tabular-nums">
              {health?.uploadsStorageMb ?? 0} MB
            </div>
            <div className="text-xs text-slate-500 mt-1 tabular-nums">
              {health?.uploadsCount ?? 0} stored attachments
            </div>
          </div>
        </div>

        {/* Admin & Moderator Team Overview */}
        <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Crown className="w-5 h-5 text-amber-500" />
              <h2 className="font-display font-semibold text-base">
                Admin &amp; Moderator Team ({adminRoles.length})
              </h2>
            </div>
            <span className="text-xs text-slate-500 dark:text-slate-400">
              {isPrimaryAdmin
                ? 'As Main Admin, you can appoint or revoke Admins and Moderators below.'
                : 'Only the Main Admin can appoint or change Admin/Moderator roles.'}
            </span>
          </div>

          {roleFeedback && (
            <div className="rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 px-3.5 py-2 text-xs text-emerald-700 dark:text-emerald-300">
              {roleFeedback}
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
            {adminRoles.map((member) => {
              const profile = userByUid.get(member.uid);
              const isMain = member.email.toLowerCase() === ADMIN_EMAIL;
              return (
                <div
                  key={member.uid}
                  className="rounded-xl border border-slate-200 dark:border-slate-800 p-3.5 flex items-center justify-between gap-3 bg-slate-50/70 dark:bg-slate-950/40"
                >
                  <div className="min-w-0">
                    <div className="font-semibold text-sm truncate">
                      {profile?.fullName || member.email}
                    </div>
                    <div className="text-xs font-mono text-slate-500 truncate">
                      {profile ? `@${profile.username}` : member.uid}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span
                      className={`px-2 py-0.5 rounded-md text-[11px] font-semibold capitalize ${
                        isMain
                          ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                          : member.role === 'admin'
                            ? 'bg-blue-100 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300'
                            : 'bg-purple-100 text-purple-700 dark:bg-purple-950/60 dark:text-purple-300'
                      }`}
                    >
                      {isMain ? 'Main Admin' : member.role}
                    </span>
                    {isPrimaryAdmin && !isMain && profile && member.uid !== currentUid && (
                      <button
                        type="button"
                        disabled={roleBusyUid === member.uid}
                        onClick={() => void handleAssignRole(profile, 'user')}
                        className="text-xs text-rose-600 hover:underline disabled:opacity-50"
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* System Health & System Config */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Server & Call Infrastructure Health */}
          <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6">
            <div className="flex items-center gap-2 mb-4">
              <Server className="w-5 h-5 text-blue-600" />
              <h2 className="font-display font-semibold text-base">
                Server &amp; WebRTC Call Health
              </h2>
            </div>
            <div className="divide-y divide-slate-100 dark:divide-slate-800 text-sm">
              <div className="py-3 flex justify-between">
                <span className="text-slate-500 dark:text-slate-400">API &amp; WebSocket Server</span>
                <span className="font-medium text-emerald-600">
                  {health?.ok ? 'Operational' : 'Checking...'}
                </span>
              </div>
              <div className="py-3 flex justify-between">
                <span className="text-slate-500 dark:text-slate-400">Process Uptime</span>
                <span className="font-mono tabular-nums">{health?.uptimeSeconds ?? 0}s</span>
              </div>
              <div className="py-3 flex justify-between">
                <span className="text-slate-500 dark:text-slate-400">Memory Usage (RSS)</span>
                <span className="font-mono tabular-nums">{health?.memoryUsageMb ?? 0} MB</span>
              </div>
              <div className="py-3 flex justify-between">
                <span className="text-slate-500 dark:text-slate-400">TURN Relay Credentials</span>
                <span className="font-medium">
                  {health?.turnConfigured ? 'Configured' : 'STUN Only (Set TURN_URL env)'}
                </span>
              </div>
              <div className="py-3 flex justify-between">
                <span className="text-slate-500 dark:text-slate-400">Runtime Version</span>
                <span className="font-mono">{health?.nodeVersion || 'Node.js'}</span>
              </div>
            </div>
          </section>

          {/* Global System Configuration */}
          <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6">
            <div className="flex items-center gap-2 mb-4">
              <Sliders className="w-5 h-5 text-blue-600" />
              <h2 className="font-display font-semibold text-base">System Configuration</h2>
            </div>
            <form onSubmit={handleSaveConfig} className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
                    Max Upload Size (MB)
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={100}
                    disabled={!canManageConfig}
                    value={maxFileSizeMb}
                    onChange={(e) => setMaxFileSizeMb(Number(e.target.value))}
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-sm font-mono disabled:opacity-60"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
                    Rate Limit (msgs/min)
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={1000}
                    disabled={!canManageConfig}
                    value={rateLimitPerMin}
                    onChange={(e) => setRateLimitPerMin(Number(e.target.value))}
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-sm font-mono disabled:opacity-60"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
                  Default STUN Server URL
                </label>
                <input
                  type="text"
                  disabled={!canManageConfig}
                  value={stunServerUrl}
                  onChange={(e) => setStunServerUrl(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-sm font-mono disabled:opacity-60"
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3 text-sm pt-1">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={!canManageConfig}
                    checked={e2eeDefault}
                    onChange={(e) => setE2eeDefault(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  <span>Enable E2EE by default</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={!canManageConfig}
                    checked={screenProtectionEnabled}
                    onChange={(e) => setScreenProtectionEnabled(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  <span>Block screenshots &amp; screen share</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={!canManageConfig}
                    checked={maintenanceMode}
                    onChange={(e) => setMaintenanceMode(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  <span>Maintenance mode</span>
                </label>
              </div>
              <div className="flex items-center justify-end gap-3 pt-2">
                {configSaved && (
                  <span className="text-xs text-emerald-600 flex items-center gap-1">
                    <CheckCircle2 className="w-4 h-4" />
                    <span>Saved</span>
                  </span>
                )}
                <button
                  type="submit"
                  disabled={!canManageConfig}
                  className="px-4 py-2 rounded-xl bg-blue-600 text-white text-sm font-medium hover:bg-blue-700 disabled:opacity-50"
                >
                  Save Configuration
                </button>
              </div>
            </form>
          </section>
        </div>

        {/* Abuse Reports Queue */}
        <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800">
            <h2 className="font-display font-semibold text-base">Abuse Reports Queue</h2>
          </div>
          {reports.length === 0 ? (
            <p className="p-6 text-sm text-slate-500">No abuse reports submitted.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="bg-slate-50 dark:bg-slate-800/50 text-xs text-slate-500">
                  <tr>
                    <th className="px-6 py-3 font-medium">Reason</th>
                    <th className="px-6 py-3 font-medium">Reported UID</th>
                    <th className="px-6 py-3 font-medium">Details</th>
                    <th className="px-6 py-3 font-medium">Status</th>
                    <th className="px-6 py-3 font-medium text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {reports.map((r) => (
                    <tr key={r.reportId}>
                      <td className="px-6 py-3.5 font-medium">{r.reason}</td>
                      <td className="px-6 py-3.5 font-mono text-xs text-slate-500">{r.reportedUserId}</td>
                      <td className="px-6 py-3.5 text-slate-600 dark:text-slate-300 max-w-xs truncate">
                        {r.details || '—'}
                      </td>
                      <td className="px-6 py-3.5 capitalize">{r.status}</td>
                      <td className="px-6 py-3.5 text-right space-x-2 whitespace-nowrap">
                        {!(r.status === 'resolved' || r.status === 'dismissed') && (
                          <>
                            <button
                              type="button"
                              onClick={() => void handleUpdateReport(r, 'resolved')}
                              className="px-3 py-1 rounded-lg bg-blue-600 text-white text-xs font-medium hover:bg-blue-700"
                            >
                              Resolve
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleUpdateReport(r, 'dismissed')}
                              className="px-3 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-xs"
                            >
                              Dismiss
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* Registered Users Directory & Role Appointment */}
        <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="font-display font-semibold text-base">
                Account Moderation &amp; Role Assignment
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Suspend/reactivate accounts, and {isPrimaryAdmin ? 'appoint Admins or Moderators.' : 'view assigned staff roles.'}
              </p>
            </div>
            <div className="relative w-full sm:w-72">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
              <input
                type="text"
                value={userFilter}
                onChange={(e) => setUserFilter(e.target.value)}
                placeholder="Filter by name, @username, phone..."
                className="w-full pl-9 pr-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs"
              />
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="bg-slate-50 dark:bg-slate-800/50 text-xs text-slate-500">
                <tr>
                  <th className="px-6 py-3 font-medium">Name</th>
                  <th className="px-6 py-3 font-medium">Username</th>
                  <th className="px-6 py-3 font-medium">Role</th>
                  <th className="px-6 py-3 font-medium">Status</th>
                  <th className="px-6 py-3 font-medium text-right">Moderation</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {filteredUsers.map((u) => {
                  const isMain = (u.discoverableEmail || '').toLowerCase() === ADMIN_EMAIL;
                  const assignedRole = isMain ? 'primary_admin' : roleByUid.get(u.uid)?.role || 'user';
                  return (
                    <tr key={u.uid}>
                      <td className="px-6 py-3.5 font-medium">{u.fullName}</td>
                      <td className="px-6 py-3.5 font-mono text-xs text-slate-500">@{u.username}</td>
                      <td className="px-6 py-3.5">
                        {isMain ? (
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 text-xs font-semibold">
                            <Crown className="w-3 h-3" />
                            <span>Main Admin</span>
                          </span>
                        ) : isPrimaryAdmin && u.uid !== currentUid ? (
                          <select
                            aria-label={`Role for ${u.fullName}`}
                            value={assignedRole}
                            disabled={roleBusyUid === u.uid}
                            onChange={(e) =>
                              void handleAssignRole(
                                u,
                                e.target.value as AssignableRole | 'user'
                              )
                            }
                            className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-medium"
                          >
                            <option value="user">Standard User</option>
                            <option value="moderator">Moderator</option>
                            <option value="admin">Admin</option>
                          </select>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-xs font-medium capitalize text-slate-600 dark:text-slate-300">
                            {assignedRole === 'user' ? (
                              'User'
                            ) : (
                              <>
                                <ShieldCheck className="w-3.5 h-3.5 text-blue-600" />
                                <span>{assignedRole}</span>
                              </>
                            )}
                          </span>
                        )}
                      </td>
                      <td className="px-6 py-3.5 capitalize">
                        {u.accountStatus === 'active' ? (
                          <span className="text-emerald-600 font-medium">Active</span>
                        ) : (
                          <span className="text-rose-600 font-medium">Suspended</span>
                        )}
                      </td>
                      <td className="px-6 py-3.5 text-right">
                        {u.uid !== currentUid && !isMain && (
                          <button
                            type="button"
                            onClick={() => void handleToggleAccountStatus(u)}
                            className={`px-3 py-1.5 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 ${
                              u.accountStatus === 'active'
                                ? 'border border-rose-200 text-rose-600 hover:bg-rose-50 dark:border-rose-900/60 dark:hover:bg-rose-950/30'
                                : 'bg-emerald-600 text-white hover:bg-emerald-700'
                            }`}
                          >
                            {u.accountStatus === 'active' ? (
                              <>
                                <UserX className="w-3.5 h-3.5" />
                                <span>Suspend</span>
                              </>
                            ) : (
                              <>
                                <UserCheck className="w-3.5 h-3.5" />
                                <span>Reactivate</span>
                              </>
                            )}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      </main>
    </div>
  );
};
