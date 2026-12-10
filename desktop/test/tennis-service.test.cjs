'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {TennisStore}=require('../src/modules/tennis/store.cjs');
const futureDate=new Date(Date.now()+3*86400000).toISOString().slice(0,10);
function setup(options={}){
 const {TennisService}=require('../src/modules/tennis/service.cjs');const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tennis-service-'));const store=new TennisStore(path.join(dir,'tennis.json'));
 const c={venue:'东区网球场',date:futureDate,time:'18:00-19:00',court:''};store.configure({candidates:[c,{...c,venue:'胡晓明网球场'}],startAt:Date.now()-100,endAt:Date.now()+10000,intervalMs:1000});
 const calls=[];const adapter={owner:'alice',connect:async()=> 'alice',checkOwner:async()=>{},orders:async()=>[],prepare:async c=>c.venue==='胡晓明网球场',submit:async c=>{calls.push(c);return {orderId:'o1',amount:'5'};},payment:async()=>({qrFile:'q.png',expiresAt:Date.now()+600000}),...options};
 adapter.readGroup??=async candidate=>[ {...candidate,court:candidate.court||'2'} ];
 adapter.select??=adapter.prepare;
 const service=new TennisService({store,adapter});return {service,store,calls,c};
}
test('unavailable primary falls back; QR is unpaid and prevents a second same-day submit',async()=>{
 assert(fs.existsSync(path.resolve(__dirname,'../src/modules/tennis/service.cjs')),'tennis service missing');const {service,store,calls,c}=setup();await service.connect({});await service.run();
 assert.equal(calls.length,1);assert.equal(calls[0].venue,'胡晓明网球场');assert.equal(store.get('alice',c.date).state,'awaiting_payment');await service.run();assert.equal(calls.length,1);
});
test('lost submission response persists uncertainty and never falls through to alternatives',async()=>{
 let calls=0;const {service,store,c}=setup({prepare:async()=>true,submit:async()=>{calls++;throw Error('response lost');}});await service.connect({});await service.run();assert.equal(calls,1);assert.equal(store.get('alice',c.date).state,'uncertain');await service.run();assert.equal(calls,1);
});
test('known rejection allows fallback without leaving a false lock',async()=>{
 let count=0;const {service,store,c}=setup({prepare:async()=>true,submit:async()=>++count===1?{rejected:true,message:'场地已被预约'}:{orderId:'o2'}});await service.connect({});await service.run();assert.equal(count,2);assert.equal(store.get('alice',c.date).orderId,'o2');
});
test('existing online order blocks submission and account mismatch stops before submit',async()=>{
 const x=setup({orders:async()=>[{date:futureDate,orderId:'prior',state:'success'}]});await x.service.connect({});await x.service.run();assert.equal(x.calls.length,0);
 const y=setup({checkOwner:async()=>{throw Error('账号已变化');}});await y.service.connect({});await y.service.run();assert.equal(y.calls.length,0);
});
test('stop while waiting makes no reservation',async()=>{
 const x=setup();x.store.configure({...x.store.data.config,startAt:Date.now()+5000,endAt:Date.now()+10000});await x.service.connect({});const run=x.service.run();x.service.stop();await run;assert.equal(x.calls.length,0);assert.equal(x.service.view().running,false);
});
test('payment failure keeps order pending and can resume without submitting again',async()=>{
 const x=setup({payment:async()=>{throw Error('请手动处理验证');}});await x.service.connect({});await x.service.run();assert.equal(x.store.get('alice',x.c.date).state,'awaiting_payment');
 x.service.adapter.payment=async()=>({qrFile:'q.png',expiresAt:Date.now()+600000});await x.service.resume(x.c.date);assert.equal(x.calls.length,1);assert.equal(x.store.get('alice',x.c.date).qrFile,'q.png');
});
test('server-confirmed payment clears the payment prompt and QR image',async()=>{
 const x=setup({payment:async()=>({qrFile:'q.png',qrData:'data:image/png;base64,test',expiresAt:Date.now()+600000})});await x.service.connect({});await x.service.run();assert(x.service.view().qrData);
 x.service.adapter.orders=async()=>[{date:x.c.date,orderId:'o1',state:'success'}];await x.service.check();assert.equal(x.service.view().qrData,'');assert.equal(x.store.get('alice',x.c.date).state,'success');
});
test('monitor publishes fresh snapshots without submitting and stale or unknown selections are rejected',async()=>{
 const x=setup();await x.service.connect({});assert.equal(typeof x.service.monitor,'function');
 const row={id:'s1',...x.c,court:'2',price:'5'};x.service.adapter.scan=async()=>({slots:[row],warnings:[]});
 const filters={date:x.c.date,venues:[x.c.venue],after:'18:00',before:'22:00',intervalMs:3000};
 const first=new Promise(resolve=>x.service.on('update',()=>{if(x.service.view().availability?.slots.length)resolve();}));const running=x.service.monitor(filters);await first;x.service.stop();await running;
 assert.equal(x.calls.length,0);assert.deepEqual(x.service.availableCandidates(['s1']),[{...x.c,court:'2'}]);assert.throws(()=>x.service.availableCandidates(['forged']),/变化|刷新/);
 x.service.availability.updatedAt=1;assert.throws(()=>x.service.availableCandidates(['s1']),/过期|刷新/);
});
test('failed monitor refresh clears old availability instead of presenting it as current',async()=>{
 const x=setup();await x.service.connect({});assert.equal(typeof x.service.monitor,'function');x.service.adapter.scan=async()=>{throw Error('登录失效');};
 await x.service.monitor({date:x.c.date,venues:[x.c.venue],after:'18:00',before:'22:00',intervalMs:3000});assert.equal(x.service.view().availability.slots.length,0);assert.match(x.service.view().availability.error,/登录失效/);assert.equal(x.calls.length,0);
});
test('auto booking waits for release, matches exact preferences and places one order',async()=>{
 const x=setup({prepare:async()=>true});
 const primary={...x.c,court:'3'},fallback={...x.c,court:'2'};
 const config={...x.store.data.config,candidates:[primary,fallback],intervalMs:3000};
 let scans=0;
 x.service.adapter.scan=async()=>({slots:++scans===1?[]:[
  {...primary,venue:'胡晓明网球场'},{...primary,time:'19:00-20:00'},fallback,primary
 ]});
 await x.service.connect({});
 await x.service.run(config,'auto');
 assert.equal(scans,2);
 assert.deepEqual(x.calls,[primary]);
 assert.equal(x.store.get('alice',x.c.date).orderId,'o1');
 assert.equal(x.service.view().performance.events.some(row=>row.event==='candidateMatched'),true);
});
test('scheduled round reuses grouped inventory and tries higher priority before scanning another venue',async()=>{
 const x=setup({prepare:async()=>true});
 const absent={...x.c,court:'1'},match={...x.c,court:'2'},other={...match,venue:'胡晓明网球场'};
 const groups=[];
 x.service.adapter.readGroup=async candidate=>{groups.push(candidate.venue);return [match];};
 x.service.adapter.select=async()=>true;
 await x.service.connect({});
 await x.service.run({...x.store.data.config,candidates:[absent,match,other]});
 assert.deepEqual(groups,[x.c.venue]);
 assert.deepEqual(x.calls,[match]);
});
test('auto booking retains an uncertain submission and stops without new submissions',async()=>{
 const x=setup({prepare:async()=>true,submit:async()=>({})});
 x.service.adapter.scan=async()=>({slots:[{...x.c,court:'2'}]});
 await x.service.connect({});
 const config={...x.store.data.config,intervalMs:3000};
 await x.service.run(config,'auto');
 assert.equal(x.store.get('alice',x.c.date).state,'uncertain');
 const y=setup({prepare:async()=>true});
 y.service.adapter.scan=async()=>{y.service.stop();return {slots:[{...y.c,court:'2'}]};};
 await y.service.connect({});await y.service.run(config,'auto');
 assert.equal(y.calls.length,0);
});
test('expiry during final order verification prevents starting submission',async()=>{
 const x=setup({prepare:async()=>true});
 let reads=0;
 x.service.adapter.orders=async()=>{
  if(++reads===2)await new Promise(resolve=>setTimeout(resolve,160));
  return [];
 };
 await x.service.connect({});
 const now=Date.now();
 await x.service.run({...x.store.data.config,startAt:now-1,endAt:now+100});
 assert.equal(reads,2);
 assert.equal(x.calls.length,0);
 assert.equal(x.store.get('alice',x.c.date),null);
});
test('v1.6.0 settings remain scheduled and restarted submissions stay blocked',async()=>{
 const x=setup({prepare:async()=>true});
 const config=x.store.data.config;
 x.store.mark('alice',x.c.date,{state:'submitting',candidate:x.c});
 const reopened=new TennisStore(x.store.file);
 assert.deepEqual(reopened.view('alice').config,config);
 assert.equal(reopened.get('alice',x.c.date).state,'uncertain');
 x.service.store=reopened;
 await x.service.connect({});
 await x.service.run();
 assert.equal(x.calls.length,0);
});
test('account switch during order scan discards the other account history',async()=>{
 let owner='alice';
 const x=setup({
  orders:async()=>{owner='bob';return [{date:futureDate,orderId:'bob-order',state:'success'}];},
  checkOwner:async expected=>{if(owner!==expected)throw Error('账号已变化');}
 });
 await x.service.connect({});
 await x.service.run();
 assert.equal(x.store.get('alice',x.c.date),null);
 assert.equal(x.calls.length,0);
 assert.match(x.service.view().message,/账号已变化/);
});
test('an order cancelled since prewarm no longer blocks the candidate at release',async()=>{
 let reads=0;
 const x=setup({
  prepare:async()=>true,
  orders:async()=>[{date:futureDate,orderId:'prior',state:++reads===1?'success':'cancelled'}]
 });
 await x.service.connect({});
 const now=Date.now();
 await x.service.run({...x.store.data.config,startAt:now+70,endAt:now+2000});
 assert.equal(x.calls.length,1);
 assert.equal(x.store.get('alice',x.c.date).orderId,'o1');
});
for(const mode of ['monitor','auto']){
 test(mode+' schedules the next scan from the previous start and keeps it serial',async t=>{
  const x=setup({prepare:async()=>true});
  await x.service.connect({});
  const origin=Date.now(),starts=[];
  t.mock.timers.enable({apis:['Date','setTimeout'],now:origin});
  t.mock.method(performance,'now',()=>Date.now()-origin);
  x.service.adapter.scan=async()=>{
   starts.push(Date.now()-origin);
   await new Promise(resolve=>setTimeout(resolve,2000));
   return {slots:[]};
  };
  const turn=()=>new Promise(resolve=>setImmediate(resolve));
  const filters={date:x.c.date,venues:[x.c.venue],after:'07:00',before:'22:00',intervalMs:3000};
  const config={candidates:[x.c],startAt:origin,endAt:origin+10000,intervalMs:3000};
  const running=mode==='monitor'?x.service.monitor(filters):x.service.run(config,mode);
  try{
   await turn();
   assert.deepEqual(starts,[0]);
   t.mock.timers.tick(2000);await turn();
   t.mock.timers.tick(999);await turn();
   assert.deepEqual(starts,[0]);
   t.mock.timers.tick(1);await turn();
   assert.deepEqual(starts,[0,3000]);
  }finally{
   x.service.stop();
   t.mock.timers.tick(3000);
   await running;
  }
 });
}
test('automatic mode submits a matched primary without reading a lower priority venue',async()=>{
 const x=setup({prepare:async()=>true});
 const venues=[];
 x.service.adapter.scan=async filters=>{venues.push(...filters.venues);return {slots:[{...x.c,court:'2'}]};};
 await x.service.connect({});
 await x.service.run({...x.store.data.config,intervalMs:3000},'auto');
 assert.deepEqual(venues,[x.c.venue]);
 assert.equal(x.calls.length,1);
});
