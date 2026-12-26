# ChainInk contract review

## Ink (chain 57073), 2026-12-26

This is an internal engineering review, **not an audit**. ChainInk (formerly ElyChain) moved from Elysium to
Ink with new deployer and keeper wallets. Same contract designs as on Elysium, with the changes below.

### What runs on Ink

| Product | Contracts | Notes |
|---|---|---|
| Spot | Uniswap v3 **QuoterV2**, **SwapRouter02**, factory `0x6408…3424` (Ink Foundation deployment adopted by Uniswap, `Uniswap/contracts/deployments/57073.md`) | No ChainInk contract in the path. Exact ERC-20 approval to SwapRouter02 for this trade only, 20-minute deadline via `multicall(deadline, …)`, swap simulated before signing. |
| Options | `ChainInkOptions` (physical, oracle-free), `ChainInkCashOptions` (weekly, cash-settled) | Unchanged logic. |
| Oracle | `ChainInkOracle` | Pool check now reads the Uniswap **v3** pool `slot0`. The pool is looked up in the factory at listing (`list(token, fee)`), so only a genuine Uniswap v3 token/USDG pool can be used. |
| Vaults | `ChainInkCallVault` × 3 (SPY, TSLA, PLTR) | Premium accumulator precision raised from 1e18 to 1e30 for 18-decimal tokens. |
| Buyback | `ChainBuyback` | Routes on Uniswap **v3** (SwapRouter02 + QuoterV2) or **v4** (Universal Router + V4Quoter), up to 3 hops, e.g. USDG → ETH → $CHAIN. |

### Assets
- **Wrapped xStocks** (Backed / Kraken), 18 decimals: wSPYx `0xe7e5…b540`, wTSLAx `0xc3fd…1171`, wPLTRx `0x4a2d…1342`.
  The plain xStocks rebase their balances for dividends, which breaks fixed-balance accounting, so every contract
  uses the ERC-4626 wrappers, which never rebase. These are the current (v2) wrappers: `convertToAssets(1e18)`
  equals the live xStock multiplier (checked on-chain for wSPYx: 1.00977 = SPYx.multiplier()).
- **USDG** (Paxos Global Dollar), 6 decimals. The stablecoin for prices, premiums, payouts and fees, because the
  stock liquidity on Ink is in wrapped-xStock/USDG pools; the USDC/xStock pools on Ink are empty.
- Listed only where liquidity exists: on 2026-12-26 only SPY, TSLA and PLTR had in-range wrapped-xStock/USDG
  liquidity (≈ $66k, $53k, $53k). wMSTRx/USDG had zero in-range liquidity; NVDA and AAPL trade only against ETH;
  MSFT, AMZN, META and GOOGL have none on Ink.

### Pricing the wrapped tokens
The keeper publishes `share price × convertToAssets(1e18) / 1e18`, read on-chain each run (xStocks docs: one
xStock tracks one share; one wrapped token is worth `convertToAssets` xStocks). At review time this put the keeper
within 0.3–0.8% of the pool for all three, inside the 10% band. A wrong formula would show up as a constant gap of
about the dividend multiplier (≈1% for SPY), well inside the band, so the band alone would not catch it: the formula
was checked against the docs and against the live pools, and the keeper rejects a ratio outside 0.5–2.0.

### ChainBuyback changes
- `setChainV3(token, path)` / `setChainV4(token, path)`: the token is set **once**, as before.
- `setRouteV3` / `setRouteV4` (owner): the route can move to another Uniswap pool for the **same** token. Every
  route must start in USDG and end in $CHAIN (v3 path bytes are length- and endpoint-checked; v4 paths may not
  contain USDG or $CHAIN mid-route, and carry no hook data). Each buy is still checked against the quoter of the
  route actually used, capped per buy, and leaves no allowance behind (v3) or a same-block Permit2 allowance (v4).
- Trust change: an owner could point the route at a thin pool it controls for the same token; the quote check
  is relative to that pool. Mitigation: owner = multisig; route changes emit `RouteSet`.

### Testing done (Ink)
- Foundry unit + fuzz: 24 tests (2,000-run fuzzing), including the v3 oracle in both token orders, v3 multi-hop
  and v4 multi-hop buybacks with route validation, and vault solvency with 18-decimal tokens (full payout, ≤ 2 units dust).
