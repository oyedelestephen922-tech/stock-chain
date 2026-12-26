// Read-only health check of the live ChainInk deployment on Ink. Signs nothing, needs no keys.
//
//   npm run check:deployment
//
// For every contract in contracts/deployment-ink-57073.json: code is on-chain, owner and keeper are the
// recorded wallets, the stocks are listed against the right pools, fees go to the buyback, the vaults
// point at the right stock / oracle / options contract, and the source is verified on Sourcify.
import fs from 'node:fs';
import { createPublicClient, formatEther, http } from 'viem';
import { getNetwork, recordPath } from './ink.config.mjs';
import { EQUITIES, USDG, UNISWAP } from '../src/config/ink.js';

const NET = getNetwork();
const rec = JSON.parse(fs.readFileSync(recordPath(NET.chainId), 'utf8'));
const C = rec.contracts;
const pub = createPublicClient({ chain: NET.chain, transport: http(NET.rpcUrl) });
const abi = (n) => JSON.parse(fs.readFileSync(`contracts/compiled/${n}.json`, 'utf8')).abi;
const eq = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
let bad = 0;
const check = (ok, msg) => { console.log(`${ok ? '✅' : '❌'} ${msg}`); if (!ok) bad++; };
const read = (address, name, functionName, args = []) => pub.readContract({ address, abi: abi(name), functionName, args });

const all = [['ChainBuyback', C.buyback], ['ChainInkOptions', C.options], ['ChainInkOracle', C.oracle], ['ChainInkCashOptions', C.cashOptions],
  ...EQUITIES.map((e) => ['ChainInkCallVault', C.vaults?.[e.symbol], e])];

console.log(`ChainInk on ${NET.name} (${NET.chainId})  ·  deployer ${rec.deployer}  ·  keeper ${rec.keeper}\n`);
for (const [name, address, e] of all) {
  const label = e ? `${name} ${e.symbol}` : name;
  const code = address ? await pub.getCode({ address }) : null;
  check(code && code !== '0x', `${label.padEnd(24)} ${address} has code`);
  if (!code || code === '0x') continue;
  const owner = await read(address, name, 'owner');
  const want = rec.pendingOwner || rec.deployer;
  check(eq(owner, rec.deployer) || eq(owner, want), `   owner ${owner}`);
  const v = await fetch(`https://sourcify.dev/server/v2/contract/${NET.chainId}/${address}`).then((r) => r.json()).catch(() => null);
  check(Boolean(v?.match), `   source verified on Sourcify (${v?.match || 'not found'})`);
}

console.log('\nWiring');
check(eq(await read(C.buyback, 'ChainBuyback', 'keeper'), rec.keeper), 'buyback keeper is the keeper wallet');
check(eq(await read(C.buyback, 'ChainBuyback', 'usdc'), USDG.address), 'buyback collects USDG');
check(eq(await read(C.buyback, 'ChainBuyback', 'swapRouter'), UNISWAP.swapRouter02) && eq(await read(C.buyback, 'ChainBuyback', 'router'), UNISWAP.universalRouter), 'buyback uses the official Uniswap routers');
check(eq(await read(C.oracle, 'ChainInkOracle', 'keeper'), rec.keeper), 'oracle keeper is the keeper wallet');
check(eq(await read(C.oracle, 'ChainInkOracle', 'factory'), UNISWAP.v3Factory), 'oracle checks prices against the Uniswap v3 factory pools');
check(eq(await read(C.options, 'ChainInkOptions', 'feeRecipient'), C.buyback), 'physical option fees go to the buyback');
check(eq(await read(C.cashOptions, 'ChainInkCashOptions', 'feeRecipient'), C.buyback), 'cash option fees go to the buyback');
check(eq(await read(C.cashOptions, 'ChainInkCashOptions', 'oracle'), C.oracle), 'cash options settle from ChainInkOracle');
for (const e of EQUITIES) {
  check(await read(C.options, 'ChainInkOptions', 'listed', [e.address]), `${e.ticker} listed for physical options`);
  const pool = (await read(C.oracle, 'ChainInkOracle', 'feeds', [e.address]))[3];
  check(eq(pool, e.pool.address), `${e.ticker} oracle pool ${pool}`);
  const pp = await read(C.oracle, 'ChainInkOracle', 'poolPrice', [e.address]);
  console.log(`   pool price ${(Number(pp) / 10 ** USDG.decimals).toFixed(2)} USDG`);
  const vault = C.vaults[e.symbol];
  check(eq(await read(vault, 'ChainInkCallVault', 'asset'), e.address) && eq(await read(vault, 'ChainInkCallVault', 'oracle'), C.oracle)
    && eq(await read(vault, 'ChainInkCallVault', 'options'), C.cashOptions) && eq(await read(vault, 'ChainInkCallVault', 'keeper'), rec.keeper)
    && eq(await read(vault, 'ChainInkCallVault', 'feeRecipient'), C.buyback), `${e.symbol} vault: ${e.ticker}, oracle, cash options, keeper and fees all correct`);
}

const kb = await pub.getBalance({ address: rec.keeper });
check(kb > 0n, `keeper wallet gas: ${formatEther(kb)} ETH`);
console.log(bad ? `\n${bad} problem(s) found.` : '\nEverything checks out.');
process.exitCode = bad ? 1 : 0;
