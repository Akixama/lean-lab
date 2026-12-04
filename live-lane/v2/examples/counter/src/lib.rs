#![allow(unexpected_cfgs)]
use solana_program::{
    account_info::AccountInfo, entrypoint, entrypoint::ProgramResult, program_error::ProgramError,
    pubkey::Pubkey,
};
entrypoint!(apply);

fn transition(state: [u8; 8], action: [u8; 8]) -> Result<[u8; 8], ProgramError> {
    u64::from_le_bytes(state)
        .checked_add(u64::from_le_bytes(action))
        .map(u64::to_le_bytes)
        .ok_or(ProgramError::InvalidInstructionData)
}

fn apply(program: &Pubkey, accounts: &[AccountInfo], instruction: &[u8]) -> ProgramResult {
    let [scratch] = accounts else { return Err(ProgramError::InvalidInstructionData); };
    if scratch.owner != program || !scratch.is_writable {
        return Err(ProgramError::InvalidAccountData);
    }
    let change: [u8; 8] = instruction
        .try_into()
        .map_err(|_| ProgramError::InvalidInstructionData)?;
    let mut data = scratch.try_borrow_mut_data()?;
    let state: [u8; 8] = data
        .as_ref()
        .try_into()
        .map_err(|_| ProgramError::InvalidAccountData)?;
    data.copy_from_slice(&transition(state, change)?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn counter_is_checked() {
        assert_eq!(transition(2u64.to_le_bytes(), 3u64.to_le_bytes()), Ok(5u64.to_le_bytes()));
        assert!(transition(u64::MAX.to_le_bytes(), 1u64.to_le_bytes()).is_err());
    }
}
