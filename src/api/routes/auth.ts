import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { prisma } from '../../db/client';
import { verifyWalletSignature } from '../middleware/auth';
import { config } from '../../config';

const challengeStore = new Map<string, { message: string; expiresAt: number }>();

const authPlugin: FastifyPluginAsync = async (fastify) => {
  // Step 1: Get a challenge message to sign
  fastify.post('/auth/challenge', {
    schema: {
      body: { type: 'object', properties: { publicKey: { type: 'string' } }, required: ['publicKey'] },
    },
  }, async (request, reply) => {
    const { publicKey } = request.body as { publicKey: string };

    const nonce = crypto.randomUUID();
    const message = `AetherTrack Authentication\nAddress: ${publicKey}\nNonce: ${nonce}\nTimestamp: ${Date.now()}`;
    const expiresAt = Date.now() + 5 * 60 * 1000; // 5 minutes

    challengeStore.set(publicKey, { message, expiresAt });

    return reply.send({ message });
  });

  // Step 2: Submit signed challenge to receive JWT
  fastify.post('/auth/login', {
    schema: {
      body: {
        type: 'object',
        properties: {
          publicKey: { type: 'string' },
          signature: { type: 'string' },
        },
        required: ['publicKey', 'signature'],
      },
    },
  }, async (request, reply) => {
    const { publicKey, signature } = request.body as {
      publicKey: string;
      signature: string;
    };

    const challenge = challengeStore.get(publicKey);
    if (!challenge || Date.now() > challenge.expiresAt) {
      return reply.status(401).send({ error: 'Challenge expired or not found. Request a new one.' });
    }

    const valid = verifyWalletSignature(publicKey, challenge.message, signature);
    if (!valid) {
      return reply.status(401).send({ error: 'Invalid signature' });
    }

    challengeStore.delete(publicKey);

    // Upsert user
    const user = await prisma.user.upsert({
      where: { stellarAddress: publicKey },
      update: { updatedAt: new Date() },
      create: { stellarAddress: publicKey },
    });

    const token = await reply.jwtSign(
      { sub: user.id, address: user.stellarAddress },
      { expiresIn: config.JWT_EXPIRY },
    );

    return reply.send({
      token,
      user: {
        id: user.id,
        stellarAddress: user.stellarAddress,
        displayName: user.displayName,
        role: user.role,
      },
    });
  });

  // Get current user profile
  fastify.get('/auth/me', {
    preHandler: [fastify.authenticate],
  }, async (request, reply) => {
    const user = await prisma.user.findUnique({
      where: { id: request.user.id },
      select: {
        id: true,
        stellarAddress: true,
        displayName: true,
        email: true,
        avatarUrl: true,
        role: true,
        createdAt: true,
      },
    });
    return reply.send(user);
  });

  // Update profile
  fastify.patch('/auth/me', {
    preHandler: [fastify.authenticate],
  }, async (request, reply) => {
    const schema = z.object({
      displayName: z.string().max(64).optional(),
      email: z.string().email().optional(),
      avatarUrl: z.string().url().optional(),
    });

    const body = schema.parse(request.body);
    const user = await prisma.user.update({
      where: { id: request.user.id },
      data: body,
      select: {
        id: true,
        stellarAddress: true,
        displayName: true,
        email: true,
        avatarUrl: true,
        role: true,
      },
    });
    return reply.send(user);
  });
};

export default authPlugin;
