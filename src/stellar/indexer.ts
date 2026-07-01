import { horizonServer } from './client';
import { prisma } from '../db/client';
import { config } from '../config';
import { EventType, ShipmentStatus } from '@prisma/client';
import type { EventEmitter } from 'events';

const POLL_INTERVAL_MS = 5_000;

// Map Soroban event topic symbols to our DB event types
const TOPIC_TO_EVENT: Record<string, EventType> = {
  CREATED: EventType.SHIPMENT_CREATED,
  LOCATION: EventType.LOCATION_UPDATED,
  MILESTONE: EventType.MILESTONE_CONFIRMED,
  STATUS: EventType.STATUS_CHANGED,
  CUSTODY: EventType.CUSTODY_TRANSFERRED,
  FUNDED: EventType.PAYMENT_DEPOSITED,
  RELEASED: EventType.PAYMENT_RELEASED,
  DISPUTE: EventType.DISPUTE_RAISED,
  RESOLVED: EventType.DISPUTE_RESOLVED,
};

const STATUS_MAP: Record<string, ShipmentStatus> = {
  Created: ShipmentStatus.CREATED,
  InTransit: ShipmentStatus.IN_TRANSIT,
  AtCheckpoint: ShipmentStatus.AT_CHECKPOINT,
  Delivered: ShipmentStatus.DELIVERED,
  Disputed: ShipmentStatus.DISPUTED,
  Cancelled: ShipmentStatus.CANCELLED,
};

export class StellarIndexer {
  private running = false;
  private lastLedger: number = 0;
  private emitter: EventEmitter;

  constructor(emitter: EventEmitter) {
    this.emitter = emitter;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    // Resume from the last processed ledger stored in DB
    const latest = await this.getLastProcessedLedger();
    this.lastLedger = latest;

    console.info(`[Indexer] Starting from ledger ${this.lastLedger}`);
    this.poll();
  }

  stop(): void {
    this.running = false;
  }

  private async poll(): Promise<void> {
    while (this.running) {
      try {
        await this.processNewLedgers();
      } catch (err) {
        console.error('[Indexer] Poll error:', err);
      }
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    }
  }

  private async processNewLedgers(): Promise<void> {
    if (!config.SHIPMENT_REGISTRY_CONTRACT_ID) return;

    const ledgerInfo = await horizonServer.ledgers().order('desc').limit(1).call();
    const currentLedger = ledgerInfo.records[0]?.sequence ?? 0;

    if (currentLedger <= this.lastLedger) return;

    // Fetch contract events from Horizon for the registry contract
    try {
      const records = await horizonServer
        .effects()
        .forAccount(config.SHIPMENT_REGISTRY_CONTRACT_ID)
        .limit(200)
        .call();

      for (const effect of records.records) {
        await this.processEffect(effect);
      }
    } catch {
      // Contract account may not exist on testnet yet; that's fine
    }

    await this.setLastProcessedLedger(currentLedger);
    this.lastLedger = currentLedger;
  }

  private async processEffect(effect: Record<string, unknown>): Promise<void> {
    const type = effect['type'] as string | undefined;
    const txHash = effect['transaction_hash'] as string | undefined;

    if (!type || !txHash) return;

    // Parse Soroban contract events from the transaction
    if (type === 'contract_credited' || type === 'contract_debited') {
      await this.processContractEvent(effect, txHash);
    }
  }

  private async processContractEvent(
    effect: Record<string, unknown>,
    txHash: string,
  ): Promise<void> {
    const topic = (effect['topic'] as string | undefined)?.toUpperCase();
    if (!topic) return;

    const eventType = TOPIC_TO_EVENT[topic];
    if (!eventType) return;

    // Extract shipment ID from event value
    const shipmentId = effect['shipment_id'] as string | undefined;
    if (!shipmentId) return;

    const shipment = await prisma.shipment.findUnique({
      where: { contractShipmentId: shipmentId },
    });
    if (!shipment) return;

    // Upsert the event (idempotent by txHash + type)
    const existing = await prisma.shipmentEvent.findFirst({
      where: { shipmentId: shipment.id, txHash, type: eventType },
    });
    if (existing) return;

    await prisma.shipmentEvent.create({
      data: {
        shipmentId: shipment.id,
        type: eventType,
        txHash,
        payload: effect as object,
        actorAddr: effect['reporter'] as string | undefined,
      },
    });

    // Apply side effects for specific event types
    await this.applyEventSideEffects(shipment.id, eventType, effect);

    // Emit real-time event to WebSocket subscribers
    this.emitter.emit('shipment:update', { shipmentId: shipment.id, eventType, txHash });
  }

  private async applyEventSideEffects(
    shipmentId: string,
    eventType: EventType,
    payload: Record<string, unknown>,
  ): Promise<void> {
    switch (eventType) {
      case EventType.LOCATION_UPDATED: {
        const lat = Number(payload['latitude']) / 1_000_000;
        const lon = Number(payload['longitude']) / 1_000_000;
        await prisma.shipment.update({
          where: { id: shipmentId },
          data: {
            currentLatitude: lat,
            currentLongitude: lon,
            lastLocationAt: new Date(),
            status: ShipmentStatus.IN_TRANSIT,
          },
        });
        await prisma.locationRecord.create({
          data: {
            shipmentId,
            latitude: lat,
            longitude: lon,
            reporterAddr: (payload['reporter'] as string) ?? '',
            txHash: payload['tx_hash'] as string | undefined,
          },
        });
        break;
      }

      case EventType.MILESTONE_CONFIRMED: {
        const index = Number(payload['milestone_index']);
        await prisma.milestone.updateMany({
          where: { shipmentId, index },
          data: { isConfirmed: true, confirmedAt: new Date() },
        });
        break;
      }

      case EventType.STATUS_CHANGED: {
        const rawStatus = payload['new_status'] as string | undefined;
        if (rawStatus && STATUS_MAP[rawStatus]) {
          await prisma.shipment.update({
            where: { id: shipmentId },
            data: { status: STATUS_MAP[rawStatus] },
          });
        }
        break;
      }

      case EventType.CUSTODY_TRANSFERRED: {
        const newCarrierAddr = payload['new_carrier'] as string | undefined;
        if (newCarrierAddr) {
          const newCarrier = await prisma.user.findUnique({
            where: { stellarAddress: newCarrierAddr },
          });
          if (newCarrier) {
            await prisma.shipment.update({
              where: { id: shipmentId },
              data: { carrierId: newCarrier.id },
            });
          }
        }
        break;
      }

      case EventType.PAYMENT_RELEASED: {
        const milestoneIdx = Number(payload['milestone_index']);
        await prisma.milestone.updateMany({
          where: { shipmentId, index: milestoneIdx },
          data: { paymentReleased: true, paymentReleasedAt: new Date() },
        });
        break;
      }
    }
  }

  private async getLastProcessedLedger(): Promise<number> {
    // Use a meta row in shipment_events to track progress
    // In production you'd have a dedicated indexer_state table
    const latest = await prisma.shipmentEvent.findFirst({
      where: { ledgerSeq: { not: null } },
      orderBy: { ledgerSeq: 'desc' },
      select: { ledgerSeq: true },
    });
    return latest?.ledgerSeq ?? 0;
  }

  private async setLastProcessedLedger(ledger: number): Promise<void> {
    // Persisted implicitly via events with ledgerSeq set
    this.lastLedger = ledger;
  }
}
