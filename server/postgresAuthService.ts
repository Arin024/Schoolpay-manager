/**
 * BURSARIQ - POSTGRESQL ASYNC AUTHENTICATION & SESSION SERVICE
 *
 * Implements asynchronous, PostgreSQL-native authentication, session creation,
 * session validation, tenant resolution, and impersonation.
 *
 * Replaces synchronous SQLite sessions in server/auth.ts and server/tenantMiddleware.ts
 * when connected to PostgreSQL (pg.Pool).
 */

import crypto from 'node:crypto';
import pg from 'pg';
import { getPgPool, cacheDb, markPgConnected, isTransientPgError } from './db.ts';
import type { UserRecord, UserRoleRecord } from './auth.ts';

async function execPg(
  runner: pg.Pool | pg.PoolClient,
  sql: string,
  params: any[] = []
): Promise<pg.QueryResult<any>> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await runner.query(sql, params);
      markPgConnected();
      return res;
    } catch (err: any) {
      if (attempt === 1 && !('release' in runner) && isTransientPgError(err)) {
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }
      throw err;
    }
  }
  throw new Error('PostgreSQL session query retry exhausted');
}

export interface SessionData {
  user: UserRecord;
  schoolId: string | null;
  roles: UserRoleRecord[];
  impersonatedBy: string | null;
  school?: { id: string; status: string; name: string; [key: string]: any } | null;
}

const SESSION_CACHE_TTL_MS = 45_000;
const SCHOOL_CACHE_TTL_MS = 45_000;
const MAX_CACHE_ENTRIES = 500;
const SQLITE_SYNC_INTERVAL_MS = 5 * 60 * 1000;

const sessionCache = new Map<string, { data: SessionData; expiresAt: number }>();
const schoolCache = new Map<string, { school: any; expiresAt: number }>();
const lastSchoolSqliteSyncAt = new Map<string, number>();

export function invalidateSessionCache(token?: string | null): void {
  if (!token) return;
  sessionCache.delete(token);
}

export function invalidateUserSessionCache(userId?: string | null): void {
  if (!userId) return;
  for (const [key, entry] of sessionCache.entries()) {
    if (entry.data.user.id === userId) {
      sessionCache.delete(key);
    }
  }
}

export function invalidateSchoolCache(schoolId?: string | null): void {
  if (!schoolId) return;
  schoolCache.delete(schoolId);
  for (const [key, entry] of sessionCache.entries()) {
    if (entry.data.schoolId === schoolId || entry.data.school?.id === schoolId) {
      sessionCache.delete(key);
    }
  }
}

export async function getSchoolCachedPg(schoolId: string): Promise<any | null> {
  if (!schoolId) return null;
  const cached = schoolCache.get(schoolId);
  const now = Date.now();
  if (cached && cached.expiresAt > now) {
    return cached.school;
  }

  const pool = getPgPool();
  if (!pool) return null;

  const pgRes = await execPg(pool, 'SELECT * FROM schools WHERE id = $1', [schoolId]);
  if (pgRes.rows.length === 0) return null;

  const school = pgRes.rows[0];
  if (schoolCache.size >= MAX_CACHE_ENTRIES) {
    schoolCache.clear();
  }
  schoolCache.set(schoolId, { school, expiresAt: now + SCHOOL_CACHE_TTL_MS });

  // Throttled non-blocking SQLite cache sync (at most once every 5 minutes per school)
  const lastSync = lastSchoolSqliteSyncAt.get(schoolId) || 0;
  if (now - lastSync > SQLITE_SYNC_INTERVAL_MS) {
    lastSchoolSqliteSyncAt.set(schoolId, now);
    try {
      cacheDb.prepare(`
        INSERT INTO schools (id, name, slug, type, status, address, state, lga, phone, email, website, current_plan_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          status = excluded.status,
          address = excluded.address,
          state = excluded.state,
          lga = excluded.lga,
          phone = excluded.phone,
          email = excluded.email,
          website = excluded.website,
          current_plan_id = COALESCE(excluded.current_plan_id, schools.current_plan_id)
      `).run(
        school.id,
        school.name,
        school.slug,
        school.type || 'MIXED',
        school.status || 'TRIAL',
        school.address || '',
        school.state || '',
        school.lga || '',
        school.phone || '',
        school.email || '',
        school.website || null,
        school.current_plan_id || null
      );
    } catch {}
  }

  return school;
}

