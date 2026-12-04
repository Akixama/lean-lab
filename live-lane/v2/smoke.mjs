// Submit only to an explicitly configured demo cluster. Uses synthetic bids and no real funds.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {openV2} from './service.mjs';
import {laneRpc} from '../service.mjs';
import {decodeApp} from './sdk.mjs';
const path=process.argv[2]??'live-lane/v2/local.json';
const cfg=JSON.parse(readFileSync(path,'utf8'));
const {net,cluster}=await laneRpc(cfg);
const lane=await openV2(cfg);
const create=await lane.createCounter();
const increment=await lane.add('7',create.counter.sequence);
assert.equal(increment.status,'settled');
assert.equal(increment.counter.value,(BigInt(create.counter.value)+7n).toString());
const stale=await lane.add('7',create.counter.sequence);
assert.equal(stale.status,'not-settled');
assert.deepEqual(stale.counter,increment.counter);
const sealed=await lane.seal('23','71');
const done=await lane.prove(sealed.auction);
assert.equal(done.winner,2);
assert.equal(done.commitA,sealed.commitA);assert.equal(done.commitB,sealed.commitB);
const after=decodeApp(Buffer.from((await net.account(sealed.auction)).data[0],'base64'));
assert.equal(after.state[64],2);
assert.equal(after.sequence,'1');
const signatures=[increment.signature,sealed.signature,done.signature];
const {value}=await net.call('getSignatureStatuses',[signatures,{searchTransactionHistory:true}]);
for(const s of value)assert.ok(!s?.err&&['confirmed','finalized'].includes(s?.confirmationStatus));
console.log(JSON.stringify({cluster,program:cfg.program,counter:increment.app,counterValue:increment.counter.value,
  counterTx:increment.signature,auction:sealed.auction,sealTx:sealed.signature,proofTx:done.signature,winner:done.winner,
  stale:stale.status,confirmations:value.map(x=>x.confirmationStatus)},null,2));
