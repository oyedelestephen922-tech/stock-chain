// Deploys every ChainInk contract on Ink and wires the app to them, in one run:
//
//   ChainBuyback           USDG -> buy the ChainInk token -> burn (token set once after launch)
//   ChainInkStaking        stake the ChainInk token, earn USDG (token set once after launch)
//   ChainInkFeeSplitter    every protocol fee lands here: STAKER_SHARE_BPS to staking, the rest to the buyback
//   ChainInkOptions        physically settled options (no oracle)
//   ChainInkOracle         keeper-published prices, checked against the Uniswap v3 pools
//   ChainInkCashOptions    cash-settled weekly options, settled from the oracle
//   ChainInkCallVault x3   one covered-call vault per listed stock (SPY, TSLA, PLTR)
//   ChainInkAirdrop        merkle airdrop rounds of the ChainInk token (token set once after launch)
//
// After the token launches: npm run token:set -- <token address>
//
//   npm run deploy:all
//
// .env (or contracts/.env):
//   DEPLOYER_PRIVATE_KEY      required. Pays gas in ETH on Ink. Never commit it or paste it anywhere.
//   KEEPER_ADDRESS            required. The bot wallet (its key lives only in GitHub Actions secrets).
//   OWNER_ADDRESS             optional multisig; every contract proposes it as owner (it must acceptOwnership)
//   FEE_BPS                   default 100  (1%)   fee on physical option premiums
//   CASH_FEE_BPS              default 100  (1%)   fee on cash-settled option premiums
//   ORACLE_MAX_DEVIATION_BPS  default 1000 (10%)  max gap between keeper price and pool price
//   VAULT_PERF_FEE_BPS        default 1000 (10%)  vault fee on premium earned
//   VAULT_MIN_OTM_BPS         default 500  (5%)   vault strikes at least this far above the price
//   VAULT_MIN_PREMIUM_BPS     default 10   (0.1%) of strike, per token
//   BUYBACK_MAX_PER_BUY       default 1000 (USDG) per buyback transaction
//   BUYBACK_MAX_SLIPPAGE_BPS  default 300  (3%)
//   STAKER_SHARE_BPS          default 5000 (50%) of every fee streamed to stakers; the rest buys and burns
//   INK_RPC_URL               optional. Defaults to the public Ink RPC.
//
// Writes contracts/deployment-ink-57073.json (used by verify-all.mjs) and src/config/contracts.js.
// If a run stops half way, run it again: contracts already in the record are reused, not redeployed.
import fs from 'node:fs';
import { createPublicClient, createWalletClient, encodeDeployData, formatEther, getAddress, http, isAddress, parseUnits } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { loadEnv, getNetwork, assertAssetsLive, recordPath } from './ink.config.mjs';
import { USDG, EQUITIES, UNISWAP, WETH } from '../src/config/ink.js';

loadEnv();
const NET = getNetwork();
const fail = (m) => { console.error(`\nERROR: ${m}`); process.exit(1); };
const num = (k, d, min, max) => {
  const v = process.env[k] === undefined || process.env[k] === '' ? d : Number(process.env[k]);
  if (!Number.isFinite(v) || v < min || v > max) fail(`${k} must be between ${min} and ${max}.`);
  return v;
};
const addr = (k, required) => {
  const v = (process.env[k] || '').trim();
  if (!v) { if (required) fail(`${k} is not set in .env.`); return null; }
  if (!isAddress(v)) fail(`${k} is not a valid address: ${v}`);
  return getAddress(v);
};
const art = (n) => JSON.parse(fs.readFileSync(`contracts/compiled/${n}.json`, 'utf8'));

