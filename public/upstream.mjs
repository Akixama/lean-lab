// Public GitHub snapshot observed on 29 Nov 2026. Refresh in the UI to request newer commits.
export const observedAt='2026-11-29';
export const upstreamCommits=[
  {sha:'0b534f9df7dbb53c39579a1c89f827b26ae20e42',date:'2026-11-28T18:45:28Z',message:'Broaden compiler soundness proofs across CodeGen, dominators, and sBPF v3 ELF header'},
  {sha:'41f10c64dc09dc9c7a1dda64bfa3e123c1f10cb5',date:'2026-11-28T18:12:09Z',message:'Harden compiler soundness, add verified jumpThreadPass, exact dominators & reproducible builds'},
  {sha:'33017215bae731f22645b37471eb706939b832b9',date:'2026-11-28T04:11:09Z',message:'docs: remove stale sBPF v0 references and align README with sBPF v3 CLI'},
  {sha:'587ab09bcc0227741a3d180b8fe26489e0cc87b6',date:'2026-11-27T01:46:17Z',message:'sbpf: migrate to shipping sBPF v3-only (SIMD-0178/0189/0377/0500), purge v0, upgrade LiteSVM to 0.18.2 (Agave 4.3.2)'},
  {sha:'89ea4d245148e5b86e8357af14d5ce0b15327597',date:'2026-11-26T23:04:18Z',message:'Add strict non-dup ABI parsers with SvmState proofs and post-peephole sBPF validator'},
  {sha:'64567f75624c5ed701063a34712ec3a1b5255432',date:'2026-11-26T22:53:28Z',message:'Update svm-security-testing skill with K+1=5 compounding, multi-market lockedMm firewall, and HLP/PropAMM allowlist rules'},
  {sha:'3c64aed6f7aaedc52a31b87ee72be41578d0abb6',date:'2026-11-26T20:47:45Z',message:'proof(sbpf): prove assemble slot count and byte size match symbolic layout'},
  {sha:'347fc48a3e368166be852e3f2482d0da461f9a15',date:'2026-11-26T20:26:26Z',message:'docs(skill): note nonDupMarker check on optional CPI-Out extraAcc'}
];
export function commitArea(message){if(/docs:|docs\(|skill/i.test(message))return 'Docs';if(/LiteSVM|Agave|runtime/i.test(message))return 'Runtime';if(/ABI|parser/i.test(message))return 'ABI';if(/proof|soundness|verified|validator|theorem/i.test(message))return 'Proofs';return 'Compiler';}
