import { useAsync } from './useAsync';
import { marketProvider } from '../services/marketData';
import { getNetworkStatus } from '../services/rpc';
import { getPoolPrices } from '../services/trade';

export const useMarkets = () => useAsync(() => marketProvider.getMarkets(), [], { intervalMs: marketProvider.source === 'api' ? 15000 : 0 });
export const useHistory = (symbol, range) => useAsync(() => marketProvider.getHistory(symbol, range), [symbol, range]);
export const useNetworkStatus = () => useAsync(() => getNetworkStatus(), [], { intervalMs: 12000 });
// Mid price of every listed wrapped-xStock/USDG Uniswap v3 pool, read straight from the chain.
export const useOnchainPrices = () => useAsync(() => getPoolPrices(), [], { intervalMs: 15000 });
