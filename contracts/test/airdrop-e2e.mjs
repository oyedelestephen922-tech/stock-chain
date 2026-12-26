// Airdrop rehearsal on an anvil fork of live Ink with the real $CHAININK token.
//   anvil --fork-url https://rpc-gel.inkonchain.com --port 8545 &
//   node contracts/test/airdrop-e2e.mjs
// Run in a scratch checkout: it rewrites the deployment record's deployer to an anvil test key.
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import { createPublicClient, createWalletClient, defineChain, http, parseAbi, parseUnits } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const RPC = 'http://127.0.0.1:8545';
const chain = defineChain({ id: 57073, name: 'Ink fork', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
const K = ['0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d', '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a'];
const [dep, u1, u2] = K.map((k) => privateKeyToAccount(k));
const ok = (c, m) => { if (!c) { console.error(`✗ ${m}`); process.exit(1); } console.log(`✓ ${m}`); };
const env = { ...process.env, INK_RPC_URL: RPC, DEPLOYER_PRIVATE_KEY: K[0] };
const { CHAIN_TOKEN } = await import('../../src/config/ink.js');
const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function transfer(address,uint256) returns (bool)']);
const bal = (a) => pub.readContract({ address: CHAIN_TOKEN.address, abi: ERC20, functionName: 'balanceOf', args: [a] });

// fork setup: our test key plays the deployer; it gets 1,000,000 CHAININK from the Uniswap v4 PoolManager
const rec = JSON.parse(fs.readFileSync('contracts/deployment-ink-57073.json', 'utf8'));
rec.deployer = dep.address; delete rec.contracts.airdrop;
fs.writeFileSync('contracts/deployment-ink-57073.json', JSON.stringify(rec, null, 2));
const PM = '0x360e68faccca8ca495c1b759fd9eee466db9fb32';
await pub.request({ method: 'anvil_impersonateAccount', params: [PM] });
await pub.request({ method: 'anvil_setBalance', params: [PM, '0x56BC75E2D63100000'] });
const pm = createWalletClient({ account: PM, chain, transport: http(RPC) });
await pub.waitForTransactionReceipt({ hash: await pm.writeContract({ address: CHAIN_TOKEN.address, abi: ERC20, functionName: 'transfer', args: [dep.address, parseUnits('1000000', 18)] }) });
ok((await bal(dep.address)) >= parseUnits('1000000', 18), 'deployer holds 1,000,000 CHAININK on the fork');

// 1. deploy with the real script (and a re-run reuses it)
execSync('npm run -s deploy:airdrop', { env, stdio: 'inherit' });
const airdrop = JSON.parse(fs.readFileSync('contracts/deployment-ink-57073.json', 'utf8')).contracts.airdrop;
execSync('node contracts/deploy-airdrop.mjs', { env, stdio: 'pipe' });
ok(JSON.parse(fs.readFileSync('contracts/deployment-ink-57073.json', 'utf8')).contracts.airdrop === airdrop, 're-running deploy:airdrop reuses the contract');
ok(fs.readFileSync('src/config/contracts.js', 'utf8').includes(airdrop), 'site config has the airdrop address');

// 2. start a round from a CSV (dry run first, then --send)
const stranger = '0x000000000000000000000000000000000000bEEF';
fs.writeFileSync('/tmp/airdrop.csv', `address,amount\n${u1.address},1000\n${u2.address},250.5\n${u1.address.toLowerCase()},500\n${stranger},0.25\n`);
const dry = execSync('node scripts/airdrop-start.mjs /tmp/airdrop.csv --days 14', { env, encoding: 'utf8' });
ok(/Wallets:\s+3/.test(dry) && /Total:\s+1750.75/.test(dry) && /Nothing was sent/.test(dry), 'dry run: 3 wallets (duplicate merged), 1750.75 total, nothing sent');
const before = await bal(dep.address);
execSync('node scripts/airdrop-start.mjs /tmp/airdrop.csv --days 14 --send', { env, stdio: 'inherit' });
ok(before - (await bal(dep.address)) === parseUnits('1750.75', 18), 'exactly 1750.75 CHAININK moved into the airdrop');
const list = JSON.parse(fs.readFileSync('public/airdrop/round-0.json', 'utf8'));
ok(list.count === 3 && list.claims[u1.address.toLowerCase()].amount === parseUnits('1500', 18).toString(), 'round-0.json published with merged amounts');

// 3. claim the way the site does
const abi = JSON.parse(fs.readFileSync('contracts/compiled/ChainInkAirdrop.json', 'utf8')).abi;
for (const [acct, want] of [[u1, '1500'], [u2, '250.5']]) {
  const e = list.claims[acct.address.toLowerCase()];
  const w = createWalletClient({ account: acct, chain, transport: http(RPC) });
  const b0 = await bal(acct.address);
  const args = [0n, acct.address, BigInt(e.amount), e.proof];
  await pub.simulateContract({ account: acct.address, address: airdrop, abi, functionName: 'claim', args });
  await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: airdrop, abi, functionName: 'claim', args }) });
  ok((await bal(acct.address)) - b0 === parseUnits(want, 18), `${acct.address.slice(0, 8)}… claimed ${want} CHAININK`);
  const again = await pub.simulateContract({ account: acct.address, address: airdrop, abi, functionName: 'claim', args }).then(() => true).catch(() => false);
  ok(!again, '   a second claim is refused');
}
// someone else can claim for the stranger; tokens still go to the stranger
const e = list.claims[stranger.toLowerCase()];
const w2 = createWalletClient({ account: u2, chain, transport: http(RPC) });
await pub.waitForTransactionReceipt({ hash: await w2.writeContract({ address: airdrop, abi, functionName: 'claim', args: [0n, stranger, BigInt(e.amount), e.proof] }) });
ok((await bal(stranger)) >= parseUnits('0.25', 18), 'a claim sent by someone else pays the listed wallet');
const r = await pub.readContract({ address: airdrop, abi, functionName: 'rounds', args: [0n] });
ok(r.claimed === r.total && (await bal(airdrop)) === 0n, 'whole round claimed, airdrop empty');
console.log('\nAirdrop rehearsal passed on the Ink fork.');
