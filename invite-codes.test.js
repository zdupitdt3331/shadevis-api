'use strict';
// Exact deployed party.js + social.js factories. Fake stand-alone sessions and launcher auth
// are injected only in this test; no server.js initialization, network, database or production credentials.
const assert=require('node:assert/strict');
const createParty=require('./party'),createSocial=require('./social');
let n=0;const eq=(a,b)=>{assert.deepEqual(a,b);n++};const yes=v=>{assert.ok(v);n++};
const json=(_,status,data)=>({status,data});
async function standalone(){
  let time=1700000000000,writes=0;
  const parties=new Map(),presence=new Map();
  const names=['alice','bob','eve','fiona','den','carl','gary','hank','ian','jack','kate','lee','mona','nate','opal','pat','quinn','rita','sam','ted'];
  const keys=new Map(names.map((name,i)=>[name,(i+1).toString(16).padStart(64,'0')]));
  const handler=createParty({parties,presence,readBody:async req=>req.body,json,persistParty:async()=>{writes++;},now:()=>time});
  const call=(name,action,body={},key=keys.get(name),path='/v1/party/')=>handler({method:'POST',body:{name,...body},headers:{'x-shade-party':key,'x-forwarded-for':'203.0.113.'+(names.indexOf(name)+1)}},null,new URL(path+action,'http://fixture.invalid'));
  const get=(name,action='')=>handler({method:'GET',headers:{'x-shade-party':keys.get(name)}},null,new URL('/v1/party'+action+'?nick='+name,'http://fixture.invalid'));
  async function ready(){for(const a of names){presence.set(a,time);eq((await call(a,'session')).status,200);}}
  await ready();
  eq((await call('alice','codes/issue',{},'')).status,401);
  eq((await call('alice','codes/issue',{},keys.get('bob'))).status,401);
  eq((await call('alice','codes/issue',{name:'bob'},keys.get('alice'))).status,401);
  let a=await call('alice','codes/issue');eq(a.status,200);eq(a.data.partyId,'alice');eq(a.data.expiresIn,600);yes(/^[0-9]{8}$/.test(a.data.code));
  eq((await get('alice')).data.members,['alice']);eq((await get('bob')).data.party,null);
  let b=await call('alice','codes/issue');yes(a.data.code!==b.data.code);
  eq((await call('bob','codes/join',{code:a.data.code})).status,410);
  eq((await call('bob','codes/join',{code:b.data.code.slice(0,4)+' '+b.data.code.slice(4)})).status,200);
  eq((await get('bob')).data.party,{id:'alice',leader:'alice',members:['alice','bob']});
  eq((await call('eve','codes/join',{code:b.data.code})).status,410);
  eq((await call('bob','codes/issue')).data.error,'leader_only');
  eq((await call('bob','codes/join',{code:b.data.code})).data.error,'already_in_party');
  eq((await call('alice','message',{to:'bob',text:'Hi'})).status,200);
  eq((await get('bob','/messages')).data.messages[0].text,'Hi');
  eq((await call('alice','marker',{x:1,y:64,z:-1})).status,200);
  eq((await get('bob','/markers')).data.markers[0].name,'alice');
  const c=await call('alice','codes/issue');const race=await Promise.all([call('eve','codes/join',{code:c.data.code}),call('fiona','codes/join',{code:c.data.code})]);eq(race.map(r=>r.status).sort(),[200,410]);
  const d=await call('alice','codes/issue');time+=600001;await ready();
  eq((await call('den','codes/join',{code:d.data.code})).data.error,'invalid_or_expired');
  const e=await call('alice','codes/issue');eq((await call('alice','leave')).status,200);
  const a2=await call('alice','codes/issue');eq(a2.status,200);eq((await call('den','codes/join',{code:e.data.code})).status,410);
  eq((await call('den','codes/join',{code:'１２３４５６７８'})).status,400);
  const key2='0'.repeat(64);time+=61000;presence.set('alice',time);presence.set('den',time);
  eq((await call('alice','session',{},key2)).status,200);eq((await call('den','session')).status,200);
  eq((await call('den','codes/join',{code:a2.data.code})).status,410);
  for(let i=0;i<5;i++)eq((await call('alice','codes/issue',{},key2)).status,200);
  eq((await call('alice','codes/issue',{},key2)).status,429);
  eq((await call('gary','codes/issue',{},keys.get('gary'))).status,401);
  // Fill the existing party object using the already-authorized ordinary route; code capacity must be enforced.
  time+=60001;keys.set('alice',key2);await ready();
  for(const name of names.filter(a=>a!=='alice').slice(0,15)){eq((await call('alice','invite',{from:'alice',to:name})).status,200);eq((await call(name,'reply',{from:'alice',to:name,accept:true})).status,200);}
  eq((await get('alice')).data.members.length,16);eq((await call('alice','codes/issue')).data.error,'party_full');
  yes(writes>0);
}
async function launcher(){
 let time=1800000000000;
 const handler=createSocial({authAccount:async r=>r.account,readBody:async r=>r.body,json,clock:()=>time});
 const ips=new Map();const call=(action,body={},key,account=null)=>handler({method:'POST',body,account,headers:{'x-shade-social':key,'x-forwarded-for':ips.get(key)||'198.51.100.1'}},null,'/v1/social/'+action);
 const clients={};for(const name of ['alice','bob','eve','fiona','den']){
  const k=(await call('launch',{},null,{nick:name})).data.key;
  ips.set(k,'198.51.100.'+(ips.size+2)); clients[name]=(a,b)=>call(a,b,k); await clients[name]('sync',{state:'menu'});
 }
 const {alice,bob,eve,fiona,den}=clients;
 eq((await call('codes/issue')).status,401);
 eq((await alice('codes/issue')).status,200);
 const a=await alice('codes/issue');eq(a.status,200);eq(a.data.expiresIn,600);
 eq((await bob('codes/join',{code:a.data.code})).status,200);
 const snap=(await bob('sync')).data;eq(snap.party,a.data.partyId);eq(snap.members,['alice','bob']);
 eq((await eve('codes/join',{code:a.data.code})).status,410);
 eq((await bob('codes/issue',{name:'alice'})).status,403);
 eq((await bob('message',{to:'alice',text:'Hi'})).status,200);
 eq((await alice('sync')).data.messages[0].text,'Hi');
 eq((await alice('marker',{x:10,y:64,z:-1})).status,200);
 eq((await bob('sync')).data.markers.length,1);
 const b=await alice('codes/issue');yes(b.data.code!==a.data.code);
 const race=await Promise.all([eve('codes/join',{code:b.data.code}),fiona('codes/join',{code:b.data.code})]);eq(race.map(r=>r.status).sort(),[200,410]);
 const c=await alice('codes/issue');eq((await alice('leave')).status,200);
 eq((await den('codes/join',{code:c.data.code})).status,410);
 const d=await bob('codes/issue');eq(d.status,200);eq(d.data.partyId,a.data.partyId);
 time+=600001;eq((await den('codes/join',{code:d.data.code})).status,410);
 for(let i=0;i<4;i++)eq((await den('codes/join',{code:'12345678'})).status,410);
 eq((await den('codes/join',{code:'12345678'})).status,429);
}
(async()=>{await standalone();await launcher();console.log(n+' invitation-code assertions passed through real Render party/social modules. No production state touched.');})().catch(err=>{console.error(err);process.exitCode=1;});