- Fork of live Ink (`npm run test:fork`, 7 tests, all pass): oracle reads the three real pools (wSPYx ≈ 745,
  wTSLAx ≈ 392, wPLTRx ≈ 206 USDG) and agrees with a QuoterV2 probe within 0.5%; band accepted/rejected; spot round
  trip through SwapRouter02; physical covered call; a full cash-option + vault week with fees collected by the
  buyback; buyback v3 through the real SwapRouter02/QuoterV2; buyback v4 two-hop USDG → ETH → CHAIN through the
  real PoolManager, V4Quoter, Universal Router and Permit2 (confirms Ink's Universal Router accepts the
  `maxHopSlippage` ExactInputParams layout).
- End-to-end rehearsal on an anvil fork (`npm run test:e2e`): the real `deploy-all.mjs` (7 contracts, re-run
  redeploys nothing), the site's own `trade.js` buying and selling all three stocks (impact ≤ 0.2% at 200 USDG), and
  the real keeper publishing prices 0.23–0.71% from the pools, recording a settlement, processing a vault deposit and
  starting a covered-call round.
- Sourcify accepts the verification request format used by `verify:all` (checked against a live job).

### Residual risks (Ink)
- **No external audit yet.**
- **Issuer powers.** Backed can pause, freeze and upgrade xStocks and their wrappers; a pause could trap collateral.
- **Thin liquidity.** ≈ $50–66k per pool; large orders move the price and a thin pool is easier to push.
- **Stablecoin.** Everything settles in USDG, not USDC.
- **Owner key.** Deploy with `OWNER_ADDRESS` set to a multisig.

---

# Legacy: ElyChain on Elysium

## Elysium (chain 99901), 2026-12-01, commit `cd9dd35` (retired 2026-12-26)

This is an internal engineering review, **not an audit**.

### What runs on Elysium

| Product | Contracts | Notes |
|---|---|---|
| Spot | Uniswap v4 **UniversalRouter**, **Permit2**, **V4Quoter**, **StateView** (official deployments, `Uniswap/contracts/deployments/99901.md`) | No ElyChain contract in the path. Exact ERC-20 approval to Permit2, 30-minute permit for this trade only, swap simulated before signing. |
| Options | `contracts/ChainInkOptions.sol` (new) | Covered calls and cash-secured puts, physically settled, no oracle. |
| Vaults, Borrow | none | Not offered: they need stock price feeds Elysium does not have. |

The Robinhood Chain contracts below (R-, W-, C-, D- findings) are kept in `contracts/legacy-robinhood/` and are **not deployed on Elysium**.

### ChainInkOptions design properties
- **No oracle.** The holder chooses whether to exercise; payouts come from collateral already locked. This removes D-2 entirely.
- **Full collateral, exact accounting.** Calls lock shares; puts lock `ceil(size × strike)` USDC. Put exercises pay `floor`, so rounding can never under-collateralise (fuzz-tested).
- **Writers always get collateral back** (fixes D-1): `cancel` returns the unsold part any time; `reclaim` returns everything left after expiry.
- **Pull payments.** Premiums, strike payments and delivered shares are credited, then withdrawn. An EQX-frozen or USDC-blacklisted writer cannot block a holder's exercise.
- **Limited owner.** The owner can list stocks, pause *new* writes and buys, and set the fee up to a hard cap of 2% of premium. The owner cannot move collateral, edit offers, or block exercise, cancel, reclaim or withdraw. Two-step ownership transfer.
- **Token safety.** Exact-amount balance checks reject fee-on-transfer tokens; calls to addresses without code revert; reentrancy guard on every state-changing function.
- **Decimals.** Read from each token on listing (EQX = 8) and from USDC at deploy (6). No hard-coded 1e18 math (fixes the legacy 18-decimal assumptions).


### Keeper system (added 2026-12-01, not yet deployed)

| Contract | Role | Keeper can | Keeper cannot |
|---|---|---|---|
| `ChainInkOracle` | Keeper-published prices + one settlement price per stock per Friday | Publish prices within `maxDeviationBps` (default 10%, cap 20%) of the live Uniswap v4 pool mid | Publish outside the band; overwrite a settlement price; settle outside the 72 h window |
| `ChainInkCashOptions` | Cash-settled weekly calls/puts, fully collateralised | Nothing directly | n/a: if no settlement price arrives within 72 h the expiry is void and everyone is refunded |
| `ChainInkCallVault` ×8 | Epoch-based covered-call vault per stock | Choose strike/premium | Strike below oracle × (1 + minOtm, floor 2%), premium below minimum, stale price; move deposits |
| `ChainBuyback` | USDC fees → buy $CHAIN on Uniswap v4 → burn | Trigger buys up to `maxPerBuy` | Accept a minimum worse than `maxSlippageBps` below the contract's own on-chain quote; withdraw USDC |

