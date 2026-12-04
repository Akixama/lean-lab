// Test-only example. These synthetic bids are not used for live auctions.
import {writeFile} from 'node:fs/promises';
import {newSalt,proveAuction} from './prover.mjs';
const r=await proveAuction({bidA:57,saltA:newSalt(),bidB:82,saltB:newSalt()});
await writeFile(new URL('./fixture.bin',import.meta.url),Buffer.concat([r.commitA,r.commitB,Buffer.from([r.winner]),r.proof]));
