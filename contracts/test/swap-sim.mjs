// Live swap check, no funds needed: `npm run test:swap`.
// Simulates real buys and sells of every EQX stock through Permit2 + the Uniswap v4 Universal Router
// on Elysium mainnet with eth_call. A throwaway account gets a USDC / stock balance via state
// overrides and signs a real Permit2 message, so the exact calldata the app sends is exercised.
// The EQX pool hooks read live chain state, so this runs against the real RPC, not an anvil fork.
import { encodeAbiParameters, keccak256, pad, parseAbi, toHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { publicClient as client } from '../../src/lib/chain.js';
import { EQUITIES, UNISWAP, USDC } from '../../src/config/elysium.js';
import { buildSwapCalldata, legs, quoteSwap } from '../../src/services/trade.js';

// Storage layout shared by USDC and the EQX tokens on Elysium (found by probing balanceOf).
const BALANCE_SLOT = 51n;
const ALLOWANCE_SLOT = 52n;
const mapSlot = (key, slot) => keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [key, slot]));
const nestedSlot = (owner, spender, slot) => keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [spender, mapSlot(owner, slot)]));
const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)']);

const account = privateKeyToAccount(generatePrivateKey());
const now = BigInt(Math.floor(Date.now() / 1000));

async function simulate(symbol, side, amount) {
  const q = await quoteSwap({ symbol, side, amount, slippagePct: 1, client });
  const { tokenIn, tokenOut, pool } = legs(symbol, side);
  const override = [{
    address: tokenIn.address,
    stateDiff: [
      { slot: mapSlot(account.address, BALANCE_SLOT), value: pad(toHex(q.amountIn * 2n)) },
      { slot: nestedSlot(account.address, UNISWAP.permit2, ALLOWANCE_SLOT), value: pad(toHex(q.amountIn)) },
    ],
  }];
  // sanity: the overrides took effect
  const [b, a] = await Promise.all([
    client.readContract({ address: tokenIn.address, abi: ERC20, functionName: 'balanceOf', args: [account.address], stateOverride: override }),
    client.readContract({ address: tokenIn.address, abi: ERC20, functionName: 'allowance', args: [account.address, UNISWAP.permit2], stateOverride: override }),
  ]);
  if (b !== q.amountIn * 2n || a !== q.amountIn) throw new Error(`${tokenIn.symbol}: storage layout changed (balance/allowance override failed)`);

  const permit = { details: { token: tokenIn.address, amount: q.amountIn, expiration: Number(now) + 1800, nonce: 0 }, spender: UNISWAP.universalRouter, sigDeadline: now + 1800n };
  const signature = await account.signTypedData({
    domain: { name: 'Permit2', chainId: 99901, verifyingContract: UNISWAP.permit2 },
    types: {
      PermitDetails: [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint160' }, { name: 'expiration', type: 'uint48' }, { name: 'nonce', type: 'uint48' }],
      PermitSingle: [{ name: 'details', type: 'PermitDetails' }, { name: 'spender', type: 'address' }, { name: 'sigDeadline', type: 'uint256' }],
    },
    primaryType: 'PermitSingle',
    message: permit,
  });
  const call = (minOut) => client.call({
    account: account.address,
    to: UNISWAP.universalRouter,
    data: buildSwapCalldata({ tokenIn, tokenOut, pool, amountIn: q.amountIn, minOut, permit, signature, deadline: now + 600n }),
    stateOverride: override,
  });
  await call(q.minOutRaw); // must succeed
  let guarded = false;
  try { await call((q.amountOut * 105n) / 100n); } catch { guarded = true; } // must revert: asks 5% more than the pool gives
  if (!guarded) throw new Error('slippage guard did not trigger');
  return q;
}

let failed = 0;
for (const eq of EQUITIES) {
  for (const [side, amount] of [['buy', '50'], ['sell', '0.05']]) {
    try {
      const q = await simulate(eq.symbol, side, amount);
      console.log(`✓ ${side.padEnd(4)} ${eq.symbol.padEnd(5)} ${amount} ${side === 'buy' ? USDC.symbol : eq.symbol} -> ${q.receive.toFixed(side === 'buy' ? 6 : 2)} ${side === 'buy' ? eq.symbol : 'USDC'}  @ ${q.execPrice.toFixed(2)} (pool mid ${q.midPrice?.toFixed(2)})`);
    } catch (e) {
      failed++;
      console.log(`✗ ${side} ${eq.symbol}: ${(e.shortMessage || e.message).split('\n')[0]}`);
    }
  }
}
console.log(failed ? `\n${failed} simulation(s) failed` : '\nAll swaps simulate correctly, slippage guard enforced.');
process.exitCode = failed ? 1 : 0;
