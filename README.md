# ChainInk

Live at **https://www.elychain.lol**

Tokenized stocks on Ink, Kraken's Ethereum L2 (chain ID 57073, gas token ETH).

- **Spot:** buy and sell wrapped xStocks (wSPYx, wTSLAx, wPLTRx) against USDG, routed straight through
  Uniswap's official v3 contracts on Ink (QuoterV2, SwapRouter02). No ChainInk contract sits in the trade path.
- **Options:** `ChainInkOptions` (physical, no oracle) and `ChainInkCashOptions` (weekly, cash-settled from
  `ChainInkOracle`). Fully collateralised, pull payments, the owner cannot touch collateral.
- **Vaults:** one `ChainInkCallVault` per stock, writing a weekly covered call and paying the premium in USDG.
- **Staking:** stake the ChainInk token in `ChainInkStaking` and earn USDG. Every protocol fee goes to
  `ChainInkFeeSplitter`: 50% is streamed to stakers over 7 days, 50% goes to `ChainBuyback`, which buys
  the token on Uniswap (v3 or v4) and burns it. While nobody is staking, all of it goes to the buyback.
- **Airdrop:** `ChainInkAirdrop` hands out the token in merkle rounds (`npm run airdrop:start`).

Why these three stocks and USDG: they are the only stocks on Ink with real liquidity against a stablecoin,
and that liquidity is in USDG (Paxos Global Dollar). xStocks rebase for dividends, so markets use the
non-rebasing ERC-4626 wrappers. Details and addresses: `src/config/ink.js`.

React + Vite + viem. Wallets connect through EIP-1193 / EIP-6963.

## Run locally

```bash
npm install
cp .env.example .env     # Windows: copy .env.example .env
npm run dev              # http://localhost:5173
```

## Deploy on Ink (new wallets)

```bash
git pull                 # get the Ink version first
npm install
npm run wallets:new      # creates a NEW deployer + keeper wallet; keys go only into .env, addresses are printed
# send ~0.003 ETH on Ink to the deployer and ~0.002 ETH to the keeper
npm run deploy:all       # compiles and deploys all 10 contracts, lists SPY/TSLA/PLTR, wires fees to the splitter
npm run verify:all       # publishes the source (Sourcify, shown on explorer.inkonchain.com)
git add -A && git commit -m "Deploy ChainInk on Ink" && git push   # Vercel redeploys the site
```

Then put `KEEPER_PRIVATE_KEY` from `.env` into GitHub → Settings → Secrets and variables → Actions
(replacing the old Elysium one). The keeper workflow runs every 15 minutes.

`deploy:all` can be re-run safely: contracts already in `contracts/deployment-ink-57073.json` are reused.

When the ChainInk token launches, run `npm run token:set -- <token address>` (dry run), then again with
`--send`. It sets the token once, for good, on staking, the airdrop and the buyback (finding the Uniswap
route itself), and writes `CHAIN_TOKEN` in `src/config/ink.js` so the site shows the address. If the token
has no Uniswap pool yet, staking and the airdrop are set and you run it again once it has one.

## Tests

| Command | What it does |
|---|---|
| `npm run test:contracts` | Foundry unit + fuzz tests (`forge install foundry-rs/forge-std --no-git` once) |
| `npm run test:fork` | Deploys everything on a fork of live Ink and runs swaps, options, a vault week and a buyback against real USDG, wrapped xStocks and Uniswap |

## Where things live

- Addresses (tokens, pools, Uniswap): `src/config/ink.js`, shared by the app and the scripts
- Our deployed contracts: `src/config/contracts.js` (written by `deploy:all`)
- Spot trading: `src/services/trade.js`
- Keeper bot: `scripts/keeper.mjs`, `.github/workflows/keeper.yml`
- Exchange prices (reference only): `api/_lib/quotes.js` (Alpaca, Yahoo fallback)
- Retired deployments: `contracts/legacy-ink-v1/`, `contracts/legacy-elysium/`, `contracts/legacy-robinhood/`
