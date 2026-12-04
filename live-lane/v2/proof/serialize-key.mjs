import {readFileSync,writeFileSync} from 'node:fs';
const vk=JSON.parse(readFileSync(new URL('./verification_key.json',import.meta.url)));
const bytes=(v)=>Buffer.from(BigInt(v).toString(16).padStart(64,'0'),'hex');
const g1=(p)=>Buffer.concat([bytes(p[0]),bytes(p[1])]);
// snarkjs uses [real, imaginary]. Solana's BN254 big-endian format uses [imaginary, real].
const g2=(p)=>Buffer.concat([bytes(p[0][1]),bytes(p[0][0]),bytes(p[1][1]),bytes(p[1][0])]);
const arr=(b)=>'['+[...b].join(', ')+']';
if(vk.protocol!=='groth16'||vk.curve!=='bn128'||vk.nPublic!==3||vk.IC.length!==4) throw Error('Wrong auction verification key');
const snap='// Generated via live-lane/v2/proof/serialize-key.mjs; do not edit.\n'+[
  ['ALPHA',g1(vk.vk_alpha_1)],['BETA',g2(vk.vk_beta_2)],
  ['GAMMA',g2(vk.vk_gamma_2)],['DELTA',g2(vk.vk_delta_2)],
].map(([n,b])=>'pub const '+n+': [u8; '+b.length+'] = '+arr(b)+';').join('\n')+
  '\npub const IC: [[u8; 64]; 4] = [\n'+vk.IC.map(p=>'    '+arr(g1(p))+',').join('\n')+'\n];\n';
writeFileSync(new URL('../../program/src/auction_vk.rs',import.meta.url),snap);
