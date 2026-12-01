/**
 * Token registry for the app. Addresses live in ./elysium.js (shared with the deploy scripts).
 */
export { USDC, WHYPE, UNISWAP, EQUITIES, EQUITY_BY_SYMBOL, EQUITY_BY_ADDRESS } from './elysium.js';
import { EQUITIES } from './elysium.js';

export const SUPPORTED_SYMBOLS = EQUITIES.map((e) => e.symbol);
