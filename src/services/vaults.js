/**
 * Covered-call vaults (ChainInkCallVault, one per listed stock) and the $CHAIN buyback contract.
 * Every number comes from the contracts; nothing is estimated except the "last round yield" ratio.
 */
import { formatUnits, parseAbi, parseUnits } from 'viem';
import vaultAbi from '../abi/ChainInkCallVault.json' with { type: 'json' };
import cashAbi from '../abi/ChainInkCashOptions.json' with { type: 'json' };
import buybackAbi from '../abi/ChainBuyback.json' with { type: 'json' };
import { CONTRACTS, VAULTS } from '../config/contracts.js';
import { EQUITY_BY_SYMBOL, USDG } from '../config/ink.js';
import { publicClient as defaultClient } from '../lib/chain.js';

const ERC20 = parseAbi([
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address account) view returns (uint256)',
]);

const VIEWS = ['totalAssets', 'totalSupply', 'roundActive', 'activeOffer', 'roundExpiry', 'epoch', 'lastRoundPremium', 'lastRoundStrike', 'lastRoundWritten', 'pendingDeposits', 'pendingWithdrawShares', 'perfFeeBps', 'minOtmBps'];

/** Public state of every vault, plus the account's position when given. */
export async function loadVaults({ account, client = defaultClient } = {}) {
  const entries = Object.entries(VAULTS || {});
  if (!entries.length) return [];
  const calls = entries.flatMap(([, v]) => VIEWS.map((fn) => ({ address: v, abi: vaultAbi, functionName: fn })));
  const r = await client.multicall({ contracts: calls, allowFailure: false });
  const vaults = entries.map(([sym, address], i) => {
    const eq = EQUITY_BY_SYMBOL[sym];
    const v = Object.fromEntries(VIEWS.map((fn, j) => [fn, r[i * VIEWS.length + j]]));
    const d = eq.decimals;
    return {
      symbol: sym, address, token: eq,
      totalAssets: Number(formatUnits(v.totalAssets, d)),
      totalSupply: Number(formatUnits(v.totalSupply, d)),
      pricePerShare: v.totalSupply > 0n ? Number(v.totalAssets) / Number(v.totalSupply) : 1,
      roundActive: v.roundActive, activeOffer: Number(v.activeOffer), roundExpiry: Number(v.roundExpiry), epoch: Number(v.epoch),
      lastRoundPremium: Number(formatUnits(v.lastRoundPremium, 6)),
      lastRoundStrike: Number(formatUnits(v.lastRoundStrike, 6)),
      lastRoundWritten: Number(formatUnits(v.lastRoundWritten, d)),
      pendingDeposits: Number(formatUnits(v.pendingDeposits, d)),
      pendingWithdrawShares: Number(formatUnits(v.pendingWithdrawShares, d)),
      perfFeeBps: Number(v.perfFeeBps), minOtmBps: Number(v.minOtmBps),
    };
  });

  // live round details from the options contract
  const live = vaults.filter((v) => v.roundActive);
  if (live.length) {
    const offers = await client.multicall({ contracts: live.map((v) => ({ address: CONTRACTS.cashOptions, abi: cashAbi, functionName: 'getOffer', args: [BigInt(v.activeOffer)] })), allowFailure: false });
    live.forEach((v, i) => {
      const o = offers[i];
      v.round = { strike: Number(formatUnits(o.strike, 6)), premium: Number(formatUnits(o.premium, 6)), written: Number(formatUnits(o.amount, v.token.decimals)), sold: Number(formatUnits(o.sold, v.token.decimals)), expiry: Number(o.expiry) };
    });
  }

  if (account) {
    const per = ['balanceOf', 'pendingRewards', 'depositReq', 'withdrawReq'];
    const ur = await client.multicall({
      contracts: vaults.flatMap((v) => [
        ...per.map((fn) => ({ address: v.address, abi: vaultAbi, functionName: fn, args: [account] })),
        { address: v.token.address, abi: ERC20, functionName: 'balanceOf', args: [account] },
      ]),
      allowFailure: false,
    });
    vaults.forEach((v, i) => {
      const [bal, rew, dep, wd, wallet] = ur.slice(i * 5, i * 5 + 5);
      const d = v.token.decimals;
      v.me = {
        shares: Number(formatUnits(bal, d)), sharesRaw: bal,
        stockValue: Number(formatUnits(bal, d)) * v.pricePerShare,
        rewards: Number(formatUnits(rew, 6)),
        deposit: { amount: Number(formatUnits(dep[0], d)), epoch: Number(dep[1]), processed: dep[0] > 0n && Number(dep[1]) < v.epoch },
        withdraw: { shares: Number(formatUnits(wd[0], d)), epoch: Number(wd[1]), processed: wd[0] > 0n && Number(wd[1]) < v.epoch },
        wallet: Number(formatUnits(wallet, d)),
      };
    });
  }
  return vaults;
}

