#![allow(unexpected_cfgs)]
mod auction_proof;
mod app_lane;
use solana_program::{
    account_info::AccountInfo, entrypoint, entrypoint::ProgramResult,
    program_error::ProgramError, pubkey::Pubkey,
};
entrypoint!(process);

const MAGIC: &[u8; 8] = b"LLANE001";
const SIZE: usize = 220;
const WIN: [[usize; 3]; 8] = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
const BAD: ProgramError = ProgramError::InvalidInstructionData;

fn board_next(board: &[u8], cell: usize) -> Result<[u8; 9], ProgramError> {
    let mut out: [u8; 9] = board.try_into().map_err(|_| BAD)?;
    if cell >= 9 || out[cell] != 0 || out.iter().any(|&v| v > 2) ||
        WIN.iter().any(|[a,b,c]| out[*a] != 0 && out[*a] == out[*b] && out[*a] == out[*c]) {
        return Err(BAD);
    }
    let x = out.iter().filter(|&&v| v == 1).count();
    let o = out.iter().filter(|&&v| v == 2).count();
    out[cell] = if x == o { 1 } else if x == o + 1 { 2 } else { return Err(BAD) };
    Ok(out)
}

fn process(program: &Pubkey, accounts: &[AccountInfo], ix: &[u8]) -> ProgramResult {
    let (tag, args) = ix.split_first().ok_or(BAD)?;
    if matches!(tag, 16..=18) {
        return app_lane::process_app(program, accounts, *tag, args);
    }
    let state = accounts.first().ok_or(ProgramError::NotEnoughAccountKeys)?;
    if state.owner != program || !state.is_writable {
        return Err(ProgramError::InvalidAccountData);
    }
    let mut data = state.try_borrow_mut_data()?;
    match tag {
        // Scratch-only execution: the operator supplies the same nine bytes to both runtimes.
        // Scratch accounts cannot be interpreted as live game state.
        2 if data.len() == 9 && args.len() == 1 && accounts.len() == 1 => {
            let out = board_next(&data, args[0] as usize)?;
            data.copy_from_slice(&out);
        }
        0 if data.len() == SIZE && args.len() == 3 && data.iter().all(|&b| b == 0) => {
            let [threshold, operators, demo] = [args[0] as usize, args[1] as usize, args[2] as usize];
            if !state.is_signer || !(2..=3).contains(&operators) || threshold < 2 ||
                threshold > operators || demo != 0 || accounts.len() != operators + 3 {
                return Err(BAD);
            }
            // Player keys are fixed at initialization. Distinct operators cannot also be players.
            for (i, a) in accounts[1..].iter().enumerate() {
                if a.key == state.key || accounts[1..i+1].iter().any(|b| b.key == a.key) {
                    return Err(BAD);
                }
            }
            data[..8].copy_from_slice(MAGIC);
            data[8] = args[0]; data[9] = args[1];
            for (i, a) in accounts[1..].iter().enumerate() {
                data[10+i*32..42+i*32].copy_from_slice(a.key.as_ref());
            }
        }
        // [sequence, cell, next board] is covered by the outer Solana signatures.
        1 if data.len() == SIZE && &data[..8] == MAGIC && args.len() == 50 => {
            let (threshold, operators) = (data[8] as usize, data[9] as usize);
            if accounts.len() < 2 || accounts.len() > 2 + operators ||
                args[..8] != data[170..178] {
                return Err(ProgramError::Custom(1)); // stale or malformed
            }
            let sequence = u64::from_le_bytes(data[170..178].try_into().map_err(|_| BAD)?);
            let player = 10 + (sequence % 2) as usize * 32;
            if !accounts[1].is_signer || accounts[1].key.as_ref() != &data[player..player+32] {
                return Err(ProgramError::MissingRequiredSignature);
            }
            let mut mask = 0u8;
            for signer in &accounts[2..] {
                let index = (0..operators).find(|&i| signer.key.as_ref() == &data[74+i*32..106+i*32]);
                match index {
                    Some(i) if signer.is_signer && mask & (1 << i) == 0 => mask |= 1 << i,
                    _ => return Err(ProgramError::MissingRequiredSignature),
                }
            }
            if (mask.count_ones() as usize) < threshold { return Err(ProgramError::MissingRequiredSignature); }
            let next = board_next(&data[178..187], args[8] as usize)?;
            if next.as_slice() != &args[9..18] { return Err(ProgramError::Custom(2)); }
            data[170..178].copy_from_slice(&sequence.checked_add(1).ok_or(BAD)?.to_le_bytes());
            data[178..187].copy_from_slice(&next);
            data[187] = mask;
            data[188..220].copy_from_slice(&args[18..50]);
        }
        _ => return Err(BAD),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn alternates_and_stops() {
        let mut board = [0; 9];
        for cell in [0,3,1,4,2] { board = board_next(&board, cell).unwrap(); }
        assert_eq!(board, [1,1,1,2,2,0,0,0,0]);
        assert!(board_next(&board, 8).is_err());
        assert!(board_next(&[1,0,0,0,0,0,0,0,0], 0).is_err());
    }
    #[test]
    fn settlement_requires_player_quorum_and_current_sequence() {
        let program = Pubkey::new_unique();
        let keys: Vec<_> = (0..5).map(|_| Pubkey::new_unique()).collect();
        let state_key = Pubkey::new_unique();
        let mut lamports = 1;
        let mut state = [0; SIZE];
        let state_account = AccountInfo::new(&state_key, true, true, &mut lamports, &mut state, &program, false, 0);
        let mut accounts = vec![state_account.clone()];
        let sys = Pubkey::default();
        let mut other_lamports = [1;5];
        let mut other_data = [[0;0];5];
        for ((key, lamports), data) in keys.iter().zip(other_lamports.iter_mut()).zip(other_data.iter_mut()) {
            accounts.push(AccountInfo::new(key, true, false, lamports, data, &sys, false, 0));
        }
        process(&program, &accounts, &[0,2,3,0]).unwrap();
        let mut ix = [0;51];
        ix[0] = 1; ix[9] = 4; ix[14] = 1; ix[19] = 42;
        let before = state_account.try_borrow_data().unwrap().to_vec();
        let only_one = [accounts[0].clone(),accounts[1].clone(),accounts[3].clone()];
        assert_eq!(process(&program,&only_one,&ix),Err(ProgramError::MissingRequiredSignature));
        let duplicate = [accounts[0].clone(),accounts[1].clone(),accounts[3].clone(),accounts[3].clone()];
        assert_eq!(process(&program,&duplicate,&ix),Err(ProgramError::MissingRequiredSignature));
        let wrong_turn = [accounts[0].clone(),accounts[2].clone(),accounts[3].clone(),accounts[4].clone()];
        assert_eq!(process(&program,&wrong_turn,&ix),Err(ProgramError::MissingRequiredSignature));
        assert!(process(&program,&[accounts[0].clone()],&[2,4]).is_err());
        assert_eq!(&**state_account.try_borrow_data().unwrap(),before.as_slice());
        let quorum = [accounts[0].clone(),accounts[1].clone(),accounts[3].clone(),accounts[4].clone()];
        let mut wrong_board = ix;
        wrong_board[14] = 0;
        assert_eq!(process(&program,&quorum,&wrong_board),Err(ProgramError::Custom(2)));
        process(&program,&quorum,&ix).unwrap();
        let bytes = state_account.try_borrow_data().unwrap().to_vec();
        assert_eq!((bytes[170],bytes[182],bytes[187],bytes[188]),(1,1,3,42));
        assert_eq!(process(&program,&quorum,&ix),Err(ProgramError::Custom(1)));
        assert_eq!(&**state_account.try_borrow_data().unwrap(),bytes.as_slice());
    }

}
