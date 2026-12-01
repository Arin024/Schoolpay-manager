import React, { createContext, useContext, useState, useEffect } from 'react';
import { User, School, SchoolSettings, UserRole } from '../types/index.js';
import { api, ApiError, clearApiReadCache, safeStorageGet, safeStorageRemove, safeStorageSet } from '../services/api.js';

const AUTH_SNAPSHOT_KEY = 'bursariq_auth_snapshot';
const AUTH_SNAPSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

interface AuthSnapshot {
  user: User;
  roles: UserRole[];
  activeRole: UserRole | null;
  activeSchoolId: string | null;
  activeSchool: School | null;
  activeSettings: SchoolSettings | null;
  impersonatedBy: string | null;
  savedAt: number;
}

function readAuthSnapshot(): AuthSnapshot | null {
  try {
    const token = safeStorageGet('bursariq_session_token') || safeStorageGet('schoolpay_session_token');
    if (!token) return null;
    const raw = safeStorageGet(AUTH_SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AuthSnapshot;
    if (!parsed || !parsed.user?.id) return null;
    if (typeof parsed.savedAt === 'number' && Date.now() - parsed.savedAt > AUTH_SNAPSHOT_MAX_AGE_MS) {
      safeStorageRemove(AUTH_SNAPSHOT_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeAuthSnapshot(snapshot: Omit<AuthSnapshot, 'savedAt'> | null): void {
  try {
    if (!snapshot || !snapshot.user?.id) {
      safeStorageRemove(AUTH_SNAPSHOT_KEY);
      return;
    }
    safeStorageSet(
      AUTH_SNAPSHOT_KEY,
      JSON.stringify({
        ...snapshot,
        savedAt: Date.now(),
      })
    );
  } catch {
    // Non-fatal if storage quota is full
  }
}

interface AuthContextType {
  user: User | null;
  roles: UserRole[];
  activeRole: UserRole | null;
  activeSchoolId: string | null;
  activeSchool: School | null;
  activeSettings: SchoolSettings | null;
  isLoading: boolean;
  isSuperAdmin: boolean;
  isSchoolOwner: boolean;
  isSchoolAdmin: boolean;
  isBursar: boolean;
  isTeacher: boolean;
  isParent: boolean;
  isStudent: boolean;
  impersonatedBy: string | null;
  login: (credentials: { email?: string; identifier?: string; password: string; schoolId?: string; schoolSlug?: string }) => Promise<void>;
  admissionLogin: (credentials: {
    admission_number: string;
    first_name: string;
    last_name: string;
    portal_pin?: string;
    portal_type: 'STUDENT' | 'PARENT';
    school_id?: string;
    school_slug?: string;
  }) => Promise<void>;
  staffCodeLogin: (credentials: {
    staff_code: string;
    school_id?: string;
    school_slug?: string;
  }) => Promise<void>;
  completeSessionAuth: (data: any) => Promise<void>;
  registerSchoolSuccess: (data: any) => void;
  logout: () => Promise<void>;
  switchSchool: (schoolId: string) => Promise<void>;
  enterSchoolAsSuperAdmin: (schoolId: string) => Promise<void>;
  exitSchoolWorkspace: () => Promise<void>;
  refreshMe: () => Promise<void>;
  startImpersonation: (token: string, schoolId: string) => Promise<void>;
  stopImpersonation: () => Promise<void>;
  setActiveSchool: React.Dispatch<React.SetStateAction<School | null>>;
  setActiveSettings: React.Dispatch<React.SetStateAction<SchoolSettings | null>>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  // Synchronously hydrate from cached snapshot (or immediately mark ready for guests) so initial paint is 0ms
  const [initialBoot] = useState(() => {
    const token = safeStorageGet('bursariq_session_token') || safeStorageGet('schoolpay_session_token');
    const snap = token ? readAuthSnapshot() : null;
    return { token, snap };
  });

  const [user, setUser] = useState<User | null>(() => initialBoot.snap?.user ?? null);
  const [roles, setRoles] = useState<UserRole[]>(() => initialBoot.snap?.roles ?? []);
  const [activeRole, setActiveRole] = useState<UserRole | null>(() => initialBoot.snap?.activeRole ?? null);
  const [activeSchoolId, setActiveSchoolId] = useState<string | null>(() => initialBoot.snap?.activeSchoolId ?? null);
  const [activeSchool, setActiveSchool] = useState<School | null>(() => initialBoot.snap?.activeSchool ?? null);
  const [activeSettings, setActiveSettings] = useState<SchoolSettings | null>(() => initialBoot.snap?.activeSettings ?? null);
  const [impersonatedBy, setImpersonatedBy] = useState<string | null>(() => initialBoot.snap?.impersonatedBy ?? null);
  // Only block with splash screen if a token exists without a local snapshot (first load after fresh deploy)
  const [isLoading, setIsLoading] = useState<boolean>(() => Boolean(initialBoot.token && !initialBoot.snap));

  const initAuth = async () => {
    const token = safeStorageGet('bursariq_session_token') || safeStorageGet('schoolpay_session_token');
    if (!token) {
      writeAuthSnapshot(null);
      setIsLoading(false);
      return;
    }

    try {
      const data = await api.getMe();
      const nextRoles = data.roles || [];
      const nextImpersonatedBy = data.impersonatedBy || null;
      setUser(data.user);
      setRoles(nextRoles);
      setImpersonatedBy(nextImpersonatedBy);

      // Authoritative school tenant priority: server activeSchoolId > server first role > stored
      const schoolIdToUse = data.activeSchoolId || (nextRoles && nextRoles[0]?.school_id) || safeStorageGet('bursariq_active_school') || null;

      setActiveSchoolId(schoolIdToUse);
      if (schoolIdToUse) {
        safeStorageSet('bursariq_active_school', schoolIdToUse);
        safeStorageSet('schoolpay_active_school', schoolIdToUse);
      } else {
        safeStorageRemove('bursariq_active_school');
        safeStorageRemove('schoolpay_active_school');
      }

      let resolvedSchool: School | null = data.activeSchool || null;
      let resolvedSettings: SchoolSettings | null = data.activeSettings || null;
      setActiveSchool(resolvedSchool);
      setActiveSettings(resolvedSettings);

      let resolvedRole: UserRole | null = null;
      if (data.activeRole !== undefined) {
        resolvedRole = data.activeRole;
      } else if (nextRoles && nextRoles.length > 0) {
        resolvedRole = nextRoles.find((r: UserRole) => r.school_id === schoolIdToUse) || nextRoles[0];
      }
      setActiveRole(resolvedRole);

      // If activeSchool was not returned from getMe but schoolIdToUse exists, hydrate it
      if (schoolIdToUse && (!resolvedSchool || !resolvedSettings)) {
        try {
          const profile = await api.getSchoolProfile(schoolIdToUse);
          if (profile.school) {
            resolvedSchool = profile.school;
            setActiveSchool(profile.school);
          }
          if (profile.settings) {
            resolvedSettings = profile.settings;
            setActiveSettings(profile.settings);
          }
        } catch {
          // non-fatal background hydrate
        }
      }

      if (data.user) {
        writeAuthSnapshot({
          user: data.user,
          roles: nextRoles,
          activeRole: resolvedRole,
          activeSchoolId: schoolIdToUse,
          activeSchool: resolvedSchool,
          activeSettings: resolvedSettings,
          impersonatedBy: nextImpersonatedBy,
        });
      }
    } catch (err: any) {
      // ONLY wipe session if server explicitly returns HTTP 401 Unauthorized
      if (err instanceof ApiError && err.status === 401) {
        console.warn('Session has genuinely expired (HTTP 401), logging out:', err.message);
        safeStorageRemove('bursariq_session_token');
        safeStorageRemove('bursariq_active_school');
        safeStorageRemove('bursariq_admin_original_token');
        safeStorageRemove('schoolpay_session_token');
        safeStorageRemove('schoolpay_active_school');
        safeStorageRemove('schoolpay_admin_original_token');
        writeAuthSnapshot(null);
        clearApiReadCache();
        setUser(null);
        setRoles([]);
        setActiveRole(null);
        setActiveSchoolId(null);
        setActiveSchool(null);
        setActiveSettings(null);
        setImpersonatedBy(null);
      } else {
        // Transient network issue, 502/503 cold start, or temporary offline
        console.warn('Transient server or network connectivity issue during auth check (retaining valid session credentials):', err?.message || err);
      }
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    initAuth();
  }, []);

  useEffect(() => {
    const handleOnline = () => {
      const token =
        safeStorageGet('bursariq_session_token') ||
        safeStorageGet('schoolpay_session_token');
      if (token && !user) {
        initAuth();
      }
    };
    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, [user]);

  const completeSessionAuth = async (data: any) => {
    clearApiReadCache();
    safeStorageSet('bursariq_session_token', data.token);
    safeStorageSet('schoolpay_session_token', data.token);

    const nextRoles = data.roles || [];
    const nextRole = data.activeRole || null;
    setUser(data.user);
    setRoles(nextRoles);
    setActiveRole(nextRole);

    let resolvedSchoolId: string | null = null;
    let resolvedSchool: School | null = null;
    let resolvedSettings: SchoolSettings | null = null;

    if (data.activeSchoolId) {
      resolvedSchoolId = data.activeSchoolId;
      safeStorageSet('bursariq_active_school', data.activeSchoolId);
      safeStorageSet('schoolpay_active_school', data.activeSchoolId);
      setActiveSchoolId(data.activeSchoolId);

      if (data.activeSchool) {
        resolvedSchool = data.activeSchool;
        setActiveSchool(data.activeSchool);
      }
      if (data.activeSettings) {
        resolvedSettings = data.activeSettings;
        setActiveSettings(data.activeSettings);
      }

      if (!data.activeSchool || !data.activeSettings) {
        try {
          const schoolDetails = await api.getSchoolProfile(data.activeSchoolId);
          resolvedSchool = schoolDetails.school;
          resolvedSettings = schoolDetails.settings;
          setActiveSchool(schoolDetails.school);
          setActiveSettings(schoolDetails.settings);
        } catch (e) {
          console.error('Error fetching initial school profile:', e);
        }
      }
    } else {
      setActiveSchoolId(null);
      setActiveSchool(null);
      setActiveSettings(null);
    }

    if (data.user) {
      writeAuthSnapshot({
        user: data.user,
        roles: nextRoles,
        activeRole: nextRole,
        activeSchoolId: resolvedSchoolId,
        activeSchool: resolvedSchool,
        activeSettings: resolvedSettings,
        impersonatedBy: null,
      });
    }
  };

  const login = async (credentials: { email?: string; identifier?: string; password: string; schoolId?: string; schoolSlug?: string }) => {
    const data = await api.login(credentials);
    await completeSessionAuth(data);
  };

  const admissionLogin = async (credentials: {
    admission_number: string;
    first_name: string;
    last_name: string;
    portal_pin?: string;
    portal_type: 'STUDENT' | 'PARENT';
    school_id?: string;
    school_slug?: string;
  }) => {
    const data = await api.admissionLogin(credentials);
    await completeSessionAuth(data);
  };

  const staffCodeLogin = async (credentials: {
    staff_code: string;
    school_id?: string;
    school_slug?: string;
  }) => {
    const data = await api.staffCodeLogin(credentials);
    await completeSessionAuth(data);
  };

  const registerSchoolSuccess = (data: any) => {
    clearApiReadCache();
    localStorage.setItem('bursariq_session_token', data.token);
    localStorage.setItem('bursariq_active_school', data.school.id);
    localStorage.setItem('schoolpay_session_token', data.token);
    localStorage.setItem('schoolpay_active_school', data.school.id);
    const ownerRoles: UserRole[] = [
      {
        id: 'ur_' + data.school.id,
        user_id: data.user.id,
        school_id: data.school.id,
        role_id: 'role_school_owner',
        role_name: 'SCHOOL_OWNER',
        role_display_name: 'School Proprietor / Owner',
        role_scope: 'SCHOOL',
        is_primary: 1,
        school_name: data.school.name,
        school_status: data.school.status,
      },
    ];
    setUser(data.user);
    setActiveSchoolId(data.school.id);
    setActiveSchool(data.school);
    if (data.settings) {
      setActiveSettings(data.settings);
    }
    setActiveRole(data.activeRole);
    setRoles(ownerRoles);
    writeAuthSnapshot({
      user: data.user,
      roles: ownerRoles,
      activeRole: data.activeRole || ownerRoles[0],
      activeSchoolId: data.school.id,
      activeSchool: data.school,
      activeSettings: data.settings || null,
      impersonatedBy: null,
    });
  };

  const logout = async () => {
    await api.logout();
    clearApiReadCache();
    writeAuthSnapshot(null);
    localStorage.removeItem('bursariq_session_token');
    localStorage.removeItem('bursariq_active_school');
    localStorage.removeItem('bursariq_admin_original_token');
    localStorage.removeItem('schoolpay_session_token');
    localStorage.removeItem('schoolpay_active_school');
    localStorage.removeItem('schoolpay_admin_original_token');
    setUser(null);
    setRoles([]);
    setActiveRole(null);
    setActiveSchoolId(null);
    setActiveSchool(null);
    setActiveSettings(null);
  };

  const switchSchool = async (schoolId: string) => {
    const matched = roles.find((r) => r.school_id === schoolId);
    if (!matched && !isSuperAdmin) return;

    clearApiReadCache();
    localStorage.setItem('bursariq_active_school', schoolId);
    localStorage.setItem('schoolpay_active_school', schoolId);
    setActiveSchoolId(schoolId);
    let nextRole = activeRole;
    if (matched) {
      nextRole = matched;
      setActiveRole(matched);
    }

    let nextSchool = activeSchool;
    let nextSettings = activeSettings;
    try {
      const switched = await api.switchActiveSchool(schoolId);
      if (switched.activeSchool) {
        nextSchool = switched.activeSchool;
        setActiveSchool(switched.activeSchool);
      }
      if (switched.activeSettings) {
        nextSettings = switched.activeSettings;
        setActiveSettings(switched.activeSettings);
      }
      if (switched.activeRole !== undefined) {
        nextRole = switched.activeRole;
        setActiveRole(switched.activeRole);
      }
    } catch {
      try {
        const details = await api.getSchoolProfile(schoolId);
        nextSchool = details.school;
        nextSettings = details.settings;
        setActiveSchool(details.school);
        setActiveSettings(details.settings);
      } catch (e) {
        console.error('Failed to switch school profile:', e);
      }
    }
    if (user) {
      writeAuthSnapshot({
        user,
        roles,
        activeRole: nextRole,
        activeSchoolId: schoolId,
        activeSchool: nextSchool,
        activeSettings: nextSettings,
        impersonatedBy,
      });
    }
  };

  const enterSchoolAsSuperAdmin = async (schoolId: string) => {
    if (!user || user.is_platform_admin !== 1) return;
    clearApiReadCache();
    localStorage.setItem('bursariq_active_school', schoolId);
    localStorage.setItem('schoolpay_active_school', schoolId);
    setActiveSchoolId(schoolId);
    setActiveRole(null);

    let nextSchool: School | null = null;
    let nextSettings: SchoolSettings | null = null;
    try {
      const switched = await api.switchActiveSchool(schoolId);
      if (switched.activeSchool) {
        nextSchool = switched.activeSchool;
        setActiveSchool(switched.activeSchool);
      }
      if (switched.activeSettings) {
        nextSettings = switched.activeSettings;
        setActiveSettings(switched.activeSettings);
      }
    } catch {
      try {
        const details = await api.getSchoolProfile(schoolId);
        nextSchool = details.school;
        nextSettings = details.settings;
        setActiveSchool(details.school);
        setActiveSettings(details.settings);
      } catch (e) {
        console.error('Failed to enter school workspace as Super Admin:', e);
      }
    }
    writeAuthSnapshot({
      user,
      roles,
      activeRole: null,
      activeSchoolId: schoolId,
      activeSchool: nextSchool,
      activeSettings: nextSettings,
      impersonatedBy,
    });
  };

  const exitSchoolWorkspace = async () => {
    clearApiReadCache();
    localStorage.removeItem('bursariq_active_school');
    localStorage.removeItem('schoolpay_active_school');
    setActiveSchoolId(null);
    setActiveSchool(null);
    setActiveSettings(null);
    setActiveRole(null);
    if (user) {
      writeAuthSnapshot({
        user,
        roles,
        activeRole: null,
        activeSchoolId: null,
        activeSchool: null,
        activeSettings: null,
        impersonatedBy,
      });
    }
    try {
      await api.exitActiveSchool();
    } catch {
      // non-fatal cleanup
    }
  };

  const refreshMe = async () => {
    if (!activeSchoolId) return;
    try {
      const details = await api.getSchoolProfile(activeSchoolId);
      setActiveSchool(details.school);
      setActiveSettings(details.settings);
      if (user) {
        writeAuthSnapshot({
          user,
          roles,
          activeRole,
          activeSchoolId,
          activeSchool: details.school,
          activeSettings: details.settings,
          impersonatedBy,
        });
      }
    } catch (e) {
      console.error('Failed to refresh school profile:', e);
    }
  };

  const startImpersonation = async (impersonationToken: string, schoolId: string) => {
    clearApiReadCache();
    writeAuthSnapshot(null);
    const currentAdminToken = localStorage.getItem('bursariq_session_token') || localStorage.getItem('schoolpay_session_token');
    if (currentAdminToken) {
      localStorage.setItem('bursariq_admin_original_token', currentAdminToken);
      localStorage.setItem('schoolpay_admin_original_token', currentAdminToken);
    }
    localStorage.setItem('bursariq_session_token', impersonationToken);
    localStorage.setItem('bursariq_active_school', schoolId);
    localStorage.setItem('schoolpay_session_token', impersonationToken);
    localStorage.setItem('schoolpay_active_school', schoolId);
    await initAuth();
  };

  const stopImpersonation = async () => {
    clearApiReadCache();
    writeAuthSnapshot(null);
    try {
      await api.exitImpersonation();
    } catch (e) {
      console.warn('Failed to call exit-impersonation endpoint:', e);
    }
    const adminToken = localStorage.getItem('bursariq_admin_original_token') || localStorage.getItem('schoolpay_admin_original_token');
    localStorage.removeItem('bursariq_admin_original_token');
    localStorage.removeItem('bursariq_active_school');
    localStorage.removeItem('schoolpay_admin_original_token');
    localStorage.removeItem('schoolpay_active_school');
    if (adminToken) {
      localStorage.setItem('bursariq_session_token', adminToken);
      localStorage.setItem('schoolpay_session_token', adminToken);
      await initAuth();
    } else {
      await logout();
    }
  };

  const isSuperAdmin = Boolean(user && user.is_platform_admin === 1);
  const isSchoolOwner = activeRole?.role_name === 'SCHOOL_OWNER';
  const isSchoolAdmin = activeRole?.role_name === 'SCHOOL_ADMIN' || isSchoolOwner;
  const isBursar = activeRole?.role_name === 'BURSAR';
  const isTeacher = activeRole?.role_name === 'TEACHER';
  const isParent = activeRole?.role_name === 'PARENT';
  const isStudent = activeRole?.role_name === 'STUDENT';

  return (
    <AuthContext.Provider
      value={{
        user,
        roles,
        activeRole,
        activeSchoolId,
        activeSchool,
        activeSettings,
        isLoading,
        isSuperAdmin,
        isSchoolOwner,
        isSchoolAdmin,
        isBursar,
        isTeacher,
        isParent,
        isStudent,
        impersonatedBy,
        login,
        admissionLogin,
        staffCodeLogin,
        completeSessionAuth,
        registerSchoolSuccess,
        logout,
        switchSchool,
        enterSchoolAsSuperAdmin,
        exitSchoolWorkspace,
        refreshMe,
        startImpersonation,
        stopImpersonation,
        setActiveSchool,
        setActiveSettings,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
