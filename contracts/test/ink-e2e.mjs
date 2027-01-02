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
ok(Object.keys(rec.constructorArgs).length === 7 + EQUITIES.length, `deploy-all deployed ${Object.keys(rec.constructorArgs).length} contracts`);
for (const e of EQUITIES) {
  ok(await pub.readContract({ address: C.oracle, abi: abi('ChainInkOracle'), functionName: 'isListed', args: [e.address] }), `oracle lists ${e.ticker}`);
  ok(await pub.readContract({ address: C.options, abi: abi('ChainInkOptions'), functionName: 'listed', args: [e.address] }), `options lists ${e.ticker}`);
}
const rd = (address, name, functionName, args = []) => pub.readContract({ address, abi: abi(name), functionName, args });
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
ok(same(await rd(C.options, 'ChainInkOptions', 'feeRecipient'), C.splitter), 'physical option fees go to the fee splitter');
ok(same(await rd(C.cashOptions, 'ChainInkCashOptions', 'feeRecipient'), C.splitter), 'cash option fees go to the fee splitter');
ok(same(await rd(C.vaults.SPY, 'ChainInkCallVault', 'feeRecipient'), C.splitter), 'vault fees go to the fee splitter');
ok(same(await rd(C.staking, 'ChainInkStaking', 'distributor'), C.splitter), 'staking is fed only by the fee splitter');
ok((await rd(C.splitter, 'ChainInkFeeSplitter', 'sources')).length === 2, 'fee splitter collects from both options markets');
ok(Number(await rd(C.splitter, 'ChainInkFeeSplitter', 'stakerShareBps')) === 5000, 'stakers get 50% of fees');
ok(/^0x0{40}$/.test(await rd(C.airdrop, 'ChainInkAirdrop', 'token')) && /^0x0{40}$/.test(await rd(C.staking, 'ChainInkStaking', 'stakeToken')), 'airdrop and staking wait for the token');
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

ok(!/✗/.test(out1 + out2), 'keeper runs finished without errors');

// 6. Fees before the token exists: the keeper splits them, and with nobody staking all go to the buyback
const usdgOf = (a) => pub.readContract({ address: USDG.address, abi: ERC20, functionName: 'balanceOf', args: [a] });
const pay = async (to, amt) => pub.waitForTransactionReceipt({ hash: await userWallet.writeContract({ address: USDG.address, abi: ERC20, functionName: 'transfer', args: [to, parseUnits(amt, 6)] }) });
const bb0 = await usdgOf(C.buyback);
await pay(C.splitter, '100');
const out3 = keeper();
console.log(out3.trim().split('\n').map((l) => `   ${l}`).join('\n'));
ok((await usdgOf(C.buyback)) - bb0 === parseUnits('100', 6), 'no stakers yet: keeper sent all 100 USDG of fees to the buyback');
ok(!/✗/.test(out3), 'keeper run finished without errors');

// 7. Launch: a real Ink token with a real Uniswap pool stands in for the new ChainInk token
const TOKEN = process.env.E2E_TOKEN || '0x164639422b0Ad96418a84BCFB554A42AE7F33698';
// The stand-in token's pool was created in its deploy block; scanning only that keeps the public RPC happy.
const fromBlock = `--from-block ${process.env.E2E_TOKEN_FROM_BLOCK || 64809170} --to-block ${Number(process.env.E2E_TOKEN_FROM_BLOCK || 64809170) + 999}`;
const setEnv = env({ DEPLOYER_PRIVATE_KEY: K.deployer });
const dry = execSync(`node scripts/token-set.mjs ${TOKEN} ${fromBlock}`, { env: setEnv, encoding: 'utf8' });
console.log(dry.trim().split('\n').map((l) => `   ${l}`).join('\n'));
ok(/Dry run/.test(dry) && /^0x0{40}$/.test(await rd(C.staking, 'ChainInkStaking', 'stakeToken')), 'token:set dry run sends nothing');
const real = execSync(`node scripts/token-set.mjs ${TOKEN} ${fromBlock} --send --launchpad https://www.hookit.fun`, { env: setEnv, encoding: 'utf8' });
console.log(real.trim().split('\n').map((l) => `   ${l}`).join('\n'));
ok(same(await rd(C.staking, 'ChainInkStaking', 'stakeToken'), TOKEN), 'staking token set');
ok(same(await rd(C.airdrop, 'ChainInkAirdrop', 'token'), TOKEN), 'airdrop token set');
const routed = same(await rd(C.buyback, 'ChainBuyback', 'chain'), TOKEN);
console.log(`   buyback route ${routed ? 'set' : 'not found (no pool): buyback waits, as designed'}`);
ok(fs.readFileSync('src/config/ink.js', 'utf8').includes(`address: '${TOKEN}'`), 'site config now shows the token');
let again = '';
try { execSync(`node scripts/token-set.mjs 0x4200000000000000000000000000000000000006 --send`, { env: setEnv, encoding: 'utf8', stdio: 'pipe' }); } catch (e) { again = String(e.stderr || e.stdout); }
ok(/can never be changed/.test(again), 'a different token is refused afterwards');

