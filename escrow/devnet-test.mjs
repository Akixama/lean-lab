#!/usr/bin/env node
// End-to-end check of the deployed Lean Escrow on devnet: every path, with real transactions.
//   node escrow/devnet-test.mjs
// Uses the deployer key from escrow/.keys as the payer and fresh keys as payee and stranger.
import {readFile} from 'node:fs/promises';
import {createHash, randomBytes} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {keypair, rpc, transaction, b58decode, b58encode} from './solana.mjs';
import {escrowAddress, openInstructions, releaseInstruction, refundInstruction, reclaimInstruction, decodeEscrow, ESCROW_SIZE, SYSTEM_ID} from '../public/escrow-client.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const net = rpc('https://api.devnet.solana.com');
const {programId: programAddress} = JSON.parse(await readFile(path.join(here, 'deployment.json'), 'utf8'));
const programId = b58decode(programAddress);
const payer = keypair(Buffer.from(JSON.parse(await readFile(path.join(here, '.keys', 'devnet-deployer.json'), 'utf8')).seed, 'hex'));
const payee = keypair(randomBytes(32)), stranger = keypair(randomBytes(32));
const sha256 = b => createHash('sha256').update(b).digest();
const ix = i => ({...i, programId: Buffer.from(i.programId), data: Buffer.from(i.data), keys: i.keys.map(k => ({...k, pubkey: Buffer.from(k.pubkey)}))});
const send = async (instructions, signers) => net.send(transaction(instructions.map(ix), signers, await net.blockhash()));
const sol = n => (n / 1e9).toFixed(6);
const results = [];
const check = (name, ok, detail = '') => { results.push({name, ok}); console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };

// fund the payee and the stranger so they can sign (pay fees)
await send([{programId: SYSTEM_ID, keys: [{pubkey: payer.publicKey, isSigner: true, isWritable: true}, {pubkey: payee.publicKey, isSigner: false, isWritable: true}],
  data: Buffer.concat([Buffer.from([2, 0, 0, 0]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64LE(20_000_000n); return b; })()])},
  {programId: SYSTEM_ID, keys: [{pubkey: payer.publicKey, isSigner: true, isWritable: true}, {pubkey: stranger.publicKey, isSigner: false, isWritable: true}],
  data: Buffer.concat([Buffer.from([2, 0, 0, 0]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64LE(20_000_000n); return b; })()])}], [payer]);

const rent = await net.rentExempt(ESCROW_SIZE);
async function open(amount, deadline) {
  const seed = 'e' + randomBytes(8).toString('hex');
  const escrow = await escrowAddress(sha256, payer.publicKey, seed, programId);
  const sig = await send(openInstructions({payer: payer.publicKey, payee: payee.publicKey, escrow, seed, programId, lamports: rent + amount, amount, deadline}), [payer]);
  const state = decodeEscrow(Buffer.from((await net.account(b58encode(escrow))).data[0], 'base64'));
  check(`Open ${sol(amount)} SOL`, state.open && state.amount === BigInt(amount) && Buffer.from(state.payee).equals(payee.publicKey), `${b58encode(escrow)} (${sig})`);
  return escrow;
}
const fails = async (name, p) => { try { await p; check(name, false, 'it succeeded'); } catch (e) { check(name, true, e.message.split(':').slice(-2).join(':').trim().slice(0, 80)); } };
const keysOf = escrow => ({payer: payer.publicKey, payee: payee.publicKey, escrow, programId});
const now = Math.floor(Date.now() / 1000);

// 1. release: only the payer, and the payee receives exactly `amount`
let e = await open(10_000_000, now + 86400);
await fails('Release signed by a stranger is refused', send([releaseInstruction({...keysOf(e), payer: stranger.publicKey})], [stranger]));
await fails('Reclaim before the deadline is refused', send([reclaimInstruction(keysOf(e))], [payer]));
let before = await net.balance(payee.address);
await send([releaseInstruction(keysOf(e))], [payer]);
check('Release pays the payee exactly the amount', await net.balance(payee.address) - before === 10_000_000);
check('Release closes the escrow', !(await net.account(b58encode(e))));

// 2. refund: only the payee, and the payer gets everything back
e = await open(5_000_000, now + 86400);
await fails('Refund signed by the payer is refused', send([refundInstruction({...keysOf(e), payee: payer.publicKey})], [payer]));
before = await net.balance(payer.address);
const escrowLamports = await net.balance(b58encode(e));
await send([refundInstruction(keysOf(e))], [payee]);
check('Refund returns everything to the payer', await net.balance(payer.address) - before === escrowLamports);

// 3. reclaim after the deadline
e = await open(3_000_000, now - 60);
await fails('Release to a different payee is refused', send([releaseInstruction({...keysOf(e), payee: stranger.publicKey})], [payer]));
await send([reclaimInstruction(keysOf(e))], [payer]);
check('Reclaim after the deadline closes the escrow', !(await net.account(b58encode(e))));

const failed = results.filter(r => !r.ok).length;
console.log(`\n${results.length - failed} of ${results.length} checks passed on devnet (program ${programAddress})`);
process.exit(failed ? 1 : 0);
