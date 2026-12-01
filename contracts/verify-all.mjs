// Verifies every contract from contracts/deployment-all.json on the Elysium Blockscout explorer,
// through its Etherscan-compatible API (no API key needed).
//
// Uses exactly the same Standard-JSON input as contracts/compile.mjs and the solc version that is
// installed in node_modules, so the bytecode matches what deploy-all.mjs sent on-chain.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { getNetwork } from './elysium.config.mjs';

const require = createRequire(import.meta.url);

function loadEnv() {
  const target = ['contracts/.env', '.env'].map((p) => path.resolve(p)).find((p) => fs.existsSync(p));
  if (!target) return;
  for (const line of fs.readFileSync(target, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const [k, ...v] = trimmed.split('=');
    if (!(k.trim() in process.env)) process.env[k.trim()] = v.join('=').trim().replace(/^["']|["']$/g, '');
  }
}
loadEnv();

const NET = getNetwork();

const deploymentPath = path.resolve('contracts/deployment-all.json');
if (!fs.existsSync(deploymentPath)) {
  console.error('No deployment record found. Run npm run deploy:all first.');
  process.exit(1);
}
const deployment = JSON.parse(fs.readFileSync(deploymentPath, 'utf8'));
if (deployment.network?.chainId !== NET.chainId) {
  console.error(`contracts/deployment-all.json is for chain ${deployment.network?.chainId}, not ${NET.name} (${NET.chainId}).`);
  console.error('Redeploy with npm run deploy:all before verifying.');
  process.exit(1);
}
const constructorArgs = deployment.constructorArgs || {};

// "0.8.24+commit.e11b9ed9.Emscripten.clang" -> "v0.8.24+commit.e11b9ed9"
const COMPILER_VERSION = 'v' + require('solc').version().replace(/\.Emscripten.*$/, '');

// Same files, keys and settings as contracts/compile.mjs.
const FILES = [
  'GetStockRouter.sol',
  'StonkOracle.sol',
  'StonkDrawdownRetire.sol',
  'StonkFeeRouter.sol',
  'StonkPosition.sol',
  'StonkWell.sol',
  'StonkCreditLine.sol',
  'DeStocks.sol',
];
const stdJsonInput = {
  language: 'Solidity',
  sources: Object.fromEntries(FILES.map((f) => [f, { content: fs.readFileSync(path.join('contracts', f), 'utf8') }])),
  settings: {
    optimizer: { enabled: true, runs: 200 },
    evmVersion: 'paris',
    outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } },
  },
};

const c = deployment.contracts;
const contractsToVerify = [
  { name: 'GetStockRouter', address: c.router, file: 'GetStockRouter.sol' },
  { name: 'StonkOracle', address: c.oracle, file: 'StonkOracle.sol' },
  { name: 'StonkDrawdownRetire', address: c.drawdownRetire, file: 'StonkDrawdownRetire.sol' },
  { name: 'StonkFeeRouter', address: c.feeRouter, file: 'StonkFeeRouter.sol' },
  { name: 'StonkCreditLine', address: c.creditLine, file: 'StonkCreditLine.sol' },
  { name: 'DeStocks', address: c.destocks, file: 'DeStocks.sol' },
];
for (const [sym, well] of Object.entries(c.wells || {})) {
  contractsToVerify.push({ name: 'StonkWell', label: `StonkWell (${sym})`, address: well.address, file: 'StonkWell.sol' });
}
for (const [sym, pos] of Object.entries(c.positions || {})) {
  contractsToVerify.push({ name: 'StonkPosition', label: `StonkPosition (${sym})`, address: pos.address, file: 'StonkPosition.sol' });
}

const API = NET.explorerApiUrl;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function verifyContract(item) {
  const label = (item.label || item.name).padEnd(22);
  const args = constructorArgs[item.address.toLowerCase()]?.args || '';
  const form = new URLSearchParams({
    module: 'contract',
    action: 'verifysourcecode',
    codeformat: 'solidity-standard-json-input',
    sourceCode: JSON.stringify(stdJsonInput),
    contractaddress: item.address,
    contractname: `${item.file}:${item.name}`,
    compilerversion: COMPILER_VERSION,
    constructorArguements: args, // (sic) Etherscan's spelling
  });

  try {
    const res = await fetch(API, { method: 'POST', body: form });
    const json = await res.json();
    const msg = `${json.result ?? ''} ${json.message ?? ''}`;
    if (/already verified/i.test(msg)) {
      console.log(`✅ ${label} ${item.address}: already verified`);
      return true;
    }
    if (json.status !== '1') {
      console.warn(`⚠️  ${label} ${item.address}: ${msg.trim()}`);
      return false;
    }
    const guid = json.result;
    for (let attempt = 0; attempt < 20; attempt++) {
      await sleep(3000);
      const st = await (await fetch(`${API}?module=contract&action=checkverifystatus&guid=${guid}`)).json();
      const r = String(st.result || '');
      if (/pass|verified/i.test(r)) {
        console.log(`✅ ${label} ${item.address}: verified`);
        return true;
      }
      if (/fail/i.test(r)) {
        console.warn(`❌ ${label} ${item.address}: ${r}`);
        return false;
      }
    }
    console.log(`⏳ ${label} ${item.address}: still pending, check the explorer shortly`);
    return true;
  } catch (err) {
    console.error(`❌ ${label} ${item.address}: ${err.message}`);
    return false;
  }
}

async function main() {
  console.log(`Verifying ${contractsToVerify.length} contracts on ${NET.name} (${NET.chainId}) via ${API}`);
  console.log(`Compiler: ${COMPILER_VERSION}\n`);
  let ok = 0;
  for (const item of contractsToVerify) if (await verifyContract(item)) ok++;
  console.log(`\nDone: ${ok}/${contractsToVerify.length} verified or pending. Explorer: ${NET.explorerUrl}`);
  if (ok < contractsToVerify.length) process.exitCode = 1;
}

main();
