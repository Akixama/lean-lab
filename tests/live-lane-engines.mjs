// Manual end-to-end check of both real engine executables, using the same SBF bytes.
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {b58encode} from '../escrow/solana.mjs';
import {matchingReceipts,previewInput} from '../live-lane/sdk.mjs';
import {parseLean} from '../native-report.mjs';

const [binary,leansol,agave]=process.argv.slice(2);
if (!agave) throw Error('Usage: node tests/live-lane-engines.mjs GAME_SO LEANSOL_BIN AGAVE_BIN');
const hash=file=>createHash('sha256').update(readFileSync(file)).digest('hex');
const board=Array(9).fill(0),cell=4;
const input=previewInput(board,cell);
const lean=execFileSync(leansol,['run',binary,'--data',input.instruction,'--full','--account',input.accounts[0]],{encoding:'utf8',timeout:20_000});
const reference=execFileSync(agave,[],{input:JSON.stringify({binary,...input}),encoding:'utf8',timeout:20_000});
const receipt=matchingReceipts({program:b58encode(Buffer.alloc(32,1)),game:b58encode(Buffer.alloc(32,2)),sequence:'0',cell,board,
  binaryHash:hash(binary),reports:[{...parseLean({stdout:lean}),build:hash(leansol)},{...JSON.parse(reference),build:hash(agave)}]});
assert.equal(receipt.status,'agreed',JSON.stringify(receipt));
assert.deepEqual(receipt.board,[0,0,0,0,1,0,0,0,0]);
console.log('Lean Client and LiteSVM produced the same board:',receipt.digest);
