# AetherTrack — Backend API

The server-side layer for AetherTrack: a real-time shipment tracking platform built on Stellar. Handles authentication, REST API, WebSocket real-time updates, Stellar event indexing, and the PostgreSQL database.

## Tech Stack

| Layer | Technology |
|---|---|
| Runtime | Node.js 20+ |
| Language | TypeScript |
| HTTP Framework | [Fastify](https://fastify.dev/) |
| ORM | [Prisma](https://prisma.io/) |
| Database | PostgreSQL 15 |
| Cache / Pub-Sub | Redis |
| Blockchain SDK | [@stellar/stellar-sdk](https://github.com/stellar/js-stellar-sdk) |
| Auth | JWT (via `@fastify/jwt`) + Stellar wallet signature verification |
| Validation | [Zod](https://zod.dev/) |
| WebSocket | `@fastify/websocket` |
| API Docs | Swagger UI (`/docs`) |

---

## Architecture

```
AetherTrack-Backend/
├── prisma/
│   └── schema.prisma           # Database schema
├── src/
│   ├── index.ts                # Server bootstrap
│   ├── config/
│   │   └── index.ts            # Typed env config (Zod-validated)
│   ├── db/
│   │   └── client.ts           # Prisma client singleton
│   ├── stellar/
│   │   ├── client.ts           # Horizon + Soroban RPC clients
│   │   └── indexer.ts          # On-chain event indexer (polls every 5s)
│   ├── api/
│   │   ├── middleware/
│   │   │   └── auth.ts         # JWT verification + wallet signature check
│   │   └── routes/
│   │       ├── auth.ts         # Challenge/sign/JWT auth flow
│   │       └── shipments.ts    # Shipment CRUD + location + milestones
│   └── websocket/
│       └── server.ts           # Real-time shipment subscription server
└── .env.example
```

---

## Database Schema

### Models

#### `User`
Identified by their Stellar public key (`stellarAddress`). No passwords.

| Field | Type | Notes |
|---|---|---|
| `stellarAddress` | String (unique) | G... Stellar public key |
| `displayName` | String? | Optional human-readable name |
| `role` | Enum | SHIPPER / CARRIER / RECEIVER / ADMIN |

#### `Shipment`
The core entity. Tracks cargo from creation to delivery.

| Field | Type | Notes |
|---|---|---|
| `trackingNumber` | String (unique) | Human-friendly reference |
| `contractShipmentId` | String? | On-chain ID (hex) from ShipmentRegistry contract |
| `status` | Enum | CREATED / IN_TRANSIT / AT_CHECKPOINT / DELIVERED / DISPUTED / CANCELLED |
| `shipperId / carrierId / receiverId` | FK → User | Three-party model |
| `origin / destination` | String | Human-readable locations |
| `currentLatitude / currentLongitude` | Decimal | Latest known position |
| `escrowContractId` | String? | Deployed PaymentEscrow contract address |
| `totalAmountStroops` | BigInt? | Total locked payment amount |

#### `Milestone`
Ordered checkpoints on a shipment.

| Field | Type | Notes |
|---|---|---|
| `index` | Int | 0-based order |
| `isConfirmed` | Boolean | Set true when receiver confirms on-chain |
| `amountStroops` | BigInt? | Payment slice released on confirmation |

#### `LocationRecord`
Every GPS update submitted by the carrier.

| Field | Type | Notes |
|---|---|---|
| `latitude / longitude` | Decimal | Stored at full 7 decimal precision |
| `reporterAddr` | String | Stellar address of the reporter |
| `metadata` | JSON? | Speed, heading, accuracy from carrier app |
| `txHash` | String? | Stellar transaction that anchored this update |

#### `ShipmentEvent`
Immutable audit log of every action taken.

| Type | Trigger |
|---|---|
| `SHIPMENT_CREATED` | New shipment |
| `LOCATION_UPDATED` | Carrier submits GPS |
| `MILESTONE_CONFIRMED` | Receiver confirms checkpoint |
| `STATUS_CHANGED` | Shipper updates status |
| `CUSTODY_TRANSFERRED` | Carrier handoff |
| `PAYMENT_DEPOSITED` | Escrow funded |
| `PAYMENT_RELEASED` | Milestone payment released |
| `DISPUTE_RAISED` | Dispute opened |
| `DISPUTE_RESOLVED` | Dispute settled |

---

## Authentication

AetherTrack uses a **wallet-signature auth flow** — no passwords or email required. Authentication is fully non-custodial.

```
Client                          Server
  │                               │
  │── POST /auth/challenge ───────▶│  Returns: { message: "AetherTrack Auth\nAddress: G...\nNonce: uuid\nTimestamp: ..." }
  │                               │
  │  [User signs message in Freighter wallet]
  │                               │
  │── POST /auth/login ──────────▶│  Body: { publicKey, signature }
  │                               │  Verifies Ed25519 signature against message
  │◀─ { token, user } ───────────│  Returns JWT (7d expiry)
  │                               │
  │  [All subsequent requests include Authorization: Bearer <token>]
```

### Why this approach?

- Zero password storage — no credential breach risk
- Stellar addresses are the identity primitive
- Works with any Stellar-compatible wallet (Freighter, Albedo, etc.)
- Challenges expire in 5 minutes to prevent replay attacks

---

## API Reference

Base URL: `http://localhost:3001/api/v1`  
Interactive docs: `http://localhost:3001/docs`

### Auth

| Method | Path | Auth | Description |
|---|---|---|---|
| `POST` | `/auth/challenge` | No | Get a message to sign |
| `POST` | `/auth/login` | No | Exchange signature for JWT |
| `GET` | `/auth/me` | JWT | Get current user profile |
| `PATCH` | `/auth/me` | JWT | Update display name / email / avatar |

### Shipments

| Method | Path | Auth | Description |
|---|---|---|---|
| `POST` | `/shipments` | JWT | Create a new shipment |
| `GET` | `/shipments` | JWT | List shipments (filterable by role/status, paginated) |
| `GET` | `/shipments/:id` | JWT | Get full shipment detail |
| `POST` | `/shipments/:id/location` | JWT | Submit a location update (carrier) |
| `POST` | `/shipments/:id/milestones/:index/confirm` | JWT | Confirm a milestone (receiver) |
| `PATCH` | `/shipments/:id/status` | JWT | Update shipment status (shipper) |
| `GET` | `/shipments/:id/events` | JWT | Paginated event history |

### Create Shipment — Request Body

```json
{
  "receiverAddress": "G...",
  "carrierAddress": "G...",
  "origin": "Lagos, Nigeria",
  "destination": "Nairobi, Kenya",
  "estimatedDelivery": "2025-08-15T12:00:00Z",
  "cargo": {
    "description": "Electronics — 50 units",
    "weightG": 25000,
    "volumeCm3": 50000,
    "isHazmat": false,
    "isTempControlled": false,
    "declaredValueUsd": 5000
  },
  "milestones": [
    { "description": "Pickup", "locationName": "Lagos Warehouse", "expectedAt": "2025-08-10T08:00:00Z", "amountStroops": 50000000 },
    { "description": "Port Clearance", "locationName": "Apapa Port", "expectedAt": "2025-08-11T10:00:00Z", "amountStroops": 30000000 },
    { "description": "Delivery", "locationName": "Nairobi Office", "expectedAt": "2025-08-15T14:00:00Z", "amountStroops": 20000000 }
  ],
  "totalAmountStroops": 100000000,
  "tokenAddress": "C..."
}
```

---

## WebSocket

Connect to `ws://localhost:3001/ws` for real-time shipment updates.

### Subscribe to a shipment

```json
{ "type": "subscribe", "shipmentId": "clxxxx..." }
```

### Incoming message when shipment updates

```json
{ "type": "shipment:update", "shipmentId": "clxxxx...", "eventType": "LOCATION_UPDATED", "txHash": "abc..." }
```

### Message types

| Type | Direction | Description |
|---|---|---|
| `subscribe` | Client → Server | Start receiving updates for a shipment |
| `unsubscribe` | Client → Server | Stop receiving updates |
| `ping` | Client → Server | Keep-alive check |
| `pong` | Server → Client | Keep-alive response |
| `subscribed` | Server → Client | Subscription confirmed |
| `shipment:update` | Server → Client | A shipment you subscribed to has changed |

---

## Stellar Event Indexer

The `StellarIndexer` class polls Horizon every **5 seconds** for new events from the ShipmentRegistry contract, then:

1. Identifies the event type from the Soroban topic symbol
2. Finds the corresponding DB shipment via `contractShipmentId`
3. Upserts a `ShipmentEvent` record (idempotent — safe on re-index)
4. Applies side effects: updates location, confirms milestones, changes status
5. Emits a `shipment:update` event to the WebSocket emitter so connected clients are notified instantly

---

## Local Setup

### Prerequisites

- Node.js 20+
- PostgreSQL 15
- Redis

### 1. Clone and install

```bash
git clone https://github.com/Aether-Track/AetherTrack-Backend.git
cd AetherTrack-Backend
npm install
```

### 2. Configure environment

```bash
cp .env.example .env
```

Edit `.env`:

```env
DATABASE_URL="postgresql://aethertrack:password@localhost:5432/aethertrack_db"
REDIS_URL="redis://localhost:6379"
JWT_SECRET="your-random-secret-at-least-32-characters"
STELLAR_NETWORK=testnet
HORIZON_URL=https://horizon-testnet.stellar.org
SOROBAN_RPC_URL=https://soroban-testnet.stellar.org
STELLAR_NETWORK_PASSPHRASE="Test SDF Network ; September 2015"
SHIPMENT_REGISTRY_CONTRACT_ID=C...   # from AetherTrack-Contracts deployment
```

### 3. Set up the database

```bash
# Create the database
createdb aethertrack_db

# Run migrations
npm run db:migrate

# (Optional) Open Prisma Studio
npm run db:studio
```

### 4. Start the server

```bash
npm run dev
```

Server starts at `http://localhost:3001`.  
API docs available at `http://localhost:3001/docs`.

---

## Scripts

| Script | Description |
|---|---|
| `npm run dev` | Start with hot-reload (`tsx watch`) |
| `npm run build` | Compile TypeScript to `dist/` |
| `npm start` | Run compiled output |
| `npm run db:migrate` | Apply Prisma migrations |
| `npm run db:generate` | Regenerate Prisma client |
| `npm run db:seed` | Seed test data |
| `npm run db:studio` | Open Prisma Studio GUI |
| `npm test` | Run tests with Vitest |

---

## Environment Variables Reference

| Variable | Required | Default | Description |
|---|---|---|---|
| `PORT` | No | `3001` | HTTP server port |
| `DATABASE_URL` | Yes | — | PostgreSQL connection string |
| `REDIS_URL` | No | `redis://localhost:6379` | Redis connection string |
| `JWT_SECRET` | Yes | — | Min 32 chars. Used to sign JWTs |
| `JWT_EXPIRY` | No | `7d` | JWT token expiry |
| `STELLAR_NETWORK` | No | `testnet` | `testnet` or `mainnet` |
| `HORIZON_URL` | Yes | — | Stellar Horizon server URL |
| `SOROBAN_RPC_URL` | Yes | — | Soroban RPC URL |
| `STELLAR_NETWORK_PASSPHRASE` | Yes | — | Network passphrase |
| `SHIPMENT_REGISTRY_CONTRACT_ID` | No | — | Deployed registry contract ID |
| `ALLOWED_ORIGINS` | No | `http://localhost:3000` | CORS allowed origins (comma-separated) |

---

## Related Repos

- [AetherTrack-Contracts](https://github.com/Aether-Track/AetherTrack-Contracts) — Soroban smart contracts
- [AetherTrack-Frontend](https://github.com/Aether-Track/AetherTrack-Frontend) — Next.js dashboard
