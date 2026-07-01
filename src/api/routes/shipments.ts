import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { prisma } from '../../db/client';
import { ShipmentStatus } from '@prisma/client';

const createShipmentSchema = z.object({
  receiverAddress: z.string().min(56).max(56),
  carrierAddress: z.string().min(56).max(56),
  origin: z.string().min(2).max(200),
  destination: z.string().min(2).max(200),
  estimatedDelivery: z.string().datetime().optional(),
  cargo: z.object({
    description: z.string().min(3).max(500),
    weightG: z.number().int().positive(),
    volumeCm3: z.number().int().positive(),
    isHazmat: z.boolean().default(false),
    isTempControlled: z.boolean().default(false),
    declaredValueUsd: z.number().positive().optional(),
  }),
  milestones: z
    .array(
      z.object({
        description: z.string().min(3).max(200),
        locationName: z.string().min(2).max(200),
        expectedAt: z.string().datetime().optional(),
        amountStroops: z.number().int().positive().optional(),
      }),
    )
    .min(1)
    .max(20),
  totalAmountStroops: z.number().int().positive().optional(),
  tokenAddress: z.string().optional(),
});

const updateLocationSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  altitudeM: z.number().int().optional(),
  metadata: z.record(z.unknown()).optional(),
  txHash: z.string().optional(),
});