Trust assumptions and residual risks
- **Settlement within the band.** Cash-settled payouts follow the keeper's price; a stolen keeper key can skew one week's settlement by up to the band. Mitigation: keeper key separate from owner, band configurable down, owner can replace the keeper. Physical ChainInkOptions remain oracle-free.
- **Pool manipulation.** An attacker moving a thin pool can at most make honest keeper pushes fail (liveness), or widen the band in their direction for one block. Paired with a compromised keeper this is the worst case above.
- **Vault fairness.** Deposits/withdrawals are processed between rounds at a post-settlement share price; USDC premium is distributed by a per-share index; escrowed and unclaimed shares are credited by epoch snapshots. Fuzz-tested for full payout with at most 2 units of dust.
- **Liveness.** `closeRound`, `processRound`, `claim`, `settleWriter` and `collect` are permissionless; users never depend on the keeper to exit.
- **Buyback.** Same-block quote check, per-buy cap, `setChain` is one-time; after it USDC can only leave via buybacks. Before it the owner can sweep (so fees are not stuck if launch plans change).

Testing: 22 Foundry unit and fuzz tests (oracle band and windows, call/put ITM/OTM, void refunds, claim/settle ordering solvency fuzz, vault full cycle with mid-round depositor, exit without keeper, reward accounting across transfers, vault solvency fuzz, buyback limits). Fork tests against Elysium: oracle reads the real EQX pools (TSLA ≈ 423.65, NVDA ≈ 156.64 USDC at test time); buyback through the real Universal Router, Permit2 and PoolManager on a fresh pool; the real deploy script plus three real keeper passes through a full vault week (prices for 8 stocks, round start, settlement, close, payout, fee collection).

### Testing done
- Foundry: 10 tests including a 5,000-run fuzz of put write / buy / exercise / cancel / reclaim proving the contract always ends with exactly the credited balances.
- Live mainnet simulation (`npm run test:swap`): buy and sell of all 8 EQX stocks through the exact UniversalRouter calldata the app sends, with a real Permit2 signature and a slippage guard check.
- Anvil fork of Elysium (`npm run test:fork`): the real deploy script, then a call and a put through write, buy, exercise, cancel, reclaim and withdraw against real EQX tokens and USDC.

### Residual risks
- **No external audit yet.** Recommended before large size.
- **EQX issuer powers.** EQX can freeze addresses, and its Safe can pause or upgrade the tokens with no timelock. A pause or upgrade could trap collateral inside ChainInkOptions until EQX lifts it.
- **Thin liquidity.** EQX supply on Elysium is small (tens of TSLA/NVDA shares, about one share of the others) and the pools charge a dynamic fee through EQX's hook.
- **Options griefing.** Anyone can write offers on listed stocks; the UI reads the newest 100. Spam costs the spammer real collateral, but a paginated or indexed book would be needed at scale.
- **Owner key.** Deploy with `OWNER_ADDRESS` set to a multisig.

---

## Legacy: Robinhood Chain (4663), 2026-10-07, commit `3bf6c3a`

These findings apply to `contracts/legacy-robinhood/` only.

### GetStockRouter
- **R-1 (critical) Unauthenticated swap callback.** `uniswapV3SwapCallback` never checks that `msg.sender` is a factory pool; anyone can withdraw tokens the router holds.
- **R-2 (high) Step amounts not reconciled;** unspent input not refunded.
- **R-3 (medium) Arbitrary caller-supplied pools.**

### StonkWell / StonkPosition
- **W-1 (critical) No yield engine;** `harvest()` always pays zero.
- **W-2 (critical) Owner can drain deposits** through `setPositionManager`.
- **W-3 (high) First-depositor inflation attack.**
- **W-4 (medium) Withdraw rounding favours the withdrawer.**

### StonkCreditLine
- **C-1 (critical) Lenders have no claim;** the owner can withdraw everything.
- **C-2 (high) Collateral priced from a manipulable vault.**

### DeStocks
- **D-1 (critical) Writers lose filled collateral** (OTM collateral locked forever).
- **D-2 (high) Settlement price is whatever spot is when `settle` is called.**
- **D-3 (high) No markets were ever added.**

### Shared
- Single-key owners with no timelock; `StonkOracle.setManualPrice` unbounded; no tests.