/**
 * Creates a new session in PostgreSQL
 */
export async function createSessionPg(
  userId: string,
  schoolId?: string | null,
  ip?: string,
  userAgent?: string,
  poolClient?: pg.PoolClient
): Promise<string> {
  const token = crypto.randomBytes(32).toString('hex');
  const sessionId = 'ses_' + crypto.randomUUID();
  const pool = poolClient || getPgPool();

  if (!pool) {
    throw new Error('PostgreSQL pool not available for createSessionPg');
  }

  await pool.query(
    `INSERT INTO sessions (id, token, user_id, school_id, ip_address, user_agent, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP + INTERVAL '7 days')`,
    [sessionId, token, userId, schoolId || null, ip || null, userAgent || null]
  );
  markPgConnected();

  return token;
}

/**
 * Creates an impersonation session in PostgreSQL
 */
export async function createImpersonationSessionPg(
  targetUserId: string,
  targetSchoolId: string,
  superAdminId: string,
  ip?: string,
  userAgent?: string,
  poolClient?: pg.PoolClient
): Promise<string> {
  const token = 'imp_' + crypto.randomBytes(32).toString('hex');
  const sessionId = 'ses_imp_' + crypto.randomUUID();
  const pool = poolClient || getPgPool();

  if (!pool) {
    throw new Error('PostgreSQL pool not available for createImpersonationSessionPg');
  }

  await pool.query(
    `INSERT INTO sessions (id, token, user_id, school_id, impersonated_by, ip_address, user_agent, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP + INTERVAL '2 hours')`,
    [sessionId, token, targetUserId, targetSchoolId, superAdminId, ip || null, userAgent || null]
  );
  markPgConnected();

  return token;
}

/**
 * Validates a session token asynchronously against PostgreSQL.
 * Optimized to execute at most 2 roundtrips on cache miss (1 JOIN + parallel roles/school)
 * and 0 roundtrips on 15s warm cache hits, with instant invalidation on logout/switch/deactivation.
 */
