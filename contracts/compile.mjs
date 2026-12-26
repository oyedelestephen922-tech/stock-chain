// Compiles the ChainInk contracts with the solc version pinned in package.json.
// Output: contracts/compiled/<Name>.json (abi + bytecode) and src/abi/<Name>.json (abi only, for the app).
// verify-all.mjs rebuilds exactly this Standard-JSON input, so keep the two in sync via SOLC_INPUT.
import fs from 'node:fs';
import path from 'node:path';
import solc from 'solc';

// The core build. Do not add files here: the 7 deployed contracts are verified against exactly this input.
export const SOURCES = ['ChainInkOptions.sol', 'ChainInkOracle.sol', 'ChainInkCashOptions.sol', 'ChainInkCallVault.sol', 'ChainBuyback.sol'];
// Built and verified on its own, so adding it changed nothing for the core contracts.
export const AIRDROP_SOURCES = ['ChainInkAirdrop.sol'];
const BUILDS = [SOURCES, AIRDROP_SOURCES];

/**
 * Line endings are part of the source hash solc embeds in the bytecode, and Git on Windows checks
 * files out with CRLF. Normalising makes the build identical on every OS (default LF).
 */
export function solcInput({ eol = 'lf', sources = SOURCES } = {}) {
  const read = (f) => fs.readFileSync(path.resolve('contracts', f), 'utf8').replace(/\r?\n/g, eol === 'crlf' ? '\r\n' : '\n');
  return {
    language: 'Solidity',
    sources: Object.fromEntries(sources.map((f) => [f, { content: read(f) }])),
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: 'paris', // no PUSH0 / transient storage: safe on any EVM chain
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } },
    },
  };
}

function main() {
  fs.mkdirSync('contracts/compiled', { recursive: true });
  for (const sources of BUILDS) {
    console.log(`Compiling ${sources.join(', ')} with solc ${solc.version()} (paris, optimizer 200 runs)…`);
    const out = JSON.parse(solc.compile(JSON.stringify(solcInput({ sources }))));
    const errors = (out.errors || []).filter((e) => e.severity === 'error');
    for (const w of (out.errors || []).filter((e) => e.severity !== 'error')) console.warn(w.formattedMessage);
    if (errors.length) {
      for (const e of errors) console.error(e.formattedMessage);
      process.exit(1);
    }
    for (const file of sources) {
      for (const [name, data] of Object.entries(out.contracts[file] || {})) {
        if (!data.evm.bytecode.object) continue; // interfaces
        fs.writeFileSync(`contracts/compiled/${name}.json`, JSON.stringify({ abi: data.abi, bytecode: data.evm.bytecode.object }, null, 2) + '\n');
        fs.writeFileSync(`src/abi/${name}.json`, JSON.stringify(data.abi, null, 2) + '\n');
        console.log(`  ${name}: contracts/compiled/${name}.json, src/abi/${name}.json`);
      }
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('compile.mjs')) main();
