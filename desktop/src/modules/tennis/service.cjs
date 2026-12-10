'use strict';
const {EventEmitter}=require('node:events');const {wait,guard,safeError}=require('../../services/model.cjs');
const {availabilityFilters,candidateCopy,validateConfig,matchingSlots,groupFilters}=require('./model.cjs');
class TennisService extends EventEmitter{
 constructor({store,adapter}){super();this.store=store;this.adapter=adapter;this.owner='';this.connected=false;this.controller=null;this.mode='';this.monitorTask=null;this.availability={filters:null,slots:[],warnings:[],updatedAt:0,loading:false,error:''};this.message=store.warning||'先设置候选，再连接场馆预约。';this.phase='idle';this.logs=[];this.qrData='';this.qrDate='';}
 appendLog(message){this.logs.push({time:Date.now(),message});this.logs=this.logs.slice(-60);}
 note(message,phase=this.phase){this.message=message;this.phase=phase;this.appendLog(message);this.emit('update');}
 view(){return {...this.store.view(this.owner),owner:this.owner,connected:this.connected,running:!!this.controller,mode:this.mode,availability:structuredClone(this.availability),performance:structuredClone(this.performance??null),message:this.message,phase:this.phase,logs:this.logs,qrData:this.qrData,qrDate:this.qrDate};}
 async connect(credentials,signal){this.connected=false;this.qrData='';this.qrDate='';this.owner='';this.availability={filters:null,slots:[],warnings:[],updatedAt:0,loading:false,error:''};this.owner=await this.adapter.connect(credentials,signal);this.connected=true;this.note('已连接网球预约，可查询空闲场次或启动任务。','ready');}
 configure(input){if(this.controller)throw Error('请先停止网球任务');this.store.configure(input);this.emit('update');}
 stop(){this.controller?.abort();}
 monitor(input){
  if(this.controller)throw Error('请先停止当前任务');if(!this.connected)throw Error('请先连接场馆预约');const filters=availabilityFilters(input);
  const controller=this.controller=new AbortController();this.mode='monitor';this.availability={filters,slots:[],warnings:[],updatedAt:0,loading:true,error:''};
  this.monitorTask=this.monitorLoop(filters,controller.signal);return this.monitorTask;
 }
 async monitorLoop(filters,signal){
  this.note('正在查询空闲场次……','monitoring');
  try{while(true){
   guard(signal);const roundStarted=performance.now();this.availability.loading=true;this.emit('update');await this.adapter.checkOwner(this.owner,signal);
   const result=await this.adapter.scan(filters,signal);guard(signal);await this.adapter.checkOwner(this.owner,signal);guard(signal);
   this.availability={filters,slots:result.slots,warnings:result.warnings||[],updatedAt:Date.now(),loading:false,error:''};
   this.note(`找到 ${result.slots.length} 个空闲场次，按 ${filters.intervalMs/1000} 秒周期检查。`,'monitoring');
   await wait(Math.max(0,filters.intervalMs-(performance.now()-roundStarted)),signal);
  }}catch(error){if(signal.aborted){this.note('场次监测已停止。显示的是最近一次查询结果。','ready');}else{this.availability.slots=[];this.availability.updatedAt=0;this.availability.error=safeError(error);this.note(this.availability.error,'attention');}}
  finally{this.availability.loading=false;this.controller=null;this.mode='';this.emit('update');}
 }
 async haltMonitor(){if(this.mode==='monitor'){this.stop();await this.monitorTask;}}
 availableCandidates(ids){
  if(!this.connected)throw Error('请先连接场馆预约');const a=this.availability;
  if(!a.updatedAt||a.error||Date.now()-a.updatedAt>Math.max(15000,(a.filters?.intervalMs||0)*2))throw Error('空闲列表已过期，请重新刷新');
  if(!Array.isArray(ids)||!ids.length||ids.length>30||new Set(ids).size!==ids.length)throw Error('请选择 1–30 个场次');
  return ids.map(id=>{const s=a.slots.find(s=>s.id===id);if(!s)throw Error('场次已变化，请刷新后重选');return candidateCopy(s);});
 }
 async reconcile(signal,trace){
  const orders=await this.adapter.orders(signal,trace);
  await this.adapter.checkOwner(this.owner,signal);
  guard(signal);
  const byDate=new Map();
  for(const order of orders){
   const current=byDate.get(order.date);
   if(order.state!=='cancelled'){
    if(!current||current.state==='cancelled')byDate.set(order.date,order);
   }else if(!current&&this.store.get(this.owner,order.date)?.orderId===order.orderId){
    byDate.set(order.date,{...order,qrFile:'',expiresAt:0});
   }
  }
  for(const [date,order] of byDate){
   const local=this.store.get(this.owner,date);
   const changed=Object.entries(order).some(([key,value])=>local?.[key]!==value);
   if(changed)this.store.mark(this.owner,date,local?.orderId===order.orderId?order:{...order,candidate:undefined,qrFile:'',expiresAt:0});
  }
  return orders;
 }
 async payment(record,signal,trace){
  this.note('已生成订单，正在获取微信缴费二维码……','payment');
  const result=await this.adapter.payment(record,signal,trace);this.store.mark(this.owner,record.date,{...result,state:result.paid?'success':'awaiting_payment'});
  if(result.qrData)trace?.('qrReady');
  this.qrData=result.qrData||'';this.qrDate=record.date;
  this.note(result.paid?'网站确认预约成功。':'缴费二维码已保存，请及时扫码付款。付款后点击“核对订单”。',result.paid?'success':'awaiting_payment');
  this.emit('payment',{date:record.date,paid:!!result.paid,expiresAt:result.expiresAt});
 }
 async waitUntil(target,signal){
  while(Date.now()<target){
   guard(signal);
   await wait(Math.min(target-Date.now(),1000),signal);
  }
  guard(signal);
 }
 beginPerformance(mode,scheduledAt,deadline){
  const since=performance.now();
  this.performance={mode,scheduledAt,scheduledElapsedMs:scheduledAt-Date.now(),deadline,events:[],pageRefreshes:0,orderPages:0};
  return (event)=>{
   if(event==='pageRefresh')this.performance.pageRefreshes++;
   if(event==='orderPage')this.performance.orderPages++;
   if(!this.performance.events.some(row=>row.event===event)){
    this.performance.events.push({event,at:Date.now(),elapsedMs:performance.now()-since});
   }
  };
 }
 logPerformance(){
  const {events,scheduledElapsedMs,pageRefreshes,orderPages}=this.performance;
  const time=event=>events.find(row=>row.event===event)?.elapsedMs;
  const firstInventory=time('inventoryReceived'),request=time('orderRequestSent'),response=time('orderResponse');
  const order=time('orderConfirmed'),qr=time('qrReady');
  const segments=[
   ['计划开始到新余量',firstInventory-scheduledElapsedMs],
   ['新余量到发出订单请求',request-firstInventory],
   ['发出请求到收到响应',response-request],
   ['确认订单到付款码就绪',qr-order]
  ].filter(([,duration])=>Number.isFinite(duration)&&duration>=0)
   .map(([label,duration])=>`${label} ${Math.round(duration)} ms`);
  this.appendLog([...segments,`整页刷新 ${pageRefreshes} 次`,`订单查询 ${orderPages} 页`].join(' · '));
 }
 blocked(candidate){
  const record=this.store.get(this.owner,candidate.date);
  return record&&record.state!=='cancelled';
 }
 async submitCandidate(candidate,signal,deadline,trace){
  await this.reconcile(signal,trace);
  guard(signal,deadline);
  if(this.blocked(candidate)){
   return 'blocked';
  }
  this.store.mark(this.owner,candidate.date,{state:'submitting',candidate,orderId:'',qrFile:'',expiresAt:0,message:'提交中；中断后需要核对订单'});
  let order;
  try{
   order=await this.adapter.submit(candidate,signal,deadline,trace,this.owner);
   if(order?.rejected){
    this.store.clear(this.owner,candidate.date);
    this.note(order.message||'场地已不可预约，检查备选');
    return 'rejected';
   }
   if(!order?.orderId)throw Error('订单编号缺失，请核对订单');
  }catch(error){
   this.store.mark(this.owner,candidate.date,{state:'uncertain',message:'提交结果未知，请先核对订单'});
   throw error;
  }
  const record=this.store.mark(this.owner,candidate.date,{...order,state:'awaiting_payment',candidate,message:''});
  trace('orderConfirmed');
  guard(signal);
  await this.payment(record,signal,trace);
  return 'ordered';
 }
 bookingConfig(input,mode){
  if(this.controller)throw Error('网球任务已在运行');
  if(!this.connected)throw Error('请先连接场馆预约');
  this.store.assert();
  const source=input ?? this.store.view(this.owner).config;
  if(!source)throw Error('请先保存预约配置');
  const config=validateConfig(source);
  if(mode==='auto'&&config.intervalMs<3000)throw Error('有场自动约的检查间隔须为 3–60 秒');
  if(mode==='auto'&&config.endAt-Date.now()>8*86400000)throw Error('有场自动约的截止时间须在八天内');
  if(config.endAt<=Date.now())throw Error('结束时间已过，请修改时间');
  return config;
 }
 start(input,mode){
  const config=this.bookingConfig(input,mode);
  if(input)this.configure(config);
  void this.runConfigured(config,mode);
 }
 async run(input,mode='booking'){
  return this.runConfigured(this.bookingConfig(input,mode),mode);
 }
 async runConfigured(config,mode){
  const automatic=mode==='auto';
  const scheduledAt=automatic?Date.now():config.startAt;
  const controller=this.controller=new AbortController(),signal=controller.signal;
  this.mode=mode;
  this.qrData='';
  this.qrDate='';
  const trace=this.beginPerformance(mode,scheduledAt,config.endAt);
  let initialOrdersChecked=false;
  this.note(automatic?'有场自动约已启动，正在核对订单。':'等待预约准备时间……','waiting');
  try{
   const warming=!automatic&&Date.now()<scheduledAt;
   if(warming){
    await this.waitUntil(scheduledAt-30000,signal);
    guard(signal,config.endAt);
    trace('preparationStarted');
    await this.reconcile(signal,trace);
    initialOrdersChecked=true;
    await this.adapter.checkAccount?.(signal);
    const first=config.candidates.find(candidate=>!this.blocked(candidate));
    if(first)await this.adapter.warm?.(first,signal,config.endAt);
    if(Date.now()<scheduledAt)this.note('准备完成，等待设定开始时间……','waiting');
    await this.waitUntil(scheduledAt,signal);
   }
   trace('woke');
   while(Date.now()<config.endAt){
    guard(signal,config.endAt);
    const roundStarted=performance.now();
    if(initialOrdersChecked&&!config.candidates.some(candidate=>this.blocked(candidate))){
     await this.adapter.checkOwner(this.owner,signal);
    }else{
     await this.reconcile(signal,trace);
     initialOrdersChecked=true;
    }
    const groups=new Map(),attempted=new Set();
    let pending=false;
    for(const candidate of config.candidates){
     guard(signal,config.endAt);
     if(this.blocked(candidate))continue;
     if(Date.parse(candidate.date+'T'+candidate.time.slice(0,5)+':00+08:00')<=Date.now())continue;
     pending=true;
     const group=JSON.stringify([candidate.venue,candidate.date]);
     if(!groups.has(group)){
      let slots;
      if(automatic){
       const result=await this.adapter.scan(groupFilters(candidate,config.intervalMs),signal);
       slots=result.warnings?.length?null:result.slots;
      }else{
       slots=await this.adapter.readGroup(candidate,signal,config.endAt,trace);
      }
      guard(signal,config.endAt);
      groups.set(group,slots??[]);
      if(slots)trace('inventoryReceived');
     }
     for(const slot of matchingSlots(candidate,groups.get(group))){
      guard(signal,config.endAt);
      if(this.blocked(candidate))break;
      const concrete=candidateCopy(slot),key=JSON.stringify(concrete);
      if(attempted.has(key))continue;
      attempted.add(key);
      trace('candidateMatched');
      this.note('正在核验 '+concrete.venue+' · '+concrete.date+' '+concrete.time+' · 场地'+concrete.court,'checking');
      if(!await this.adapter.select(concrete,signal,config.endAt,trace,{reuse:!automatic}))continue;
      const result=await this.submitCandidate(concrete,signal,config.endAt,trace);
      if(result==='ordered')return;
      await this.adapter.resetSelection?.(concrete,signal,config.endAt);
     }
    }
    if(!pending){
     this.note('候选日期已有订单、待核对记录或时段已开始。可核对订单或继续获取二维码。','blocked');
     return;
    }
    this.note('暂无符合条件的场地，等待下一次检查……','waiting');
    const remaining=automatic?Math.max(0,config.intervalMs-(performance.now()-roundStarted)):config.intervalMs;
    await wait(Math.min(remaining,config.endAt-Date.now()),signal);
   }
   this.note('已到结束时间，停止预约。','idle');
  }catch(error){
   const expired=Date.now()>=config.endAt;
   const message=signal.aborted?'任务已停止；已提交的订单仍保留，请核对。':safeError(error);
   this.note(message,expired&&message==='已到结束时间'?'idle':'attention');
  }finally{
   trace('finished');
   this.logPerformance();
   this.controller=null;
   this.mode='';
   this.emit('update');
  }
 }
 async resume(date,signal){if(!this.connected)throw Error('请先连接场馆预约');await this.reconcile(signal);const r=this.store.get(this.owner,date);if(!r?.orderId||r.state!=='awaiting_payment')throw Error('没有可继续付款的订单，请核对订单');await this.payment(r,signal);}
 async check(signal){if(!this.connected)throw Error('请先连接场馆预约');await this.reconcile(signal);const current=this.qrDate&&this.store.get(this.owner,this.qrDate);if(current?.state!=='awaiting_payment')this.qrData='';this.note(current?.state==='success'?'网站已确认预约成功。':'订单状态已核对；结果不明且未查到订单的记录仍保留，请在网站确认后解除。',current?.state==='success'?'success':'ready');}
 async unlock(date,signal){if(!this.connected)throw Error('请先连接场馆预约');const orders=await this.reconcile(signal);if(orders.some(r=>r.date===date&&r.state!=='cancelled'))throw Error('该日期仍有网站订单，不能解除');const record=this.store.get(this.owner,date);if(!record||!['uncertain','cancelled'].includes(record.state))throw Error('只允许解除已核对的结果不明或取消记录');this.store.clear(this.owner,date);this.note('已解除该日期的本机保护，可重新启动任务。','ready');}
}
module.exports={TennisService};
