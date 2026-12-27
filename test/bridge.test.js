'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createBankEngine, createStore } = require('../shared-bank');
const { startBankBridge } = require('../bank-bridge');
const answer = value => ({type:'text', value});
const operation = (opId, key, value, baseVersion = null) => ({opId, key, kind:'upsert', baseVersion, answer:answer(value)});
const request = (engine, operations = [], extra = {}) => ({protocol:1, clientId:'test-client', epoch:engine.epoch, revision:-1, operations, ...extra});
function fixture(t, options) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-bridge-test-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  return {root, engine:createBankEngine(root, options)};
}
test('protocol: restart, durable receipts, conflict and deletion cannot lose or resurrect answers', t => {
  const {root, engine} = fixture(t);
  const op = operation('one','fictional question','first');
  const first = engine.exchangeV1(request(engine,[op]));
  assert.equal(first.acks[0].status,'accepted');
  assert.equal(engine.exchangeV1(request(engine,[op])).revision,first.revision);
  const changed = engine.exchangeV1(request(engine,[operation('two',op.key,'second',first.revision)]));
  assert.equal(changed.acks[0].status,'accepted');
  assert.equal(engine.exchangeV1(request(engine,[operation('three',op.key,'stale',first.revision)])).acks[0].status,'conflict');
  const restarted = createBankEngine(root);
  assert.notEqual(restarted.epoch,engine.epoch);
  assert.equal(restarted.exchangeV1(request(engine,[])).reset,true);
  assert.equal(restarted.exchangeV1(request(restarted,[op])).acks[0].status,'accepted');
  restarted.deleteKey(op.key);
  assert.equal(restarted.exchangeV1(request(restarted,[operation('four',op.key,'resurrect')])).acks[0].reason,'deleted');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,'verified.json'))),{});
});
test('protocol: op IDs are scoped to client and cannot acknowledge different payloads', t => {
  const {engine} = fixture(t);
  engine.exchangeV1(request(engine,[operation('same','first','one')]));
  const second = engine.exchangeV1(request(engine,[operation('same','second','two')],{clientId:'another-client'}));
  assert.equal(second.snapshot.entries.second.value,'two');
  const reused = engine.exchangeV1(request(engine,[operation('same','third','three')]));
  assert.equal(reused.acks[0].status,'rejected');
  assert.equal(reused.acks[0].reason,'op_id_reused');
});
test('protocol: legacy upload cannot overwrite a reviewed answer or promote model output', t => {
  const {root, engine} = fixture(t);
  engine.exchangeV1(request(engine,[operation('first','fictional','reviewed')]));
  const store = createStore(root);
  const frame = {url:()=> 'https://mooc1.chaoxing.com/course'};
  const source = {frame,page:{mainFrame:()=>frame}};
  store(source,-1,[['fictional',answer('stale')],['model',{...answer('guess'),verified:false}]]);
  assert.equal(store.engine.getSnapshot().entries.fictional.value,'reviewed');
  assert.equal(store.engine.getSnapshot().entries.model,undefined);
});
test('protocol: state write failure gives no acknowledgment and does not advance memory', t => {
  let fail = true;
  const {engine} = fixture(t,{writeStateFile(...args){if(fail) throw Error('disk unavailable');fs.writeFileSync(...args);}});
  const payload = request(engine,[operation('one','fictional','value')]);
  assert.throws(()=>engine.exchangeV1(payload),/disk unavailable/);
  assert.equal(engine.getRevision(),0);
  assert.deepEqual(engine.getSnapshot().entries,{});
  fail = false;
  assert.equal(engine.exchangeV1(payload).acks[0].status,'accepted');
});
test('protocol: export failure recovers from authoritative state after restart', t => {
  const {root,engine} = fixture(t,{writeExportFile(){throw Error('export unavailable');}});
  engine.exchangeV1(request(engine,[operation('one','fictional','value')]));
  const restarted = createBankEngine(root);
  assert.equal(restarted.getSnapshot().entries.fictional.value,'value');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root,'verified.json'))).fictional.value,'value');
});
test('protocol: malformed batch is atomic; invalid and unverified answers are rejected', t => {
  const {engine} = fixture(t);
  assert.ok(engine.exchangeV1(request(engine,[operation('one','first','value'),null])).error);
  assert.deepEqual(engine.getSnapshot().entries,{});
  for(const bad of [{type:'index',index:0},{type:'index',index:9,choiceTexts:['a','b']},{...answer('x'),verified:false}]) {
    const op = {...operation(JSON.stringify(bad),'bad','x'),answer:bad};
    assert.equal(engine.exchangeV1(request(engine,[op])).acks[0].status,'rejected');
  }
});
function httpRequest(bridge, payload, overrides = {}) {
  return new Promise((resolve,reject)=>{
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const req = http.request({host:'127.0.0.1',port:bridge.port,path:'/v1/bank/exchange',method:'POST',
      ...overrides,headers:{Host:'127.0.0.1:'+bridge.port,Authorization:'Bearer '+bridge.token,'Content-Type':'application/json',...overrides.headers}}, res=>{
      let text='';res.on('data',chunk=>text+=chunk);res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(text)}));
    });
    req.on('error',reject);req.end(body);
  });
}
test('HTTP: shared engine, authentication, Host, origin, path, media type and size guards', async t => {
  const {root,engine} = fixture(t);
  const bridge = await startBankBridge(root,engine,{port:0,maxBodyBytes:1024});
  t.after(()=>bridge.close());
  const payload = request(engine,[operation('one','http question','value')]);
  assert.equal((await httpRequest(bridge,payload)).status,200);
  assert.equal(engine.getSnapshot().entries['http question'].value,'value');
  for(const [overrides,status] of [
    [{headers:{Authorization:''}},401], [{headers:{Authorization:'Bearer wrong'}},401],
    [{headers:{Host:'evil.example'}},403], [{headers:{Origin:'https://evil.example'}},403],
    [{method:'GET'},405], [{path:'/wrong'},404], [{path:'/v1/bank/exchange?token=anything'},404],
    [{headers:{'Content-Type':'application/jsonp'}},415]
  ]) assert.equal((await httpRequest(bridge,payload,overrides)).status,status);
  assert.equal((await httpRequest(bridge,'x'.repeat(2048))).status,413);
  const both = await Promise.all(['a','b'].map(id=>httpRequest(bridge,request(engine,[operation(id,id,id)]))));
  assert.ok(both.every(r=>r.status===200));
  assert.ok(engine.getSnapshot().entries.a && engine.getSnapshot().entries.b);
});
test('config: Windows token file does not inherit broad directory permissions', {skip:process.platform!=='win32'}, async t => {
  const {root,engine}=fixture(t);
  const bridge=await startBankBridge(root,engine,{port:0});t.after(()=>bridge.close());
  const acl=require('node:child_process').execFileSync('icacls.exe',[bridge.configFile],{encoding:'utf8',windowsHide:true});
  assert.equal(acl.includes('(I)'),false);
});
