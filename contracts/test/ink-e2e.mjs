// End-to-end rehearsal on a fork of live Ink. Uses the REAL deploy script, the REAL keeper and the
// site's REAL swap code, so what runs here is exactly what runs on mainnet.
//
//   anvil --fork-url https://rpc-gel.inkonchain.com --port 8545 &
//   node contracts/test/ink-e2e.mjs
//
// Run it in a scratch checkout: it writes contracts/deployment-ink-57073.json and src/config/contracts.js.
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import { createPublicClient, createWalletClient, defineChain, formatUnits, http, parseAbi, parseUnits } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const RPC = process.env.FORK_RPC || 'http://127.0.0.1:8545';
const chain = defineChain({ id: 57073, name: 'Ink fork', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } }, contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
// anvil's well-known test keys (fork only)
const K = {
  deployer: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  keeper: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  user: '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
};
const acct = Object.fromEntries(Object.entries(K).map(([k, v]) => [k, privateKeyToAccount(v)]));
const env = (extra) => ({ ...process.env, INK_RPC_URL: RPC, ...extra });
const ok = (cond, msg) => { if (!cond) { console.error(`✗ ${msg}`); process.exit(1); } console.log(`✓ ${msg}`); };
const rpc = (method, params) => pub.request({ method, params });

const { USDG, EQUITIES } = await import('../../src/config/ink.js');
const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function transfer(address,uint256) returns (bool)', 'function approve(address,uint256) returns (bool)']);
const abi = (n) => JSON.parse(fs.readFileSync(`contracts/compiled/${n}.json`, 'utf8')).abi;

// 1. Deploy with the real script
fs.rmSync('contracts/deployment-ink-57073.json', { force: true });
execSync('node contracts/compile.mjs', { stdio: 'inherit' });
execSync('node contracts/deploy-all.mjs', { env: env({ DEPLOYER_PRIVATE_KEY: K.deployer, KEEPER_ADDRESS: acct.keeper.address, OWNER_ADDRESS: '' }), stdio: 'inherit' });
const rec = JSON.parse(fs.readFileSync('contracts/deployment-ink-57073.json', 'utf8'));
const C = rec.contracts;
ok(Object.keys(rec.constructorArgs).length === 4 + EQUITIES.length, `deploy-all deployed ${Object.keys(rec.constructorArgs).length} contracts`);
for (const e of EQUITIES) {
  ok(await pub.readContract({ address: C.oracle, abi: abi('ChainInkOracle'), functionName: 'isListed', args: [e.address] }), `oracle lists ${e.ticker}`);
  ok(await pub.readContract({ address: C.options, abi: abi('ChainInkOptions'), functionName: 'listed', args: [e.address] }), `options lists ${e.ticker}`);
}
ok((await pub.readContract({ address: C.options, abi: abi('ChainInkOptions'), functionName: 'feeRecipient' })).toLowerCase() === C.buyback.toLowerCase(), 'option fees go to ChainBuyback');
// a second run must reuse everything
execSync('node contracts/deploy-all.mjs', { env: env({ DEPLOYER_PRIVATE_KEY: K.deployer, KEEPER_ADDRESS: acct.keeper.address, OWNER_ADDRESS: '' }), stdio: 'pipe' });
ok(JSON.parse(fs.readFileSync('contracts/deployment-ink-57073.json', 'utf8')).contracts.oracle === C.oracle, 're-running deploy-all redeploys nothing');

// 2. Fund the user with USDG from the wSPYx pool (impersonated) and ETH
const spy = EQUITIES.find((e) => e.symbol === 'SPY');
await rpc('anvil_impersonateAccount', [spy.pool.address]);
await rpc('anvil_setBalance', [spy.pool.address, '0x56BC75E2D63100000']);
const poolWallet = createWalletClient({ account: spy.pool.address, chain, transport: http(RPC) });
await pub.waitForTransactionReceipt({ hash: await poolWallet.writeContract({ address: USDG.address, abi: ERC20, functionName: 'transfer', args: [acct.user.address, parseUnits('3000', 6)] }) });
await rpc('anvil_stopImpersonatingAccount', [spy.pool.address]);
ok((await pub.readContract({ address: USDG.address, abi: ERC20, functionName: 'balanceOf', args: [acct.user.address] })) === parseUnits('3000', 6), 'user holds 3,000 USDG');

