'use strict';
const assert=require('node:assert/strict');
const {normalize,networkOf,createSecurity}=require('./party-code-security');
const createCodes=require('./invite-codes');
let n=0;const eq=(a,b)=>{assert.deepEqual(a,b);n++};const yes=v=>{assert.ok(v);n++};
const request=(ip,claimed='')=>({headers:{'x-forwarded-for':claimed?claimed+', '+ip:ip},socket:{remoteAddress:'192.0.2.1'}});
for(const value of ['00000000','00000001','01234567','99999999'])eq(normalize(value),value);
eq(normalize('0000-0001'),'00000001');eq(normalize('0000 0001'),'00000001');
for(const value of [0,12345678,null,{},'','1234567','123456789','12345678\n',' 12345678','12345678 ','1234--5678','1234\t5678','１２３４５６７８','١٢٣٤٥٦٧٨','ABCD-EFGH-2345','1e123456','123-45678'])eq(normalize(value),'');
eq(networkOf(request('198.51.100.4','192.0.2.5')),'198.51.100.4');
eq(networkOf(request('bad','192.0.2.5')),'192.0.2.1');
eq(networkOf(request('::ffff:198.51.100.4')),'198.51.100.4');
eq(networkOf(request('2001:0db8:0:1:aaaa:bbbb:cccc:dddd')),'2001:db8:0:1::/64');
eq(networkOf(request('2001:db8:0:1::a')),'2001:db8:0:1::/64');
eq(networkOf({headers:{'x-forwarded-for':['127.0.0.1']},socket:{remoteAddress:'bad'}}),'unknown');
let t=1_000_000;let seq=[0,0,1,1,2,2,3],at=0;
const security=createSecurity({now:()=>t,number:()=>seq[at++]??8});
const alpha=createCodes({now:()=>t,security}),beta=createCodes({now:()=>t,security});
const a={members:new Set(['A'])},b={members:new Set(['B'])},group1={party:a,leader:'A',id:'a',session:null},group2={party:b,leader:'B',id:'b',session:null};
const locate=p=>p==='A'?group1:p==='B'?group2:null;
const x=alpha.issue(a,'A','a',null);eq(x.data.code,'00000000');
const y=beta.issue(b,'B','b',null);eq(y.data.code,'00000001'); // global collision rejected.
eq(alpha.join(y.data.code,'D',locate,()=>{}).status,410);
eq(alpha.join(x.data.code,'D',locate,p=>p.members.add('D')).status,200);
eq(alpha.join(x.data.code,'E',locate,()=>{}).status,410);
const z=alpha.issue(a,'A','a',null);eq(z.data.code,'00000002');
beta.revoke(b);const q=beta.issue(b,'B','b',null);eq(q.data.code,'00000003');
eq(beta.join(y.data.code,'F',locate,()=>{}).status,410);
for(let i=0;i<15;i++)b.members.add('unit'+i);
eq(beta.join(q.data.code,'F',locate,()=>{}),{status:410,error:'invalid_or_expired'});
eq(beta.issue(b,'B','b',null).status,409);
t+=600001;eq(alpha.join(z.data.code,'E',locate,()=>{}).status,410);
const stuck=createSecurity({now:()=>t,number:()=>0});
eq(stuck.reserve().code,'00000000');eq(stuck.reserve(),null);t+=600001;eq(stuck.reserve().code,'00000000');
let serial=0;const bounded=createSecurity({now:()=>t,number:()=>serial++});
for(let i=0;i<240;i++)yes(bounded.reserve()!=null);
eq(bounded.reserve(),null);t+=600001;yes(bounded.reserve()!=null);
// Per-auth: one identity cannot evade its quota using new IPs.
const actor=createSecurity({now:()=>t});
for(let i=0;i<5;i++)yes(actor.allowed('standalone:same','join',request('198.51.100.'+(i+1))));
eq(actor.allowed('standalone:same','join',request('198.51.100.99')),false);
for(let i=0;i<50;i++)eq(actor.allowed('standalone:same','join',request('198.51.100.99')),false);
yes(actor.allowed('launcher:other','join',request('198.51.100.99')));
t+=59000;eq(actor.allowed('standalone:same','join',request('198.51.100.99')),false);
t+=1001;yes(actor.allowed('standalone:same','join',request('198.51.100.99')));
// One source may not evade network quota by rotating identity and prepended XFF.
const ip=createSecurity({now:()=>t});
for(let i=0;i<12;i++)yes(ip.allowed('identity'+i,'join',request('203.0.113.1','198.51.100.'+(i+1))));
eq(ip.allowed('next','join',request('203.0.113.1','198.51.100.240')),false);
yes(ip.allowed('next','join',request('203.0.113.2')));
const v6=createSecurity({now:()=>t});
for(let i=0;i<12;i++)yes(v6.allowed('identity'+i,'join',request('2001:db8:1:2::'+(i+1))));
eq(v6.allowed('next','join',request('2001:db8:1:2::aabb')),false);
yes(v6.allowed('next','join',request('2001:db8:1:3::aabb')));
// Global, across both route families, independently of claimed IP/auth.
const global=createSecurity({now:()=>t});
for(let min=0;min<3;min++){
 for(let i=0;i<60;i++)yes(global.allowed((i%2?'launcher:':'standalone:')+'new'+min+'-'+i,'join',request('198.51.'+min+'.'+(i+1))));
 eq(global.allowed('extra'+min,'join',request('203.0.113.222')),false);
 t+=60001;
}
eq(global.allowed('new','join',request('203.0.113.222')),false);t+=600001;yes(global.allowed('new','join',request('203.0.113.222')));
console.log(n+' numeric token/collision/privacy/rate-cap security assertions passed.');
