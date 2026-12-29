import { resolveActor } from './auth.js';
import { Errors } from '../utils/errors.js';

export async function requireAdmin(request) {
  const actor = await resolveActor(request);
  if (actor.type !== 'admin' || actor.role !== 'admin') {
    throw Errors.forbidden('Administrator privileges are required.');
  }
  return actor;
}
