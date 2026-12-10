'use strict';

const {execFileSync}=require('node:child_process');
const {createRequire,wrap}=require('node:module');
const {runInThisContext}=require('node:vm');
const {setTimeout:delay}=require('node:timers/promises');
const path=require('node:path');
const {TennisService}=require('../src/modules/tennis/service.cjs');

const baselineRef=process.argv[2]||'0b5cbcb';
const repetitions=Number(process.argv[3]||100);
if(!Number.isSafeInteger(repetitions)||repetitions<1)throw Error('Give a positive repetition count');
const servicePath=require.resolve('../src/modules/tennis/service.cjs');
const original=execFileSync('git',['show',baselineRef+':desktop/src/modules/tennis/service.cjs'],{encoding:'utf8'});
const baselineModule={exports:{}};
runInThisContext(wrap(original),{filename:'baseline-tennis-service.cjs'})(
 baselineModule.exports,createRequire(servicePath),baselineModule,servicePath,path.dirname(servicePath)
);

const date=new Date(Date.now()+3*86400000).toISOString().slice(0,10);
const primary={date,venue:'胡晓明网球场',time:'18:00-19:00',court:'2'};
const backup={...primary,venue:'东区网球场'};
const otherTime={...primary,time:'19:00-20:00'};
const otherCourt={...primary,court:'3'};
const history=Array.from({length:120},(_,i)=>({
 date:new Date(Date.now()-(i+1)*86400000).toISOString().slice(0,10),
 orderId:'history-'+i,state:'success'
}));
const scenarios=[
 {name:'首选有场',candidates:[primary],slot:primary},
 {name:'仅末位备选有场',candidates:[primary,otherTime,otherCourt,{...otherTime,court:'3'}],slot:{...otherTime,court:'3'}},
 {name:'同馆同日多候选',candidates:[primary,otherTime,otherCourt],slot:otherCourt},
 {name:'多个场馆',candidates:[primary,otherTime,backup],slot:backup}
];

async function measure(Service,{candidates,slot}){
 const records=new Map(),metrics={refreshes:0,pages:0};
 const config={candidates,startAt:Date.now()+25,endAt:Date.now()+5000,intervalMs:1000};
 const equal=(a,b)=>a.venue===b.venue&&a.date===b.date&&a.time===b.time&&a.court===b.court;
 const store={
  assert(){},view:()=>({config}),get:(_owner,day)=>records.get(day),
  mark:(_owner,day,value)=>{
   const record={...records.get(day),...value,date:day};records.set(day,record);return record;
  },clear:(_owner,day)=>records.delete(day)
 };
 const inventory=async candidate=>{
  await delay(3);
  return candidate.venue===slot.venue&&candidate.date===slot.date?[slot]:[];
 };
 const adapter={
  connect:async()=> 'fixture',checkOwner:()=>delay(2),checkAccount:()=>delay(2),warm:()=>delay(3),
  orders:async()=>{
   for(let page=0;page<3;page++){metrics.pages++;await delay(2);}
   return history;
  },
  prepare:async candidate=>{
   metrics.refreshes++;
   await delay(8);
   await adapter.checkAccount();
   const slots=await inventory(candidate);
   const matched=slots.some(row=>equal(row,candidate));
   if(matched)metrics.found=performance.now();
   return matched;
  },
  readGroup:inventory,
  select:async candidate=>{
   metrics.found=performance.now();
   await delay(1);
   return equal(candidate,slot);
  },
  submit:async()=>{
   await adapter.checkAccount();
   metrics.click=performance.now();
   await delay(6);
   metrics.response=performance.now();
   return {orderId:'simulated'};
  },
  payment:async()=>{
   await delay(12);
   metrics.qr=performance.now();
   return {qrData:'fixture'};
  }
 };
 const service=new Service({store,adapter});
 await service.connect({});
 const release=performance.now()+config.startAt-Date.now();
 await service.run();
 return {
  releaseToClick:metrics.click-release,foundToClick:metrics.click-metrics.found,
  clickToResponse:metrics.response-metrics.click,responseToQr:metrics.qr-metrics.response,
  pageRefreshes:metrics.refreshes,orderPages:metrics.pages,
  submitted:!!metrics.click,failed:!metrics.response||!metrics.qr
 };
}
function summarize(samples){
 const timing={};
 for(const key of ['releaseToClick','foundToClick','clickToResponse','responseToQr']){
  const values=samples.map(row=>row[key]).filter(Number.isFinite).sort((a,b)=>a-b);
  const percentile=p=>values.length?Number(values[Math.ceil(values.length*p)-1].toFixed(2)):null;
  timing[key]={median:percentile(0.5),p95:percentile(0.95)};
 }
 const average=key=>samples.reduce((sum,row)=>sum+row[key],0)/samples.length;
 return {...timing,pageRefreshes:average('pageRefreshes'),orderPages:average('orderPages'),
  notSubmitted:samples.filter(row=>!row.submitted).length,failed:samples.filter(row=>row.failed).length};
}

(async()=>{
 const results=[];
 for(const scenario of scenarios){
  const before=[],after=[];
  for(let i=0;i<repetitions;i++){
   before.push(await measure(baselineModule.exports.TennisService,scenario));
   after.push(await measure(TennisService,scenario));
  }
  results.push({scenario:scenario.name,before:summarize(before),after:summarize(after)});
 }
 console.log(JSON.stringify({baselineRef,repetitions,historicalOrders:history.length,timingUnit:'ms',results},null,2));
})().catch(error=>{console.error(error);process.exitCode=1;});
