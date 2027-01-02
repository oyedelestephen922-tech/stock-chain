// Starts a ChainInk token airdrop round from a list of wallets, in one command:
//
//   npm run airdrop:start -- airdrop.csv --days 30            # check everything, send nothing
//   npm run airdrop:start -- airdrop.csv --days 30 --send     # really start the round
//
// airdrop.csv: one wallet per line, "address,amount", amount in whole tokens (decimals allowed):
//   0x1234…abcd,1000
//   0x5678…ef01,250.5
// A header line and blank lines are ignored. Duplicate wallets are merged (amounts added).
//
// What it does:
//   1. Builds the Merkle tree (OpenZeppelin StandardMerkleTree, the format ChainInkAirdrop checks).
//   2. Checks the deployer wallet holds enough of the token and ETH.
//   3. With --send: approves exactly the total, calls createRound(root, total, deadline), and writes
//      public/airdrop/round-<id>.json, the list the claim page reads. Then commit and push.
// Without --send it only prints the plan, so you can check the totals first.
import fs from 'node:fs';
import { StandardMerkleTree } from '@openzeppelin/merkle-tree';
import { createPublicClient, createWalletClient, formatEther, formatUnits, getAddress, http, isAddress, parseAbi, parseUnits } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { loadEnv, getNetwork, recordPath } from '../contracts/ink.config.mjs';

loadEnv();
const NET = getNetwork();
const fail = (m) => { console.error(`\nERROR: ${m}`); process.exit(1); };
const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--') && !/^\d+$/.test(a));
const days = Number(args[args.indexOf('--days') + 1] || 30);
const send = args.includes('--send');
if (!file || !fs.existsSync(file)) fail('Give the list file: npm run airdrop:start -- airdrop.csv --days 30');
if (!(days >= 1 && days <= 365)) fail('--days must be between 1 and 365.');

const DECIMALS = 18;
const ERC20 = [
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'allowance', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
];

// 1. Read the list
const totals = new Map();
const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
lines.forEach((line, i) => {
  const t = line.trim();
  if (!t || /^address/i.test(t)) return;
  const [a, amt] = t.split(/[,;\t ]+/);
  if (!isAddress(a, { strict: false })) fail(`Line ${i + 1}: "${a}" is not a wallet address.`);
  let raw;
  try { raw = parseUnits(String(amt).trim(), DECIMALS); } catch { fail(`Line ${i + 1}: "${amt}" is not an amount.`); }
  if (raw <= 0n) fail(`Line ${i + 1}: amount must be above 0.`);
  const k = getAddress(a);
  totals.set(k, (totals.get(k) || 0n) + raw);
});
if (!totals.size) fail(`${file} has no wallets.`);
const entries = [...totals.entries()].map(([a, v]) => [a, v.toString()]);
const tree = StandardMerkleTree.of(entries, ['address', 'uint256']);
const total = [...totals.values()].reduce((x, y) => x + y, 0n);
const claims = {};
for (const [i, [a, v]] of tree.entries()) claims[a.toLowerCase()] = { amount: v, proof: tree.getProof(i) };

console.log(`List:      ${file}`);
console.log(`Wallets:   ${totals.size}`);
console.log(`Total:     ${formatUnits(total, DECIMALS)} tokens`);
console.log(`Deadline:  ${days} days after the round starts`);
console.log(`Root:      ${tree.root}`);

// 2. Chain checks
const key = (process.env.DEPLOYER_PRIVATE_KEY || '').trim();
if (!key) fail('DEPLOYER_PRIVATE_KEY is not set in .env.');
const account = privateKeyToAccount(key.startsWith('0x') ? key : `0x${key}`);
const record = JSON.parse(fs.readFileSync(recordPath(NET.chainId), 'utf8'));
const airdrop = record.contracts.airdrop;
if (!airdrop) fail('The airdrop contract is not deployed yet: npm run deploy:all');
const abi = JSON.parse(fs.readFileSync('contracts/compiled/ChainInkAirdrop.json', 'utf8')).abi;
const pub = createPublicClient({ chain: NET.chain, transport: http(NET.rpcUrl) });
const wallet = createWalletClient({ account, chain: NET.chain, transport: http(NET.rpcUrl) });
const token = await pub.readContract({ address: airdrop, abi, functionName: 'token' });
if (/^0x0{40}$/.test(token)) fail('The airdrop token is not set yet. Set it once with npm run token:set -- <token address>.');
const tokenDecimals = Number(await pub.readContract({ address: token, abi: parseAbi(['function decimals() view returns (uint8)']), functionName: 'decimals' }));
if (tokenDecimals !== DECIMALS) fail(`The token has ${tokenDecimals} decimals; this script expects ${DECIMALS}.`);
if ((await pub.readContract({ address: token, abi: ERC20, functionName: 'decimals' })) !== DECIMALS) fail('Token decimals are not 18.');
const owner = await pub.readContract({ address: airdrop, abi, functionName: 'owner' });
if (owner.toLowerCase() !== account.address.toLowerCase()) fail(`The airdrop is owned by ${owner}, not this deployer key.`);
const bal = await pub.readContract({ address: token, abi: ERC20, functionName: 'balanceOf', args: [account.address] });
console.log(`Deployer:  ${account.address} holds ${formatUnits(bal, DECIMALS)} tokens, ${formatEther(await pub.getBalance({ address: account.address }))} ETH`);
if (bal < total) fail(`The deployer needs ${formatUnits(total - bal, DECIMALS)} more tokens for this round.`);

if (!send) {
  console.log('\nEverything checks out. Nothing was sent. Run again with --send to start the round.');
  process.exit(0);
}

// 3. Start the round
const wait = async (hash, what) => {
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') fail(`${what} reverted: ${hash}`);
  console.log(`  ✓ ${what}  ${hash}`);
  return r;
};
const allowance = await pub.readContract({ address: token, abi: ERC20, functionName: 'allowance', args: [account.address, airdrop] });
if (allowance < total) await wait(await wallet.writeContract({ address: token, abi: ERC20, functionName: 'approve', args: [airdrop, total] }), `approve ${formatUnits(total, DECIMALS)} tokens`);
const id = Number(await pub.readContract({ address: airdrop, abi, functionName: 'roundCount' }));
const block = await pub.getBlock();
const deadline = block.timestamp + BigInt(Math.round(days * 86400));
await wait(await wallet.writeContract({ address: airdrop, abi, functionName: 'createRound', args: [tree.root, total, deadline] }), `createRound #${id + 1}`);
const r = await pub.readContract({ address: airdrop, abi, functionName: 'rounds', args: [BigInt(id)] });
if (r.root !== tree.root) fail(`Round ${id} on-chain root ${r.root} does not match the list. Do not publish; ask for help.`);

fs.mkdirSync('public/airdrop', { recursive: true });
const out = `public/airdrop/round-${id}.json`;
fs.writeFileSync(out, JSON.stringify({ round: id, token, root: tree.root, total: total.toString(), deadline: Number(deadline), count: totals.size, claims }, null, 1) + '\n');
console.log(`\nRound ${id + 1} is live until ${new Date(Number(deadline) * 1000).toUTCString()}.`);
console.log(`Saved ${out}. Publish it: git add -A && git commit -m "Airdrop round ${id + 1}" && git push`);
