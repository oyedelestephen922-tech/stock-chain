/**
 * Elysium (chain 99901) address book: the single source of truth for the app AND the deploy scripts.
 * Plain data only (no import.meta.env) so Node scripts in contracts/ can import it too.
 *
 * Every address here was checked on-chain on 2026-12-01 (code present, symbol and decimals read back):
 *  - USDC, WHYPE:         Kinetiq's official Elysium token list.
 *  - Uniswap v3 / v4:     https://github.com/Uniswap/contracts/blob/main/deployments/99901.md
 *  - EQX stock tokens:    the EQX registry. All use 8 decimals. Issuer controls: transfers can be
 *                         frozen per address, the issuer Safe can pause and upgrade, and EQX tokens
 *                         are not offered to US persons. See /docs/risks.
 *  - Pool keys:           discovered from PoolManager Initialize events; each EQX/USDC pool below is the
 *                         one with live liquidity (dynamic fee, tick spacing 50, an EQX hook contract).
 */

export const CHAIN_ID = 99901;

export const USDC = { symbol: 'USDC', name: 'USD Coin', address: '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65', decimals: 6 };
export const WHYPE = { symbol: 'WHYPE', name: 'Wrapped HYPE', address: '0xbA876237B0F021A6c6D852d6c26E107997cC5E81', decimals: 18 };

export const UNISWAP = {
  // v4: where the EQX stock liquidity lives
  poolManager: '0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1',
  stateView: '0x27ed73ae0652fdcf71d6793412a7525f32be9dfe',
  v4Quoter: '0x379f556c5a748bd7cc9baf0f7a344094ac1814f5',
  universalRouter: '0xa13f7611115752deb2b13813bdde16a5073e4b45',
  permit2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
  // v3: deployed, but the EQX v3 pools are empty, so the app does not route through it
  v3Factory: '0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f',
  v3QuoterV2: '0x204FAca1764B154221e35c0d20aBb3c525710498',
  v3SwapRouter02: '0x2d01411773c8C24805306E89A41F7855C3c4Fe65',
};

// Dynamic-fee flag used by every EQX pool (the hook sets the fee per swap).
export const DYNAMIC_FEE = 0x800000;

const eq = (symbol, name, address, hooks, color, sector) => ({
  symbol,
  ticker: `EQ${symbol === 'GOOGL' ? 'GOOG' : symbol}`,
  name,
  address,
  decimals: 8,
  color,
  sector,
  // Uniswap v4 pool key. Every EQX address sorts below USDC, so the stock is currency0.
  pool: { currency0: address, currency1: USDC.address, fee: DYNAMIC_FEE, tickSpacing: 50, hooks },
});

export const EQUITIES = [
  eq('TSLA', 'Tesla', '0x7559191F12413d122493Fe43dE6d0B4544C6579F', '0x7f66f32A7DA585A8d59617A84D98414bc2d1bDE3', '#e82127', 'Automotive / Energy'),
  eq('NVDA', 'NVIDIA', '0x5CeFf5C7316067b81B537a9aE011d6882f0A558A', '0x005a4e0Cbf74C3f02f112143B3d04f175833bDe3', '#76b900', 'Semiconductors / AI'),
  eq('AAPL', 'Apple', '0x60F8bf68d4B85CB9079FE68742edAd328d35f004', '0x50A5dfee4383D0D5A4DAd45077f1F5f412C13de3', '#a2aaad', 'Consumer Technology'),
  eq('MSFT', 'Microsoft', '0x05a297057bC92CeA0259D87901a65284E2E32026', '0x26cC42082572e71fa1747e7113Ff463a751F3DE3', '#00a4ef', 'Software / Cloud'),
  eq('AMZN', 'Amazon', '0xA98485140Bc6d87C74B5fd59D11F086221Cef0bC', '0x9c5dCA6557005a06E099bD05FC6c705AF627fdE3', '#ff9900', 'E-commerce / Cloud'),
  eq('META', 'Meta Platforms', '0x6a62E27ea23a933990e3B444cC23809314E9991B', '0x82a2Dbc9bd75358D2096F9a157bB7fA387b7FDE3', '#0866ff', 'Internet / AI'),
  eq('GOOGL', 'Alphabet', '0x3ADb8e7a4EDa0A1581b59AA168Aa5dbCB2880f51', '0xa995Db850294E9f8F1147aFf59b4edCD47c93dE3', '#4285f4', 'Internet / Cloud'),
  eq('SPY', 'S&P 500 ETF', '0xacC8303c19a7D686339304405E0519fC14f90b87', '0xE02b5cB1176030D9b1d449276d78a88A34957dE3', '#c9a227', 'Index Fund'),
];

export const EQUITY_BY_SYMBOL = Object.fromEntries(EQUITIES.map((e) => [e.symbol, e]));
export const EQUITY_BY_ADDRESS = Object.fromEntries(EQUITIES.map((e) => [e.address.toLowerCase(), e]));

// $CHAIN: launched 2026-12-02 on Montra Markets (https://montramarkets.xyz). Official contract address.
export const CHAIN_TOKEN = { symbol: 'CHAIN', address: '0x8f3940ab7552d1cfd48e7afae145d450214d91c8', launchpad: 'https://montramarkets.xyz' };
