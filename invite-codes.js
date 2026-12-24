'use strict';
const {createSecurity,normalize}=require('./party-code-security');
const TTL=600000,LIMIT=16,MAX_CODES=240;
const failure=(status,error)=>({status,error});
module.exports=({now=Date.now,security=createSecurity({now})}={})=>{
  const codes=new Map(), forParty=new Map();
  const drop=k=>{
    const t=codes.get(k);
    if(!t)return;
    codes.delete(k);if(forParty.get(t.party)===k)forParty.delete(t.party);
  };
  const revoke=party=>{const k=forParty.get(party);if(k)drop(k);};
  const prune=t=>{
    for(const [k,v] of codes)if(v.expires<=t)drop(k);
    security.prune(t);
  };
  function issue(party,leader,partyId,session){
    const t=now();prune(t);
    if(party.members.size>=LIMIT)return failure(409,'party_full');
    if(codes.size>=MAX_CODES&&!forParty.has(party))return failure(503,'relay_unavailable');
    const ticket=security.reserve();
    if(!ticket)return failure(429,'too_many_requests');
    revoke(party);
    codes.set(ticket.key,{party,leader,partyId,session,expires:ticket.expires});
    forParty.set(party,ticket.key);
    return {status:200,data:{partyId,code:ticket.code,expiresIn:TTL/1000}};
  }
  // Resolve and apply within one synchronous turn: no async gap between checking,
  // membership change and one-use consumption. Only the authoritative host mutates membership.
  function join(input,actor,locate,apply){
    const n=normalize(input);
    if(!n)return failure(400,'invalid_format');
    if(locate(actor))return failure(409,'already_in_party');
    const k=security.codeKey(n),ticket=codes.get(k);
    if(!ticket||ticket.expires<=now()){drop(k);return failure(410,'invalid_or_expired');}
    const current=locate(ticket.leader);
    if(!current||current.party!==ticket.party||current.leader!==ticket.leader||
       current.id!==ticket.partyId||current.session!==ticket.session){
      drop(k);return failure(410,'invalid_or_expired');
    }
    // A stranger gets no flag indicating that a valid ticket points to a full group.
    if(ticket.party.members.size>=LIMIT)return failure(410,'invalid_or_expired');
    apply(ticket.party);drop(k);
    return {status:200,data:{partyId:ticket.partyId}};
  }
  return {issue,join,allowed:security.allowed,revoke,prune};
};
