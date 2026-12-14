const assert = require('node:assert/strict');
const handler = require('./social')({
  authAccount:async r=>r.account, readBody:async r=>r.body,
  json:(_,code,data)=>({code,data})
});
const call=(name,path,body={},key)=>handler({method:'POST',account:name?{nick:name}:null,body,headers:{'x-shade-social':key}},null,'/v1/social/'+path);
(async()=>{
  assert.equal((await call(null,'launch')).code,401);
  const clients={};
  for(const name of ['alice','bob','eve','tom']){
    const {key}=(await call(name,'launch')).data;
    clients[name]=(path,body)=>call(null,path,body,key);
    await clients[name]('sync',{state:'menu'});
  }
  const {alice,bob,eve,tom}=clients;
  await call('anna','launcher');
  await alice('sync',{state:'server',server:'play.example.org',friends:['bob']});
  let snap=(await bob('sync',{friends:['alice','anna','eve']})).data;
  assert.equal(snap.activity.alice.server,'play.example.org');
  assert.equal(snap.activity.anna.state,'launcher');
  assert.equal(snap.activity.eve.state,'menu');
  assert.equal((await eve('sync',{friends:['alice']})).data.activity.alice.server,'');
  assert.equal((await alice('invite',{to:'bob'})).code,200);
  assert.equal((await bob('sync')).data.invite,'alice');
  assert.equal((await bob('reply',{to:'alice',accept:false})).code,200);
  assert.equal((await bob('sync')).data.invite,'');
  for(const [name,client] of [['bob',bob],['tom',tom]]){
    await alice('invite',{to:name});
    assert.equal((await client('reply',{to:'alice',accept:true})).code,200);
  }
  assert.equal((await alice('message',{to:'bob',text:'Привет'})).code,200);
  assert.equal((await bob('sync')).data.messages[0].text,'Привет');
  assert.equal((await tom('sync')).data.messages.length,0);
  assert.equal((await eve('message',{to:'bob',text:'test'})).code,403);
  await alice('marker',{x:1,y:2,z:3});
  assert.equal((await bob('sync')).data.markers.length,1);
  await bob('leave');
  assert.equal((await bob('sync')).data.party,'');
  console.log('Social integration checks passed');
})().catch(err=>{console.error(err);process.exitCode=1});
