/**
 * Ink (chain 57073) address book: the single source of truth for the app AND the deploy scripts.
 * Plain data only (no import.meta.env) so Node scripts in contracts/ can import it too.
 *
 * Every address here was checked on-chain on 2026-12-26 (code present, symbol and decimals read back):
 *  - USDG:              Global Dollar (Paxos), 6 decimals. The stablecoin the Ink stock pools trade in.
 *  - Uniswap:           https://github.com/Uniswap/contracts/blob/main/deployments/57073.md
 *                       (v3 is the Ink Foundation deployment adopted by Uniswap; factory 0x6408…3424).
 *  - Stocks:            wrapped xStocks (Backed / Kraken). The plain xStocks rebase their balances for
 *                       dividends, so DeFi uses the ERC-4626 wrappers, which never rebase. One wrapped
 *                       token is worth `convertToAssets(1e18)` xStocks, and one xStock tracks one share.
 *                       Issuer controls: the issuer can pause and freeze. Not offered to US persons.
 *  - Pools:             the wrapped-xStock/USDG Uniswap v3 pools (0.05% fee) that hold live liquidity.
 *                       Other xStocks exist on Ink but have no usable stablecoin liquidity, so they are
 *                       not listed.
 */

export const CHAIN_ID = 57073;

export const USDG = { symbol: 'USDG', name: 'Global Dollar', address: '0xe343167631d89b6ffc58b88d6b7fb0228795491d', decimals: 6 };
export const WETH = { symbol: 'WETH', name: 'Wrapped Ether', address: '0x4200000000000000000000000000000000000006', decimals: 18 };
// The app and contracts call the settlement stablecoin "stable"; older modules import it as USDC.
export const STABLE = USDG;
export const USDC = USDG;

export const UNISWAP = {
  // v3: where the wrapped-xStock liquidity lives
  v3Factory: '0x640887A9ba3A9C53Ed27D0F7e8246A4F933f3424',
  quoterV2: '0x96b572D2d880cf2Fa2563651BD23ADE6f5516652',
  swapRouter02: '0x177778F19E89dD1012BdBe603F144088A95C4B53',
  // v4 + Universal Router: used by the token buyback when the token trades on a v4 pool
  poolManager: '0x360e68faccca8ca495c1b759fd9eee466db9fb32',
  stateView: '0x76fd297e2d437cd7f76d50f01afe6160f86e9990',
  v4Quoter: '0x8928074CA1b241D8Ec02815881c1Af11E8bC5219',
  universalRouter: '0x661E93cca42AfacB172121EF892830cA3b70F08d',
  permit2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
};

// Deep Uniswap v4 paths out of USDG, for the token buyback (read from the pools' Initialize events on
// 2027-01-01). Launchpad tokens usually trade against native ETH on v4, and on Ink USDG only reaches ETH in
// depth through USDC: USDG/USDC (~$99k, dynamic fee, hook) then ETH/USDC 0.035% (~$36k). The thin
// USDG/WETH v3 pool is not used. scripts/token-set.mjs tries each path in front of the token's own pool.
const USDC_INK = '0x2D270e6886d130D724215A266106e6832161EAEd';
const NATIVE = '0x0000000000000000000000000000000000000000';
export const V4_BRIDGES = [
  { to: USDC_INK, label: 'USDC', hops: [{ intermediateCurrency: USDC_INK, fee: 0x800000, tickSpacing: 1, hooks: '0xe449E013004DB4a5681E9622ca10c5Ba0eA610cc', hookData: '0x' }] },
  { to: NATIVE, label: 'USDC→ETH', hops: [
    { intermediateCurrency: USDC_INK, fee: 0x800000, tickSpacing: 1, hooks: '0xe449E013004DB4a5681E9622ca10c5Ba0eA610cc', hookData: '0x' },
    { intermediateCurrency: NATIVE, fee: 350, tickSpacing: 5, hooks: NATIVE, hookData: '0x' },
  ] },
];

export const POOL_FEE = 500; // 0.05% tier, used by every listed pool

const eq = (symbol, name, address, underlying, pool, color, sector) => ({
  symbol,
  ticker: `w${symbol}x`,
  name,
  address,
  underlying, // the rebasing xStock the wrapper holds
  decimals: 18,
  color,
  sector,
  pool: { address: pool, fee: POOL_FEE },
});

export const EQUITIES = [
  eq('SPY', 'S&P 500 ETF', '0xe7e553cd128f0011777323a0b44a7b96ea1cb540', '0x90a2a4c76b5d8c0bc892a69ea28aa775a8f2dd48', '0x06fb000fe9c6505eb3b2cdf52445d8c7d5690f47', '#c9a227', 'Index Fund'),
  eq('TSLA', 'Tesla', '0xc3fdbe3a68ee5de461d30415a8165cf9aefe1171', '0x8aD3c73F833d3F9A523aB01476625F269aEB7Cf0', '0x09444cbdff5cd4437150a1f26865a3ed85d8ed5e', '#e82127', 'Automotive / Energy'),
  eq('PLTR', 'Palantir', '0x4a2df09536f62341c9f946427d16414c04e21342', '0x6d482cec5f9dd1f05ccee9fd3ff79b246170f8e2', '0xe5d0eb7705889631adcb2550db0f8447d5cb6506', '#9aa4b1', 'Software / AI'),
];

export const EQUITY_BY_SYMBOL = Object.fromEntries(EQUITIES.map((e) => [e.symbol, e]));
export const EQUITY_BY_ADDRESS = Object.fromEntries(EQUITIES.map((e) => [e.address.toLowerCase(), e]));

// The ChainInk token. Not launched yet: set `symbol` and `address` here after launch, and set it once on
// ChainInkStaking (setStakeToken), ChainInkAirdrop (setToken) and ChainBuyback (setChainV3/V4).
// While `address` is empty the site shows no token address anywhere.
export const CHAIN_TOKEN = { symbol: '', address: '', launchpad: '', launchpadName: '' };
