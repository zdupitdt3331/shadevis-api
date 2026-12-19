'use strict';

const assert = require('node:assert/strict');
const createParty = require('./party');

(async () => {
  let time = 1_000_000;
  let writes = 0;
  const parties = new Map(), presence = new Map();
  const handler = createParty({
    parties, presence, readBody: async req => req.body,
    json: (_, status, data) => ({status, data}),
    persistParty: async () => {writes++;}, now: () => time
  });
  const call = (method, route, body = {}) => handler({method, body}, null, new URL(route, 'http://localhost'));
  const post = (route, body) => call('POST', '/v1/party/' + route, body);
  const get = route => call('GET', '/v1/party' + route);
  const online = () => {for (const name of ['alice', 'bob', 'eve']) presence.set(name, time);};
  online();

  assert.equal((await post('invite', {from:'alice', to:'missing'})).status,403);
  assert.equal((await post('invite', {from:'alice', to:'bob'})).status,200);
  assert.deepEqual((await get('/invites?nick=bob')).data.invites,['alice']);
  assert.deepEqual((await get('/invites?name=bob')).data.invites,['alice']);
  assert.equal((await get('?nick=bob')).data.party,null);
  assert.equal((await get('?nick=bob')).data.pending[0].from,'alice');
  assert.equal((await post('reply', {from:'eve',to:'bob',accept:true})).status,404);
  assert.equal((await post('reply', {from:'alice',to:'bob',accept:false})).status,200);
  assert.deepEqual((await get('/invites?nick=bob')).data.invites,[]);
  assert.equal((await post('invite',{from:'alice',to:'bob'})).status,200);
  assert.equal((await post('reply',{from:'alice',to:'bob',accept:true})).status,200);
  assert.deepEqual((await get('?nick=bob')).data.party.members,['alice','bob']);
  assert.deepEqual((await get('?name=bob')).data,{party:'alice',members:['alice','bob'],pending:[],markers:{}});
  assert.equal((await post('marker',{name:'bob',x:10,y:64,z:-12})).status,200);
  assert.equal((await get('/markers?nick=alice')).data.markers[0].name,'bob');
  assert.equal((await post('marker',{name:'eve',x:0,y:0,z:0})).status,403);
  assert.equal((await post('marker',{name:'bob',x:'invalid',y:0,z:0})).status,400);
  assert.equal((await post('leave',{name:'bob'})).status,200);
  assert.deepEqual((await get('/markers?nick=alice')).data.markers,[]);
  assert.equal((await call('POST','/api/party/invite',{from:'alice',to:'eve'})).status,200);
  assert.equal((await call('POST','/api/party/answer',{nick:'eve',from:'alice',accept:true})).status,200);
  assert.equal((await get('?nick=eve')).data.party.id,'alice');
  assert.equal((await post('leave',{name:'alice'})).status,200);
  assert.equal((await get('?nick=eve')).data.party,null);

  assert.equal((await post('invite',{from:'alice',to:'bob'})).status,200);
  time += 121000;
  online();
  assert.deepEqual((await get('/invites?nick=bob')).data.invites,[]);
  assert.equal((await post('reply',{from:'alice',to:'bob',accept:true})).status,404);
  parties.get('alice').invites.set('bob','alice');
  assert.deepEqual((await get('/invites?nick=bob')).data.invites,['alice']);
  assert.equal((await post('reply',{from:'alice',to:'bob',accept:true})).status,200);
  assert.ok(writes > 0);
  console.log('PASS: standalone and legacy API invite, decline, accept, expiry, markers, leave, persistence');
})().catch(error => { console.error(error); process.exitCode = 1; });