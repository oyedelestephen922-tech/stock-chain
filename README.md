# ElyChain

Tokenized stocks on Elysium, Kinetiq's L2 for Hyperliquid (chain ID 99901, gas token HYPE).

- **Spot:** buy and sell eight EQX stock tokens (TSLA, NVDA, AAPL, MSFT, AMZN, META, GOOGL, SPY) against USDC,
  routed straight through Uniswap's official v4 contracts (V4 Quoter, Permit2, Universal Router).
  No ElyChain contract sits in the trade path.
- **Options:** `contracts/ElyOptions.sol`, fully collateralised covered calls and cash-secured puts,
  settled by delivery at the strike. No oracle, no liquidations, pull payments, owner cannot touch collateral.

React + Vite + viem. Wallets connect through EIP-1193 / EIP-6963.

## Run locally

```bash
npm install
cp .env.example .env     # Windows: copy .env.example .env
npm run dev              # http://localhost:5173
```

## Live deployment

| Contract | Address | Status |
|---|---|---|
| ElyOptions | [`0x71Ea2addD7C667bdb6766150BC8dbB7e6c793F51`](https://elysium.kinetiq.xyz/explorer/address/0x71Ea2addD7C667bdb6766150BC8dbB7e6c793F51) | Verified, 8 stocks listed, 1% fee |

## Deploy the options contract (Elysium mainnet)

You need a wallet with a little HYPE for gas. Put its key in `.env` on your own machine only.

```bash
# .env
DEPLOYER_PRIVATE_KEY=0x...     # never commit, never share
OWNER_ADDRESS=0x...            # optional: your multisig (must then call acceptOwnership)
FEE_RECIPIENT=0x...            # optional: receives the options fee
FEE_BPS=100                    # optional: 1% of premium (max 200)

npm run deploy:all             # compiles, deploys, lists the 8 EQX stocks, writes src/config/contracts.js
npm run verify:all             # verifies the source on the Elysium explorer
git add src/config/contracts.js contracts/deployment-elysium-99901.json
git commit -m "Deploy ElyOptions on Elysium" && git push   # Vercel redeploys
```

Spot trading needs no deployment: it works as soon as the site is live.

## Tests

| Command | What it does |
|---|---|
| `npm run test:contracts` | Foundry unit + fuzz tests for ElyOptions (`forge install foundry-rs/forge-std --no-git` once) |
| `npm run test:swap` | Simulates a buy and a sell of every EQX stock on Elysium mainnet with the exact calldata the app sends (eth_call, no funds needed) |
| `npm run test:fork` | With `anvil --fork-url https://rpc.elysium.kinetiq.xyz` running: deploys ElyOptions with the real deploy script and runs a call and a put end to end against real EQX tokens and USDC |

## Where things live

- Addresses (tokens, Uniswap, pool keys): `src/config/elysium.js`, shared by the app and the scripts
- Our deployed contracts: `src/config/contracts.js` (written by `deploy:all`)
- Spot trading: `src/services/trade.js`
- Options: `src/services/options.js`, `src/components/OptionsSection.jsx`
- Exchange prices (reference only): `api/_lib/quotes.js` (Alpaca, Yahoo fallback)
- Old Robinhood Chain contracts (not used on Elysium): `contracts/legacy-robinhood/`

## What is real

Everything shown is live: pool prices and quotes from Uniswap v4, exchange prices from Alpaca,
the options book from the contract, block and gas from the RPC. Vaults and Borrow from the
Robinhood Chain version are not offered on Elysium because they need stock price feeds that
Elysium does not have.

## Safety rules

No private keys or seed phrases are ever requested by the site. Approvals are exact, never unlimited.
Every transaction is simulated before the wallet opens. `VITE_` variables are visible in the browser,
so never put secret keys in them.