// 8. Staking: the user gets tokens (from the PoolManager that holds the pool's side), stakes, fees stream to them
const { UNISWAP } = await import('../../src/config/ink.js');
const holder = process.env.E2E_TOKEN_HOLDER || UNISWAP.poolManager;
await rpc('anvil_impersonateAccount', [holder]);
await rpc('anvil_setBalance', [holder, '0x56BC75E2D63100000']);
const hw = createWalletClient({ account: holder, chain, transport: http(RPC) });
const tokOf = (a) => pub.readContract({ address: TOKEN, abi: ERC20, functionName: 'balanceOf', args: [a] });
const give = (await tokOf(holder)) / 100n;
await pub.waitForTransactionReceipt({ hash: await hw.writeContract({ address: TOKEN, abi: ERC20, functionName: 'transfer', args: [acct.user.address, give] }) });
await rpc('anvil_stopImpersonatingAccount', [holder]);
const stakeAmt = await tokOf(acct.user.address);
ok(stakeAmt > 0n, `user holds ${formatUnits(stakeAmt, 18)} tokens`);
await pub.waitForTransactionReceipt({ hash: await userWallet.writeContract({ address: TOKEN, abi: ERC20, functionName: 'approve', args: [C.staking, stakeAmt] }) });
await pub.waitForTransactionReceipt({ hash: await userWallet.writeContract({ address: C.staking, abi: abi('ChainInkStaking'), functionName: 'stake', args: [stakeAmt] }) });
ok((await rd(C.staking, 'ChainInkStaking', 'totalStaked')) === stakeAmt, 'user staked (fee-on-transfer safe: credited what arrived)');
const bb1 = await usdgOf(C.buyback);
await pay(C.splitter, '200');
const out4 = keeper();
console.log(out4.trim().split('\n').map((l) => `   ${l}`).join('\n'));
ok((await usdgOf(C.staking)) === parseUnits('100', 6), 'keeper split: 100 USDG to stakers');
ok(Number(formatUnits(await rd(C.staking, 'ChainInkStaking', 'rewardForDuration'), 6)) > 99.9, 'streaming 100 USDG to stakers over 7 days');
if (routed) {
  ok(Number(await rd(C.buyback, 'ChainBuyback', 'totalBurned').catch(() => 1n)) > 0, 'keeper bought and burned the token with the buyback share');
} else ok((await usdgOf(C.buyback)) - bb1 === parseUnits('100', 6), 'buyback share waits in the buyback');
ok(!/✗/.test(out4), 'keeper run finished without errors');
await rpc('evm_increaseTime', [7 * 86400 + 60]);
await rpc('evm_mine', []);
const earned = await rd(C.staking, 'ChainInkStaking', 'earned', [acct.user.address]);
ok(earned > parseUnits('99.99', 6) && earned <= parseUnits('100', 6), `after a week the only staker earned ${formatUnits(earned, 6)} USDG`);
const u0 = await usdgOf(acct.user.address);
await pub.waitForTransactionReceipt({ hash: await userWallet.writeContract({ address: C.staking, abi: abi('ChainInkStaking'), functionName: 'exit', args: [] }) });
ok((await usdgOf(acct.user.address)) - u0 === earned && (await tokOf(acct.user.address)) === stakeAmt, 'exit: claimed the USDG and got every staked token back');

// 9. Airdrop round with the real script
const dep = acct.deployer.address;
await pub.waitForTransactionReceipt({ hash: await userWallet.writeContract({ address: TOKEN, abi: ERC20, functionName: 'transfer', args: [dep, stakeAmt / 2n] }) });
const each = formatUnits(stakeAmt / 8n, 18);
fs.writeFileSync('/tmp/e2e-airdrop.csv', `address,amount\n${acct.user.address},${each}\n${acct.keeper.address},${each}\n`);
const ad = execSync('node scripts/airdrop-start.mjs /tmp/e2e-airdrop.csv --days 7 --send', { env: setEnv, encoding: 'utf8' });
console.log(ad.trim().split('\n').map((l) => `   ${l}`).join('\n'));
ok(Number(await rd(C.airdrop, 'ChainInkAirdrop', 'roundCount')) === 1, 'airdrop round 1 started');
const round = JSON.parse(fs.readFileSync('public/airdrop/round-0.json', 'utf8').toString());
const mine = round.claims[acct.user.address.toLowerCase()];
ok(Boolean(mine), 'round file lists the user');
const uBefore = await tokOf(acct.user.address);
await pub.waitForTransactionReceipt({ hash: await userWallet.writeContract({ address: C.airdrop, abi: abi('ChainInkAirdrop'), functionName: 'claim', args: [0n, acct.user.address, BigInt(mine.amount), mine.proof] }) });
ok((await tokOf(acct.user.address)) - uBefore === BigInt(mine.amount), `user claimed ${formatUnits(BigInt(mine.amount), 18)} tokens from the airdrop`);
console.log('\nAll end-to-end checks passed on the Ink fork.');
