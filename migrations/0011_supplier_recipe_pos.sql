/**
 * src/routes/auth.js
 * 阶段 1-D：登录 / 登出 / 当前用户 / 改密 接口
 *
 * 集成：
 *   import { createAuthRoutes } from './routes/auth.js';
 *   const auth = createAuthRoutes({ verifyPassword, hashPassword });
 *   const authRes = await auth.handle(request, env, url);
 *   if (authRes) return authRes;
 */

import { getSettings } from '../lib/settings.js';
import {
  createSession,
  validateSession,
  revokeSession,
  revokeAllSessions,
  sessionCookie,
  clearSessionCookie,
} from '../lib/session.js';
import { checkLock, recordAttempt, writeAudit } from '../lib/login-guard.js';

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });

const bad = (message, status = 400, extra = {}) =>
  json({ ok: false, error: message, ...extra }, status);

function clientIp(request) {
  return (
    request.headers.get('CF-Connecting-IP') ||
    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
    ''
  );
}

function readCookie(request, name) {
  const raw = request.headers.get('Cookie') || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return '';
}

export function createAuthRoutes({ verifyPassword, hashPassword }) {
  async function login(request, env) {
    const settings = await getSettings(env);
    const ip = clientIp(request);

    let body;
    try {
      body = await request.json();
    } catch {
      return bad('请求体必须是 JSON');
    }

    const username = String(body.username ?? '').trim();
    const password = String(body.password ?? '');

    if (!username || !password) return bad('用户名和密码不能为空');

    const user = await env.DB.prepare(
      `SELECT id, username, display_name, password_salt, password_hash,
              is_active, must_change_password
         FROM app_users
        WHERE username = ?1 COLLATE NOCASE`
    )
      .bind(username)
      .first();

    if (!user) {
      await recordAttempt(env, {
        username,
        ip,
        succeeded: false,
        userId: null,
        maxAttempts: settings['auth.max_failed_attempts'],
        lockoutMinutes: settings['auth.lockout_minutes'],
      });
      return bad('用户名或密码错误', 401);
    }

    if (!user.is_active) return bad('账号已停用，请联系管理员', 403);

    const lock = await checkLock(env, user.id);
    if (lock.locked) {
      return bad('账号已锁定，请稍后再试', 429, { retryAfterSeconds: lock.retryAfterSeconds });
    }

    const ok = await verifyPassword(password, user.password_salt, user.password_hash);

    if (!ok) {
      const result = await recordAttempt(env, {
        username,
        ip,
        succeeded: false,
        userId: user.id,
        maxAttempts: settings['auth.max_failed_attempts'],
        lockoutMinutes: settings['auth.lockout_minutes'],
      });

      await writeAudit(env, {
        actor: username,
        actorUserId: user.id,
        module: 'auth',
        action: 'login.failed',
        entityType: 'app_users',
        entityId: user.id,
        ip,
      });

      if (result.locked) {
        return bad('连续失败次数过多，账号已锁定', 429, {
          retryAfterSeconds: settings['auth.lockout_minutes'] * 60,
        });
      }

      return bad('用户名或密码错误', 401, {
        remainingAttempts: result.remainingAttempts,
      });
    }

    await recordAttempt(env, {
      username,
      ip,
      succeeded: true,
      userId: user.id,
      maxAttempts: settings['auth.max_failed_attempts'],
      lockoutMinutes: settings['auth.lockout_minutes'],
    });

    const { token, expiresAt } = await createSession(env, {
      userId: user.id,
      ip,
      userAgent: request.headers.get('User-Agent') || '',
      absoluteTimeoutHours: settings['session.absolute_timeout_hours'],
    });

    await writeAudit(env, {
      actor: username,
      actorUserId: user.id,
      module: 'auth',
      action: 'login.success',
      entityType: 'app_users',
      entityId: user.id,
      ip,
    });

    return json(
      {
        ok: true,
        user: {
          id: user.id,
          username: user.username,
          displayName: user.display_name,
          mustChangePassword: !!user.must_change_password,
        },
        expiresAt,
      },
      200,
      { 'Set-Cookie': sessionCookie(request, token, settings['session.absolute_timeout_hours'] * 3600) }
    );
  }

  async function logout(request, env) {
    const token = readCookie(request, 'erp_session');
    const settings = await getSettings(env);
    const ctx = await validateSession(env, token, settings['session.idle_timeout_minutes']);

    if (ctx) {
      await revokeSession(env, ctx.session.id);
      await writeAudit(env, {
        actor: ctx.user.username,
        actorUserId: ctx.user.id,
        module: 'auth',
        action: 'logout',
        entityType: 'app_users',
        entityId: ctx.user.id,
        ip: clientIp(request),
      });
    }

    return json({ ok: true }, 200, { 'Set-Cookie': clearSessionCookie(request) });
  }

  async function me(request, env) {
    const settings = await getSettings(env);
    const token = readCookie(request, 'erp_session');
    const ctx = await validateSession(env, token, settings['session.idle_timeout_minutes']);

    if (!ctx) return bad('未登录或会话已过期', 401);

    const perms = await env.DB.prepare(
      `SELECT p.code
         FROM app_user_positions up
         JOIN app_position_permissions pp ON pp.position_id = up.position_id
         JOIN app_permissions p ON p.code = pp.permission_code
        WHERE up.user_id = ?1`
    )
      .bind(ctx.user.id)
      .all();

    return json({
      ok: true,
      user: ctx.user,
      permissions: (perms.results ?? []).map((r) => r.code),
    });
  }

  async function changePassword(request, env) {
    const settings = await getSettings(env);
    const token = readCookie(request, 'erp_session');
    const ctx = await validateSession(env, token, settings['session.idle_timeout_minutes']);

    if (!ctx) return bad('未登录或会话已过期', 401);

    let body;
    try {
      body = await request.json();
    } catch {
      return bad('请求体必须是 JSON');
    }

    const currentPassword = String(body.currentPassword ?? '');
    const newPassword = String(body.newPassword ?? '');

    if (newPassword.length < 8) return bad('新密码至少 8 位');

    const user = await env.DB.prepare(
      'SELECT password_salt, password_hash FROM app_users WHERE id = ?1'
    )
      .bind(ctx.user.id)
      .first();

    const ok = await verifyPassword(currentPassword, user.password_salt, user.password_hash);
    if (!ok) return bad('当前密码不正确', 401);

    const { salt, hash } = await hashPassword(newPassword);

    await env.DB.prepare(
      `UPDATE app_users
          SET password_salt = ?2,
              password_hash = ?3,
              must_change_password = 0,
              password_changed_at = CURRENT_TIMESTAMP,
              updated_at = CURRENT_TIMESTAMP
        WHERE id = ?1`
    )
      .bind(ctx.user.id, salt, hash)
      .run();

    await revokeAllSessions(env, ctx.user.id, ctx.session.id);

    await writeAudit(env, {
      actor: ctx.user.username,
      actorUserId: ctx.user.id,
      module: 'auth',
      action: 'password.changed',
      entityType: 'app_users',
      entityId: ctx.user.id,
      ip: clientIp(request),
    });

    return json({ ok: true });
  }

  async function handle(request, env, url) {
    const path = url.pathname.replace(/^\/api/, '');
    const method = request.method.toUpperCase();

    if (path === '/auth/login' && method === 'POST') return login(request, env);
    if (path === '/auth/logout' && method === 'POST') return logout(request, env);
    if (path === '/auth/me' && method === 'GET') return me(request, env);
    if (path === '/auth/change-password' && method === 'POST') return changePassword(request, env);

    return null;
  }

  return { handle, login, logout, me, changePassword };
}
