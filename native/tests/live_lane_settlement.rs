// Run separately with LIVE_LANE_SBF set to the compiled settlement program.
use litesvm::LiteSVM;
use solana_account::Account;
use solana_instruction::{account_meta::AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;

#[test]
#[ignore = "requires a cargo build-sbf artifact in LIVE_LANE_SBF"]
fn signed_game_transaction_changes_state_only_once() {
    let bytes = std::fs::read(std::env::var("LIVE_LANE_SBF").unwrap()).unwrap();
    let mut svm = LiteSVM::new();
    let program = Keypair::new().pubkey();
    svm.add_program(program, &bytes).unwrap();
    let [payer, game, x, o, a, b] = std::array::from_fn(|_| Keypair::new());
    svm.airdrop(&payer.pubkey(), 1_000_000_000).unwrap();
    svm.set_account(game.pubkey(), Account {
        lamports: 10_000_000, data: vec![0;220], owner: program, ..Default::default()
    }).unwrap();
    let build = |instruction: Instruction, signers: &[&Keypair], bank: &LiteSVM| {
        Transaction::new(signers, Message::new(&[instruction], Some(&payer.pubkey())), bank.latest_blockhash())
    };
    let init = Instruction {program_id: program, data: vec![0,2,2,0], accounts: vec![
        AccountMeta::new(game.pubkey(),true), AccountMeta::new_readonly(x.pubkey(),false),
        AccountMeta::new_readonly(o.pubkey(),false), AccountMeta::new_readonly(a.pubkey(),false),
        AccountMeta::new_readonly(b.pubkey(),false)]};
    svm.send_transaction(build(init,&[&payer,&game],&svm)).unwrap();
    let original = svm.get_account(&game.pubkey()).unwrap().data;
    let mut data = vec![0;51];
    data[0]=1; data[9]=4; data[14]=1; data[19]=88;
    let mut apply = Instruction {program_id:program,data,accounts:vec![
        AccountMeta::new(game.pubkey(),false),AccountMeta::new_readonly(x.pubkey(),true),
        AccountMeta::new_readonly(a.pubkey(),true)]};
    assert!(svm.send_transaction(build(apply.clone(),&[&payer,&x,&a],&svm)).is_err());
    assert_eq!(svm.get_account(&game.pubkey()).unwrap().data,original);
    apply.accounts.push(AccountMeta::new_readonly(b.pubkey(),true));
    svm.send_transaction(build(apply.clone(),&[&payer,&x,&a,&b],&svm)).unwrap();
    let after = svm.get_account(&game.pubkey()).unwrap().data;
    assert_eq!((after[170],after[182],after[187],after[188]), (1,1,3,88));
    // A changed digest creates a distinct signature while retaining the stale sequence.
    apply.data[19] ^= 1;
    assert!(svm.send_transaction(build(apply,&[&payer,&x,&a,&b],&svm)).is_err());
    assert_eq!(svm.get_account(&game.pubkey()).unwrap().data,after);
}