async function send({ walletClient, client, address, functionName, args = [], onStatus }) {
  const { request } = await client.simulateContract({ account: walletClient.account, address, abi: vaultAbi, functionName, args });
  onStatus?.('Confirm in your wallet…');
  const hash = await walletClient.writeContract(request);
  onStatus?.('Waiting for confirmation…');
  const r = await client.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error('The transaction reverted on-chain.');
  return { hash };
}

export async function depositToVault({ vault, amount, walletClient, client = defaultClient, onStatus }) {
  const raw = parseUnits(String(amount), vault.token.decimals);
  const owner = walletClient.account.address;
  const bal = await client.readContract({ address: vault.token.address, abi: ERC20, functionName: 'balanceOf', args: [owner] });
  if (bal < raw) throw new Error(`Not enough ${vault.token.ticker}: you have ${formatUnits(bal, vault.token.decimals)}.`);
  const cur = await client.readContract({ address: vault.token.address, abi: ERC20, functionName: 'allowance', args: [owner, vault.address] });
  if (cur < raw) {
    onStatus?.(`Approve exactly ${amount} ${vault.token.ticker} in your wallet…`);
    const h = await walletClient.writeContract({ address: vault.token.address, abi: ERC20, functionName: 'approve', args: [vault.address, raw] });
    await client.waitForTransactionReceipt({ hash: h });
  }
  return send({ walletClient, client, address: vault.address, functionName: 'deposit', args: [raw], onStatus });
}

export const cancelVaultDeposit = ({ vault, walletClient, client = defaultClient, onStatus }) => send({ walletClient, client, address: vault.address, functionName: 'cancelDeposit', onStatus });
export const requestVaultWithdraw = ({ vault, shares, walletClient, client = defaultClient, onStatus }) =>
  send({ walletClient, client, address: vault.address, functionName: 'requestWithdraw', args: [parseUnits(String(shares), vault.token.decimals)], onStatus });
export const claimFromVault = ({ vault, walletClient, client = defaultClient, onStatus }) => send({ walletClient, client, address: vault.address, functionName: 'claim', onStatus });
/** Anyone can process queues when no round is live: users never depend on the keeper to exit. */
export const processVault = ({ vault, walletClient, client = defaultClient, onStatus }) => send({ walletClient, client, address: vault.address, functionName: 'processRound', onStatus });
export const closeVaultRound = ({ vault, walletClient, client = defaultClient, onStatus }) => send({ walletClient, client, address: vault.address, functionName: 'closeRound', onStatus });

/** $CHAIN buyback-and-burn totals. */
export async function loadBuyback({ client = defaultClient } = {}) {
  if (!CONTRACTS.buyback) return null;
  const at = CONTRACTS.buyback;
  const [chain, spent, burned, count, usdc] = await Promise.all([
    client.readContract({ address: at, abi: buybackAbi, functionName: 'chain' }),
    client.readContract({ address: at, abi: buybackAbi, functionName: 'totalSpent' }),
    client.readContract({ address: at, abi: buybackAbi, functionName: 'totalBurned' }),
    client.readContract({ address: at, abi: buybackAbi, functionName: 'buyCount' }),
    client.readContract({ address: USDG.address, abi: ERC20, functionName: 'balanceOf', args: [at] }),
  ]);
  return {
    address: at,
    chain: /^0x0{40}$/i.test(chain) ? null : chain,
    spent: Number(formatUnits(spent, 6)),
    burned: Number(formatUnits(burned, 18)),
    buys: Number(count),
    waiting: Number(formatUnits(usdc, 6)),
  };
}
