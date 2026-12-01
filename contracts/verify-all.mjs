// Verifies the deployed contracts on the Elysium Blockscout explorer (Etherscan-compatible API, no key).
//
//   npm run verify:all
//
// Sends exactly the Standard-JSON input that contracts/compile.mjs compiles, with the solc version
// pinned in package.json, so the bytecode matches what deploy-all.mjs put on-chain.
// If the API is unreachable, the script prints the settings for verifying by hand in the explorer.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { loadEnv, getNetwork } from './elysium.config.mjs';
import { solcInput } from './compile.mjs';

const require = createRequire(import.meta.url);
loadEnv();
const NET = getNetwork();

const recordPath = `contracts/deployment-elysium-${NET.chainId}.json`;
if (!fs.existsSync(recordPath)) {
  console.error(`No ${recordPath}. Run npm run deploy:all first.`);
  process.exit(1);
}
const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
const COMPILER = 'v' + require('solc').version().replace(/\.Emscripten.*$/, ''); // v0.8.24+commit.e11b9ed9
const API = NET.explorerApiUrl;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Every contract in the deployment record, with the line endings it was compiled with.
const targets = Object.entries(record.constructorArgs).map(([address, c]) => ({
  name: c.name,
  label: c.label || c.name,
  file: `${c.name}.sol`,
  address,
  eol: c.eol || record.sourceLineEndings || 'lf',
}));

async function isVerified(address) {
  try {
    const j = await (await fetch(`${API}?module=contract&action=getsourcecode&address=${address}`)).json();
    return Boolean(j.result?.[0]?.SourceCode);
  } catch {
    return false;
  }
}

async function verify(t) {
  if (await isVerified(t.address)) return 'already verified';
  const input = solcInput({ eol: t.eol });
  const ctor = record.constructorArgs[t.address.toLowerCase()]?.args || '';
  const form = new URLSearchParams({
    module: 'contract',
    action: 'verifysourcecode',
    codeformat: 'solidity-standard-json-input',
    sourceCode: JSON.stringify(input),
    contractaddress: t.address,
    contractname: `${t.file}:${t.name}`,
    compilerversion: COMPILER,
    constructorArguements: ctor, // (sic) Etherscan's spelling
  });
  const res = await fetch(API, { method: 'POST', body: form });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { throw new Error(`explorer API returned HTTP ${res.status} (not JSON)`); }
  const msg = `${json.result ?? ''} ${json.message ?? ''}`.trim();
  if (/already verified/i.test(msg)) return 'already verified';
  if (json.status !== '1') throw new Error(msg);
  for (let i = 0; i < 30; i++) {
    await sleep(3000);
    const st = await (await fetch(`${API}?module=contract&action=checkverifystatus&guid=${json.result}`)).json();
    const r = String(st.result || '');
    if (/pass|verified/i.test(r)) return 'verified';
    if (/fail/i.test(r)) throw new Error(r);
  }
  return 'pending (check the explorer in a minute)';
}

async function main() {
  console.log(`Verifying on ${NET.name} (${NET.chainId}) via ${API}  ·  compiler ${COMPILER}\n`);
  let failed = 0;
  for (const t of targets) {
    try {
      console.log(`✅ ${t.label.padEnd(22)} ${t.address}: ${await verify(t)}`);
      await sleep(1500); // the explorer rate-limits
      console.log(`   ${NET.explorerUrl}/address/${t.address}?tab=contract`);
    } catch (e) {
      failed++;
      console.warn(`❌ ${t.label} ${t.address}: ${e.message}`);
      console.warn(`   Verify by hand: ${NET.explorerUrl}/address/${t.address}/contract-verification`);
      console.warn(`   Method "Solidity (Standard JSON input)", compiler ${COMPILER}: upload contracts/verify-input.json (written now).`);
      console.warn(`   Constructor args (ABI-encoded): ${record.constructorArgs[t.address.toLowerCase()]?.args}`);
      fs.writeFileSync('contracts/verify-input.json', JSON.stringify(solcInput({ eol: t.eol })));
    }
  }
  if (failed) process.exitCode = 1;
}

main();
