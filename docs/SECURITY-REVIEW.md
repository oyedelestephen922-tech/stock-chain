# ElyChain contract review

## Elysium (chain 99901), 2026-12-01, commit `cd9dd35`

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
