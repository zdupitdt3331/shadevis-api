'use strict';
const {randomUUID} = require('node:crypto');
const createPartyCodes = require('./invite-codes');
const nick = value => String(value || '').trim().toLowerCase().slice(0, 32);

module.exports = ({authAccount, readBody, json, clock=Date.now, codeSecurity}) => {
  const keys = new Map(), online = new Map(), invites = new Map(), groups = new Map();
  let seq = 0;
  const codes = createPartyCodes({now:clock,security:codeSecurity});
  const leaderOf = group => group.members.values().next().value;
  const leave = name => {
    const group = groups.get(name);
    if (!group) return;
    if (leaderOf(group)===name || group.members.size<3) codes.revoke(group);
    group.members.delete(name);
    groups.delete(name);
    group.messages = group.messages.filter(m => m.from !== name && m.to !== name);
    if (group.members.size < 2) for (const other of group.members) groups.delete(other);
  };
  setInterval(() => {
    const now = clock();
    codes.prune(now);
    for (const [k,v] of keys) if (now > v.until) keys.delete(k);
    for (const [n,v] of invites) if (now > v.until) invites.delete(n);
    for (const [n,v] of online) if (now - v.at > 120000) { online.delete(n); leave(n); }
  }, 30000).unref();

  return async (req, res, route) => {
    const fail = (code,error=code) => json(res, code, {error});
    const ok = data => json(res, 200, data || {ok:true});
    if (req.method !== 'POST') return fail(405);
    if (route === '/v1/social/launch' || route === '/v1/social/launcher') {
      const account = await authAccount(req);
      if (!account) return fail(401);
      const name = nick(account.nick);
      if (route.endsWith('/launcher')) {
        online.set(name, {at:clock(), state:'launcher', friends:new Set()});
        return ok();
      }
      const key = randomUUID();
      keys.set(key, {name, until:clock()+86400000});
      return ok({key,name});
    }
    const session = keys.get(req.headers['x-shade-social']);
    if (!session || session.until < clock()) return fail(401);
    const me = session.name;
    const body = await readBody(req);
    const now = clock(), to = nick(body.to);
    const group = groups.get(me);
    if (route === '/v1/social/sync') {
      const friends = new Set((Array.isArray(body.friends) ? body.friends : []).slice(0,500).map(nick));
      const state = ['menu','single','server'].includes(body.state) ? body.state : 'menu';
      const server = state === 'server' ? String(body.server || '').slice(0,128) : '';
      online.set(me,{at:now, state, server, friends});
      const activity = Object.create(null);
      for (const friend of friends) {
        const p = online.get(friend);
        if (!p || now-p.at > 45000) continue;
        activity[friend] = {state:p.state, server:p.friends.has(me) ? p.server : ''};
      }
      const invite = invites.get(me);
      return ok({activity, invite:invite && invite.until > now ? invite.from : '',
        party:group?.id || '', members:group ? [...group.members] : [],
        markers:group?.markers.filter(m => now-m.at < 300000) || [],
        messages:group?.messages.filter(m => (m.from===me || m.to===me) && now-m.at<3600000) || []});
    }
    if (route === '/v1/social/codes/issue' || route === '/v1/social/codes/join') {
      const issue = route.endsWith('/issue');
      if (!codes.allowed('launcher:'+me,issue?'issue':'join',req)) return fail(429,'too_many_requests');
      let outcome;
      if (issue) {
        if (group && leaderOf(group)!==me) return fail(403,'leader_only');
        const party = group || {id:randomUUID(),members:new Set([me]),markers:[],messages:[]};
        outcome = codes.issue(party,me,party.id,null);
        if (outcome.status===200&&!group) groups.set(me,party);
      } else {
        outcome = codes.join(body?.code,me,actor=>{
          const p=groups.get(actor);return p?{party:p,leader:leaderOf(p),id:p.id,session:null}:null;
        },party=>{party.members.add(me);groups.set(me,party);invites.delete(me);});
      }
      return outcome.status===200?ok(outcome.data):fail(outcome.status,outcome.error);
    }
    if (route === '/v1/social/invite') {
      if (!to || me===to || !online.has(to) || now-online.get(to).at>45000 || online.get(to).state==='launcher') return fail(404);
      if (group?.members.has(to)) return fail(409);
      invites.set(to,{from:me,until:now+120000});
      return ok();
    }
    if (route === '/v1/social/reply') {
      const invite = invites.get(me);
      if (!invite || invite.from!==to || invite.until<now) return fail(409);
      invites.delete(me);
      if (body.accept === true) {
        let target = groups.get(to);
        if (target && target===group) return ok();
        leave(me);
        target ||= {id:randomUUID(), members:new Set([to]), markers:[], messages:[]};
        target.members.add(me);
        groups.set(me,target); groups.set(to,target);
      }
      return ok();
    }
    if (!group) return fail(403);
    if (route === '/v1/social/leave') { leave(me); return ok(); }
    if (route === '/v1/social/marker') {
      const {x,y,z} = body;
      if (![x,y,z].every(Number.isFinite)) return fail(400);
      group.markers.push({name:me,x,y,z,at:now});
      if (group.markers.length>50) group.markers.shift();
      return ok();
    }
    if (route === '/v1/social/message') {
      if (me===to || !group.members.has(to)) return fail(403);
      const text = String(body.text || '').trim().replace(/[\x00-\x1f§]/g,'');
      if (!text || text.length>180) return fail(400);
      if (now-(session.sent || 0)<400) return fail(429);
      session.sent = now;
      group.messages.push({id:++seq,from:me,to,text,at:now});
      if (group.messages.length>200) group.messages.shift();
      return ok();
    }
    return fail(404);
  };
};
