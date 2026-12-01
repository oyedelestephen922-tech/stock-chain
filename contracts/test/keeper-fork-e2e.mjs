// Keeper end-to-end on an anvil fork of Elysium:
//   anvil --fork-url https://rpc.elysium.kinetiq.xyz      (one terminal)
//   npm run test:keeper-fork                                (another)
// Deploys the oracle, buyback, cash options and vaults with the real deploy script, then runs the
// real keeper through a full week: prices, a vault round, a cash-settled option, expiry, settlement,
// round close, premium payout and fee collection. Uses throwaway keys and fork-only balances.
// WARNING: rewrites contracts/deployment-elysium-99901.json and src/config/contracts.js; run it on a
// scratch checkout (git checkout -- . afterwards).
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import { createPublicClient, createTestClient, createWalletClient, formatUnits, http, parseAbi, parseUnits, pad } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { chain } from '../../src/lib/chain.js';
import { EQUITY_BY_SYMBOL, USDC } from '../../src/config/elysium.js';

const RPC = 'http://127.0.0.1:8545';
const pub = createPublicClient({ chain, transport: http(RPC) });
const test = createTestClient({ chain, mode: 'anvil', transport: http(RPC) });
const K = {
  deployer: '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba',
  keeper: '0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e',
  alice: '0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356',
  buyer: '0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97',
};
const acct = Object.fromEntries(Object.entries(K).map(([k, v]) => [k, privateKeyToAccount(v)]));
const wc = (a) => createWalletClient({ account: a, chain, transport: http(RPC) });
const ERC20 = parseAbi(['function transfer(address,uint256) returns (bool)', 'function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)']);
const abi = (n) => JSON.parse(fs.readFileSync(`contracts/compiled/${n}.json`, 'utf8')).abi;
const PM = '0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1';
const NVDA = EQUITY_BY_SYMBOL.NVDA;
const env = (extra) => ({ ...process.env, RPC_URL: RPC, ...extra });
const tx = async (account, address, name, functionName, args) => {
  const { request } = await pub.simulateContract({ account, address, abi: typeof name === 'string' ? abi(name) : name, functionName, args });
  const h = await wc(account).writeContract(request);
  const r = await pub.waitForTransactionReceipt({ hash: h });
  if (r.status !== 'success') throw new Error(`${functionName} reverted`);
};
async function fund(token, to, amount) {
  await test.impersonateAccount({ address: PM });
  await test.setBalance({ address: PM, value: 10n ** 18n });
  const h = await createWalletClient({ account: PM, chain, transport: http(RPC) }).writeContract({ address: token, abi: ERC20, functionName: 'transfer', args: [to, amount] });
  await pub.waitForTransactionReceipt({ hash: h });
  await test.stopImpersonatingAccount({ address: PM });
}
const keeper = () => execSync('node scripts/keeper.mjs --once', { env: env({ KEEPER_PRIVATE_KEY: K.keeper }), stdio: 'inherit' });

for (const a of Object.values(acct)) await test.setBalance({ address: a.address, value: 10n ** 20n });
// Make the throwaway deployer the owner of the real ElyOptions on this fork (owner = storage slot 0).
const record = JSON.parse(fs.readFileSync('contracts/deployment-elysium-99901.json', 'utf8'));
await test.setStorageAt({ address: record.contracts.options.address, index: 0, value: pad(acct.deployer.address) });

execSync('node contracts/deploy-keeper.mjs', { env: env({ DEPLOYER_PRIVATE_KEY: K.deployer, KEEPER_ADDRESS: acct.keeper.address, OWNER_ADDRESS: '' }), stdio: 'inherit' });
const C = JSON.parse(fs.readFileSync('contracts/deployment-elysium-99901.json', 'utf8')).contracts;
const vault = C.vaults.NVDA;

// Alice deposits 2 NVDA into the NVDA vault; the buyer has USDC.
await fund(NVDA.address, acct.alice.address, parseUnits('2', 8));
await fund(USDC.address, acct.buyer.address, parseUnits('3000', 6));
await tx(acct.alice, NVDA.address, ERC20, 'approve', [vault, parseUnits('2', 8)]);
await tx(acct.alice, vault, 'ElyCallVault', 'deposit', [parseUnits('2', 8)]);

console.log('\n── keeper pass 1: prices, process queue, start round');
keeper();
const offer = await pub.readContract({ address: vault, abi: abi('ElyCallVault'), functionName: 'activeOffer' });
const o = await pub.readContract({ address: C.cashOptions, abi: abi('ElyCashOptions'), functionName: 'getOffer', args: [offer] });
console.log(`vault offer ${offer}: strike ${formatUnits(o.strike, 6)} premium ${formatUnits(o.premium, 6)} size ${formatUnits(o.amount, 8)} expiry ${new Date(Number(o.expiry) * 1000).toISOString()}`);
if (!(await pub.readContract({ address: vault, abi: abi('ElyCallVault'), functionName: 'roundActive' }))) throw new Error('round did not start');

console.log('── buyer buys 1 NVDA of the vault call');
await tx(acct.buyer, USDC.address, ERC20, 'approve', [C.cashOptions, parseUnits('3000', 6)]);
await tx(acct.buyer, C.cashOptions, 'ElyCashOptions', 'buy', [offer, parseUnits('1', 8), parseUnits('3000', 6)]);

console.log('── time passes to 30 minutes after expiry');
const now = (await pub.getBlock()).timestamp;
await test.increaseTime({ seconds: Number(o.expiry - now) + 1800 });
await test.mine({ blocks: 1 });

console.log('── keeper pass 2: settlement price, close round');
keeper();
const s = await pub.readContract({ address: C.oracle, abi: abi('ElyOracle'), functionName: 'settlementPrice', args: [NVDA.address, o.expiry] });
console.log(`settlement NVDA ${formatUnits(s, 6)}`);
if (s === 0n) throw new Error('no settlement price');
console.log('── keeper pass 3: process + next round');
keeper();
const prem = await pub.readContract({ address: vault, abi: abi('ElyCallVault'), functionName: 'lastRoundPremium' });
await tx(acct.alice, vault, 'ElyCallVault', 'claim', []);
const aliceUsdc = await pub.readContract({ address: USDC.address, abi: ERC20, functionName: 'balanceOf', args: [acct.alice.address] });
console.log(`round premium to holders ${formatUnits(prem, 6)} USDC; alice received ${formatUnits(aliceUsdc, 6)} USDC`);
await tx(acct.buyer, C.cashOptions, 'ElyCashOptions', 'claim', [offer]);
const bb = await pub.readContract({ address: USDC.address, abi: ERC20, functionName: 'balanceOf', args: [C.buyback] });
console.log(`buyback contract holds ${formatUnits(bb, 6)} USDC of fees (options fee + vault performance fee)`);
if (prem === 0n || aliceUsdc === 0n || bb === 0n) throw new Error('premium or fees missing');
console.log('KEEPER E2E OK');
