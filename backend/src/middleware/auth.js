import { env } from '../config/env.js';
import { getSupabaseAdmin, localStore } from '../config/supabase.js';
import { repo } from '../repositories/store.repository.js';
import { sha256 } from '../utils/crypto.js';
import { Errors } from '../utils/errors.js';

export const GUEST_COOKIE_NAME = 'sp_guest_session';
export const USER_COOKIE_NAME = 'sp_user_session';

/**
 * Resolves the caller's identity (Registered User, Admin, or Guest Session).
 * Never trusts client-supplied user_id or role headers.
 */
export async function resolveActor(request) {
  if (request.actor) return request.actor;

  // 1. Check Bearer token or user session cookie
  const authHeader = request.headers.authorization;
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  const userCookie = request.cookies?.[USER_COOKIE_NAME];
  const accessToken = bearerToken || userCookie;

  if (accessToken) {
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin().auth.getUser(accessToken);
      if (!error && data?.user) {
        const profile = await repo.findProfileById(data.user.id);
        if (profile && profile.is_active) {
          request.actor = {
            type: profile.role === 'admin' ? 'admin' : 'user',
            userId: profile.id,
            email: profile.email,
            role: profile.role,
            sessionId: null
          };
          return request.actor;
        }
      }
    } else {
      const session = localStore.user_sessions.get(sha256(accessToken));
      if (session && session.expiresAt > Date.now()) {
        const profile = await repo.findProfileById(session.userId);
        if (profile && profile.is_active) {
          request.actor = {
            type: profile.role === 'admin' ? 'admin' : 'user',
            userId: profile.id,
            email: profile.email,
            role: profile.role,
            sessionId: session.id
          };
          return request.actor;
        }
      }
    }
  }

  // 2. Check secure Guest Session cookie
  const guestToken = request.cookies?.[GUEST_COOKIE_NAME];
  if (guestToken) {
    const guestSession = await repo.findGuestSessionByTokenHash(sha256(guestToken));
    if (guestSession) {
      request.actor = {
        type: 'guest',
        userId: null,
        role: 'guest',
        sessionId: guestSession.id
      };
      return request.actor;
    }
  }

  request.actor = { type: 'anonymous', userId: null, role: 'anonymous', sessionId: null };
  return request.actor;
}

export async function requireActor(request) {
  const actor = await resolveActor(request);
  if (actor.type === 'anonymous') {
    throw Errors.unauthorized('A valid guest or user session is required.');
  }
  return actor;
}

export async function requireRegisteredUser(request) {
  const actor = await resolveActor(request);
  if (actor.type !== 'user' && actor.type !== 'admin') {
    throw Errors.unauthorized('Please sign in to your account.');
  }
  return actor;
}

export async function requireAdmin(request) {
  const actor = await requireRegisteredUser(request);
  if (actor.role !== 'admin') {
    throw Errors.forbidden('Admin privileges required.');
  }
  return actor;
}

/**
 * Verifies that the current actor owns the print job (or is an admin).
 */
export function assertJobOwnership(actor, job) {
  if (actor.role === 'admin') return true;
  if (actor.type === 'user' && job.user_id && job.user_id === actor.userId) return true;
  if (actor.type === 'guest' && job.guest_session_id && job.guest_session_id === actor.sessionId) return true;
  throw Errors.forbidden('You do not have access to this print job.');
}
