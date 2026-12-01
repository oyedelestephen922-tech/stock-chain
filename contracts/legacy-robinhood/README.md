# Legacy: Robinhood Chain (4663) contracts

These are the contracts ElyChain ran on Robinhood Chain. They are kept for reference only and are
**not compiled or deployed on Elysium**:

- They price everything through Chainlink-style stock feeds. Elysium has no stock price feeds.
- Their decimal math assumes 18-decimal stock tokens; EQX stocks on Elysium use 8.
- Open findings from `docs/SECURITY-REVIEW.md` were never fixed in this code.

On Elysium the protocol is `contracts/ElyOptions.sol` (oracle-free, physically settled options) and
spot trading goes straight through Uniswap's own v4 contracts.
