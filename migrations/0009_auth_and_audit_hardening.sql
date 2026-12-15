/**
 * src/lib/session.js
 * 阶段 1-B：加固后的会话管理（对应迁移 0009）
 */

const enc = new TextEncoder();

export async function sha256Hex(input) {
  const buf = await crypto.subtle.digest('SHA-256', enc.encode(input));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function randomToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export function sessionCookie(request, token, maxAgeSeconds = 43200) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `erp_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure}`;
}

export function clearSessionCookie(request) {
  return sessionCookie(request, '', 0);
}

export async function createSession(env, { userId, ip, userAgent, absoluteTimeoutHours = 12 }) {
  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  const ipHash = ip ? await sha256Hex(ip) : null;
  const expiresAt = new Date(Date.now() + absoluteTimeoutHours * 3600_000).toISOString();

  await env.DB.prepare(
    `INSERT INTO app_sessions (user_id, token_hash, expires_at, ip_hash, user_agent, last_seen_at)
     VALUES (?1, ?2, ?3, ?4, ?5, CURRENT_TIMESTAMP)`
  )
    .bind(userId, tokenHash, expiresAt, ipHash, userAgent ?? null)
    .run();

  return { token, tokenHash, expiresAt };
}

export async function validateSession(env, token, idleTimeoutMinutes = 120) {
  if (!token) return null;

  const tokenHash = await sha256Hex(token);

  const row = await env.DB.prepare(
    `SELECT s.id            AS session_id,
            s.user_id       AS user_id,
            s.expires_at    AS expires_at,
            s.revoked_at    AS revoked_at,
            s.last_seen_at  AS last_seen_at,
            u.id            AS id,
            u.username      AS username,
            u.display_name  AS display_name,
            u.role          AS role,
            u.role_code     AS role_code,
            u.is_active     AS is_active,
            u.must_change_password AS must_change_password
       FROM app_sessions s
       JOIN app_users u ON u.id = s.user_id
      WHERE s.token_hash = ?1`
  )
    .bind(tokenHash)
    .first();

  if (!row) return null;
  if (row.revoked_at) return null;
  if (!row.is_active) return null;

  const now = Date.now();

  if (new Date(row.expires_at).getTime() <= now) return null;

  if (row.last_seen_at) {
    const idleMs = now - new Date(row.last_seen_at).getTime();
    if (idleMs > idleTimeoutMinutes * 60_000) {
      await revokeSession(env, row.session_id);
      return null;
    }
  }

  if (!row.last_seen_at || now - new Date(row.last_seen_at).getTime() > 300_000) {
    await env.DB.prepare(
      'UPDATE app_sessions SET last_seen_at = CURRENT_TIMESTAMP WHERE id = ?1'
    )
      .bind(row.session_id)
      .run();
  }

  return {
    session: { id: row.session_id, expiresAt: row.expires_at },
    user: {
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      role: row.role,
      roleCode: row.role_code,
      mustChangePassword: !!row.must_change_password,
    },
  };
}

export async function revokeSession(env, sessionId) {
  await env.DB.prepare(
    'UPDATE app_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE id = ?1 AND revoked_at IS NULL'
  )
    .bind(sessionId)
    .run();
}

export async function revokeAllSessions(env, userId, exceptSessionId = null) {
  await env.DB.prepare(
    `UPDATE app_sessions
        SET revoked_at = CURRENT_TIMESTAMP
      WHERE user_id = ?1
        AND revoked_at IS NULL
        AND (?2 IS NULL OR id <> ?2)`
  )
    .bind(userId, exceptSessionId)
    .run();
}

export async function purgeExpiredSessions(env) {
  const { meta } = await env.DB.prepare(
    `DELETE FROM app_sessions
      WHERE expires_at <= CURRENT_TIMESTAMP
         OR (revoked_at IS NOT NULL AND revoked_at <= datetime('now', '-7 days'))`
  ).run();
  return meta?.changes ?? 0;
}