const shipmentsPlugin: FastifyPluginAsync = async (fastify) => {
  // Create shipment
  fastify.post('/shipments', {
    preHandler: [fastify.authenticate],
  }, async (request, reply) => {
    const body = createShipmentSchema.parse(request.body);

    // Resolve receiver and carrier users (create if new)
    const [receiver, carrier] = await Promise.all([
      prisma.user.upsert({
        where: { stellarAddress: body.receiverAddress },
        update: {},
        create: { stellarAddress: body.receiverAddress },
      }),
      prisma.user.upsert({
        where: { stellarAddress: body.carrierAddress },
        update: {},
        create: { stellarAddress: body.carrierAddress },
      }),
    ]);

    const shipment = await prisma.shipment.create({
      data: {
        shipperId: request.user.id,
        carrierId: carrier.id,
        receiverId: receiver.id,
        origin: body.origin,
        destination: body.destination,
        estimatedDelivery: body.estimatedDelivery
          ? new Date(body.estimatedDelivery)
          : undefined,
        cargoDescription: body.cargo.description,
        weightG: BigInt(body.cargo.weightG),
        volumeCm3: BigInt(body.cargo.volumeCm3),
        isHazmat: body.cargo.isHazmat,
        isTempControlled: body.cargo.isTempControlled,
        declaredValueUsd: body.cargo.declaredValueUsd,
        totalAmountStroops: body.totalAmountStroops
          ? BigInt(body.totalAmountStroops)
          : undefined,
        tokenAddress: body.tokenAddress,
        milestones: {
          create: body.milestones.map((m, i) => ({
            index: i,
            description: m.description,
            locationName: m.locationName,
            expectedAt: m.expectedAt ? new Date(m.expectedAt) : undefined,
            amountStroops: m.amountStroops ? BigInt(m.amountStroops) : undefined,
          })),
        },
        events: {
          create: {
            type: 'SHIPMENT_CREATED',
            actorId: request.user.id,
            actorAddr: request.user.stellarAddress,
          },
        },
      },
      include: {
        milestones: { orderBy: { index: 'asc' } },
        shipper: { select: { id: true, stellarAddress: true, displayName: true } },
        carrier: { select: { id: true, stellarAddress: true, displayName: true } },
        receiver: { select: { id: true, stellarAddress: true, displayName: true } },
        events: { orderBy: { occurredAt: 'desc' }, take: 10 },
      },
    });

    return reply.status(201).send(shipment);
  });

  // List shipments for the authenticated user (as any role)
  fastify.get('/shipments', {
    preHandler: [fastify.authenticate],
    schema: {
      querystring: {
        type: 'object',
        properties: {
          role: { type: 'string', enum: ['shipper', 'carrier', 'receiver', 'all'] },
          status: { type: 'string' },
          page: { type: 'number' },
          limit: { type: 'number' },
        },
      },
    },
  }, async (request, reply) => {
    const { role = 'all', status, page = 1, limit = 20 } = request.query as {
      role?: string;
      status?: string;
      page?: number;
      limit?: number;
    };

    const userId = request.user.id;
    const skip = (page - 1) * Math.min(limit, 100);
    const take = Math.min(limit, 100);

    const roleFilter =
      role === 'shipper'
        ? { shipperId: userId }
        : role === 'carrier'
        ? { carrierId: userId }
        : role === 'receiver'
        ? { receiverId: userId }
        : { OR: [{ shipperId: userId }, { carrierId: userId }, { receiverId: userId }] };

    const where = {
      ...roleFilter,
      ...(status ? { status: status as ShipmentStatus } : {}),
    };

    const [shipments, total] = await Promise.all([
      prisma.shipment.findMany({
        where,
        skip,
        take,
        orderBy: { createdAt: 'desc' },
        include: {
          milestones: { orderBy: { index: 'asc' } },
          shipper: { select: { id: true, stellarAddress: true, displayName: true } },
          carrier: { select: { id: true, stellarAddress: true, displayName: true } },
          receiver: { select: { id: true, stellarAddress: true, displayName: true } },
          _count: { select: { events: true, locationHistory: true } },
        },
      }),
      prisma.shipment.count({ where }),
    ]);

    return reply.send({
      data: shipments,
      meta: { total, page, limit: take, pages: Math.ceil(total / take) },
    });
  });

  // Get single shipment
  fastify.get('/shipments/:id', {
    preHandler: [fastify.authenticate],
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const userId = request.user.id;

    const shipment = await prisma.shipment.findFirst({
      where: {
        id,
        OR: [{ shipperId: userId }, { carrierId: userId }, { receiverId: userId }],
      },
      include: {
        milestones: { orderBy: { index: 'asc' } },
        shipper: { select: { id: true, stellarAddress: true, displayName: true } },
        carrier: { select: { id: true, stellarAddress: true, displayName: true } },
        receiver: { select: { id: true, stellarAddress: true, displayName: true } },
        events: { orderBy: { occurredAt: 'desc' }, take: 50 },
        locationHistory: { orderBy: { recordedAt: 'desc' }, take: 100 },
      },
    });

    if (!shipment) {
      return reply.status(404).send({ error: 'Shipment not found' });
    }

    return reply.send(shipment);
  });

  // Record a location update (carrier-side)
  fastify.post('/shipments/:id/location', {
    preHandler: [fastify.authenticate],
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = updateLocationSchema.parse(request.body);

    const shipment = await prisma.shipment.findUnique({ where: { id } });
    if (!shipment) return reply.status(404).send({ error: 'Shipment not found' });

    if (shipment.carrierId !== request.user.id && shipment.shipperId !== request.user.id) {
      return reply.status(403).send({ error: 'Only carrier or shipper can update location' });
    }

    const [locationRecord] = await Promise.all([
      prisma.locationRecord.create({
        data: {
          shipmentId: id,
          latitude: body.latitude,
          longitude: body.longitude,
          altitudeM: body.altitudeM,
          reporterAddr: request.user.stellarAddress,
          metadata: body.metadata,
          txHash: body.txHash,
        },
      }),
      prisma.shipment.update({
        where: { id },
        data: {
          currentLatitude: body.latitude,
          currentLongitude: body.longitude,
          lastLocationAt: new Date(),
          status: 'IN_TRANSIT',
        },
      }),
      prisma.shipmentEvent.create({
        data: {
          shipmentId: id,
          type: 'LOCATION_UPDATED',
          actorId: request.user.id,
          actorAddr: request.user.stellarAddress,
          txHash: body.txHash,
          payload: body as object,
        },
      }),
    ]);

    // Emit via WebSocket
    request.server.io?.emit(`shipment:${id}`, { type: 'LOCATION_UPDATED', data: locationRecord });

    return reply.status(201).send(locationRecord);
  });

  // Confirm a milestone (receiver)
  fastify.post('/shipments/:id/milestones/:index/confirm', {
    preHandler: [fastify.authenticate],
  }, async (request, reply) => {
    const { id, index } = request.params as { id: string; index: string };
    const milestoneIndex = parseInt(index, 10);

    const shipment = await prisma.shipment.findUnique({ where: { id } });
    if (!shipment) return reply.status(404).send({ error: 'Shipment not found' });
    if (shipment.receiverId !== request.user.id) {
      return reply.status(403).send({ error: 'Only receiver can confirm milestones' });
    }

    const milestone = await prisma.milestone.findFirst({
      where: { shipmentId: id, index: milestoneIndex },
    });
    if (!milestone) return reply.status(404).send({ error: 'Milestone not found' });
    if (milestone.isConfirmed) {
      return reply.status(409).send({ error: 'Milestone already confirmed' });
    }

    const updated = await prisma.milestone.update({
      where: { id: milestone.id },
      data: {
        isConfirmed: true,
        confirmedAt: new Date(),
        confirmedByAddr: request.user.stellarAddress,
      },
    });

    await prisma.shipmentEvent.create({
      data: {
        shipmentId: id,
        type: 'MILESTONE_CONFIRMED',
        actorId: request.user.id,
        actorAddr: request.user.stellarAddress,
        payload: { milestoneIndex } as object,
      },
    });

    request.server.io?.emit(`shipment:${id}`, { type: 'MILESTONE_CONFIRMED', data: updated });

    return reply.send(updated);
  });

  // Update shipment status (shipper)
  fastify.patch('/shipments/:id/status', {
    preHandler: [fastify.authenticate],
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { status } = z
      .object({ status: z.nativeEnum(ShipmentStatus) })
      .parse(request.body);

    const shipment = await prisma.shipment.findUnique({ where: { id } });
    if (!shipment) return reply.status(404).send({ error: 'Shipment not found' });
    if (shipment.shipperId !== request.user.id) {
      return reply.status(403).send({ error: 'Only shipper can update status' });
    }

    const updated = await prisma.shipment.update({
      where: { id },
      data: { status },
    });

    await prisma.shipmentEvent.create({
      data: {
        shipmentId: id,
        type: 'STATUS_CHANGED',
        actorId: request.user.id,
        actorAddr: request.user.stellarAddress,
        payload: { status } as object,
      },
    });

    request.server.io?.emit(`shipment:${id}`, { type: 'STATUS_CHANGED', data: { status } });

    return reply.send(updated);
  });

  // Get shipment events feed
  fastify.get('/shipments/:id/events', {
    preHandler: [fastify.authenticate],
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { page = 1, limit = 50 } = request.query as { page?: number; limit?: number };

    const events = await prisma.shipmentEvent.findMany({
      where: { shipmentId: id },
      orderBy: { occurredAt: 'desc' },
      skip: (page - 1) * limit,
      take: Math.min(limit, 200),
      include: {
        actor: { select: { stellarAddress: true, displayName: true } },
      },
    });

    return reply.send(events);
  });
};

export default shipmentsPlugin;
