use solana_program::{
    account_info::AccountInfo, entrypoint::ProgramResult, hash::hashv,
    program_error::ProgramError, pubkey::Pubkey,
};

const MAGIC: &[u8;8] = b"LLAPP002";
const SIZE: usize = 336;
const AUTH: usize = 52;
const OP: usize = 84;
const STATE: usize = 180;
const RECEIPT: usize = 276;
const BAD: ProgramError = ProgramError::InvalidInstructionData;

fn unique(accounts: &[AccountInfo]) -> bool {
    accounts.iter().enumerate().all(|(n,a)| accounts[..n].iter().all(|b| b.key != a.key))
}

pub fn process_app(program: &Pubkey, accounts: &[AccountInfo], tag:u8, args:&[u8]) -> ProgramResult {
    let app=accounts.first().ok_or(ProgramError::NotEnoughAccountKeys)?;
    if app.owner != program || !app.is_writable { return Err(ProgramError::InvalidAccountData); }
    let mut data=app.try_borrow_mut_data()?;
    if data.len()!=SIZE { return Err(ProgramError::InvalidAccountData); }
    if tag==16 {
        if args.len()<36 || &data[..8]==MAGIC || data.iter().any(|&b|b!=0) { return Err(BAD); }
        let (rule,threshold,n,len)=(args[0],args[1] as usize,args[2] as usize,args[3] as usize);
        if rule>1 || !(2..=3).contains(&n) || threshold<2 || threshold>n || !(1..=96).contains(&len) ||
            args.len()!=36+len || args[4..36].iter().all(|&b|b==0) ||
            accounts.len()!=2+n+if rule==1 {2}else{0} || !unique(accounts) {
            return Err(BAD);
        }
        if !app.is_signer || !accounts[1].is_signer { return Err(ProgramError::MissingRequiredSignature); }
        if rule==1 {
            let state=&args[36..];
            if state.len()!=65 || state[64]!=0 || state[..32].iter().all(|&b|b==0) ||
                state[32..64].iter().all(|&b|b==0) || state[..32]==state[32..64] {
                return Err(BAD);
            }
            if !accounts[2+n..].iter().all(|participant| participant.is_signer) {
                return Err(ProgramError::MissingRequiredSignature);
            }
        }
        data[..8].copy_from_slice(MAGIC);
        data[8..12].copy_from_slice(&args[..4]);
        data[20..52].copy_from_slice(&args[4..36]);
        data[AUTH..OP].copy_from_slice(accounts[1].key.as_ref());
        for i in 0..n { data[OP+i*32..OP+(i+1)*32].copy_from_slice(accounts[2+i].key.as_ref()); }
        data[STATE..STATE+len].copy_from_slice(&args[36..]);
        return Ok(());
    }

    if &data[..8]!=MAGIC || args.len()<8 || args[..8]!=data[12..20] { return Err(ProgramError::Custom(20)); }
    let (rule,threshold,n,len)=(data[8],data[9] as usize,data[10] as usize,data[11] as usize);
    if !(2..=3).contains(&n) || threshold<2 || threshold>n || !(1..=96).contains(&len) {
        return Err(ProgramError::InvalidAccountData);
    }
    let sequence=u64::from_le_bytes(data[12..20].try_into().map_err(|_|BAD)?);
    let next=sequence.checked_add(1).ok_or(BAD)?.to_le_bytes();
    match tag {
        17 if rule==0 && args.len()==8+len+32 => {
            if accounts.len()<2+threshold || accounts.len()>2+n || !unique(accounts) ||
                !accounts[1].is_signer || accounts[1].key.as_ref()!=&data[AUTH..OP] ||
                accounts[2..].iter().any(|a| !a.is_signer ||
                    !data[OP..OP+32*n].chunks_exact(32).any(|pk|pk==a.key.as_ref())) {
                return Err(ProgramError::MissingRequiredSignature);
            }
            if args[8+len..].iter().all(|&b|b==0) { return Err(BAD); }
            data[STATE..STATE+len].copy_from_slice(&args[8..8+len]);
            data[RECEIPT..RECEIPT+32].copy_from_slice(&args[8+len..]);
        }
        18 if rule==1 && len==65 && args.len()==8+1+256 && accounts.len()==1 => {
            if data[STATE+64]!=0 || !(1..=2).contains(&args[8]) { return Err(BAD); }
            let a:&[u8;32]=data[STATE..STATE+32].try_into().map_err(|_|BAD)?;
            let b:&[u8;32]=data[STATE+32..STATE+64].try_into().map_err(|_|BAD)?;
            crate::auction_proof::verify(a,b,args[8],&args[9..])?;
            let receipt=hashv(&[b"lean-lab-v2:proof-receipt",app.key.as_ref(),&args[..9],a,b,&args[9..]]);
            data[STATE+64]=args[8];
            data[RECEIPT..RECEIPT+32].copy_from_slice(receipt.as_ref());
        }
        _ => return Err(BAD),
    }
    data[12..20].copy_from_slice(&next);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generic_policy_and_proof_policy_are_distinct() {
        let program=Pubkey::new_unique();
        let keys:Vec<_>=(0..6).map(|_|Pubkey::new_unique()).collect();
        let mut app_data=[0;SIZE];
        let mut rent=1;
        let mut fake_rent=[1;5];
        let mut fake_data=[[0;0];5];
        let mut metas=vec![AccountInfo::new(&keys[0],true,true,&mut rent,&mut app_data,&program,false,0)];
        let system=Pubkey::default();
        for ((key,balance),bytes) in keys[1..].iter().zip(fake_rent.iter_mut()).zip(fake_data.iter_mut()) {
            metas.push(AccountInfo::new(key,true,false,balance,bytes,&system,false,0));
        }
        let mut init=vec![0,2,2,8];init.extend([9;32]);init.extend([0;8]);
        process_app(&program,&metas[..4],16,&init).unwrap();
        let mut seq_and_state=vec![0;8];seq_and_state.extend(5u64.to_le_bytes());seq_and_state.extend([8;32]);
        let duplicate=[metas[0].clone(),metas[1].clone(),metas[2].clone(),metas[2].clone()];
        assert!(process_app(&program,&duplicate,17,&seq_and_state).is_err());
        assert!(process_app(&program,&metas[..3],17,&seq_and_state).is_err());
        assert!(process_app(&program,&metas[..1],18,&[0;265]).is_err());
        assert_eq!(&metas[0].try_borrow_data().unwrap()[180..188],&[0;8]);
        process_app(&program,&metas[..4],17,&seq_and_state).unwrap();
        assert_eq!(&metas[0].try_borrow_data().unwrap()[180..188],&5u64.to_le_bytes());
        assert!(process_app(&program,&metas[..4],17,&seq_and_state).is_err());
    }
}
