// Network configuration is driven by environment variables (see .env.example).
// Defaults match Ink mainnet (Kraken's OP Stack L2), chain ID 57073 (0xdef1), gas token ETH.
const env = import.meta.env || {}; // {} when imported from Node scripts

const chainId = Number(env.VITE_CHAIN_ID || 57073);
const trim = (u) => u.replace(/\/$/, '');

export const NETWORK = {
  chainId,
  chainIdHex: '0x' + chainId.toString(16),
  name: env.VITE_CHAIN_NAME || 'Ink',
  rpcUrl: env.VITE_RPC_URL || 'https://rpc-gel.inkonchain.com',
  explorerUrl: trim(env.VITE_EXPLORER_URL || 'https://explorer.inkonchain.com'),
  // Blockscout API (used for wallet history).
  explorerApiUrl: trim(env.VITE_EXPLORER_API_URL || 'https://explorer.inkonchain.com/api'),
  nativeCurrency: { name: 'Ether', symbol: env.VITE_NATIVE_SYMBOL || 'ETH', decimals: 18 },
};

export const explorerAddressUrl = (addr) => `${NETWORK.explorerUrl}/address/${addr}`;
export const explorerTxUrl = (hash) => `${NETWORK.explorerUrl}/tx/${hash}`;
