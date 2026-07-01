import {
  Horizon,
  Networks,
  SorobanRpc,
  Contract,
  TransactionBuilder,
  BASE_FEE,
  Keypair,
  Account,
} from '@stellar/stellar-sdk';
import { config } from '../config';

const networkPassphrase =
  config.STELLAR_NETWORK === 'mainnet'
    ? Networks.PUBLIC
    : Networks.TESTNET;

export const horizonServer = new Horizon.Server(config.HORIZON_URL, {
  allowHttp: config.NODE_ENV === 'development',
});

export const sorobanServer = new SorobanRpc.Server(config.SOROBAN_RPC_URL, {
  allowHttp: config.NODE_ENV === 'development',
});

export { networkPassphrase };

export function getShipmentRegistryContract(): Contract {
  if (!config.SHIPMENT_REGISTRY_CONTRACT_ID) {
    throw new Error('SHIPMENT_REGISTRY_CONTRACT_ID not configured');
  }
  return new Contract(config.SHIPMENT_REGISTRY_CONTRACT_ID);
}

export function getPaymentEscrowContract(contractId: string): Contract {
  return new Contract(contractId);
}

export async function buildAndSubmitTx(
  sourceKeypair: Keypair,
  operations: Parameters<TransactionBuilder['addOperation']>[0][],
): Promise<SorobanRpc.Api.SendTransactionResponse> {
  const account = await sorobanServer.getAccount(sourceKeypair.publicKey());
  const txBuilder = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase,
  });

  for (const op of operations) {
    txBuilder.addOperation(op);
  }

  const tx = txBuilder.setTimeout(30).build();
  const preparedTx = await sorobanServer.prepareTransaction(tx);
  preparedTx.sign(sourceKeypair);

  return sorobanServer.sendTransaction(preparedTx);
}

export async function waitForTx(
  txHash: string,
  maxAttempts = 10,
): Promise<SorobanRpc.Api.GetTransactionResponse> {
  for (let i = 0; i < maxAttempts; i++) {
    const result = await sorobanServer.getTransaction(txHash);
    if (result.status !== SorobanRpc.Api.GetTransactionStatus.NOT_FOUND) {
      return result;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`Transaction ${txHash} not found after ${maxAttempts} attempts`);
}
