// Fork test: `anvil --fork-url https://rpc.elysium.kinetiq.xyz` in one terminal, then `npm run test:fork`.
// Deploys ElyOptions with the real deploy script against real EQX tokens and USDC, then runs a
// call and a put through write, buy, exercise, cancel, reclaim and withdraw. (Spot swaps: test:swap.)
import { createPublicClient, createTestClient, createWalletClient, http, parseAbi, formatUnits, parseUnits } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { execSync } from 'node:child_process';
import { chain } from '../../src/lib/chain.js';
import * as opt from '../../src/services/options.js';
import { USDC, EQUITY_BY_SYMBOL } from '../../src/config/elysium.js';

const RPC = 'http://127.0.0.1:8545';
const client = createPublicClient({ chain, transport: http(RPC) });
const test = createTestClient({ chain, mode: 'anvil', transport: http(RPC) });
// Throwaway keys, funded with fork-only HYPE below. Never use them on a real network.
const writerKey = '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba';
const accounts = ['0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d', '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a'].map(privateKeyToAccount);
const [, buyer] = accounts;
const wc = (a) => createWalletClient({ account: a, chain, transport: http(RPC) });
const ERC20 = parseAbi(['function transfer(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)']);
const PM = '0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1';

async function fund(token, to, amount) {
  await test.impersonateAccount({ address: PM });
  await test.setBalance({ address: PM, value: 10n ** 18n });
  const h = await createWalletClient({ account: PM, chain, transport: http(RPC) }).writeContract({ address: token, abi: ERC20, functionName: 'transfer', args: [to, amount] });
  await client.waitForTransactionReceipt({ hash: h });
  await test.stopImpersonatingAccount({ address: PM });
}
const bal = async (t, a) => formatUnits(await client.readContract({ address: t.address, abi: ERC20, functionName: 'balanceOf', args: [a] }), t.decimals);


// ── Deploy ElyOptions with the real deploy script ──
for (const a of [privateKeyToAccount(writerKey), buyer]) await test.setBalance({ address: a.address, value: 10n ** 20n });
execSync(`RPC_URL=${RPC} DEPLOYER_PRIVATE_KEY=${writerKey} FEE_BPS=100 node contracts/deploy-all.mjs`, { stdio: 'inherit' });
const { CONTRACTS } = await import(`../../src/config/contracts.js?${Date.now()}`);
const address = CONTRACTS.options;
const writer = privateKeyToAccount(writerKey);

// writer gets NVDA + USDC, buyer gets USDC + NVDA (for the put)
const NVDA = EQUITY_BY_SYMBOL.NVDA;
await fund(NVDA.address, writer.address, parseUnits('3', 8));
await fund(USDC.address, writer.address, parseUnits('2000', 6));
await fund(USDC.address, buyer.address, parseUnits('2000', 6));
await fund(NVDA.address, buyer.address, parseUnits('1', 8));
const exp = opt.expiryChoices(1)[0];
const log = (s) => console.log('  ·', s);
await opt.writeOffer({ symbol: 'NVDA', isCall: true, strike: '170', premium: '4.25', size: '2', expiry: exp, walletClient: wc(writer), client, address, onStatus: log });
await opt.writeOffer({ symbol: 'NVDA', isCall: false, strike: '140', premium: '3.10', size: '1.5', expiry: exp, walletClient: wc(writer), client, address, onStatus: log });
let book = await opt.loadBook({ account: buyer.address, client, address });
console.log('book', book.offers.map((o) => `${o.id}:${o.symbol} ${o.isCall ? 'C' : 'P'}${o.strike} x${o.available} @${o.premium} col ${o.collateral}`));
const call = book.offers.find((o) => o.isCall), put = book.offers.find((o) => !o.isCall);
await opt.buyOffer({ offer: call, size: '0.5', walletClient: wc(buyer), client, address, onStatus: log });
await opt.buyOffer({ offer: put, size: '1', walletClient: wc(buyer), client, address, onStatus: log });
book = await opt.loadBook({ account: buyer.address, client, address });
console.log('buyer positions', book.positions.map((p) => `${p.id}: long ${p.long}`));
await opt.exerciseOffer({ offer: call, size: '0.25', walletClient: wc(buyer), client, address, onStatus: log });
await opt.exerciseOffer({ offer: put, size: '1', walletClient: wc(buyer), client, address, onStatus: log });
console.log('buyer NVDA', await bal(NVDA, buyer.address), 'USDC', await bal(USDC, buyer.address));
await opt.cancelOffer({ offer: call, walletClient: wc(writer), client, address, onStatus: log });
await test.increaseTime({ seconds: 60 * 60 * 24 * 8 }); await test.mine({ blocks: 1 });
for (const o of [call, put]) await opt.reclaimOffer({ offer: o, walletClient: wc(writer), client, address, onStatus: log });
const wbook = await opt.loadBook({ account: writer.address, client, address });
console.log('writer credits', wbook.credits.map((c) => `${c.amount} ${c.token.symbol}`));
for (const c of wbook.credits) await opt.withdrawCredit({ token: c.token, walletClient: wc(writer), client, address, onStatus: log });
console.log('contract USDC left (fee credit only)', await bal(USDC, address), 'NVDA left', await bal(NVDA, address));
console.log('E2E OK');
