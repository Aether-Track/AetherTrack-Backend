import 'dotenv/config';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { EventEmitter } from 'events';

import { config, allowedOrigins } from './config';
import { authenticate } from './api/middleware/auth';
import authPlugin from './api/routes/auth';
import shipmentsPlugin from './api/routes/shipments';
import { registerWebSocket } from './websocket/server';
import { StellarIndexer } from './stellar/indexer';
import { prisma } from './db/client';

const emitter = new EventEmitter();
emitter.setMaxListeners(1000);

const fastify = Fastify({
  logger: {
    level: config.LOG_LEVEL,
    transport:
      config.NODE_ENV === 'development'
        ? { target: 'pino-pretty', options: { colorize: true } }
        : undefined,
  },
});

// Extend fastify with authenticate decorator
fastify.decorate('authenticate', authenticate);

async function bootstrap() {
  // ── Plugins ───────────────────────────────────────────────────────────────
  await fastify.register(helmet, { global: true });

  await fastify.register(cors, {
    origin: (origin, done) => {
      if (!origin || allowedOrigins.includes(origin)) {
        done(null, true);
      } else {
        done(new Error('CORS not allowed'), false);
      }
    },
    credentials: true,
  });

  await fastify.register(rateLimit, {
    max: 100,
    timeWindow: '1 minute',
  });

  await fastify.register(jwt, {
    secret: config.JWT_SECRET,
  });

  await fastify.register(websocket);

  await fastify.register(swagger, {
    openapi: {
      info: { title: 'AetherTrack API', version: '1.0.0', description: 'Real-time shipment tracking on Stellar' },
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        },
      },
    },
  });

  await fastify.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: { deepLinking: true },
  });

  // ── Routes ────────────────────────────────────────────────────────────────
  await fastify.register(authPlugin, { prefix: '/api/v1' });
  await fastify.register(shipmentsPlugin, { prefix: '/api/v1' });

  // ── WebSocket ─────────────────────────────────────────────────────────────
  registerWebSocket(fastify, emitter);

  // ── Health check ──────────────────────────────────────────────────────────
  fastify.get('/health', async () => ({
    status: 'ok',
    timestamp: new Date().toISOString(),
    network: config.STELLAR_NETWORK,
  }));

  // ── Start Stellar indexer ─────────────────────────────────────────────────
  const indexer = new StellarIndexer(emitter);
  indexer.start().catch((err) => {
    fastify.log.error('Indexer startup error:', err);
  });

  // ── Start server ──────────────────────────────────────────────────────────
  await fastify.listen({ port: config.PORT, host: config.HOST });
  fastify.log.info(`AetherTrack API running at http://${config.HOST}:${config.PORT}`);
  fastify.log.info(`Swagger docs at http://${config.HOST}:${config.PORT}/docs`);
}

// Graceful shutdown
const shutdown = async () => {
  fastify.log.info('Shutting down...');
  await fastify.close();
  await prisma.$disconnect();
  process.exit(0);
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

bootstrap().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
