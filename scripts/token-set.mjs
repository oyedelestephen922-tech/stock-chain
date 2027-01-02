// Run once, after the ChainInk token launches. Points every contract that needs it at the token:
//
//   ChainInkStaking.setStakeToken   staking opens (one time, can never change)
//   ChainInkAirdrop.setToken        airdrop rounds can start (one time, can never change)
//   ChainBuyback.setChainV3/V4      the buyback's share of fees starts buying and burning it (one time)
//   src/config/ink.js CHAIN_TOKEN   the site shows the token and its address
//
//   npm run token:set -- <token address>                 dry run: shows what it found, sends nothing
//   npm run token:set -- <token address> --send          does it
//
// Options:
//   --launchpad <url>     link shown next to the address on the site (e.g. https://www.hookit.fun)
//   --from-block <n>      where to start looking for the token's Uniswap v4 pool (default: the token's creation block)
//   --to-block <n>        where to stop looking (default: latest)
//
// The buyback needs a Uniswap pool to buy from. If the token is still on a launchpad bonding curve
// there is none yet: staking and the airdrop are set, and you run this again once it has a pool.
// The buyback's share of fees waits in the buyback contract until then; nothing is lost.
//
// Uses DEPLOYER_PRIVATE_KEY from .env (the owner of the contracts). It is never printed.
import fs from 'node:fs';
import { createPublicClient, createWalletClient, encodePacked, formatUnits, getAddress, http, isAddress, parseAbi, parseAbiItem, parseUnits } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { loadEnv, getNetwork, recordPath } from '../contracts/ink.config.mjs';
import { USDG, UNISWAP, V4_BRIDGES, WETH } from '../src/config/ink.js';

const fail = (m) => { console.error(`\nERROR: ${m}`); process.exit(1); };
const ZERO = '0x0000000000000000000000000000000000000000';
const art = (n) => JSON.parse(fs.readFileSync(`contracts/compiled/${n}.json`, 'utf8')).abi;
const ERC20 = parseAbi(['function symbol() view returns (string)', 'function decimals() view returns (uint8)', 'function totalSupply() view returns (uint256)']);
const QUOTER_V2 = parseAbi(['function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut, uint160[] a, uint32[] b, uint256 gas)']);
const V4_QUOTER = [{
  type: 'function', name: 'quoteExactInput', stateMutability: 'nonpayable',
  inputs: [{ name: 'params', type: 'tuple', components: [
    { name: 'exactCurrency', type: 'address' },
    { name: 'path', type: 'tuple[]', components: [
      { name: 'intermediateCurrency', type: 'address' }, { name: 'fee', type: 'uint24' }, { name: 'tickSpacing', type: 'int24' },
      { name: 'hooks', type: 'address' }, { name: 'hookData', type: 'bytes' }] },
    { name: 'exactAmount', type: 'uint128' }] }],
  outputs: [{ name: 'amountOut', type: 'uint256' }, { name: 'gasEstimate', type: 'uint256' }],
}];
const INIT = parseAbiItem('event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)');
const V3_FEES = [100, 500, 3000, 10000];
const V4_STD = [[100, 1], [500, 10], [3000, 60], [10000, 200]];

/** The block the token contract was created in (launchpads create the token's pool in it or later). */
async function deployBlock(pub, token, latest) {
  let lo = 0n, hi = latest;
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    const code = await pub.getCode({ address: token, blockNumber: mid }).catch(() => null);
    if (code === null) return latest > 50_000n ? latest - 50_000n : 0n; // RPC without history: last ~14 hours
    if (code && code !== '0x') hi = mid; else lo = mid;
  }
  return hi;
}

