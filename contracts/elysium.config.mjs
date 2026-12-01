// Shared network + external-asset config for every deploy / verify / keeper script.
//
// Target: Elysium mainnet — Kinetiq's L2 for Hyperliquid. Chain ID 99901 (0x1863d), gas token HYPE.
// (Not the older, unrelated "Elysium" chain with IDs 1338/1339.)
//
// Everything is read from process.env at call time, so call these AFTER the script's loadEnv().
import { defineChain } from 'viem';

export function getNetwork() {
  const chainId = Number(process.env.VITE_CHAIN_ID || 99901);
  const rpcUrl = process.env.RPC_URL || process.env.VITE_RPC_URL || 'https://rpc.elysium.kinetiq.xyz';
  const explorerUrl = (process.env.VITE_EXPLORER_URL || 'https://elysium.kinetiq.xyz/explorer').replace(/\/$/, '');
  // Blockscout API (Etherscan-compatible) used for source verification.
  const explorerApiUrl = (process.env.VITE_EXPLORER_API_URL || 'https://elysium.kinetiq.xyz/api').replace(/\/$/, '');
  const name = process.env.VITE_CHAIN_NAME || 'Elysium';

  const chain = defineChain({
    id: chainId,
    name,
    nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
    blockExplorers: { default: { name: 'Blockscout', url: explorerUrl } },
  });

  return { chain, chainId, rpcUrl, explorerUrl, explorerApiUrl, name };
}

// ─── External assets the ElyChain contracts are wired to ─────────────────────
// These are NOT deployed by us; the contracts take their addresses as constructor args.
// The Robinhood Chain versions (USDG, WETH, Robinhood Stock Tokens, Chainlink feeds,
// Uniswap) do not exist on Elysium, so fill in the Elysium addresses here before deploying.
// deploy-all.mjs refuses to run while any of these is blank or has no code on-chain.
export const ASSETS = {
  // Stablecoin used as the quote / collateral asset (was USDG on Robinhood Chain).
  stable: { symbol: 'USDC', address: '' },
  // Wrapped native gas token (was WETH on Robinhood Chain; on Elysium this is WHYPE).
  // Source: the _WETH9 constructor argument of Uniswap's own Elysium deployments (link below).
  wrappedNative: { symbol: 'WHYPE', address: '0xbA876237B0F021A6c6D852d6c26E107997cC5E81' },
  // Uniswap v3 on Elysium, from Uniswap's official list:
  // https://github.com/Uniswap/contracts/blob/main/deployments/99901.md
  uniswapV3Factory: '0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f',
  uniswapQuoterV2: '0x204FAca1764B154221e35c0d20aBb3c525710498',
  uniswapSwapRouter02: '0x2d01411773c8C24805306E89A41F7855C3c4Fe65',
  // Tokenized equities + their price feeds (feed = Chainlink-style AggregatorV3 used by DeStocks).
  equities: [
    { symbol: 'TSLA', name: 'Tesla', address: '', feed: '' },
    { symbol: 'NVDA', name: 'NVIDIA', address: '', feed: '' },
    { symbol: 'AAPL', name: 'Apple', address: '', feed: '' },
    { symbol: 'PLTR', name: 'Palantir', address: '', feed: '' },
    { symbol: 'META', name: 'Meta', address: '', feed: '' },
    { symbol: 'GOOGL', name: 'Alphabet', address: '', feed: '' },
    { symbol: 'SPY', name: 'SPDR S&P 500', address: '', feed: '' },
  ],
};

const isAddr = (v) => typeof v === 'string' && /^0x[a-fA-F0-9]{40}$/.test(v);

/** Every external address that must exist on-chain before deploying, as [label, address] pairs. */
export function requiredAssetAddresses({ includeFeeds = false } = {}) {
  const list = [
    [`${ASSETS.stable.symbol} (stable)`, ASSETS.stable.address],
    [`${ASSETS.wrappedNative.symbol} (wrapped native)`, ASSETS.wrappedNative.address],
    ['Uniswap v3 factory', ASSETS.uniswapV3Factory],
  ];
  for (const eq of ASSETS.equities) {
    list.push([`${eq.symbol} token`, eq.address]);
    if (includeFeeds) list.push([`${eq.symbol} price feed`, eq.feed]);
  }
  return list;
}

/** Exit with a clear message unless every address is filled in and has contract code on the chain. */
export async function assertAssetsLive(publicClient, pairs) {
  const problems = [];
  for (const [label, address] of pairs) {
    if (!isAddr(address)) { problems.push(`${label}: not set`); continue; }
    const code = await publicClient.getCode({ address });
    if (!code || code === '0x') problems.push(`${label}: no contract at ${address}`);
  }
  if (problems.length) {
    console.error('\nERROR: some external assets are missing on this network. Nothing was deployed.');
    for (const p of problems) console.error(`  - ${p}`);
    console.error('\nFill in the Elysium addresses in contracts/elysium.config.mjs, then run again.');
    process.exit(1);
  }
}
