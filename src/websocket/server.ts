import { FastifyInstance } from 'fastify';
import { EventEmitter } from 'events';

export function registerWebSocket(fastify: FastifyInstance, emitter: EventEmitter): void {
  fastify.get('/ws', { websocket: true }, (socket, request) => {
    const clientId = crypto.randomUUID();
    const subscriptions = new Set<string>();

    fastify.log.info(`[WS] Client connected: ${clientId}`);

    socket.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as { type: string; shipmentId?: string };

        switch (msg.type) {
          case 'subscribe': {
            if (msg.shipmentId) {
              subscriptions.add(msg.shipmentId);
              socket.send(JSON.stringify({ type: 'subscribed', shipmentId: msg.shipmentId }));
            }
            break;
          }
          case 'unsubscribe': {
            if (msg.shipmentId) {
              subscriptions.delete(msg.shipmentId);
            }
            break;
          }
          case 'ping': {
            socket.send(JSON.stringify({ type: 'pong' }));
            break;
          }
        }
      } catch {
        socket.send(JSON.stringify({ type: 'error', message: 'Invalid JSON' }));
      }
    });

    const onShipmentUpdate = (data: { shipmentId: string; eventType: string; txHash?: string }) => {
      if (subscriptions.has(data.shipmentId)) {
        socket.send(JSON.stringify({ type: 'shipment:update', ...data }));
      }
    };

    emitter.on('shipment:update', onShipmentUpdate);

    socket.on('close', () => {
      emitter.off('shipment:update', onShipmentUpdate);
      fastify.log.info(`[WS] Client disconnected: ${clientId}`);
    });

    socket.on('error', (err) => {
      fastify.log.error(`[WS] Client error ${clientId}:`, err);
    });
  });
}