/** Every Uniswap route from USDG to `token` that quotes, best first. */
export async function findRoutes(pub, token, { fromBlock, toBlock } = {}) {
  const probe = parseUnits('10', USDG.decimals);
  const out = [];
  const v3 = async (label, path) => {
    try {
      const { result } = await pub.simulateContract({ address: UNISWAP.quoterV2, abi: QUOTER_V2, functionName: 'quoteExactInput', args: [path, probe] });
      if (result[0] > 0n) out.push({ kind: 'v3', label, path, out: result[0] });
    } catch { /* no pool or no liquidity */ }
  };
  const v4 = async (label, path) => {
    try {
      const { result } = await pub.simulateContract({ address: UNISWAP.v4Quoter, abi: V4_QUOTER, functionName: 'quoteExactInput', args: [{ exactCurrency: USDG.address, path, exactAmount: probe }] });
      if (result[0] > 0n) out.push({ kind: 'v4', label, path, out: result[0] });
    } catch { /* no pool or no liquidity */ }
  };

  const v3v4 = async (label, v3path, v4path) => {
    try {
      const { result: a } = await pub.simulateContract({ address: UNISWAP.quoterV2, abi: QUOTER_V2, functionName: 'quoteExactInput', args: [v3path, probe] });
      if (!(a[0] > 0n)) return;
      const { result: b } = await pub.simulateContract({ address: UNISWAP.v4Quoter, abi: V4_QUOTER, functionName: 'quoteExactInput', args: [{ exactCurrency: ZERO, path: v4path, exactAmount: a[0] }] });
      if (b[0] > 0n) out.push({ kind: 'v3v4', label, path: [v3path, v4path], out: b[0] });
    } catch { /* no pool or no liquidity */ }
  };

  // Uniswap v3: direct, or through WETH.
  const jobs = [];
  for (const f of V3_FEES) jobs.push(v3(`v3 USDG→token ${f / 1e4}%`, encodePacked(['address', 'uint24', 'address'], [USDG.address, f, token])));
  for (const f1 of [500, 3000]) for (const f2 of V3_FEES) {
    jobs.push(v3(`v3 USDG→WETH ${f1 / 1e4}% → token ${f2 / 1e4}%`, encodePacked(['address', 'uint24', 'address', 'uint24', 'address'], [USDG.address, f1, WETH.address, f2, token])));
  }

  // Uniswap v4: launchpads usually pair the token with native ETH, often with a hook, so read the
  // pool's key from the PoolManager's Initialize event instead of guessing it.
  const latest = toBlock != null ? BigInt(toBlock) : await pub.getBlockNumber();
  const start = fromBlock != null ? BigInt(fromBlock) : await deployBlock(pub, token, latest);
  const keys = [];
  const getLogs = async (fromBlock, toBlock) => {
    for (let i = 0; ; i++) {
      try { return await pub.getLogs({ address: UNISWAP.poolManager, event: INIT, fromBlock, toBlock }); } catch (e) {
        if (i >= 4) throw e;
        await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
      }
    }
  };
  const t = token.toLowerCase();
  for (let b = start; b <= latest; b += 1000n) {
    const to = b + 999n > latest ? latest : b + 999n;
    for (const l of await getLogs(b, to)) if (l.args.currency0.toLowerCase() === t || l.args.currency1.toLowerCase() === t) keys.push(l.args);
  }
  for (const k of keys) {
    const other = k.currency0.toLowerCase() === token.toLowerCase() ? k.currency1 : k.currency0;
    const hop = { intermediateCurrency: token, fee: k.fee, tickSpacing: k.tickSpacing, hooks: k.hooks, hookData: '0x' };
    const tag = `${k.fee & 0x800000 ? 'dynamic fee' : `${k.fee / 1e4}%`}${k.hooks !== ZERO ? ` hook ${k.hooks.slice(0, 8)}…` : ''}`;
    if (other === ZERO) {
      // USDG → WETH on v3, unwrap, then ETH → token on v4 (ChainBuyback.setChainV3ThenV4).
      for (const f of V3_FEES) jobs.push(v3v4(`v3 USDG→WETH ${f / 1e4}% + v4 ETH→token ${tag}`, encodePacked(['address', 'uint24', 'address'], [USDG.address, f, WETH.address]), [hop]));
    }
    if (other.toLowerCase() === USDG.address.toLowerCase()) { jobs.push(v4(`v4 USDG→token ${tag}`, [hop])); continue; }
    // USDG → the pool's other side through the known deep v4 paths (config V4_BRIDGES), then the token's pool.
    for (const br of V4_BRIDGES) {
      if (br.to.toLowerCase() === other.toLowerCase() && br.hops.length < 3) jobs.push(v4(`v4 USDG→${br.label}→token ${tag}`, [...br.hops, hop]));
    }
    // USDG → the pool's other side (ETH or a token) on a plain v4 pool, then into the token's pool.
    for (const [fee, tickSpacing] of V4_STD) {
      jobs.push(v4(`v4 USDG→${other === ZERO ? 'ETH' : other.slice(0, 8)} ${fee / 1e4}% → token ${tag}`,
        [{ intermediateCurrency: other, fee, tickSpacing, hooks: ZERO, hookData: '0x' }, hop]));
    }
  }
  await Promise.all(jobs);
  return { routes: out.sort((a, b) => (b.out > a.out ? 1 : b.out < a.out ? -1 : 0)), v4Pools: keys.length, scanned: [start, latest] };
}

