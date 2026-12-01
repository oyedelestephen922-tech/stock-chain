// Network configuration is driven by environment variables (see .env.example).
// Defaults match Elysium mainnet (Kinetiq's L2 for Hyperliquid), chain ID 99901 (0x1863d).
// Note: an unrelated older chain also called "Elysium" uses chain IDs 1338/1339; this is not that one.
const env = import.meta.env || {}; // {} when imported from Node scripts

const chainId = Number(env.VITE_CHAIN_ID || 99901);
const trim = (u) => u.replace(/\/$/, '');

export const NETWORK = {
  chainId,
  chainIdHex: '0x' + chainId.toString(16),
  name: env.VITE_CHAIN_NAME || 'Elysium',
  rpcUrl: env.VITE_RPC_URL || 'https://rpc.elysium.kinetiq.xyz',
  explorerUrl: trim(env.VITE_EXPLORER_URL || 'https://elysium.kinetiq.xyz/explorer'),
  // Blockscout API (used for wallet history). Elysium serves it at /api, outside the /explorer path.
  explorerApiUrl: trim(env.VITE_EXPLORER_API_URL || 'https://elysium.kinetiq.xyz/api'),
  nativeCurrency: { name: 'HYPE', symbol: env.VITE_NATIVE_SYMBOL || 'HYPE', decimals: 18 },
};

export const explorerAddressUrl = (addr) => `${NETWORK.explorerUrl}/address/${addr}`;
export const explorerTxUrl = (hash) => `${NETWORK.explorerUrl}/tx/${hash}`;
