import { createPublicClient, createWalletClient, custom, defineChain, http } from 'viem';
import { NETWORK } from '../config/network.js';

/** viem chain object for the configured network (Elysium by default). */
export const chain = defineChain({
  id: NETWORK.chainId,
  name: NETWORK.name,
  nativeCurrency: NETWORK.nativeCurrency,
  rpcUrls: { default: { http: [NETWORK.rpcUrl] } },
  blockExplorers: { default: { name: 'Blockscout', url: NETWORK.explorerUrl } },
  contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } },
});

/** Read-only client: all reads go to the public RPC, never through the user's wallet. */
export const publicClient = createPublicClient({ chain, transport: http(NETWORK.rpcUrl, { batch: true }), batch: { multicall: true } });

/** Signing client bound to the connected EIP-1193 wallet. */
export function walletClientFor(provider, account) {
  if (!provider || !account) throw new Error('Connect a wallet first.');
  return createWalletClient({ account, chain, transport: custom(provider) });
}

/** Turn viem / wallet errors into one readable line. */
export function txError(e) {
  if (e?.code === 4001 || /user (rejected|denied)/i.test(e?.message || '')) return 'You rejected the request in your wallet.';
  const msg = e?.shortMessage || e?.details || e?.message || String(e);
  return msg.split('\n')[0];
}
