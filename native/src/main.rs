use std::{io::{self, Read},str::FromStr,collections::BTreeMap};
use litesvm::LiteSVM;
use sha2::{Digest,Sha256};
use serde::Deserialize;
use serde_json::json;
use solana_account::Account;
use solana_address::Address;
use solana_instruction::{Instruction,account_meta::AccountMeta};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;

#[derive(Deserialize)] struct Request { binary:String, instruction:String, accounts:Vec<String> }
fn address(s:&str,program:Address)->Address {match s {"program"=>program,"system"=>Address::default(),_=>Address::from_str(s).unwrap_or_else(|_|Address::new_from_array(Sha256::digest(s.as_bytes()).into()))}}
fn run()->Result<(),Box<dyn std::error::Error>> {
 if std::env::args().any(|x|x=="--version") {println!("lean-lab-agave 0.1.0 / LiteSVM 0.18.2");return Ok(());}
 let mut input=String::new();io::stdin().read_to_string(&mut input)?;let req:Request=serde_json::from_str(&input)?;
 let program=Address::new_from_array(Sha256::digest(b"program-under-test").into());
 let mut svm=LiteSVM::new().with_sigverify(false);let payer=Keypair::new();svm.airdrop(&payer.pubkey(),1_000_000_000).map_err(|e|format!("Fee payer setup failed: {:?}",e.err))?;
 svm.add_program(program,&std::fs::read(&req.binary)?)?;
 let mut originals=BTreeMap::new();let mut order=vec![];let mut metas=vec![];
 for spec in &req.accounts {
  let p:Vec<&str>=spec.split(':').collect();if p.len()<4||p.len()>5{return Err("Invalid account specification".into());}
  let key=address(p[0],program);let flags=p.get(4).copied().unwrap_or("");
  // A program the runtime already holds (SPL Token, System) is passed as it is, never replaced.
  let builtin=svm.get_account(&key).map_or(false,|x|x.executable);
  if !originals.contains_key(&key)&&!builtin{let account=Account{lamports:p[2].parse()?,data:hex::decode(p[3])?,owner:address(p[1],program),..Default::default()};svm.set_account(key,account.clone())?;originals.insert(key,account);order.push((p[0].to_owned(),key));}
  metas.push(if flags.contains('w'){AccountMeta::new(key,flags.contains('s'))}else{AccountMeta::new_readonly(key,flags.contains('s'))});
 }
 let ix=Instruction{program_id:program,accounts:metas,data:hex::decode(&req.instruction)?};
 let mut message=Message::new(&[ix],Some(&payer.pubkey()));message.recent_blockhash=svm.latest_blockhash();let tx=Transaction::new_unsigned(message);
 let result=svm.send_transaction(tx);let (ok,error,meta)=match result{Ok(m)=>(true,None,m),Err(e)=>(false,Some(format!("{:?}",e.err)),e.meta)};
 let accounts:Vec<_>=order.iter().map(|(name,key)|match svm.get_account(key){
  Some(a)=>json!({"name":name,"exists":true,"lamports":a.lamports.to_string(),"data":hex::encode(a.data),"owner":a.owner.to_string()}),
  None=>json!({"name":name,"exists":false,"lamports":null,"data":null,"owner":null}),
 }).collect();
 // Keep full runtime logs for diagnosis; compare program-generated logs separately.
 let program_logs:Vec<_>=meta.logs.iter().filter_map(|s|s.strip_prefix("Program log: ")).collect();
 println!("{}",json!({"engine":"litesvm","version":"0.18.2","outcome":if ok{"success"}else{"rejected"},"error":error,"computeUnits":meta.compute_units_consumed,"logs":program_logs,"runtimeLogs":meta.logs,"accounts":accounts,"scope":"single instruction; signature verification disabled to supply explicit signer flags; separate fee payer excluded from account comparison"}));Ok(())
}
fn main(){if let Err(e)=run(){eprintln!("{e}");std::process::exit(2);}}
