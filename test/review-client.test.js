'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createBankEngine} = require('../shared-bank');
const source = fs.readFileSync(path.join(__dirname,'../course-helper.user.js'),'utf8');
function memory() {
  const map = new Map();
  return {get length(){return map.size;},key:i=>[...map.keys()][i],getItem:k=>map.get(k)||null,
    setItem:(k,v)=>map.set(k,String(v)),removeItem:k=>map.delete(k)};
}
function factory() {
  const start = source.indexOf('  function createReviewSync(');
  assert.ok(start>=0,'userscript must provide durable review sync client');
  return new Function(source.slice(start,source.indexOf('  // END REVIEW SYNC CLIENT',start))+';return createReviewSync;')();
}
function setup(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ch-client-test-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  let engine=createBankEngine(root), online=true, drop=false, save=true, beforeReturn=null;
  function client(storage=memory()) {
    let bank={};
    const sync=factory()({storage,prefix:'test:',uuid:()=>require('node:crypto').randomUUID(),
      loadBank:()=>JSON.parse(JSON.stringify(bank)),saveBank:value=>{if(!save) return false;bank=JSON.parse(JSON.stringify(value));return true;},
      request:async payload=>{if(!online)throw Error('offline');if(Buffer.byteLength(JSON.stringify(payload))>1024*1024)throw Error('request too large');const result=engine.exchangeV1(payload);if(beforeReturn){const fn=beforeReturn;beforeReturn=null;fn();}if(drop){drop=false;throw Error('response lost');}return result;}});
    return {sync,storage,bank:()=>bank};
  }
  return {client,engine:()=>engine,restart:()=>{engine=createBankEngine(root);},offline:v=>online=!v,drop:()=>drop=true,save:v=>save=v,before:fn=>beforeReturn=fn};
}
const answer=value=>({type:'text',value});
test('client: first pull never uploads old cache; new reviewed answers sync both ways',async t=>{
  const f=setup(t),a=f.client(),b=f.client();
  await a.sync.tick(); await b.sync.tick();
  a.sync.enqueue('fictional',answer('one'));await a.sync.tick();await b.sync.tick();
  assert.equal(b.bank().fictional.value,'one');
  b.sync.enqueue('second',answer('two'));await b.sync.tick();await a.sync.tick();
  assert.equal(a.bank().second.value,'two');
});
test('client: offline queue survives reload and lost acknowledgment retries idempotently',async t=>{
  const f=setup(t),a=f.client();await a.sync.tick();f.offline(true);
  a.sync.enqueue('offline',answer('one'));await assert.rejects(a.sync.tick());
  const reloaded=f.client(a.storage);f.offline(false);f.drop();
  await assert.rejects(reloaded.sync.tick());const revision=f.engine().getRevision();
  await reloaded.sync.tick();assert.equal(f.engine().getRevision(),revision);
  assert.equal(reloaded.sync.pendingCount(),0);assert.equal(reloaded.bank().offline.value,'one');
});
test('client: in-flight later edit is not removed by an earlier acknowledgment',async t=>{
  const f=setup(t),a=f.client();await a.sync.tick();
  a.sync.enqueue('fictional',answer('one'));
  f.before(()=>a.sync.enqueue('fictional',answer('two')));
  await a.sync.tick();assert.equal(a.sync.pendingCount(),1);
  assert.equal(a.bank().fictional.value,'two');
});
test('client: conflict and tombstone preserve conflict copy but remove rejected live answer',async t=>{
  const f=setup(t),a=f.client(),b=f.client();await a.sync.tick();await b.sync.tick();
  a.sync.enqueue('fictional',answer('one'));await a.sync.tick();
  b.sync.enqueue('fictional',answer('other'));await b.sync.tick();
  assert.equal(b.bank().fictional.value,'one');assert.equal(b.sync.conflictCount(),1);
  f.engine().deleteKey('fictional');await a.sync.tick();
  assert.equal(a.bank().fictional,undefined);
  a.sync.enqueue('fictional',answer('resurrect'));await a.sync.tick();
  assert.equal(a.bank().fictional,undefined);assert.equal(a.sync.conflictCount(),1);
});
test('client: restart forces snapshot and save failure never clears outbox or advances revision',async t=>{
  const f=setup(t),a=f.client();await a.sync.tick();a.sync.enqueue('fictional',answer('one'));
  f.save(false);await assert.rejects(a.sync.tick());assert.equal(a.sync.pendingCount(),1);
  f.save(true);f.restart();await a.sync.tick();assert.equal(a.sync.pendingCount(),0);
  assert.equal(a.bank().fictional.value,'one');
});
test('GM transport: application timeout aborts a request even if manager callbacks never fire',async()=>{
  let timer, aborted=false;
  const start=source.indexOf('  function bridgeRequest(');
  const fn=new Function('dual','window','bridgeConfig','GM_xmlhttpRequest','setTimeout','clearTimeout',
    source.slice(start,source.indexOf('  if (shared) {',start))+';return bridgeRequest;')(
      false,{},()=>({port:12345,token:'test-only'}),()=>({abort(){aborted=true;}}),callback=>{timer=callback;return 1;},()=>{});
  const pending=fn({});
  assert.equal(typeof timer,'function','request must have independent timeout');
  const rejected=assert.rejects(pending,/超时/);
  timer();await rejected;assert.equal(aborted,true);
});
test('client: large valid Chinese reviews are split by UTF-8 bytes without blocking the queue',async t=>{
  const f=setup(t),a=f.client();await a.sync.tick();
  for(let i=0;i<70;i++)a.sync.enqueue('长'.repeat(3900)+i,{type:'index',index:0,choiceTexts:Array.from({length:8},(_,j)=>'选'.repeat(590)+j)});
  for(let i=0;i<5 && a.sync.pendingCount();i++)await a.sync.tick();
  assert.equal(a.sync.pendingCount(),0);
  assert.equal(Object.keys(f.engine().getSnapshot().entries).length,70);
});
