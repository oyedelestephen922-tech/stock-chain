// Deploys the keeper-run part of ElyChain on Elysium and wires everything together:
//
//   ElyOracle        keeper-published prices, checked against the Uniswap pools
//   ChainBuyback     protocol fees -> buy $CHAIN -> burn
//   ElyCashOptions   cash-settled weekly options, settled from the oracle
//   ElyCallVault x8  one covered-call vault per EQX stock
//   ElyOptions       (already deployed) fee recipient switched to ChainBuyback
//
//   npm run deploy:keeper
//
// .env (or contracts/.env):
//   DEPLOYER_PRIVATE_KEY  required; must be the current owner of ElyOptions to switch its fee recipient
//   KEEPER_ADDRESS        required; the bot wallet (its key lives only where the bot runs)
//   OWNER_ADDRESS         optional multisig; every contract proposes it as owner (it must acceptOwnership)
//   ORACLE_MAX_DEVIATION_BPS  default 1000 (10%)  max gap between keeper price and pool price
//   CASH_FEE_BPS              default 100  (1%)   fee on cash-settled option premiums
//   VAULT_PERF_FEE_BPS        default 1000 (10%)  vault fee on premium earned
//   VAULT_MIN_OTM_BPS         default 500  (5%)   vault strikes at least this far above the price
//   VAULT_MIN_PREMIUM_BPS     default 10   (0.1%) of strike, per share
//   BUYBACK_MAX_PER_BUY       default 1000 (USDC) per buyback transaction
//   BUYBACK_MAX_SLIPPAGE_BPS  default 300  (3%)
import fs from 'node:fs';
import { createPublicClient, createWalletClient, encodeDeployData, getAddress, http, isAddress, parseUnits } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { loadEnv, getNetwork, assertAssetsLive } from './elysium.config.mjs';
import { USDC, EQUITIES, UNISWAP } from '../src/config/elysium.js';

loadEnv();
const NET = getNetwork();
const fail = (m) => { console.error(`ERROR: ${m}`); process.exit(1); };
const num = (k, d, min, max) => {
  const v = process.env[k] === undefined || process.env[k] === '' ? d : Number(process.env[k]);
  if (!Number.isFinite(v) || v < min || v > max) fail(`${k} must be between ${min} and ${max}.`);
  return v;
};
const addr = (k, required) => {
  const v = (process.env[k] || '').trim();
  if (!v) { if (required) fail(`${k} is not set.`); return null; }
  if (!isAddress(v)) fail(`${k} is not a valid address: ${v}`);
  return getAddress(v);
};

