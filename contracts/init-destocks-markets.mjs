import fs from 'node:fs';
import path from 'node:path';
import { createWalletClient, createPublicClient, http, parseAbi, getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getNetwork, ASSETS, assertAssetsLive } from './elysium.config.mjs';

function loadEnv() {
  const envPath = path.resolve('.env');
  const contractsEnvPath = path.resolve('contracts/.env');
  const target = fs.existsSync(contractsEnvPath) ? contractsEnvPath : fs.existsSync(envPath) ? envPath : null;
  if (!target) return;
  const content = fs.readFileSync(target, 'utf8');
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const [k, ...v] = trimmed.split('=');
    const key = k.trim();
    const val = v.join('=').trim().replace(/^["']|["']$/g, '');
    if (!(key in process.env)) process.env[key] = val;
  }
}
loadEnv();

const NET = getNetwork();
const DEPLOYER_KEY = process.env.DEPLOYER_PRIVATE_KEY;


const destocksAbi = parseAbi([
  'function marketCount() view returns (uint32)',
  'function addMarket(address token, address feed) external returns (uint32 id)',
  'function markets(uint32) view returns (address token, address feed, bool active)'
]);

// Equity tokens + price feeds come from contracts/elysium.config.mjs.
const MARKETS = ASSETS.equities.map(({ symbol, address, feed }) => ({ symbol, token: address, feed }));

async function main() {
  const account = privateKeyToAccount(DEPLOYER_KEY.startsWith('0x') ? DEPLOYER_KEY : `0x${DEPLOYER_KEY}`);
  const publicClient = createPublicClient({ chain: NET.chain, transport: http() });
  const walletClient = createWalletClient({ account, chain: NET.chain, transport: http() });
  const deploymentPath = path.resolve('contracts/deployment-all.json');
  const deployment = JSON.parse(fs.readFileSync(deploymentPath, 'utf8'));
  if (deployment.network?.chainId !== NET.chainId || !deployment.contracts?.destocks) {
    console.error(`ERROR: contracts/deployment-all.json is not a ${NET.name} deployment. Run npm run deploy:all first.`);
    process.exit(1);
  }
  const destocksAddress = deployment.contracts.destocks;
  await assertAssetsLive(publicClient, MARKETS.flatMap((m) => [[`${m.symbol} token`, m.token], [`${m.symbol} price feed`, m.feed]]));

  const currentCount = await publicClient.readContract({
    address: destocksAddress,
    abi: destocksAbi,
    functionName: 'marketCount',
  });
  console.log(`Current DeStocks market count: ${currentCount}`);

  if (currentCount >= MARKETS.length) {
    console.log('Markets already configured.');
    return;
  }

  for (let i = currentCount; i < MARKETS.length; i++) {
    const m = MARKETS[i];
    console.log(`Adding market for ${m.symbol} (${m.token})...`);
    const tx = await walletClient.writeContract({
      address: destocksAddress,
      abi: destocksAbi,
      functionName: 'addMarket',
      args: [getAddress(m.token), getAddress(m.feed)],
    });
    console.log(`  tx sent: ${tx}, waiting for confirmation...`);
    await publicClient.waitForTransactionReceipt({ hash: tx });
    console.log(`  ✅ Market ${i + 1} added: ${m.symbol}`);
  }
}

main().catch(console.error);