async function main() {
  const key = (process.env.DEPLOYER_PRIVATE_KEY || '').trim();
  if (!key) fail('DEPLOYER_PRIVATE_KEY is not set in .env. Run npm run wallets:new first.');
  const account = privateKeyToAccount(key.startsWith('0x') ? key : `0x${key}`);
  const keeper = addr('KEEPER_ADDRESS', true);
  if (keeper === account.address) fail('KEEPER_ADDRESS must be a different wallet from the deployer.');
  const newOwner = addr('OWNER_ADDRESS', false);
  const cfg = {
    fee: num('FEE_BPS', 100, 0, 200),
    cashFee: num('CASH_FEE_BPS', 100, 0, 200),
    maxDev: num('ORACLE_MAX_DEVIATION_BPS', 1000, 1, 2000),
    perfFee: num('VAULT_PERF_FEE_BPS', 1000, 0, 2000),
    minOtm: num('VAULT_MIN_OTM_BPS', 500, 200, 5000),
    minPrem: num('VAULT_MIN_PREMIUM_BPS', 10, 1, 2000),
    maxPerBuy: parseUnits(String(num('BUYBACK_MAX_PER_BUY', 1000, 1, 1e9)), USDG.decimals),
    maxSlip: num('BUYBACK_MAX_SLIPPAGE_BPS', 300, 1, 1000),
    stakerShare: num('STAKER_SHARE_BPS', 5000, 0, 10000),
  };

  const pub = createPublicClient({ chain: NET.chain, transport: http(NET.rpcUrl) });
  const wallet = createWalletClient({ account, chain: NET.chain, transport: http(NET.rpcUrl) });
  const chainId = await pub.getChainId();
  if (chainId !== NET.chainId) fail(`RPC ${NET.rpcUrl} is chain ${chainId}, expected Ink (${NET.chainId}).`);
  console.log('Checking USDG, the wrapped xStocks, their pools and Uniswap on Ink…');
  await assertAssetsLive(pub);

  const bal = await pub.getBalance({ address: account.address });
  console.log(`\nNetwork:   ${NET.name} (${chainId})`);
  console.log(`Deployer:  ${account.address}  (${formatEther(bal)} ETH)`);
  console.log(`Keeper:    ${keeper}`);
  console.log(`Owner:     ${newOwner || account.address}${newOwner ? ' (proposed; must accept)' : ''}`);
  console.log(`Fees:      ${cfg.stakerShare / 100}% to stakers, ${100 - cfg.stakerShare / 100}% to buyback and burn`);
  console.log(`Stocks:    ${EQUITIES.map((e) => e.ticker).join(', ')}  ·  stablecoin ${USDG.symbol}\n`);
  if (bal < 200_000_000_000_000n) fail('The deployer needs at least 0.0002 ETH on Ink for gas.');

  const path = recordPath(chainId);
  const record = fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, 'utf8')) : {
    network: { name: NET.name, chainId },
    deployedAt: new Date().toISOString(),
    deployer: account.address,
    keeper,
    contracts: {},
    constructorArgs: {},
    sourceLineEndings: 'lf',
  };
  if (record.deployer.toLowerCase() !== account.address.toLowerCase()) fail(`${path} was made by ${record.deployer}; use that deployer key or delete the file to start over.`);
  if (record.keeper.toLowerCase() !== keeper.toLowerCase()) fail(`${path} uses keeper ${record.keeper}; KEEPER_ADDRESS is different.`);
  const save = () => { fs.writeFileSync(path, JSON.stringify(record, null, 2) + '\n'); writeContractsJs(record); };

  const deploy = async (slot, name, args, label = name) => {
    const have = slot.split('.').reduce((o, k) => o?.[k], record.contracts);
    if (have) { console.log(`  · ${label.padEnd(24)} ${have}  (already deployed)`); return have; }
    const a = art(name);
    const hash = await wallet.deployContract({ abi: a.abi, bytecode: `0x${a.bytecode}`, args });
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== 'success' || !r.contractAddress) fail(`${label} deployment reverted: ${hash}`);
    const address = getAddress(r.contractAddress);
    record.constructorArgs[address.toLowerCase()] = {
      name, label, eol: 'lf', block: Number(r.blockNumber), txHash: hash,
      args: encodeDeployData({ abi: a.abi, bytecode: '0x', args }).slice(2),
    };
    const parts = slot.split('.');
    let o = record.contracts;
    for (const k of parts.slice(0, -1)) o = o[k] ||= {};
    o[parts.at(-1)] = address;
    if (!record.firstBlock) record.firstBlock = Number(r.blockNumber);
    save();
    console.log(`  ✓ ${label.padEnd(24)} ${address}`);
    return address;
  };
  const read = (address, name, functionName, args = []) => pub.readContract({ address, abi: art(name).abi, functionName, args });
  const send = async (label, address, name, functionName, args) => {
    const hash = await wallet.writeContract({ address, abi: art(name).abi, functionName, args });
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') fail(`${label} reverted: ${hash}`);
    console.log(`  ✓ ${label}`);
  };
  const me = account.address;

  console.log('Deploying…');
  const buyback = await deploy('buyback', 'ChainBuyback', [{
    usdc: USDG.address, permit2: UNISWAP.permit2, router: UNISWAP.universalRouter, quoter: UNISWAP.v4Quoter,
    swapRouter: UNISWAP.swapRouter02, quoterV2: UNISWAP.quoterV2, weth: WETH.address, owner: me, keeper,
    maxPerBuy: cfg.maxPerBuy, maxSlippageBps: cfg.maxSlip,
  }]);
  const staking = await deploy('staking', 'ChainInkStaking', [USDG.address, me]);
  const splitter = await deploy('splitter', 'ChainInkFeeSplitter', [USDG.address, staking, buyback, me, cfg.stakerShare]);
  const options = await deploy('options', 'ChainInkOptions', [USDG.address, me, splitter, cfg.fee]);
  const oracle = await deploy('oracle', 'ChainInkOracle', [UNISWAP.v3Factory, USDG.address, me, keeper, cfg.maxDev]);
  const cash = await deploy('cashOptions', 'ChainInkCashOptions', [USDG.address, oracle, me, splitter, cfg.cashFee]);
  for (const eq of EQUITIES) {
    await deploy(`vaults.${eq.symbol}`, 'ChainInkCallVault', [{
      asset: eq.address, stable: USDG.address, options: cash, oracle,
      owner: me, keeper, feeRecipient: splitter,
      perfFeeBps: cfg.perfFee, minOtmBps: cfg.minOtm, minPremiumBps: cfg.minPrem,
      writeRatioBps: 10_000, maxPriceAge: 2 * 3600,
    }], `ChainInkCallVault ${eq.symbol}`);
  }
  const airdrop = await deploy('airdrop', 'ChainInkAirdrop', [me]);

  console.log('\nWiring…');
  const dist = await read(staking, 'ChainInkStaking', 'distributor');
  if (/^0x0{40}$/.test(dist)) await send('staking: rewards come from the fee splitter', staking, 'ChainInkStaking', 'setDistributor', [splitter]);
  else if (dist.toLowerCase() !== splitter.toLowerCase()) fail(`Staking already has distributor ${dist}, not the splitter ${splitter}.`);
  else console.log('  · staking: distributor already set');
  const srcs = (await read(splitter, 'ChainInkFeeSplitter', 'sources')).map((a) => a.toLowerCase());
  if (srcs.length !== 2 || !srcs.includes(options.toLowerCase()) || !srcs.includes(cash.toLowerCase())) await send('splitter: collect fees from both options markets', splitter, 'ChainInkFeeSplitter', 'setSources', [[options, cash]]);
  else console.log('  · splitter: sources already set');
  for (const eq of EQUITIES) {
    if (!(await read(options, 'ChainInkOptions', 'listed', [eq.address]))) await send(`options: list ${eq.ticker}`, options, 'ChainInkOptions', 'setListed', [eq.address, true]);
    else console.log(`  · options: ${eq.ticker} already listed`);
    if (!(await read(oracle, 'ChainInkOracle', 'isListed', [eq.address]))) await send(`oracle: list ${eq.ticker} (pool ${eq.pool.address.slice(0, 10)}…)`, oracle, 'ChainInkOracle', 'list', [eq.address, eq.pool.fee]);
    else console.log(`  · oracle: ${eq.ticker} already listed`);
  }

  if (newOwner && newOwner !== me) {
    const all = [['ChainBuyback', buyback], ['ChainInkStaking', staking], ['ChainInkFeeSplitter', splitter], ['ChainInkOptions', options],
      ['ChainInkOracle', oracle], ['ChainInkCashOptions', cash], ['ChainInkAirdrop', airdrop],
      ...Object.values(record.contracts.vaults).map((v) => ['ChainInkCallVault', v])];
    for (const [name, a] of all) {
      const pending = await read(a, name, 'pendingOwner');
      if (pending.toLowerCase() === newOwner.toLowerCase()) continue;
      await send(`propose owner on ${name} ${a.slice(0, 8)}…`, a, name, 'transferOwnership', [newOwner]);
    }
    record.pendingOwner = newOwner;
  }
  record.completedAt = new Date().toISOString();
  save();

  console.log(`\nAll ${Object.keys(record.constructorArgs).length} contracts are on Ink. Saved ${path} and src/config/contracts.js.`);
  if (record.pendingOwner) console.log(`Next: from ${newOwner}, call acceptOwnership() on each contract.`);
  console.log('Next: npm run verify:all, then commit and push (git add -A && git commit -m "Deploy on Ink" && git push).');
  console.log('After the ChainInk token launches: npm run token:set -- <token address>');
}

