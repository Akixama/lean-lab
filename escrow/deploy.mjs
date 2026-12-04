#!/usr/bin/env node
// Deploy Lean Escrow (escrow/lean_escrow.so) to devnet with the upgradeable loader.
//
//   node escrow/deploy.mjs [--rpc https://api.devnet.solana.com]
//
// Keypairs are created on first use in escrow/.keys/ (git-ignored): the deployer (fee payer and upgrade
// authority) and the program address. Devnet SOL for the deployer comes from the devnet faucet
// (requestAirdrop). Writes escrow/deployment.json with the program id, for the site.
import {readFile, writeFile, mkdir} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {keypair, rpc, transaction, createAccount, findProgramAddress, b58encode, u32, u64, SYSTEM, LOADER_V3, SYSVAR_RENT, SYSVAR_CLOCK} from './solana.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const url = process.argv.includes('--rpc') ? process.argv[process.argv.indexOf('--rpc') + 1] : 'https://api.devnet.solana.com';
if (!/devnet|localhost|127\.0\.0\.1/.test(url)) throw Error('this script deploys to devnet only');
const net = rpc(url);

async function key(name) {
  const file = path.join(here, '.keys', name + '.json');
  try { return keypair(Buffer.from(JSON.parse(await readFile(file, 'utf8')).seed, 'hex')); } catch {}
  await mkdir(path.dirname(file), {recursive: true});
  const seed = randomBytes(32);
  await writeFile(file, JSON.stringify({seed: seed.toString('hex')}));
  return keypair(seed);
}

const elf = await readFile(path.join(here, 'lean_escrow.so'));
const deployer = await key('devnet-deployer');
const program = await key('program');
console.log(`deployer ${deployer.address}\nprogram  ${program.address}\nELF      ${elf.length} bytes`);

// 1. devnet SOL for the deployer
const need = 2_000_000_000;
if (await net.balance(deployer.address) < need) {
  const sig = await net.call('requestAirdrop', [deployer.address, need]);
  for (let i = 0; i < 60 && await net.balance(deployer.address) < need; i++) await new Promise(r => setTimeout(r, 1000));
  console.log(`airdrop ${sig}: ${await net.balance(deployer.address) / 1e9} SOL`);
}

if (await net.account(program.address)) {
  console.log('program already deployed');
} else {
  // 2. a buffer holding the ELF: header (4-byte tag 1, Option<authority>) is 37 bytes
  const buffer = keypair(randomBytes(32));
  const bufferSize = 37 + elf.length;
  await net.send(transaction([
    createAccount(deployer.publicKey, buffer.publicKey, await net.rentExempt(bufferSize), bufferSize, LOADER_V3),
    {programId: LOADER_V3, keys: [{pubkey: buffer.publicKey, isSigner: false, isWritable: true}, {pubkey: deployer.publicKey, isSigner: false, isWritable: false}], data: u32(0)},
  ], [deployer, buffer], await net.blockhash()));
  const chunk = 900;
  for (let off = 0; off < elf.length; off += chunk) {
    const bytes = elf.subarray(off, off + chunk);
    await net.send(transaction([{programId: LOADER_V3,
      keys: [{pubkey: buffer.publicKey, isSigner: false, isWritable: true}, {pubkey: deployer.publicKey, isSigner: true, isWritable: false}],
      data: Buffer.concat([u32(1), u32(off), u64(bytes.length), bytes])}], [deployer], await net.blockhash()));
  }
  console.log(`buffer ${buffer.address} written`);
  // 3. the program account and DeployWithMaxDataLen (room to grow to twice the size)
  const [programData] = findProgramAddress([program.publicKey], LOADER_V3);
  const sig = await net.send(transaction([
    createAccount(deployer.publicKey, program.publicKey, await net.rentExempt(36), 36, LOADER_V3),
    {programId: LOADER_V3, keys: [
      {pubkey: deployer.publicKey, isSigner: true, isWritable: true}, {pubkey: programData, isSigner: false, isWritable: true},
      {pubkey: program.publicKey, isSigner: false, isWritable: true}, {pubkey: buffer.publicKey, isSigner: false, isWritable: true},
      {pubkey: SYSVAR_RENT, isSigner: false, isWritable: false}, {pubkey: SYSVAR_CLOCK, isSigner: false, isWritable: false},
      {pubkey: SYSTEM, isSigner: false, isWritable: false}, {pubkey: deployer.publicKey, isSigner: true, isWritable: false}],
     data: Buffer.concat([u32(2), u64(elf.length * 2)])},
  ], [deployer, program], await net.blockhash()));
  console.log(`deployed: ${sig}`);
}

const {createHash} = await import('node:crypto');
const record = JSON.stringify({
  cluster: 'devnet', programId: program.address, upgradeAuthority: deployer.address,
  elfSha256: createHash('sha256').update(elf).digest('hex'), elfSize: elf.length, deployedAt: new Date().toISOString(),
}, null, 1) + '\n';
await writeFile(path.join(here, 'deployment.json'), record);
// the site reads these
const site = path.join(here, '..', 'public', 'escrow');
await mkdir(site, {recursive: true});
await writeFile(path.join(site, 'deployment.json'), record);
await writeFile(path.join(site, 'Escrow.lean'), await readFile(path.join(here, 'Escrow.lean')));
console.log(`program id ${program.address} (escrow/deployment.json)`);
