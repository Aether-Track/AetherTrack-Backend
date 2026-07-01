import { FastifyRequest, FastifyReply } from 'fastify';
import { Keypair } from '@stellar/stellar-sdk';
import nacl from 'tweetnacl';
import { prisma } from '../../db/client';

declare module 'fastify' {
  interface FastifyRequest {
    user: { id: string; stellarAddress: string };
  }
}

export async function authenticate(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  try {
    await request.jwtVerify();
    const payload = request.user as { sub: string };
    const user = await prisma.user.findUnique({ where: { id: payload.sub } });
    if (!user) {
      return reply.status(401).send({ error: 'User not found' });
    }
    request.user = { id: user.id, stellarAddress: user.stellarAddress };
  } catch {
    return reply.status(401).send({ error: 'Unauthorized' });
  }
}

/**
 * Verify that a Stellar wallet signed the expected challenge message.
 * The frontend calls signTransaction or signMessage via Freighter,
 * then sends the signature + public key here.
 */
export function verifyWalletSignature(
  publicKey: string,
  message: string,
  signature: string,
): boolean {
  try {
    const keypair = Keypair.fromPublicKey(publicKey);
    const messageBytes = Buffer.from(message, 'utf8');
    const signatureBytes = Buffer.from(signature, 'base64');
    return nacl.sign.detached.verify(
      messageBytes,
      signatureBytes,
      keypair.rawPublicKey(),
    );
  } catch {
    return false;
  }
}
