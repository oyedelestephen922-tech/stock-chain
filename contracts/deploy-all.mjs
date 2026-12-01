// Deploys ElyChain's Elysium contracts and wires the app to them.
//
//   npm run deploy:all
//
// Reads from .env (or contracts/.env):
//   DEPLOYER_PRIVATE_KEY  required. Pays gas in HYPE. Never commit it, never paste it anywhere else.
//   OWNER_ADDRESS         optional. Multisig that should own the contract. The deployer lists the
//                         stocks first, then proposes this owner; the owner must call acceptOwnership().
//   FEE_RECIPIENT         optional. Receives the protocol fee on option premiums. Default: OWNER_ADDRESS or deployer.
//   FEE_BPS               optional. Fee on premiums in basis points, 0-200. Default 100 (1%).
//   RPC_URL               optional. Defaults to the public Elysium RPC.
//
// Writes contracts/deployment-elysium-99901.json (used by verify-all.mjs) and src/config/contracts.js.
import fs from 'node:fs';
import { createPublicClient, createWalletClient, encodeDeployData, getAddress, http, isAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { loadEnv, getNetwork, ASSETS, assertAssetsLive } from './elysium.config.mjs';
import { writeContractsJs } from './deploy-keeper.mjs';

loadEnv();
const NET = getNetwork();

function fail(msg) {
  console.error(`ERROR: ${msg}`);
  process.exit(1);
}

async function main() {
  const key = process.env.DEPLOYER_PRIVATE_KEY;
  if (!key) fail('DEPLOYER_PRIVATE_KEY is not set in .env (or contracts/.env).');
  const account = privateKeyToAccount(key.startsWith('0x') ? key : `0x${key}`);

  const optAddr = (name) => {
    const v = (process.env[name] || '').trim();
    if (!v) return null;
    if (!isAddress(v)) fail(`${name} is not a valid address: ${v}`);
    return getAddress(v);
  };
  const owner = optAddr('OWNER_ADDRESS');
  const feeRecipient = optAddr('FEE_RECIPIENT') || owner || account.address;
  const feeBps = Number(process.env.FEE_BPS ?? 100);
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 200) fail('FEE_BPS must be an integer from 0 to 200.');

  const publicClient = createPublicClient({ chain: NET.chain, transport: http(NET.rpcUrl) });
  const wallet = createWalletClient({ account, chain: NET.chain, transport: http(NET.rpcUrl) });

  const chainId = await publicClient.getChainId();
  if (chainId !== NET.chainId) fail(`RPC ${NET.rpcUrl} is chain ${chainId}, expected ${NET.chainId}.`);
  await assertAssetsLive(publicClient);

  const balance = await publicClient.getBalance({ address: account.address });
  console.log(`Network:       ${NET.name} (${chainId})`);
  console.log(`Deployer:      ${account.address}  (${Number(balance) / 1e18} HYPE)`);
  console.log(`Owner:         ${owner || account.address}${owner ? ' (must accept ownership)' : ''}`);
  console.log(`Fee:           ${feeBps / 100}% of option premiums -> ${feeRecipient}\n`);
  if (balance === 0n) fail('The deployer has no HYPE for gas.');

  const art = JSON.parse(fs.readFileSync('contracts/compiled/ElyOptions.json', 'utf8'));
  const args = [ASSETS.stable.address, account.address, feeRecipient, feeBps];

  const send = async (label, request) => {
    const hash = await wallet.writeContract(request);
    const r = await publicClient.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') fail(`${label} reverted: ${hash}`);
    console.log(`  ✓ ${label}  ${hash}`);
    return r;
  };

  console.log('Deploying ElyOptions…');
  const hash = await wallet.deployContract({ abi: art.abi, bytecode: `0x${art.bytecode}`, args });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success' || !receipt.contractAddress) fail(`Deployment reverted: ${hash}`);
  const options = receipt.contractAddress;
  console.log(`  ✓ ElyOptions at ${options}  (block ${receipt.blockNumber})`);

  for (const eq of ASSETS.equities) {
    await send(`list ${eq.symbol}`, { address: options, abi: art.abi, functionName: 'setListed', args: [eq.address, true] });
  }
  if (owner && owner !== account.address) {
    await send(`propose owner ${owner}`, { address: options, abi: art.abi, functionName: 'transferOwnership', args: [owner] });
  }

  const record = {
    network: { name: NET.name, chainId },
    deployedAt: new Date().toISOString(),
    deployer: account.address,
    contracts: { options: { address: options, block: Number(receipt.blockNumber), txHash: hash } },
    constructorArgs: {
      [options.toLowerCase()]: {
        name: 'ElyOptions',
        eol: 'lf',
        values: args.map(String),
        args: encodeDeployData({ abi: art.abi, bytecode: '0x', args }).slice(2),
      },
    },
    sourceLineEndings: 'lf', // compile.mjs normalises to LF; verify-all.mjs reads this
    pendingOwner: owner && owner !== account.address ? owner : null,
  };
  fs.writeFileSync(`contracts/deployment-elysium-${chainId}.json`, JSON.stringify(record, null, 2) + '\n');

  writeContractsJs(record);

  console.log(`\nSaved contracts/deployment-elysium-${chainId}.json and src/config/contracts.js`);
  if (record.pendingOwner) console.log(`Next: from ${owner}, call acceptOwnership() on ${options}.`);
  console.log('Next: npm run verify:all, then commit src/config/contracts.js and push so Vercel redeploys.');
}

main().catch((e) => fail(e.shortMessage || e.message));
