/**
 * src/lib/login-guard.js
 * 阶段 1-C：登录失败锁定与审计（对应迁移 0010）
 */

import { sha256Hex } from './session.js';

export async function checkLock(env, userId) {
  const row = await env.DB.prepare(
    'SELECT failed_attempt_count, locked_until FROM app_users WHERE id = ?1'
  )
    .bind(userId)
    .first();

  if (!row?.locked_until) return { locked: false };

  const until = new Date(row.locked_until).getTime();
  const now = Date.now();

  if (until <= now) return { locked: false };

  return { locked: true, retryAfterSeconds: Math.ceil((until - now) / 1000) };
}

export async function recordAttempt(env, { username, ip, succeeded, userId, maxAttempts = 5, lockoutMinutes = 15 }) {
  const ipHash = ip ? await sha256Hex(ip) : 'unknown';

  await env.DB.prepare(
    `INSERT INTO auth_login_attempts (username, ip_hash, succeeded)
     VALUES (?1, ?2, ?3)`
  )
    .bind(username, ipHash, succeeded ? 1 : 0)
    .run();

  if (succeeded) {
    if (userId) {
      await env.DB.prepare(
        `UPDATE app_users
            SET failed_attempt_count = 0,
                locked_until = NULL,
                last_login_at = CURRENT_TIMESTAMP
          WHERE id = ?1`
      )
        .bind(userId)
        .run();
    }
    return { locked: false };
  }

  if (!userId) return { locked: false };

  const row = await env.DB.prepare(
    'SELECT failed_attempt_count FROM app_users WHERE id = ?1'
  )
    .bind(userId)
    .first();

  const next = (row?.failed_attempt_count ?? 0) + 1;

  if (next >= maxAttempts) {
    await env.DB.prepare(
      `UPDATE app_users
          SET failed_attempt_count = ?2,
              locked_until = datetime('now', ?3)
        WHERE id = ?1`
    )
      .bind(userId, next, `+${lockoutMinutes} minutes`)
      .run();
    return { locked: true, lockoutMinutes };
  }

  await env.DB.prepare(
    'UPDATE app_users SET failed_attempt_count = ?2 WHERE id = ?1'
  )
    .bind(userId, next)
    .run();

  return { locked: false, remainingAttempts: maxAttempts - next };
}

export async function writeAudit(env, { actor, actorUserId, module, action, entityType, entityId, before, after, ip }) {
  const ipHash = ip ? await sha256Hex(ip) : null;

  try {
    await env.DB.prepare(
      `INSERT INTO audit_logs
         (actor, actor_user_id, module, action, entity_type, entity_id, ip_hash, before_json, after_json, details_json)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`
    )
      .bind(
        actor ?? null,
        actorUserId ?? null,
        module ?? null,
        action,
        entityType,
        entityId ?? null,
        ipHash,
        before ? JSON.stringify(before) : null,
        after ? JSON.stringify(after) : null,
        after ? JSON.stringify(after) : null
      )
      .run();
  } catch (err) {
    console.error('[audit] write failed:', err?.message ?? err);
  }
}