export async function validateSessionPg(
  token: string,
  poolClient?: pg.PoolClient
): Promise<SessionData | null> {
  if (!token || token.trim() === '') return null;
  const now = Date.now();

  if (!poolClient) {
    const cached = sessionCache.get(token);
    if (cached && cached.expiresAt > now) {
      return cached.data;
    }
  }

  const pool = poolClient || getPgPool();
  if (!pool) return null;

  // 1. Single JOIN query for active session + active user (saves 1 full WAN roundtrip)
  const sessionUserRes = await execPg(
    pool,
    `SELECT
       s.id AS _session_id,
       s.token AS _session_token,
       s.user_id AS _session_user_id,
       s.school_id AS _session_school_id,
       s.impersonated_by AS _session_impersonated_by,
       s.ip_address AS _session_ip_address,
       s.user_agent AS _session_user_agent,
       s.expires_at AS _session_expires_at,
       u.*
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token = $1
       AND s.expires_at > CURRENT_TIMESTAMP
       AND u.is_active = 1
     LIMIT 1`,
    [token]
  );

  if (sessionUserRes.rows.length === 0) {
    sessionCache.delete(token);
    return null;
  }

  const row = sessionUserRes.rows[0];
  const session = {
    id: row._session_id,
    token: row._session_token,
    user_id: row._session_user_id,
    school_id: row._session_school_id,
    impersonated_by: row._session_impersonated_by,
    ip_address: row._session_ip_address,
    user_agent: row._session_user_agent,
    expires_at: row._session_expires_at,
  };
  const user: UserRecord = {
    id: row.id,
    email: row.email,
    password_hash: row.password_hash,
    salt: row.salt,
    full_name: row.full_name,
    phone: row.phone,
    is_platform_admin: row.is_platform_admin,
    is_active: row.is_active,
    created_at: row.created_at,
    updated_at: row.updated_at,
  } as UserRecord;

  // 2. Fetch user roles and (if known) school record in parallel
  const rolesPromise = execPg(
    pool,
    `SELECT ur.*, r.name as role_name, r.display_name as role_display_name, r.scope as role_scope,
            s.name as school_name, s.status as school_status
     FROM user_roles ur
     JOIN roles r ON ur.role_id = r.id
     LEFT JOIN schools s ON ur.school_id = s.id
     WHERE ur.user_id = $1
     ORDER BY ur.is_primary DESC, ur.created_at ASC`,
    [user.id]
  );
  const schoolPromise =
    session.school_id && !poolClient
      ? getSchoolCachedPg(session.school_id).catch(() => null)
      : session.school_id
        ? execPg(pool, 'SELECT * FROM schools WHERE id = $1', [session.school_id])
            .then((r) => r.rows[0] || null)
            .catch(() => null)
        : Promise.resolve(null);

  const [rolesRes, prefetchedSchool] = await Promise.all([rolesPromise, schoolPromise]);
  const roles: UserRoleRecord[] = rolesRes.rows;
  let schoolRecord: any = prefetchedSchool;

  // 3. Derive active school tenant context
  let resolvedSchoolId = session.school_id;
  if (!resolvedSchoolId && user.is_platform_admin !== 1 && roles.length > 0) {
    const primarySchoolRole = roles.find((r) => r.school_id !== null);
    if (primarySchoolRole && primarySchoolRole.school_id) {
      resolvedSchoolId = primarySchoolRole.school_id;
      pool
        .query('UPDATE sessions SET school_id = $1 WHERE id = $2', [resolvedSchoolId, session.id])
        .catch(() => {});
      if (!schoolRecord && !poolClient) {
        schoolRecord = await getSchoolCachedPg(resolvedSchoolId).catch(() => null);
      }
    }
  }

  // 4. Sliding session extension (non-blocking)
  pool
    .query(
      `UPDATE sessions 
       SET expires_at = CURRENT_TIMESTAMP + INTERVAL '7 days'
       WHERE id = $1 AND expires_at < CURRENT_TIMESTAMP + INTERVAL '5 days'`,
      [session.id]
    )
    .catch(() => {});

  // 5. Lightweight local SQLite fallback sync (zero extra PG roundtrips!)
  try {
    cacheDb.prepare(`
      INSERT INTO users (id, email, password_hash, salt, full_name, phone, is_platform_admin, is_active, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        email = excluded.email,
        password_hash = excluded.password_hash,
        salt = excluded.salt,
        full_name = excluded.full_name,
        phone = excluded.phone,
        is_platform_admin = excluded.is_platform_admin,
        is_active = excluded.is_active
    `).run(
      user.id,
      user.email,
      user.password_hash,
      user.salt,
      user.full_name,
      user.phone || null,
      user.is_platform_admin,
      user.is_active,
      user.created_at ? new Date(user.created_at).toISOString() : new Date().toISOString()
    );

    for (const r of roles) {
      try {
        cacheDb.prepare(`
          INSERT INTO user_roles (id, user_id, school_id, role_id, is_primary)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(user_id, school_id, role_id) DO UPDATE SET
            is_primary = excluded.is_primary
        `).run(r.id, r.user_id, r.school_id || null, r.role_id, r.is_primary ? 1 : 0);
      } catch {}
    }

    cacheDb.prepare(`
      INSERT INTO sessions (id, token, user_id, school_id, impersonated_by, ip_address, user_agent, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        token = excluded.token,
        school_id = excluded.school_id,
        expires_at = excluded.expires_at
    `).run(
      session.id,
      session.token,
      session.user_id,
      resolvedSchoolId || null,
      session.impersonated_by || null,
      session.ip_address || null,
      session.user_agent || null,
      session.expires_at ? new Date(session.expires_at).toISOString() : new Date(Date.now() + 7 * 86400000).toISOString()
    );
  } catch {
    // Non-blocking cache sync
  }

  const result: SessionData = {
    user,
    schoolId: resolvedSchoolId,
    roles,
    impersonatedBy: session.impersonated_by || null,
    school: schoolRecord || null,
  };

  if (!poolClient) {
    if (sessionCache.size >= MAX_CACHE_ENTRIES) {
      sessionCache.clear();
    }
    sessionCache.set(token, { data: result, expiresAt: now + SESSION_CACHE_TTL_MS });
  }

  return result;
}

/**
 * Destroys a session in PostgreSQL
 */
export async function destroySessionPg(
  token: string,
  poolClient?: pg.PoolClient
): Promise<void> {
  invalidateSessionCache(token);
  const pool = poolClient || getPgPool();
  if (!pool) return;

  await pool.query('DELETE FROM sessions WHERE token = $1', [token]);
}
