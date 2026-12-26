// Creates two brand-new wallets for Ink, a DEPLOYER and a KEEPER, and writes them into your local .env.
//
//   npm run wallets:new
//
// - The private keys are generated on YOUR computer and written only to .env (which Git ignores).
//   They are never printed, logged or sent anywhere. Only the two public addresses are shown.
// - If .env already has keys (the old Elysium wallets), the old file is copied to .env.elysium-backup
//   first, so nothing is lost. Use --force to replace keys that are already Ink wallets.
// - After this: send a little ETH on Ink to both addresses, then run npm run deploy:all.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const gitIgnores = (file) => {
  try { execFileSync('git', ['check-ignore', '-q', file]); return true; } catch { return false; }
};

const ENV = '.env';
const force = process.argv.includes('--force');
const text = fs.existsSync(ENV) ? fs.readFileSync(ENV, 'utf8') : (fs.existsSync('.env.example') ? fs.readFileSync('.env.example', 'utf8') : '');
const get = (k) => (text.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1] || '').trim();

if (get('WALLETS_CHAIN') === 'ink' && get('DEPLOYER_PRIVATE_KEY') && !force) {
  const d = privateKeyToAccount(get('DEPLOYER_PRIVATE_KEY'));
  console.log('Your .env already has Ink wallets made by this script (run with --force to replace them):');
  console.log(`  Deployer: ${d.address}`);
  console.log(`  Keeper:   ${get('KEEPER_ADDRESS')}`);
  process.exit(0);
}

if (fs.existsSync(ENV) && (get('DEPLOYER_PRIVATE_KEY') || get('KEEPER_PRIVATE_KEY'))) {
  // Named .env.* so .gitignore keeps it off GitHub; the check below refuses to continue if it would not be ignored.
  const backup = fs.existsSync('.env.elysium-backup') ? `.env.backup-${Date.now()}` : '.env.elysium-backup';
  if (!gitIgnores(backup) || !gitIgnores(ENV)) {
    console.error(`Refusing to continue: .gitignore does not cover ${backup} or .env, so a commit could upload private keys.`);
    process.exit(1);
  }
  fs.copyFileSync(ENV, backup);
  console.log(`Saved your old .env (with the old wallets) as ${backup}. Keep it private; never commit it.`);
}

const deployerKey = generatePrivateKey();
const keeperKey = generatePrivateKey();
const deployer = privateKeyToAccount(deployerKey);
const keeper = privateKeyToAccount(keeperKey);

const values = {
  WALLETS_CHAIN: 'ink',
  DEPLOYER_PRIVATE_KEY: deployerKey,
  KEEPER_ADDRESS: keeper.address,
  KEEPER_PRIVATE_KEY: keeperKey,
};
let out = text;
for (const [k, v] of Object.entries(values)) {
  out = new RegExp(`^${k}=.*$`, 'm').test(out) ? out.replace(new RegExp(`^${k}=.*$`, 'm'), `${k}=${v}`) : `${out.replace(/\n*$/, '\n')}${k}=${v}\n`;
}
fs.writeFileSync(ENV, out, { mode: 0o600 });

console.log('\nCreated two new Ink wallets and saved their keys in .env (not shown here on purpose):\n');
console.log(`  Deployer: ${deployer.address}   <- send ~0.003 ETH on Ink (pays to deploy the contracts)`);
console.log(`  Keeper:   ${keeper.address}   <- send ~0.002 ETH on Ink (the bot pays gas from it)\n`);
console.log('Next:');
console.log('  1. Fund both addresses with ETH on Ink.');
console.log('  2. npm run deploy:all');
console.log('  3. Put KEEPER_PRIVATE_KEY from .env into GitHub: repo Settings > Secrets and variables > Actions.');
console.log('Back up .env somewhere safe and offline. Anyone with these keys controls the wallets.');
