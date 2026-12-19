'use strict';

const assert = require('node:assert/strict');
const createParty = require('./party');

(async () => {
  let time = 1700000000000;
  const parties = new Map(), presence = new Map();
  const handler = createParty({
    parties, presence, readBody: async req => req.body,
    json: (_, status, data) => ({status, data}),
    persistParty: async () => {}, now: () => time
  });
  const a = 'a'.repeat(64), b = 'b'.repeat(64), e = 'e'.repeat(64);
  const call = (method, route, body, key) => handler(
    {method, body, headers: key ? {'x-shade-party':key} : {}},
    null, new URL('/v1/party' + route, 'http://localhost'));
  const post = (route, body, key) => call('POST', route, body, key);
  const get = (name, key) => call('GET', '/messages?nick=' + name, null, key);
  const online = () => {for (const name of ['alice','bob','eve']) presence.set(name,time);};
  online();
  for (const [name,key] of [['alice',a],['bob',b],['eve',e]]) {
    assert.equal((await post('/session',{name},key)).status,200);
  }
  assert.equal((await post('/session',{name:'alice'},e)).status,409);
  assert.equal((await post('/invite',{from:'alice',to:'bob'})).status,401);
  assert.equal((await post('/invite',{from:'alice',to:'bob'},a)).status,200);
  assert.equal((await post('/reply',{from:'alice',to:'bob',accept:true},e)).status,401);
  assert.equal((await post('/reply',{from:'alice',to:'bob',accept:true},b)).status,200);

  assert.equal((await post('/message',{name:'alice',to:'eve',text:'outside'},a)).status,403);
  assert.equal((await post('/message',{name:'alice',to:'bob',text:'spoof'},e)).status,401);
  assert.equal((await post('/message',{name:'alice',to:'bob',text:'Hello Bob!'},a)).status,200);
  assert.equal((await post('/message',{name:'alice',to:'bob',text:'spam'},a)).status,429);
  assert.equal((await get('alice',null)).status,401);
  assert.equal((await get('bob',a)).status,401);
  assert.equal((await get('eve',e)).status,403);
  const history = (await get('bob',b)).data.messages;
  assert.equal(history.length,1);
  assert.equal(history[0].text,'Hello Bob!');
  assert.equal(history[0].from,'alice');
  assert.equal(history[0].to,'bob');
  assert.deepEqual((await get('alice',a)).data.messages,history);
  assert.equal((await post('/message',{name:'bob',to:'alice',text:'Привет!'},b)).status,200);

  assert.equal((await post('/invite',{from:'alice',to:'eve'},a)).status,200);
  assert.equal((await post('/reply',{from:'alice',to:'eve',accept:true},e)).status,200);
  assert.deepEqual((await get('eve',e)).data.messages,[]);
  assert.equal((await post('/leave',{name:'bob'},a)).status,401);
  assert.equal((await post('/leave',{name:'bob'},b)).status,200);
  assert.equal((await get('bob',b)).status,403);
  assert.deepEqual((await get('alice',a)).data.messages,[]);
  time += 61000;
  online();
  assert.equal((await get('alice',a)).status,401);
  assert.equal((await post('/session',{name:'alice'},a)).status,200);
  assert.equal((await get('alice',a)).status,200);
  console.log('PASS: standalone chat session, delivery, private history, membership, spoof rejection, rate limit, leave and renewal');
})().catch(error => {console.error(error);process.exitCode=1;});