'use strict';

const {createHash, timingSafeEqual} = require('node:crypto');

const INVITE_TTL = 120000;
const MARKER_TTL = 300000;
const PRESENCE_TTL = 45000;
const CHAT_TTL = 60000;
const MESSAGE_TTL = 3600000;
const normalize = value => String(value || '').trim().toLowerCase().slice(0, 32);

module.exports = ({parties, presence, readBody, json, persistParty, ensurePersistence, now = Date.now}) => {
  const fresh = name => presence.has(name) && now() - presence.get(name) <= PRESENCE_TTL;
  const partyOf = name => {
    for (const [leader, party] of parties) {
      if (leader === name || party.members.has(name)) return {leader, party};
    }
    return null;
  };
  const partyView = group => group === null ? null : {
    id: group.leader, leader: group.leader, members: [...group.party.members]
  };
  // Each standalone installation claims a short-lived session using a random key.
  // Legacy public party reads never expose this key or any chat messages.
  const sessions = new Map(), messages = new WeakMap();
  let lastMessageId = 0, nextSweep = 0;
  const keyHash = req => {
    const key = req.headers?.['x-shade-party'];
    return typeof key === 'string' && /^[a-f0-9]{64}$/.test(key)
      ? createHash('sha256').update(key).digest() : null;
  };
  const authorized = (req, name) => {
    const session = sessions.get(name), hash = keyHash(req);
    return session && session.until > now() && hash && timingSafeEqual(session.hash, hash)
      ? session : null;
  };
  const mayAct = (req, name) => {
    const session = sessions.get(name);
    return !session || session.until <= now() || authorized(req, name) !== null;
  };
  const chatHistory = party => (messages.get(party) || [])
    .filter(message => now() - message.at < MESSAGE_TTL);
  let saving = Promise.resolve();
  const save = () => {
    saving = saving.catch(() => {}).then(() => persistParty());
    return saving;
  };
  const fail = (res, code, error) => json(res, code, {error});
  const ok = (res, data = {ok: true}) => json(res, 200, data);

  function cleanup() {
    let changed = false;
    for (const party of parties.values()) {
      for (const [to, value] of party.invites) {
        const invite = typeof value === 'string' ? {from: value, at: now()} : value;
        if (!invite || typeof invite.from !== 'string' || !Number.isFinite(invite.at)
            || now() - invite.at > INVITE_TTL || !fresh(invite.from)) {
          party.invites.delete(to);
          changed = true;
        } else if (invite !== value) {
          party.invites.set(to, invite);
          changed = true;
        }
      }
      for (const [key, marker] of party.markers) {
        if (marker && Number.isFinite(marker.at) && now() - marker.at > MARKER_TTL) {
          party.markers.delete(key);
          changed = true;
        }
      }
    }
    return changed;
  }

  return async (req, res, url) => {
    const route = url.pathname;
    const action = route.replace(/^\/(?:api|v1)\/party\/?/, '');
    if (ensurePersistence) await ensurePersistence();
    if (cleanup()) await save();
    if (now() >= nextSweep) {
      nextSweep = now() + CHAT_TTL;
      for (const [name, session] of sessions) if (session.until <= now()) sessions.delete(name);
    }

    if (req.method === 'GET') {
      const name = normalize(url.searchParams.get('nick') || url.searchParams.get('name'));
      if (!name) return fail(res, 400, 'nick required');
      const group = partyOf(name);
      const pending = [];
      for (const [leader, party] of parties) {
        const invite = party.invites.get(name);
        if (invite) pending.push({from: invite.from, leader});
      }
      if (action === 'messages') {
        if (!authorized(req, name)) return fail(res, 401, 'chat_session_required');
        if (!group || !fresh(name)) return fail(res, 403, 'not in party');
        return ok(res, {party: group.leader, messages: chatHistory(group.party)
          .filter(message => message.from === name || message.to === name)});
      }
      if (action === 'invites') return ok(res, {invites: pending.map(invite => invite.from)});
      if (action === 'markers') {
        return ok(res, {markers: group ? [...group.party.markers].map(([key, marker]) => ({
          ...marker, name: marker.name || key
        })) : []});
      }
      if (action === '') {
        const party = partyView(group);
        const members = party ? party.members : [];
        return ok(res, {
          party: url.searchParams.has('nick') ? party : (party ? party.id : null),
          members, pending,
          markers: group ? Object.fromEntries(group.party.markers) : {}
        });
      }
      return fail(res, 404, 'unknown party route');
    }

    if (req.method !== 'POST') return fail(res, 405, 'method not allowed');
    const body = await readBody(req);
    if (action === 'session') {
      const name = normalize(body.name || body.nick);
      const hash = keyHash(req);
      if (!name || !hash) return fail(res, 400, 'bad chat session');
      if (!fresh(name)) return fail(res, 403, 'player_no_mod');
      const existing = sessions.get(name);
      if (existing && existing.until > now() && !timingSafeEqual(existing.hash, hash)) {
        return fail(res, 409, 'nick_session_active');
      }
      sessions.set(name, {hash, until: now() + CHAT_TTL, sentAt: existing?.sentAt});
      return ok(res, {ok:true, ttl:CHAT_TTL});
    }

    if (action === 'message') {
      const name = normalize(body.name || body.nick), to = normalize(body.to);
      const session = authorized(req, name);
      if (!session) return fail(res, 401, 'chat_session_required');
      const group = partyOf(name);
      if (!group || name === to || !group.party.members.has(to) || !fresh(name)) {
        return fail(res, 403, 'not in party');
      }
      const text = typeof body.text === 'string' ? body.text.replace(/[\x00-\x1f\x7f§]/g, '').trim() : '';
      if (!text || text.length > 180) return fail(res, 400, 'bad message');
      if (session.sentAt != null && now() - session.sentAt < 400) return fail(res, 429, 'rate limited');
      session.sentAt = now();
      lastMessageId = Math.max(lastMessageId + 1, now() * 1000);
      const message = {id:lastMessageId, from:name, to, text, at:now()};
      const history = chatHistory(group.party);
      history.push(message);
      messages.set(group.party, history.slice(-200));
      return ok(res, {ok:true, message});
    }

    if (action === 'invite') {
      const from = normalize(body.from), to = normalize(body.to);
      if (!from || !to || from === to) return fail(res, 400, 'bad invite');
      if (!mayAct(req, from)) return fail(res, 401, 'chat_session_required');
      if (!fresh(from)) return fail(res, 403, 'inviter_no_mod');
      if (!fresh(to)) return fail(res, 403, 'target_no_mod');
      if (partyOf(to)) return fail(res, 409, 'target already in party');
      let group = partyOf(from);
      if (!group) {
        group = {leader: from, party: {members: new Set([from]), invites: new Map(), markers: new Map()}};
        parties.set(group.leader, group.party);
      }
      group.party.invites.set(to, {from, at: now()});
      await save();
      return ok(res, {ok: true, leader: group.leader, members: [...group.party.members]});
    }

    if (action === 'reply' || action === 'answer') {
      const from = normalize(body.from), to = normalize(body.to || body.nick);
      if (!from || !to || from === to || typeof body.accept !== 'boolean') return fail(res, 400, 'bad answer');
      const group = partyOf(from);
      const invite = group && group.party.invites.get(to);
      if (!invite || invite.from !== from) return fail(res, 404, 'invite not found');
      if (!mayAct(req, to)) return fail(res, 401, 'chat_session_required');
      if (!fresh(from) || !fresh(to)) return fail(res, 403, 'player_no_mod');
      if (body.accept && partyOf(to)) return fail(res, 409, 'target already in party');
      group.party.invites.delete(to);
      if (body.accept) {
        group.party.members.add(to);
        for (const party of parties.values()) party.invites.delete(to);
      }
      await save();
      return ok(res, {ok: true, joined: body.accept, declined: !body.accept,
        party: body.accept ? partyView(group) : null});
    }

    const name = normalize(body.name || body.nick);
    if (!name) return fail(res, 400, 'nick required');
    const group = partyOf(name);
    if (!mayAct(req, name)) return fail(res, 401, 'chat_session_required');
    if (action === 'leave') {
      if (group) {
        if (group.leader === name) parties.delete(group.leader);
        else {
          group.party.members.delete(name);
          messages.set(group.party, chatHistory(group.party).filter(message => message.from !== name && message.to !== name));
          group.party.markers.delete(name);
          for (const [to, invite] of group.party.invites) {
            if (invite.from === name) group.party.invites.delete(to);
          }
        }
        await save();
      }
      return ok(res);
    }
    if (action === 'marker') {
      if (!group) return fail(res, 403, 'not in party');
      if (body.clear) group.party.markers.delete(name);
      else {
        const x = Number(body.x), y = Number(body.y), z = Number(body.z);
        if (![x, y, z].every(Number.isFinite)) return fail(res, 400, 'bad marker');
        group.party.markers.set(name, {name, x, y, z, dim: String(body.dim || ''), at: now()});
      }
      await save();
      return ok(res);
    }
    return fail(res, 404, 'unknown party route');
  };
};