async function main() {
  loadEnv();
  const argv = process.argv.slice(2);
  const flag = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const sendIt = argv.includes('--send');
  const tokenArg = argv.find((a) => isAddress(a));
  if (!tokenArg) fail('Usage: npm run token:set -- <token address> [--send] [--launchpad <url>] [--from-block <n>]');
  const token = getAddress(tokenArg);
  const launchpad = flag('--launchpad') || '';
  if (launchpad && !/^https:\/\/[^\s'"`]+$/.test(launchpad)) fail('--launchpad must be an https:// link.');

  const NET = getNetwork();
  const pub = createPublicClient({ chain: NET.chain, transport: http(NET.rpcUrl) });
  const path = recordPath(NET.chainId);
  if (!fs.existsSync(path)) fail(`${path} not found. Deploy first with npm run deploy:all.`);
  const C = JSON.parse(fs.readFileSync(path, 'utf8')).contracts;
  for (const k of ['staking', 'airdrop', 'buyback']) if (!C[k]) fail(`${k} is not in ${path}.`);

  const code = await pub.getCode({ address: token });
  if (!code || code === '0x') fail(`${token} is not a contract on ${NET.name}.`);
  const [symbol, decimals, supply] = await Promise.all(['symbol', 'decimals', 'totalSupply'].map((functionName) => pub.readContract({ address: token, abi: ERC20, functionName })));
  console.log(`Token:     ${symbol}  ${token}  (${decimals} decimals, supply ${formatUnits(supply, decimals)})`);

  const read = (address, name, functionName, args = []) => pub.readContract({ address, abi: art(name), functionName, args });
  const [stakeToken, dropToken, chain] = await Promise.all([
    read(C.staking, 'ChainInkStaking', 'stakeToken'), read(C.airdrop, 'ChainInkAirdrop', 'token'), read(C.buyback, 'ChainBuyback', 'chain')]);
  for (const [n, v] of [['Staking', stakeToken], ['Airdrop', dropToken], ['Buyback', chain]]) {
    if (v !== ZERO && v.toLowerCase() !== token.toLowerCase()) fail(`${n} is already set to ${v}, a different token. It can never be changed.`);
  }

  console.log('\nLooking for a Uniswap route from USDG to the token…');
  const { routes, v4Pools, scanned } = await findRoutes(pub, token, { fromBlock: flag('--from-block'), toBlock: flag('--to-block') });
  console.log(`  scanned blocks ${scanned[0]}–${scanned[1]} for v4 pools: ${v4Pools} found`);
  for (const r of routes.slice(0, 5)) console.log(`  ${r === routes[0] ? '→' : ' '} ${r.label.padEnd(48)} 10 USDG ≈ ${formatUnits(r.out, decimals)} ${symbol}`);
  const best = routes[0];
  if (chain === ZERO && !best) console.log('  none yet (still on the bonding curve?). The buyback will be set when you run this again after it has a pool.');

  const todo = [];
  if (stakeToken === ZERO) todo.push(['staking: stake token', C.staking, 'ChainInkStaking', 'setStakeToken', [token]]);
  if (dropToken === ZERO) todo.push(['airdrop: token', C.airdrop, 'ChainInkAirdrop', 'setToken', [token]]);
  const setter = { v3: 'setChainV3', v4: 'setChainV4', v3v4: 'setChainV3ThenV4' };
  if (chain === ZERO && best) todo.push([`buyback: token + route (${best.label})`, C.buyback, 'ChainBuyback', setter[best.kind], best.kind === 'v3v4' ? [token, ...best.path] : [token, best.path]]);
  console.log(`\n${todo.length ? 'To do:' : 'Nothing left to set on-chain.'}`);
  for (const t of todo) console.log(`  · ${t[0]}`);

  if (!sendIt) { console.log('\nDry run. Add --send to do it.'); return; }
  const key = (process.env.DEPLOYER_PRIVATE_KEY || '').trim();
  if (!key) fail('DEPLOYER_PRIVATE_KEY is not set in .env.');
  const account = privateKeyToAccount(key.startsWith('0x') ? key : `0x${key}`);
  const owner = await read(C.staking, 'ChainInkStaking', 'owner');
  if (owner.toLowerCase() !== account.address.toLowerCase()) fail(`The contracts are owned by ${owner}; .env has ${account.address}.`);
  const wallet = createWalletClient({ account, chain: NET.chain, transport: http(NET.rpcUrl) });
  for (const [label, address, name, functionName, args] of todo) {
    await pub.simulateContract({ account, address, abi: art(name), functionName, args });
    const hash = await wallet.writeContract({ address, abi: art(name), functionName, args });
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') fail(`${label} reverted: ${hash}`);
    console.log(`  ✓ ${label}  ${hash}`);
  }

  const f = 'src/config/ink.js';
  const src = fs.readFileSync(f, 'utf8');
  const name = launchpad ? new URL(launchpad).hostname.replace(/^www\./, '') : '';
  const line = `export const CHAIN_TOKEN = { symbol: ${JSON.stringify(symbol.replace(/[^\w$.-]/g, ''))}, address: '${token}', launchpad: '${launchpad}', launchpadName: '${name}' };`;
  fs.writeFileSync(f, src.replace(/export const CHAIN_TOKEN = \{[^\n]*\};/, line));
  console.log(`\nSaved the token in ${f}. Commit and push so the site shows it:`);
  console.log(`  git add -A && git commit -m "Set ${symbol} token" && git push`);
}

if (process.argv[1]?.endsWith('token-set.mjs')) main().catch((e) => fail(e.shortMessage || e.message));