export function writeContractsJs(record) {
  const c = record.contracts;
  const vaults = Object.entries(c.vaults || {}).map(([s, a]) => `  ${s}: '${a}',`).join('\n');
  fs.writeFileSync('src/config/contracts.js', `// Generated by contracts/deploy-all.mjs. Do not edit by hand.
// Network: ${record.network.name} (${record.network.chainId})
export const CONTRACTS = {
  options: '${c.options || ''}',
  cashOptions: '${c.cashOptions || ''}',
  oracle: '${c.oracle || ''}',
  buyback: '${c.buyback || ''}',
  staking: '${c.staking || ''}',
  splitter: '${c.splitter || ''}',
  airdrop: '${c.airdrop || ''}',
};

// One covered-call vault per listed stock.
export const VAULTS = {
${vaults}
};

// Block the first ChainInk contract was deployed in (lower bound for event queries).
export const DEPLOY_BLOCK = ${record.firstBlock || 0};

export const CONTRACT_LIST = [
  { key: 'options', label: 'ChainInkOptions (physical)', address: CONTRACTS.options },
  { key: 'cashOptions', label: 'ChainInkCashOptions (cash-settled)', address: CONTRACTS.cashOptions },
  { key: 'oracle', label: 'ChainInkOracle', address: CONTRACTS.oracle },
  { key: 'staking', label: 'ChainInkStaking (stake, earn USDG)', address: CONTRACTS.staking },
  { key: 'splitter', label: 'ChainInkFeeSplitter (stakers + burn)', address: CONTRACTS.splitter },
  { key: 'buyback', label: 'ChainBuyback (buy and burn)', address: CONTRACTS.buyback },
  { key: 'airdrop', label: 'ChainInkAirdrop', address: CONTRACTS.airdrop },
  ...Object.entries(VAULTS).map(([s, a]) => ({ key: \`vault-\${s}\`, label: \`Covered-call vault \${s}\`, address: a })),
].filter((c) => c.address);

export const hasOptionsContract = Boolean(CONTRACTS.options);
`);
}

if (process.argv[1]?.endsWith('deploy-all.mjs')) main().catch((e) => fail(e.shortMessage || e.message));
