/**
 * Token registry for the app. Addresses live in ./ink.js (shared with the deploy scripts).
 */
export { USDC, USDG, STABLE, WETH, UNISWAP, EQUITIES, EQUITY_BY_SYMBOL, EQUITY_BY_ADDRESS } from './ink.js';
import { EQUITIES } from './ink.js';

export const SUPPORTED_SYMBOLS = EQUITIES.map((e) => e.symbol);
