import { resolveActor, requireActor } from '../middleware/auth.js';
import { realtimeHub } from '../services/realtime.service.js';
import { repo } from '../repositories/store.repository.js';

export async function realtimeRoutes(fastify) {
  // Server-Sent Events stream for real-time updates across devices
  fastify.get('/api/realtime/stream', async (request, reply) => {
    const actor = await resolveActor(request);

    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive'
    });

    reply.raw.write(`event: connected\ndata: ${JSON.stringify({ mode: actor.type, ts: Date.now() })}\n\n`);

    const remove = realtimeHub.addClient({
      reply,
      role: actor.role,
      userId: actor.userId,
      guestSessionId: actor.sessionId
    });

    const keepAlive = setInterval(() => {
      if (!reply.raw.destroyed) {
        reply.raw.write(': keepalive\n\n');
      }
    }, 20000);

    request.raw.on('close', () => {
      clearInterval(keepAlive);
      remove();
    });

    return reply;
  });

  // In-app notification history
  fastify.get('/api/notifications', async (request) => {
    const actor = await requireActor(request);
    const notifications = await repo.listNotifications({
      userId: actor.userId,
      guestSessionId: actor.sessionId
    });
    return { notifications };
  });
}
