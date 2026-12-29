import { env } from '../config/env.js';
import { getSupabaseAdmin, getSupabasePublic, localStore } from '../config/supabase.js';
import { repo } from '../repositories/store.repository.js';
import { randomToken, sha256, hashPassword, verifyPassword } from '../utils/crypto.js';
import { Errors } from '../utils/errors.js';
import { createRateLimiter } from '../middleware/rate-limit.js';
import {
  GUEST_COOKIE_NAME,
  USER_COOKIE_NAME,
  resolveActor,
  requireRegisteredUser
} from '../middleware/auth.js';

export async function authRoutes(fastify) {
  const guestLimiter = createRateLimiter({
    name: 'guest_create',
    limit: env.rateLimits.guestPerHour,
    windowSeconds: 3600,
    keyType: 'ip'
  });

  const loginLimiter = createRateLimiter({
    name: 'login_fail',
    limit: env.rateLimits.loginFailPer15Min,
    windowSeconds: 900,
    keyType: 'account_ip'
  });

  const registerLimiter = createRateLimiter({
    name: 'register',
    limit: env.rateLimits.registerPerHour,
    windowSeconds: 3600,
    keyType: 'ip'
  });

  // Create or reuse guest session
  fastify.post('/api/auth/guest', { preHandler: [guestLimiter] }, async (request, reply) => {
    const existing = await resolveActor(request);
    if (existing.type === 'guest') {
      return { mode: 'guest', sessionId: existing.sessionId };
    }

    const rawToken = randomToken(32);
    const expiresAt = new Date(Date.now() + env.guestSessionTtlHours * 3600 * 1000).toISOString();
    const session = await repo.createGuestSession({
      tokenHash: sha256(rawToken),
      ipHash: sha256(request.ip || '127.0.0.1'),
      userAgentHash: sha256(request.headers['user-agent'] || ''),
      expiresAt
    });

    reply.setCookie(GUEST_COOKIE_NAME, rawToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: env.nodeEnv === 'production',
      path: '/',
      maxAge: env.guestSessionTtlHours * 3600
    });

    return { mode: 'guest', sessionId: session.id, expiresAt };
  });

  // Register new user
  fastify.post('/api/auth/register', { preHandler: [registerLimiter] }, async (request, reply) => {
    const { email, password, fullName } = request.body || {};
    if (!email || !password || String(password).length < 8) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Valid email and password (minimum 8 characters) are required.',
          requestId: request.id,
          retryable: false
        }
      });
    }

    const existing = await repo.findProfileByEmail(email);
    if (existing) {
      throw Errors.conflict('An account with this email already exists.');
    }

    if (!env.localDevMode) {
      const { data, error } = await getSupabasePublic().auth.signUp({
        email: email.trim().toLowerCase(),
        password,
        options: { data: { full_name: fullName || '' } }
      });
      if (error) throw Errors.conflict(error.message);
      if (data.user) {
        await getSupabaseAdmin().from('profiles').upsert({
          id: data.user.id,
          email: email.trim().toLowerCase(),
          full_name: fullName || '',
          role: 'user',
          is_active: true
        }, { onConflict: 'id' });
      }
      return { user: { id: data.user?.id, email: data.user?.email } };
    }

    const profile = await repo.createLocalProfile({
      email,
      passwordHash: hashPassword(password),
      fullName: fullName || '',
      role: 'user'
    });

    const rawToken = randomToken(32);
    localStore.user_sessions.set(sha256(rawToken), {
      id: randomToken(12),
      userId: profile.id,
      expiresAt: Date.now() + 24 * 3600 * 1000
    });

    reply.setCookie(USER_COOKIE_NAME, rawToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: env.nodeEnv === 'production',
      path: '/',
      maxAge: 24 * 3600
    });

    await repo.addAuditLog({
      actor_type: 'user',
      actor_id: profile.id,
      action: 'auth.register',
      resource_type: 'profile',
      resource_id: profile.id,
      ip_hash: sha256(request.ip || '')
    });

    return {
      user: {
        id: profile.id,
        email: profile.email,
        fullName: profile.full_name,
        role: profile.role
      }
    };
  });

  // Login
  fastify.post('/api/auth/login', { preHandler: [loginLimiter] }, async (request, reply) => {
    const { email, password } = request.body || {};
    if (!email || !password) {
      throw Errors.unauthorized('Email and password are required.');
    }

    if (!env.localDevMode) {
      const { data, error } = await getSupabasePublic().auth.signInWithPassword({
        email: email.trim().toLowerCase(),
        password
      });
      if (error || !data.session) {
        throw Errors.unauthorized('Invalid email or password.');
      }
      let profile = await repo.findProfileById(data.user.id);
      if (!profile) {
        const { data: inserted } = await getSupabaseAdmin().from('profiles').upsert({
          id: data.user.id,
          email: data.user.email,
          full_name: data.user.user_metadata?.full_name || '',
          role: 'user',
          is_active: true
        }, { onConflict: 'id' }).select().single();
        profile = inserted;
      }
      reply.setCookie(USER_COOKIE_NAME, data.session.access_token, {
        httpOnly: true,
        sameSite: 'lax',
        secure: env.nodeEnv === 'production',
        path: '/',
        maxAge: data.session.expires_in
      });
      return {
        user: {
          id: profile.id,
          email: profile.email,
          fullName: profile.full_name,
          role: profile.role
        }
      };
    }

    const profile = await repo.findProfileByEmail(email);
    if (!profile || !verifyPassword(password, profile.password_hash)) {
      await repo.addAuditLog({
        actor_type: 'anonymous',
        action: 'auth.login_failed',
        resource_type: 'profile',
        ip_hash: sha256(request.ip || ''),
        status: 'failed'
      });
      throw Errors.unauthorized('Invalid email or password.');
    }

    const rawToken = randomToken(32);
    localStore.user_sessions.set(sha256(rawToken), {
      id: randomToken(12),
      userId: profile.id,
      expiresAt: Date.now() + 24 * 3600 * 1000
    });

    reply.setCookie(USER_COOKIE_NAME, rawToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: env.nodeEnv === 'production',
      path: '/',
      maxAge: 24 * 3600
    });

    await repo.addAuditLog({
      actor_type: profile.role,
      actor_id: profile.id,
      action: 'auth.login',
      resource_type: 'profile',
      resource_id: profile.id,
      ip_hash: sha256(request.ip || '')
    });

    return {
      user: {
        id: profile.id,
        email: profile.email,
        fullName: profile.full_name,
        role: profile.role,
        preferences: {
          defaultColorMode: profile.default_color_mode,
          defaultDuplex: profile.default_duplex,
          defaultPaperSize: profile.default_paper_size
        }
      }
    };
  });

  // Logout
  fastify.post('/api/auth/logout', async (request, reply) => {
    const userToken = request.cookies?.[USER_COOKIE_NAME];
    if (userToken) {
      if (env.localDevMode) {
        localStore.user_sessions.delete(sha256(userToken));
      } else {
        await getSupabaseAdmin().auth.admin.signOut(userToken, 'global').catch(() => {});
      }
    }
    reply.clearCookie(USER_COOKIE_NAME, { path: '/' });
    return { ok: true };
  });

  // Current session info
  fastify.get('/api/auth/me', async (request) => {
    const actor = await resolveActor(request);
    if (actor.type === 'user' || actor.type === 'admin') {
      const profile = await repo.findProfileById(actor.userId);
      return {
        authenticated: true,
        mode: actor.type,
        user: {
          id: profile.id,
          email: profile.email,
          fullName: profile.full_name,
          role: profile.role,
          preferences: {
            defaultColorMode: profile.default_color_mode,
            defaultDuplex: profile.default_duplex,
            defaultPaperSize: profile.default_paper_size
          }
        }
      };
    }
    if (actor.type === 'guest') {
      return { authenticated: false, mode: 'guest', sessionId: actor.sessionId };
    }
    return { authenticated: false, mode: 'anonymous' };
  });

  // Update registered user profile & printing preferences
  fastify.patch('/api/auth/profile', async (request) => {
    const actor = await requireRegisteredUser(request);
    const { fullName, defaultColorMode, defaultDuplex, defaultPaperSize } = request.body || {};
    const updated = await repo.updateProfile(actor.userId, {
      full_name: fullName,
      default_color_mode: defaultColorMode,
      default_duplex: defaultDuplex,
      default_paper_size: defaultPaperSize
    });
    return {
      user: {
        id: updated.id,
        email: updated.email,
        fullName: updated.full_name,
        role: updated.role,
        preferences: {
          defaultColorMode: updated.default_color_mode,
          defaultDuplex: updated.default_duplex,
          defaultPaperSize: updated.default_paper_size
        }
      }
    };
  });
}
