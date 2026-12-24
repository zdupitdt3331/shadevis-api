'use strict';
const {randomBytes, createHash}=require('node:crypto');
const ALPHABET='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const TTL=600000, LIMIT=16, MAX_CODES=4096, MAX_BUCKETS=8192;
const digest=s=>createHash('sha256').update(s).digest('hex');
const normalize=s=>{
  if(typeof s!=='string'||s.length>32||!(/^[a-zA-Z2-9 -]+$/.test(s)))return '';
  const n=s.replace(/[ -]/g,'').toUpperCase();
  return n.length===12&&[...n].every(c=>ALPHABET.includes(c))?n:'';
};
const failure=(status,error)=>({status,error});
module.exports=({now=Date.now}={})=>{
  const codes=new Map(), forParty=new Map(), buckets=new Map();
  const drop=k=>{
    const t=codes.get(k);
    if(!t)return;
    codes.delete(k);if(forParty.get(t.party)===k)forParty.delete(t.party);
  };
  const revoke=party=>{const k=forParty.get(party);if(k)drop(k);};
  const prune=t=>{
    for(const [k,v] of codes)if(v.expires<=t)drop(k);
    for(const [k,v] of buckets)if(v.until<=t)buckets.delete(k);
  };
  function allowed(actor,op){
    const t=now();
    if(buckets.size>=MAX_BUCKETS)prune(t);
    const k=actor+'|'+op;
    let rate=buckets.get(k);
    if(rate&&rate.until<=t){buckets.delete(k);rate=null;}
    if(!rate&&buckets.size>=MAX_BUCKETS)return false;
    if(!rate){rate={until:t+60000,count:0};buckets.set(k,rate);}
    if(rate.count>=(op==='issue'?5:10))return false;
    rate.count++;
    return true;
  }
  function issue(party,leader,partyId,session){
    const t=now();prune(t);
    if(party.members.size>=LIMIT)return failure(409,'party_full');
    if(codes.size>=MAX_CODES&&!forParty.has(party))return failure(503,'relay_unavailable');
    for(let i=0;i<8;i++){
      const code=Array.from(randomBytes(12),v=>ALPHABET[v&31]).join('');
      const k=digest(code);
      if(codes.has(k))continue;
      revoke(party);
      codes.set(k,{party,leader,partyId,session,expires:t+TTL});forParty.set(party,k);
      return {status:200,data:{partyId,code:code.match(/.{4}/g).join('-'),expiresIn:TTL/1000}};
    }
    return failure(503,'relay_unavailable');
  }
  // Resolve and apply within one synchronous turn: no async gap between checking,
  // membership change and one-use consumption. Only the authoritative host mutates membership.
  function join(input,actor,locate,apply){
    const n=normalize(input);
    if(!n)return failure(400,'invalid_format');
    if(locate(actor))return failure(409,'already_in_party');
    const k=digest(n),ticket=codes.get(k);
    if(!ticket||ticket.expires<=now()){drop(k);return failure(410,'invalid_or_expired');}
    const current=locate(ticket.leader);
    if(!current||current.party!==ticket.party||current.leader!==ticket.leader||
       current.id!==ticket.partyId||current.session!==ticket.session){
      drop(k);return failure(410,'invalid_or_expired');
    }
    if(ticket.party.members.size>=LIMIT)return failure(409,'party_full');
    apply(ticket.party);
    drop(k);
    return {status:200,data:{partyId:ticket.partyId}};
  }
  return {issue,join,allowed,revoke,prune};
};