// 3. The site's spot code: quote + approve + SwapRouter02 multicall, buy then sell, for every stock
const trade = await import('../../src/services/trade.js');
const userWallet = createWalletClient({ account: acct.user, chain, transport: http(RPC) });
const prices = await trade.getPoolPrices({ client: pub });
for (const e of EQUITIES) {
  ok(prices[e.symbol]?.price > 10, `${e.ticker} pool price ${prices[e.symbol]?.price.toFixed(2)} USDG`);
  const q = await trade.quoteSwap({ symbol: e.symbol, side: 'buy', amount: '200', slippagePct: 0.5, client: pub });
  ok(Math.abs(q.impactPct) < 2, `${e.ticker} buy quote: ${q.receive.toFixed(6)} for 200 USDG (impact ${q.impactPct.toFixed(3)}%)`);
  const r = await trade.executeSwap({ symbol: e.symbol, side: 'buy', quote: q, walletClient: userWallet, client: pub });
  ok(r.received >= q.minReceive, `${e.ticker} bought ${r.received.toFixed(6)} (min ${q.minReceive.toFixed(6)})`);
  const half = (r.received / 2).toFixed(12);
  const qs = await trade.quoteSwap({ symbol: e.symbol, side: 'sell', amount: half, slippagePct: 0.5, client: pub });
  const rs = await trade.executeSwap({ symbol: e.symbol, side: 'sell', quote: qs, walletClient: userWallet, client: pub });
  ok(rs.received >= qs.minReceive, `${e.ticker} sold half for ${rs.received.toFixed(4)} USDG`);
}

// 4. The real keeper: pushes prices (exchange price x xStock ratio, inside the pool band)
const keeper = (args = '') => execSync(`node scripts/keeper.mjs --once ${args}`, { env: env({ KEEPER_PRIVATE_KEY: K.keeper }), encoding: 'utf8' });
const out1 = keeper();
console.log(out1.trim().split('\n').map((l) => `   ${l}`).join('\n'));
for (const e of EQUITIES) {
  const [p] = await pub.readContract({ address: C.oracle, abi: abi('ChainInkOracle'), functionName: 'latest', args: [e.address] });
  const pp = await pub.readContract({ address: C.oracle, abi: abi('ChainInkOracle'), functionName: 'poolPrice', args: [e.address] });
  ok(p > 0n, `keeper published ${e.ticker} at ${formatUnits(p, 6)} (pool ${formatUnits(pp, 6)}, gap ${((Number(p) / Number(pp) - 1) * 100).toFixed(2)}%)`);
}

// 5. Vault: user deposits wSPYx, keeper processes the queue and starts the week's covered call
const vault = C.vaults.SPY;
const bal = await pub.readContract({ address: spy.address, abi: ERC20, functionName: 'balanceOf', args: [acct.user.address] });
await pub.waitForTransactionReceipt({ hash: await userWallet.writeContract({ address: spy.address, abi: ERC20, functionName: 'approve', args: [vault, bal] }) });
await pub.waitForTransactionReceipt({ hash: await userWallet.writeContract({ address: vault, abi: abi('ChainInkCallVault'), functionName: 'deposit', args: [bal] }) });
const out2 = keeper();
console.log(out2.trim().split('\n').map((l) => `   ${l}`).join('\n'));
ok(await pub.readContract({ address: vault, abi: abi('ChainInkCallVault'), functionName: 'roundActive' }), 'keeper started the SPY vault round');
const strike = await pub.readContract({ address: vault, abi: abi('ChainInkCallVault'), functionName: 'roundStrike' }).catch(() => null);
if (strike) console.log(`   strike ${formatUnits(strike, 6)} USDG`);

// 6. Buyback has nothing to do before $CHAIN exists, and the keeper run stays green
ok(!/✗/.test(out1 + out2), 'keeper runs finished without errors');
console.log('\nAll end-to-end checks passed on the Ink fork.');
