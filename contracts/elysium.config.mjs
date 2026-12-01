// Shared network config + .env loader for the deploy / verify scripts.
//
// Target: Elysium mainnet, Kinetiq's L2 for Hyperliquid. Chain ID 99901 (0x1863d), gas token HYPE.
// (Not the older, unrelated "Elysium" chain with IDs 1338/1339.)
// External addresses (USDC, EQX stocks, Uniswap) come from src/config/elysium.js so the app and
// the scripts can never disagree.
import fs from 'node:fs';
import path from 'node:path';
import { defineChain } from 'viem';
import { CHAIN_ID, USDC, EQUITIES } from '../src/config/elysium.js';

/** Load KEY=value pairs from contracts/.env or .env without overriding real env vars. */
export function loadEnv() {
  const target = ['contracts/.env', '.env'].map((p) => path.resolve(p)).find((p) => fs.existsSync(p));
  if (!target) return;
  for (const line of fs.readFileSync(target, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#') || !t.includes('=')) continue;
    const [k, ...v] = t.split('=');
    if (!(k.trim() in process.env)) process.env[k.trim()] = v.join('=').trim().replace(/^["']|["']$/g, '');
  }
}

export function getNetwork() {
  const chainId = Number(process.env.VITE_CHAIN_ID || CHAIN_ID);
  const rpcUrl = process.env.RPC_URL || process.env.VITE_RPC_URL || 'https://rpc.elysium.kinetiq.xyz';
  const explorerUrl = (process.env.VITE_EXPLORER_URL || 'https://elysium.kinetiq.xyz/explorer').replace(/\/$/, '');
  const explorerApiUrl = (process.env.VITE_EXPLORER_API_URL || 'https://elysium.kinetiq.xyz/api').replace(/\/$/, '');
  const name = process.env.VITE_CHAIN_NAME || 'Elysium';
  const chain = defineChain({
    id: chainId,
    name,
    nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
    blockExplorers: { default: { name: 'Blockscout', url: explorerUrl } },
    contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } },
  });
  return { chain, chainId, rpcUrl, explorerUrl, explorerApiUrl, name };
}

export const ASSETS = { stable: USDC, equities: EQUITIES };

/** Exit unless every external token has code on-chain and reports the decimals we expect. */
export async function assertAssetsLive(publicClient) {
  const abi = [{ type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] }];
  const problems = [];
  for (const t of [USDC, ...EQUITIES]) {
    const code = await publicClient.getCode({ address: t.address });
    if (!code || code === '0x') { problems.push(`${t.symbol}: no contract at ${t.address}`); continue; }
    const dec = await publicClient.readContract({ address: t.address, abi, functionName: 'decimals' }).catch(() => null);
    if (dec !== t.decimals) problems.push(`${t.symbol}: decimals ${dec}, expected ${t.decimals}`);
  }
  if (problems.length) {
    console.error('\nERROR: external tokens are not what src/config/elysium.js expects. Nothing was deployed.');
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
}
