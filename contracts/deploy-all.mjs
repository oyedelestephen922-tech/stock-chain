import fs from 'node:fs';
import path from 'node:path';
import { createWalletClient, createPublicClient, http, encodeDeployData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getNetwork, ASSETS, requiredAssetAddresses, assertAssetsLive } from './elysium.config.mjs';

// Load .env manually if needed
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
const RPC_URL = NET.rpcUrl;
const CHAIN_ID = NET.chainId;
const DEPLOYER_KEY = process.env.DEPLOYER_PRIVATE_KEY;
const KEEPER_KEY = process.env.KEEPER_PRIVATE_KEY;
const isAddress = (v) => typeof v === 'string' && /^0x[a-fA-F0-9]{40}$/i.test(v);
const KEEPER_ADDR = isAddress(process.env.KEEPER_ADDRESS) ? process.env.KEEPER_ADDRESS : null;
const COMMUNITY_TOKEN = isAddress(process.env.COMMUNITY_TOKEN_ADDRESS) ? process.env.COMMUNITY_TOKEN_ADDRESS : '0x0000000000000000000000000000000000000000';

// External assets (stablecoin, wrapped HYPE, Uniswap v3, tokenized equities) come from
// contracts/elysium.config.mjs. Same shape as before so the rest of the script is unchanged.
const CANONICAL = {
  usdg: ASSETS.stable.address, // quote/collateral stablecoin (kept the old key name)
  weth: ASSETS.wrappedNative.address, // wrapped native token (WHYPE on Elysium)
  uniswapV3Factory: ASSETS.uniswapV3Factory,
  uniswapQuoterV2: ASSETS.uniswapQuoterV2,
  equities: ASSETS.equities.map(({ symbol, name, address }) => ({ symbol, name, address })),
};

