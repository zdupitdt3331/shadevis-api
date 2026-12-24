'use strict';
const {randomInt,randomBytes,createHmac}=require('node:crypto');
const {isIP}=require('node:net');
const TTL=600000,MAX_RESERVED=240,MAX_BUCKETS=4096;
// Fixed windows risk permitting double bursts at boundaries. Keep bounded sliding windows instead.
const LIMITS={
  issue:{actor:[5,12],network:[12,36],global:[60,180]},
  join:{actor:[5,15],network:[12,36],global:[60,180]}
};
function addressBucket(value){
  if(typeof value!=='string'||value.length>80)return '';
  const addr=value.trim().split('%',1)[0], v=isIP(addr);
  if(v===4)return addr;
  if(v!==6)return '';
  try{
    const compact=new URL('http://['+addr+']/').hostname.slice(1,-1).toLowerCase();
    const [left,right]=compact.split('::');
    const a=left?left.split(':'):[],b=right?right.split(':'):[];
    const full=compact.includes('::')?[...a,...Array(8-a.length-b.length).fill('0'),...b]:a;
    const nums=full.map(x=>parseInt(x,16));
    if(nums.length!==8||nums.some(x=>!Number.isInteger(x)||x<0||x>65535))return '';
    if(nums.slice(0,5).every(n=>n===0)&&nums[5]===65535)
      return [nums[6]>>8,nums[6]&255,nums[7]>>8,nums[7]&255].join('.');
    return nums.slice(0,4).map(n=>n.toString(16)).join(':')+'::/64';
  }catch{return '';}
}
function networkOf(req){
  // Render documents X-Forwarded-For for the real address. Use the appended
  // rightmost hop (never client-prepended values); ambiguous/missing input falls
  // into one conservative socket/unknown bucket. Global and auth caps do not depend on XFF.
  const x=req?.headers?.['x-forwarded-for'];
  const right=typeof x==='string'&&x.length<=1024?addressBucket(x.slice(x.lastIndexOf(',')+1)):'';
  return right||addressBucket(req?.socket?.remoteAddress)||'unknown';
}
function normalize(s){
  if(typeof s!=='string')return '';
  if(s.length===8&&/^[0-9]{8}$/.test(s))return s;
  if(s.length===9&&/^[0-9]{4}[ -][0-9]{4}$/.test(s))return s.slice(0,4)+s.slice(5);
  return '';
}
function createSecurity({now=Date.now,number=()=>randomInt(100000000)}={}){
  const secret=randomBytes(32);
  const digest=(domain,value)=>createHmac('sha256',secret).update(domain).update('\0').update(value).digest('hex');
  const reserved=new Map(), buckets=new Map(), globals={issue:[],join:[]};
  const pruneBucket=(arr,t)=>{while(arr.length&&arr[0]<=t-TTL)arr.shift();};
  function prune(t=now()){
    for(const [k,v] of reserved)if(v<=t)reserved.delete(k);
    for(const [k,v] of buckets){pruneBucket(v,t);if(!v.length)buckets.delete(k);}
    for(const v of Object.values(globals))pruneBucket(v,t);
  }
  function allowed(actor,op,req){
    const t=now(),lim=LIMITS[op];if(!lim||typeof actor!=='string'||!actor||actor.length>100)return false;
    const ak=digest('actor:'+op,actor),nk=digest('network:'+op,networkOf(req));
    const a=buckets.get(ak)||[],b=buckets.get(nk)||[],g=globals[op];
    for(const v of [a,b,g])pruneBucket(v,t);
    const accepts=(v,l)=>v.length<l[1]&&v.filter(at=>at>t-60000).length<l[0];
    // Exhausted actor/network requests cannot starve the global bucket.
    if(!accepts(a,lim.actor)||!accepts(b,lim.network)||!accepts(g,lim.global))return false;
    if(buckets.size+2>MAX_BUCKETS)prune(t);
    const extra=Number(!buckets.has(ak))+Number(!buckets.has(nk));
    if(buckets.size+extra>MAX_BUCKETS)return false;
    a.push(t);b.push(t);g.push(t);buckets.set(ak,a);buckets.set(nk,b);
    return true;
  }
  const codeKey=code=>digest('party-code',code);
  function reserve(){
    const t=now();prune(t);
    if(reserved.size>=MAX_RESERVED)return null;
    // Keep tombstones for consumed/rotated codes until the ORIGINAL expiration.
    // Even another route family cannot reissue an old valid-looking invitation.
    for(let i=0;i<16;i++){
      const n=number();if(!Number.isInteger(n)||n<0||n>=100000000)return null;
      const code=n.toString().padStart(8,'0'),key=codeKey(code);
      if(reserved.has(key))continue;
      reserved.set(key,t+TTL);return {code,key,expires:t+TTL};
    }
    return null;
  }
  return {allowed,prune,codeKey,reserve};
}
module.exports={createSecurity,normalize,networkOf};
