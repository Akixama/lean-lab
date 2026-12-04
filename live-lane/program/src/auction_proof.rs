//! Groth16 verifier for the version-one two-bid auction. The instruction must
//! bind both public commitments to the current on-chain auction account.
use solana_bn254::prelude::{
    alt_bn128_g1_addition_be, alt_bn128_g1_multiplication_be, alt_bn128_pairing_be,
};
use solana_program::program_error::ProgramError;
#[path = "auction_vk.rs"]
mod vk;

const BAD_PROOF: ProgramError = ProgramError::InvalidInstructionData;
const FR: [u8; 32] = [
    48, 100, 78, 114, 225, 49, 160, 41, 184, 80, 69, 182, 129, 129, 88, 93,
    40, 51, 232, 72, 121, 185, 112, 145, 67, 225, 245, 147, 240, 0, 0, 1,
];

pub fn verify(
    commit_a: &[u8; 32],
    commit_b: &[u8; 32],
    winner: u8,
    proof: &[u8],
) -> Result<(), ProgramError> {
    if proof.len() != 256
        || !(1..=2).contains(&winner)
        || commit_a >= &FR
        || commit_b >= &FR
        || proof[..64].iter().all(|&v| v == 0)
        || proof[64..192].iter().all(|&v| v == 0)
        || proof[192..].iter().all(|&v| v == 0)
    {
        return Err(BAD_PROOF);
    }

    let mut winner_field = [0u8; 32];
    winner_field[31] = winner;
    let mut acc = vk::IC[0];
    for (point, input) in vk::IC[1..].iter().zip([&winner_field, commit_a, commit_b]) {
        let mut mul = [0u8; 96];
        mul[..64].copy_from_slice(point);
        mul[64..].copy_from_slice(input);
        let term = alt_bn128_g1_multiplication_be(&mul).map_err(|_| BAD_PROOF)?;
        if term.len() != 64 {
            return Err(BAD_PROOF);
        }
        let mut add = [0u8; 128];
        add[..64].copy_from_slice(&acc);
        add[64..].copy_from_slice(&term);
        let sum = alt_bn128_g1_addition_be(&add).map_err(|_| BAD_PROOF)?;
        if sum.len() != 64 {
            return Err(BAD_PROOF);
        }
        acc.copy_from_slice(&sum);
    }

    // Verify e(-A,B) * e(alpha,beta) * e(vk_x,gamma) * e(C,delta) = 1.
    // The JS wire encoder negates A; the runtime checks the encoded curve points.
    let mut pairs = [0u8; 768];
    pairs[..192].copy_from_slice(&proof[..192]);
    pairs[192..256].copy_from_slice(&vk::ALPHA);
    pairs[256..384].copy_from_slice(&vk::BETA);
    pairs[384..448].copy_from_slice(&acc);
    pairs[448..576].copy_from_slice(&vk::GAMMA);
    pairs[576..640].copy_from_slice(&proof[192..]);
    pairs[640..].copy_from_slice(&vk::DELTA);
    let result = alt_bn128_pairing_be(&pairs).map_err(|_| BAD_PROOF)?;
    let mut one = [0u8; 32];
    one[31] = 1;
    if result.as_slice() != one {
        return Err(BAD_PROOF);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &[u8; 321] = include_bytes!("../../v2/proof/fixture.bin");

    #[test]
    fn verifies_circom_fixture_and_rejects_tampering() {
        let a = SAMPLE[..32].try_into().unwrap();
        let b = SAMPLE[32..64].try_into().unwrap();
        let winner = SAMPLE[64];
        let mut proof: [u8; 256] = SAMPLE[65..].try_into().unwrap();
        assert_eq!(verify(a, b, winner, &proof), Ok(()));
        assert_eq!(verify(a, b, 3 - winner, &proof), Err(BAD_PROOF));
        assert_eq!(verify(b, a, winner, &proof), Err(BAD_PROOF));
        assert_eq!(verify(&FR, b, winner, &proof), Err(BAD_PROOF));
        assert_eq!(verify(a, b, winner, &proof[..255]), Err(BAD_PROOF));
        proof[255] ^= 1;
        assert_eq!(verify(a, b, winner, &proof), Err(BAD_PROOF));
    }
}