async function main() {
  if (!DEPLOYER_KEY) {
    console.error('ERROR: DEPLOYER_PRIVATE_KEY is not set in .env or contracts/.env');
    console.error('Please configure DEPLOYER_PRIVATE_KEY before running deployment.');
    process.exit(1);
  }

  const account = privateKeyToAccount(DEPLOYER_KEY.startsWith('0x') ? DEPLOYER_KEY : `0x${DEPLOYER_KEY}`);
  const keeperAddress = KEEPER_ADDR || (KEEPER_KEY ? privateKeyToAccount(KEEPER_KEY.startsWith('0x') ? KEEPER_KEY : `0x${KEEPER_KEY}`).address : account.address);

  console.log(`--- Starting 19-Contract Deployment on ${NET.name} (${CHAIN_ID}) ---`);
  console.log(`Deployer: ${account.address}`);
  console.log(`Keeper:   ${keeperAddress}`);

  const publicClient = createPublicClient({ chain: NET.chain, transport: http() });
  const walletClient = createWalletClient({ account, chain: NET.chain, transport: http() });

  const connectedChainId = await publicClient.getChainId();
  if (connectedChainId !== CHAIN_ID) {
    console.error(`ERROR: RPC ${RPC_URL} is chain ${connectedChainId}, expected ${CHAIN_ID}. Aborting.`);
    process.exit(1);
  }
  await assertAssetsLive(publicClient, requiredAssetAddresses());

  // Constructor args of every deployed contract, saved so verify-all.mjs can verify them.
  const constructorArgs = {};

  const compiledDir = path.resolve('contracts/compiled');
  const loadArtifact = (name) => JSON.parse(fs.readFileSync(path.join(compiledDir, `${name}.json`), 'utf8'));

  async function deployContract(name, args = []) {
    const artifact = loadArtifact(name);
    console.log(`Deploying ${name}...`);
    const hash = await walletClient.deployContract({
      abi: artifact.abi,
      bytecode: `0x${artifact.bytecode}`,
      args,
    });
    console.log(`  tx sent: ${hash}, waiting receipt...`);
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    console.log(`  ✅ ${name} deployed at: ${receipt.contractAddress}`);
    const full = encodeDeployData({ abi: artifact.abi, bytecode: `0x${artifact.bytecode}`, args });
    constructorArgs[receipt.contractAddress.toLowerCase()] = {
      contract: name,
      args: full.slice(2 + artifact.bytecode.length), // ABI-encoded args, no 0x
    };
    return { address: receipt.contractAddress, abi: artifact.abi };
  }

  // 1. Deploy GetStockRouter
  const router = await deployContract('GetStockRouter', [CANONICAL.uniswapV3Factory, CANONICAL.weth]);

  // 2. Deploy StonkOracle
  const oracle = await deployContract('StonkOracle', []);

  // 3. Deploy StonkDrawdownRetire
  const drawdownRetire = await deployContract('StonkDrawdownRetire', [COMMUNITY_TOKEN]);

  // 4. Deploy StonkFeeRouter
  const feeRouter = await deployContract('StonkFeeRouter', [drawdownRetire.address]);

  // 5 & 6. Deploy 7 StonkWells and 7 StonkPositions
  const wells = {};
  const positions = {};

  for (const eq of CANONICAL.equities) {
    console.log(`\n--- Deploying Well & Position for ${eq.symbol} ---`);
    const wellName = `${eq.name} Stonk Well`;
    const wellSymbol = `w${eq.symbol}`;

    const well = await deployContract('StonkWell', [
      wellName,
      wellSymbol,
      eq.address,
      CANONICAL.usdg,
      oracle.address,
      feeRouter.address,
      keeperAddress,
      0n, // 0 = unlimited cap
    ]);

    const position = await deployContract('StonkPosition', [well.address, keeperAddress]);

    console.log(`  Linking Position to Well for ${eq.symbol}...`);
    const linkHash = await walletClient.writeContract({
      address: well.address,
      abi: well.abi,
      functionName: 'setPositionManager',
      args: [position.address],
    });
    await publicClient.waitForTransactionReceipt({ hash: linkHash });
    console.log(`  ✅ Linked position manager.`);

    wells[eq.symbol] = {
      name: wellName,
      symbol: wellSymbol,
      address: well.address,
      equityToken: eq.address,
    };
    positions[eq.symbol] = {
      address: position.address,
    };
  }

  // 7. Deploy StonkCreditLine (using META Well as default collateral)
  console.log(`\n--- Deploying StonkCreditLine (Borrow Desk) ---`);
  const metaWellAddress = wells['META'].address;
  const creditLine = await deployContract('StonkCreditLine', [CANONICAL.usdg, metaWellAddress]);

  // 8. Deploy DeStocks (Options Protocol)
  console.log(`\n--- Deploying DeStocks (Options Protocol) ---`);
  const destocks = await deployContract('DeStocks', [CANONICAL.usdg, feeRouter.address, account.address]);

  const deploymentData = {
    network: {
      chainId: CHAIN_ID,
      name: NET.name,
      rpcUrl: RPC_URL,
      explorerUrl: NET.explorerUrl,
    },
    canonical: CANONICAL,
    contracts: {
      router: router.address,
      oracle: oracle.address,
      drawdownRetire: drawdownRetire.address,
      feeRouter: feeRouter.address,
      creditLine: creditLine.address,
      destocks: destocks.address,
      wells,
      positions,
    },
    constructorArgs,
    deployedAt: new Date().toISOString(),
  };

  const outFile = path.resolve('contracts/deployment-all.json');
  fs.writeFileSync(outFile, JSON.stringify(deploymentData, null, 2));
  console.log(`\n🎉 Full 20-contract ecosystem deployed successfully! Saved to: ${outFile}`);

  // Automatically update src/config/contracts.js
  const contractsConfigPath = path.resolve('src/config/contracts.js');
  const contractsConfigContent = `// Auto-generated by contracts/deploy-all.mjs
export const CONTRACTS = {
  router: '${router.address}',
  oracle: '${oracle.address}',
  drawdownRetire: '${drawdownRetire.address}',
  feeRouter: '${feeRouter.address}',
  creditLine: '${creditLine.address}',
  destocks: '${destocks.address}',
  token: '${COMMUNITY_TOKEN === '0x0000000000000000000000000000000000000000' ? '' : COMMUNITY_TOKEN}',
};

export const WELLS = ${JSON.stringify(wells, null, 2)};

export const CONTRACT_LIST = [
  { key: 'router', label: 'GetStock Router', address: CONTRACTS.router },
  { key: 'destocks', label: 'DeStocks Options', address: CONTRACTS.destocks },
  { key: 'creditLine', label: 'Borrow Desk', address: CONTRACTS.creditLine },
  { key: 'feeRouter', label: '70/30 Fee Flywheel', address: CONTRACTS.feeRouter },
  { key: 'oracle', label: 'Stonk Oracle', address: CONTRACTS.oracle },
  { key: 'drawdownRetire', label: 'Buy & Burn Engine', address: CONTRACTS.drawdownRetire },
];

export const hasTradingContracts = Boolean(CONTRACTS.router || CONTRACTS.destocks);
`;
  fs.writeFileSync(contractsConfigPath, contractsConfigContent);
  console.log(`Updated frontend config: ${contractsConfigPath}`);
}

main().catch((err) => {
  console.error('Deployment error:', err);
  process.exit(1);
});
