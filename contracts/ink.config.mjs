// Shared network config + .env loader for the deploy / verify scripts.
//
// Target: Ink mainnet (Kraken's OP Stack L2). Chain ID 57073 (0xdef1), gas token ETH.
// External addresses (USDG, wrapped xStocks, Uniswap) come from src/config/ink.js so the app and
// the scripts can never disagree.
import fs from 'node:fs';
import path from 'node:path';
import { defineChain } from 'viem';
import { CHAIN_ID, USDG, EQUITIES, UNISWAP } from '../src/config/ink.js';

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
  // Deploy scripts always target Ink: a VITE_CHAIN_ID left over from another chain must not redirect them.
  const chainId = CHAIN_ID;
  const rpcUrl = process.env.INK_RPC_URL || 'https://rpc-gel.inkonchain.com';
  const explorerUrl = 'https://explorer.inkonchain.com';
  const explorerApiUrl = 'https://explorer.inkonchain.com/api';
  const name = 'Ink';
  const chain = defineChain({
    id: chainId,
    name,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
    blockExplorers: { default: { name: 'Blockscout', url: explorerUrl } },
    contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } },
  });
  return { chain, chainId, rpcUrl, explorerUrl, explorerApiUrl, name };
}

export const recordPath = (chainId) => `contracts/deployment-ink-${chainId}.json`;

const ERC20 = [
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
  { type: 'function', name: 'symbol', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
];
const POOL = [
  { type: 'function', name: 'token0', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'token1', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'fee', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint24' }] },
  { type: 'function', name: 'liquidity', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint128' }] },
];
const FACTORY = [{ type: 'function', name: 'getPool', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }, { type: 'uint24' }], outputs: [{ type: 'address' }] }];

/** Exit unless every external contract is live and matches src/config/ink.js. */
export async function assertAssetsLive(publicClient) {
  const problems = [];
  const has = async (a) => { const c = await publicClient.getCode({ address: a }); return c && c !== '0x'; };
  for (const [k, a] of Object.entries(UNISWAP)) if (!(await has(a))) problems.push(`Uniswap ${k}: no contract at ${a}`);
  for (const t of [USDG, ...EQUITIES]) {
    if (!(await has(t.address))) { problems.push(`${t.symbol}: no contract at ${t.address}`); continue; }
    const dec = await publicClient.readContract({ address: t.address, abi: ERC20, functionName: 'decimals' }).catch(() => null);
    if (dec !== t.decimals) problems.push(`${t.symbol}: decimals ${dec}, expected ${t.decimals}`);
  }
  for (const e of EQUITIES) {
    const pool = await publicClient.readContract({ address: UNISWAP.v3Factory, abi: FACTORY, functionName: 'getPool', args: [e.address, USDG.address, e.pool.fee] }).catch(() => null);
    if (!pool || pool.toLowerCase() !== e.pool.address.toLowerCase()) { problems.push(`${e.symbol}: factory pool ${pool} != ${e.pool.address}`); continue; }
    const liq = await publicClient.readContract({ address: pool, abi: POOL, functionName: 'liquidity' });
    if (liq === 0n) problems.push(`${e.symbol}: the ${e.ticker}/USDG pool has no liquidity in range right now`);
  }
  if (problems.length) {
    console.error('\nERROR: external contracts are not what src/config/ink.js expects. Nothing was deployed.');
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
}
