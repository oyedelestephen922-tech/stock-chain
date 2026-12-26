// Deploys ChainInkAirdrop for $CHAININK on Ink, owned by your deployer wallet.
//
//   npm run deploy:airdrop
//
// Uses DEPLOYER_PRIVATE_KEY from .env (the same wallet as npm run deploy:all). Safe to re-run: if the
// airdrop is already in contracts/deployment-ink-57073.json it is reused. Writes the address into the
// record (so npm run verify:all verifies it) and into src/config/contracts.js (so the site shows it).
import fs from 'node:fs';
import { createPublicClient, createWalletClient, encodeDeployData, formatEther, getAddress, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { loadEnv, getNetwork, recordPath } from './ink.config.mjs';
import { AIRDROP_SOURCES } from './compile.mjs';
import { writeContractsJs } from './deploy-all.mjs';
import { CHAIN_TOKEN } from '../src/config/ink.js';

loadEnv();
const NET = getNetwork();
const fail = (m) => { console.error(`\nERROR: ${m}`); process.exit(1); };
const ERC20 = [
  { type: 'function', name: 'symbol', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
];

async function main() {
  const key = (process.env.DEPLOYER_PRIVATE_KEY || '').trim();
  if (!key) fail('DEPLOYER_PRIVATE_KEY is not set in .env.');
  const account = privateKeyToAccount(key.startsWith('0x') ? key : `0x${key}`);
  const path = recordPath(NET.chainId);
  if (!fs.existsSync(path)) fail(`${path} not found. Run this from the folder where you ran npm run deploy:all.`);
  const record = JSON.parse(fs.readFileSync(path, 'utf8'));
  if (record.deployer.toLowerCase() !== account.address.toLowerCase()) fail(`DEPLOYER_PRIVATE_KEY is not the ChainInk deployer (${record.deployer}).`);
  if (!CHAIN_TOKEN.address) fail('CHAIN_TOKEN.address is empty in src/config/ink.js.');

  const pub = createPublicClient({ chain: NET.chain, transport: http(NET.rpcUrl) });
  const wallet = createWalletClient({ account, chain: NET.chain, transport: http(NET.rpcUrl) });
  if ((await pub.getChainId()) !== NET.chainId) fail('The RPC is not Ink.');
  const token = getAddress(CHAIN_TOKEN.address);
  const symbol = await pub.readContract({ address: token, abi: ERC20, functionName: 'symbol' }).catch(() => null);
  if (symbol !== CHAIN_TOKEN.symbol) fail(`${token} reports symbol ${symbol}, expected ${CHAIN_TOKEN.symbol}.`);

  console.log(`Network:  ${NET.name} (${NET.chainId})`);
  console.log(`Deployer: ${account.address}  (${formatEther(await pub.getBalance({ address: account.address }))} ETH)`);
  console.log(`Token:    $${symbol} ${token}\n`);

  if (record.contracts.airdrop) {
    console.log(`  · ChainInkAirdrop already deployed at ${record.contracts.airdrop}`);
  } else {
    const a = JSON.parse(fs.readFileSync('contracts/compiled/ChainInkAirdrop.json', 'utf8'));
    const args = [token, account.address];
    const hash = await wallet.deployContract({ abi: a.abi, bytecode: `0x${a.bytecode}`, args });
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== 'success' || !r.contractAddress) fail(`Deployment reverted: ${hash}`);
    const address = getAddress(r.contractAddress);
    record.contracts.airdrop = address;
    record.constructorArgs[address.toLowerCase()] = {
      name: 'ChainInkAirdrop', label: 'ChainInkAirdrop', eol: 'lf', sources: AIRDROP_SOURCES,
      block: Number(r.blockNumber), txHash: hash,
      args: encodeDeployData({ abi: a.abi, bytecode: '0x', args }).slice(2),
    };
    fs.writeFileSync(path, JSON.stringify(record, null, 2) + '\n');
    console.log(`  ✓ ChainInkAirdrop          ${address}`);
  }
  writeContractsJs(record);
  console.log('\nSaved the record and src/config/contracts.js.');
  console.log('Next: npm run verify:all, then git add -A && git commit -m "Deploy airdrop" && git push.');
  console.log('When the list is ready: npm run airdrop:start -- airdrop.csv --days 30');
}

main().catch((e) => fail(e.shortMessage || e.message));