async function main() {
  const key = process.env.DEPLOYER_PRIVATE_KEY;
  if (!key) fail('DEPLOYER_PRIVATE_KEY is not set in .env.');
  const account = privateKeyToAccount(key.startsWith('0x') ? key : `0x${key}`);
  const keeper = addr('KEEPER_ADDRESS', true);
  const newOwner = addr('OWNER_ADDRESS', false);
  const cfg = {
    maxDev: num('ORACLE_MAX_DEVIATION_BPS', 1000, 1, 2000),
    cashFee: num('CASH_FEE_BPS', 100, 0, 200),
    perfFee: num('VAULT_PERF_FEE_BPS', 1000, 0, 2000),
    minOtm: num('VAULT_MIN_OTM_BPS', 500, 200, 5000),
    minPrem: num('VAULT_MIN_PREMIUM_BPS', 10, 1, 2000),
    maxPerBuy: parseUnits(String(num('BUYBACK_MAX_PER_BUY', 1000, 1, 1e9)), USDC.decimals),
    maxSlip: num('BUYBACK_MAX_SLIPPAGE_BPS', 300, 1, 1000),
  };

  const recordPath = `contracts/deployment-elysium-${NET.chainId}.json`;
  if (!fs.existsSync(recordPath)) fail(`${recordPath} not found. Deploy ElyOptions first (npm run deploy:all).`);
  const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  if (record.contracts.oracle) fail('The keeper contracts are already in the deployment record. Nothing to do.');
  const elyOptions = record.contracts.options.address;

  const pub = createPublicClient({ chain: NET.chain, transport: http(NET.rpcUrl) });
  const wallet = createWalletClient({ account, chain: NET.chain, transport: http(NET.rpcUrl) });
  if ((await pub.getChainId()) !== NET.chainId) fail(`RPC is not chain ${NET.chainId}.`);
  await assertAssetsLive(pub);

  const art = (n) => JSON.parse(fs.readFileSync(`contracts/compiled/${n}.json`, 'utf8'));
  const optOwner = await pub.readContract({ address: elyOptions, abi: art('ElyOptions').abi, functionName: 'owner' });
  if (optOwner.toLowerCase() !== account.address.toLowerCase()) fail(`The deployer is not the owner of ElyOptions (${optOwner}); use that wallet's key.`);

  const bal = await pub.getBalance({ address: account.address });
  console.log(`Network:   ${NET.name} (${NET.chainId})`);
  console.log(`Deployer:  ${account.address}  (${Number(bal) / 1e18} HYPE)`);
  console.log(`Keeper:    ${keeper}`);
  console.log(`Owner:     ${newOwner || account.address}${newOwner ? ' (proposed; must accept)' : ''}\n`);
  if (bal === 0n) fail('The deployer has no HYPE for gas.');

  const ctorArgs = {};
  const deploy = async (name, args, label = name) => {
    const a = art(name);
    const hash = await wallet.deployContract({ abi: a.abi, bytecode: `0x${a.bytecode}`, args });
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== 'success' || !r.contractAddress) fail(`${label} deployment reverted: ${hash}`);
    const address = getAddress(r.contractAddress);
    ctorArgs[address.toLowerCase()] = {
      name, label, eol: 'lf', block: Number(r.blockNumber), txHash: hash,
      args: encodeDeployData({ abi: a.abi, bytecode: '0x', args }).slice(2),
    };
    console.log(`  ✓ ${label.padEnd(22)} ${address}`);
    return address;
  };
  const send = async (label, address, name, functionName, args) => {
    const hash = await wallet.writeContract({ address, abi: art(name).abi, functionName, args });
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') fail(`${label} reverted: ${hash}`);
    console.log(`  ✓ ${label}`);
  };

  console.log('Deploying…');
  const oracle = await deploy('ElyOracle', [UNISWAP.stateView, USDC.address, account.address, keeper, cfg.maxDev]);
  for (const eq of EQUITIES) await send(`oracle: list ${eq.symbol}`, oracle, 'ElyOracle', 'list', [eq.address, eq.pool]);

  const buyback = await deploy('ChainBuyback', [USDC.address, UNISWAP.permit2, UNISWAP.universalRouter, UNISWAP.v4Quoter, account.address, keeper, cfg.maxPerBuy, cfg.maxSlip]);
  const cash = await deploy('ElyCashOptions', [USDC.address, oracle, account.address, buyback, cfg.cashFee]);

  const vaults = {};
  for (const eq of EQUITIES) {
    vaults[eq.symbol] = await deploy('ElyCallVault', [{
      asset: eq.address, stable: USDC.address, options: cash, oracle,
      owner: account.address, keeper, feeRecipient: buyback,
      perfFeeBps: cfg.perfFee, minOtmBps: cfg.minOtm, minPremiumBps: cfg.minPrem,
      writeRatioBps: 10_000, maxPriceAge: 2 * 3600,
    }], `ElyCallVault ${eq.symbol}`);
  }

  const optFee = await pub.readContract({ address: elyOptions, abi: art('ElyOptions').abi, functionName: 'feeBps' });
  await send('ElyOptions: fees -> ChainBuyback', elyOptions, 'ElyOptions', 'setFee', [optFee, buyback]);

  if (newOwner && newOwner !== account.address) {
    for (const [name, a] of [['ElyOracle', oracle], ['ChainBuyback', buyback], ['ElyCashOptions', cash], ['ElyOptions', elyOptions], ...Object.values(vaults).map((v) => ['ElyCallVault', v])]) {
      await send(`propose owner on ${name} ${a.slice(0, 8)}…`, a, name, 'transferOwnership', [newOwner]);
    }
  }

  // ElyOptions keeps the line endings it was deployed with; every new contract is LF.
  const opt = record.contracts.options.address.toLowerCase();
  if (record.constructorArgs[opt] && !record.constructorArgs[opt].eol) record.constructorArgs[opt].eol = record.sourceLineEndings || 'lf';
  record.contracts = { ...record.contracts, oracle, buyback, cashOptions: cash, vaults };
  record.constructorArgs = { ...record.constructorArgs, ...ctorArgs };
  record.keeper = keeper;
  record.keeperDeployedAt = new Date().toISOString();
  if (newOwner && newOwner !== account.address) record.pendingOwner = newOwner;
  fs.writeFileSync(recordPath, JSON.stringify(record, null, 2) + '\n');
  writeContractsJs(record);

  console.log(`\nSaved ${recordPath} and src/config/contracts.js`);
  console.log('Next: npm run verify:all, then commit and push. Start the keeper with npm run keeper.');
}

export function writeContractsJs(record) {
  const c = record.contracts;
  const vaults = Object.entries(c.vaults || {}).map(([s, a]) => `  ${s}: '${a}',`).join('\n');
  fs.writeFileSync('src/config/contracts.js', `// Generated by the deploy scripts. Do not edit by hand.
// Network: ${record.network.name} (${record.network.chainId})
export const CONTRACTS = {
  options: '${c.options?.address || ''}',
  cashOptions: '${c.cashOptions || ''}',
  oracle: '${c.oracle || ''}',
  buyback: '${c.buyback || ''}',
};

// One covered-call vault per EQX stock.
export const VAULTS = {
${vaults}
};

// Block the first ElyChain contract was deployed in (lower bound for event queries).
export const DEPLOY_BLOCK = ${c.options?.block || 0};

export const CONTRACT_LIST = [
  { key: 'options', label: 'ElyOptions (physical)', address: CONTRACTS.options },
  { key: 'cashOptions', label: 'ElyCashOptions (cash-settled)', address: CONTRACTS.cashOptions },
  { key: 'oracle', label: 'ElyOracle', address: CONTRACTS.oracle },
  { key: 'buyback', label: 'ChainBuyback ($CHAIN burn)', address: CONTRACTS.buyback },
  ...Object.entries(VAULTS).map(([s, a]) => ({ key: \`vault-\${s}\`, label: \`Covered-call vault \${s}\`, address: a })),
];

export const hasOptionsContract = Boolean(CONTRACTS.options);
`);
}

if (process.argv[1]?.endsWith('deploy-keeper.mjs')) main().catch((e) => fail(e.shortMessage || e.message));
