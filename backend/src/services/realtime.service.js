import { EventEmitter } from 'node:events';

class RealtimeHub extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(500);
    this.clients = new Set();
  }

  addClient(client) {
    this.clients.add(client);
    return () => this.clients.delete(client);
  }

  broadcast(eventType, payload, scope = { public: true }) {
    const message = {
      type: eventType,
      payload,
      timestamp: new Date().toISOString()
    };

    for (const client of this.clients) {
      const canReceive =
        scope.public ||
        client.role === 'admin' ||
        (scope.userId && client.userId === scope.userId) ||
        (scope.guestSessionId && client.guestSessionId === scope.guestSessionId);

      if (canReceive && !client.reply.raw.destroyed) {
        try {
          client.reply.raw.write(`event: ${eventType}\ndata: ${JSON.stringify(message)}\n\n`);
        } catch {
          this.clients.delete(client);
        }
      }
    }

    this.emit(eventType, message);
  }
}

export const realtimeHub = new RealtimeHub();
