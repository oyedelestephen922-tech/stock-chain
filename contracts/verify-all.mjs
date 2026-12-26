// Verifies every deployed ChainInk contract so its source code is public on Ink.
//
//   npm run verify:all
//
// 1. Sourcify (sourcify.dev): open, keyless verification that Ink's Blockscout explorer reads, so the
//    code shows as verified on explorer.inkonchain.com.
// 2. If Sourcify is unreachable, the Blockscout Etherscan-style API on explorer.inkonchain.com.
// 3. If both fail, it writes contracts/verify-input.json and prints how to verify by hand.
//
// It sends exactly the Standard-JSON input contracts/compile.mjs compiles, with the solc version
// pinned in package.json, so the bytecode matches what deploy-all.mjs put on-chain.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { loadEnv, getNetwork, recordPath } from './ink.config.mjs';
import { solcInput } from './compile.mjs';

const require = createRequire(import.meta.url);
loadEnv();
const NET = getNetwork();
const SOURCIFY = (process.env.SOURCIFY_URL || 'https://sourcify.dev/server').replace(/\/$/, '');

const path = recordPath(NET.chainId);
if (!fs.existsSync(path)) {
  console.error(`No ${path}. Run npm run deploy:all first.`);
  process.exit(1);
}
const record = JSON.parse(fs.readFileSync(path, 'utf8'));
const COMPILER_LONG = require('solc').version().replace(/\.Emscripten.*$/, ''); // 0.8.24+commit.e11b9ed9
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJson = async (url, init) => {
  const res = await fetch(url, init);
  const text = await res.text();
  try { return { status: res.status, json: JSON.parse(text) }; } catch { return { status: res.status, json: null }; }
};

const targets = Object.entries(record.constructorArgs).map(([address, c]) => ({
  name: c.name, label: c.label || c.name, file: `${c.name}.sol`, address, eol: c.eol || 'lf', args: c.args || '', sources: c.sources,
}));

async function sourcifyStatus(address) {
  const { status, json } = await getJson(`${SOURCIFY}/v2/contract/${NET.chainId}/${address}`);
  if (status !== 200 || !json) return null;
  return json.match || json.runtimeMatch || null; // 'exact_match' | 'match' | null
}

async function viaSourcify(t) {
  const done = await sourcifyStatus(t.address);
  if (done) return `already verified (${done})`;
  const body = {
    stdJsonInput: solcInput({ eol: t.eol, sources: t.sources }),
    compilerVersion: COMPILER_LONG,
    contractIdentifier: `${t.file}:${t.name}`,
    creationTransactionHash: record.constructorArgs[t.address]?.txHash,
  };
  const { status, json } = await getJson(`${SOURCIFY}/v2/verify/${NET.chainId}/${t.address}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  if (status === 409) return 'already verified';
  if (status !== 202 || !json?.verificationId) throw new Error(`Sourcify HTTP ${status}: ${json?.message || json?.customCode || 'no job'}`);
  for (let i = 0; i < 40; i++) {
    await sleep(3000);
    const job = (await getJson(`${SOURCIFY}/v2/verify/${json.verificationId}`)).json;
    if (job?.isJobCompleted) {
      if (job.error) throw new Error(`Sourcify: ${job.error.message || job.error.customCode}`);
      return `verified (${job.contract?.match || job.contract?.runtimeMatch || 'match'})`;
    }
  }
  return 'submitted to Sourcify (still compiling; run again in a minute to confirm)';
}

async function viaBlockscout(t) {
  const API = NET.explorerApiUrl;
  const form = new URLSearchParams({
    module: 'contract', action: 'verifysourcecode', codeformat: 'solidity-standard-json-input',
    sourceCode: JSON.stringify(solcInput({ eol: t.eol, sources: t.sources })), contractaddress: t.address,
    contractname: `${t.file}:${t.name}`, compilerversion: `v${COMPILER_LONG}`, constructorArguements: t.args,
  });
  const { status, json } = await getJson(API, { method: 'POST', body: form });
  if (!json) throw new Error(`Blockscout API HTTP ${status} (blocked or down)`);
  const msg = `${json.result ?? ''} ${json.message ?? ''}`.trim();
  if (/already verified/i.test(msg)) return 'already verified';
  if (json.status !== '1') throw new Error(`Blockscout: ${msg}`);
  return 'submitted to Blockscout';
}

async function main() {
  console.log(`Verifying ${targets.length} contracts on ${NET.name} (${NET.chainId})  ·  solc ${COMPILER_LONG}\n`);
  let failed = 0;
  for (const t of targets) {
    let result = null;
    const errors = [];
    for (const how of [viaSourcify, viaBlockscout]) {
      try { result = await how(t); break; } catch (e) { errors.push(e.message); }
    }
    if (result) {
      console.log(`✅ ${t.label.padEnd(24)} ${t.address}: ${result}`);
      console.log(`   ${NET.explorerUrl}/address/${t.address}?tab=contract`);
    } else {
      failed++;
      console.warn(`❌ ${t.label} ${t.address}: ${errors.join(' | ')}`);
      fs.writeFileSync('contracts/verify-input.json', JSON.stringify(solcInput({ eol: t.eol, sources: t.sources })));
      console.warn(`   By hand: https://sourcify.dev/#/verifier  (chain Ink 57073, address above, upload contracts/verify-input.json,`);
      console.warn(`   compiler ${COMPILER_LONG}, contract ${t.file}:${t.name})`);
    }
    await sleep(1200);
  }
  console.log(failed ? `\n${failed} contract(s) not verified yet; see above.` : '\nEvery contract is verified.');
  if (failed) process.exitCode = 1;
}

main();
