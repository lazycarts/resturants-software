const EventEmitter = require('node:events');

class RealtimeHub extends EventEmitter {
  constructor() {
    super();
    this.clients = new Set();
  }

  addClient(res, meta = {}) {
    const client = { res, meta };
    this.clients.add(client);

    const heartbeat = setInterval(() => {
      try {
        res.write(': heartbeat\n\n');
      } catch {
        this.removeClient(client, heartbeat);
      }
    }, 20000);

    res.on('close', () => {
      this.removeClient(client, heartbeat);
    });

    return client;
  }

  removeClient(client, heartbeat) {
    if (heartbeat) clearInterval(heartbeat);
    this.clients.delete(client);
  }

  broadcast(event, payload) {
    const data = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of this.clients) {
      if (client.meta.tableId && payload.tableId && client.meta.tableId !== payload.tableId) {
        continue;
      }
      if (client.meta.branchId && payload.branchId && client.meta.branchId !== payload.branchId) {
        continue;
      }
      try {
        client.res.write(data);
      } catch {
        this.clients.delete(client);
      }
    }
  }
}

module.exports = { RealtimeHub };
