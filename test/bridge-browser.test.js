'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const {chromium}=require('playwright-core');
const {openSlot,getStore}=require('../dual');
const {startBankBridge}=require('../bank-bridge');
test('offline browser: ordinary userscript HTTP and dual binding exchange reviewed answers and deletions',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ch-browser-bridge-'));
  const engine=getStore(root).engine;
  const bridge=await startBankBridge(root,engine,{port:0});
  const browser=await chromium.launch({channel:'msedge',headless:true});
  const ordinary=await browser.newContext();
  const dual=await openSlot('A',{root,headless:true,arkFactory:()=>({token:'offline-test',handle(){throw Error('paid API forbidden in test');}})});
  t.after(async()=>{await ordinary.close();await browser.close();await dual.close();await bridge.close();fs.rmSync(root,{recursive:true,force:true});});
  for(const ctx of [ordinary,dual])await ctx.route('**/*',r=>r.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html><video></video><main id="fixture"></main>'}));
  // Only the script-manager transport is substituted; the real HTTP server and user script execute.
  await ordinary.exposeBinding('__testGMRequest',async(_source,details)=>{
    assert.equal(details.url,'http://127.0.0.1:'+bridge.port+'/v1/bank/exchange');
    return new Promise((resolve,reject)=>{
      const req=http.request(details.url,{method:details.method,headers:details.headers},res=>{
        let body='';res.on('data',b=>body+=b);res.on('end',()=>resolve({status:res.statusCode,responseText:body,finalUrl:details.url}));
      });req.on('error',reject);req.end(details.data);
    });
  });
  await ordinary.addInitScript(({port,token})=>{
    const values=new Map([['dsl_bank_bridge_config',{port,token}]]);
    window.GM_getValue=(key,fallback)=>values.has(key)?values.get(key):fallback;
    window.GM_setValue=(key,value)=>values.set(key,value);
    window.GM_registerMenuCommand=()=>{};
    window.GM_xmlhttpRequest=details=>{
      const {method,url,headers,data}=details;
      window.__testGMRequest({method,url,headers,data}).then(details.onload,details.onerror);
      return {abort(){}};
    };
  },{port:bridge.port,token:bridge.token});
  const script=fs.readFileSync(path.join(__dirname,'../course-helper.user.js'),'utf8');
  await ordinary.addInitScript({content:'document.addEventListener("DOMContentLoaded",()=>{'+script+'});'});
  const a=await ordinary.newPage(),b=dual.pages()[0];
  for(const p of [a,b]) {p.setDefaultTimeout(15000);await p.goto('https://mooc1.chaoxing.com/course');}
  async function review(p,title){await p.evaluate(title=>document.querySelector('#fixture').innerHTML='<div class="TiMu"><div class="title">'+title+'</div><label><input type="radio" name="s">A. 甲</label><label><input type="radio" name="s">B. 乙</label><div class="right_answer">正确答案：B</div></div>',title);}
  const inBank=(p,title)=>p.waitForFunction(title=>JSON.parse(localStorage['dsl_qbank_'+location.hostname]||'{}')[title]?.index===1,title);
  await review(a,'普通测试新题');await inBank(b,'普通测试新题');
  await review(b,'双开测试新题');await inBank(a,'双开测试新题');
  assert.equal(Object.keys(engine.getSnapshot().entries).length,2);
  for(const p of [a,b])assert.equal(await p.evaluate(token=>JSON.stringify(localStorage).includes(token),bridge.token),false);
  await a.evaluate(()=>document.querySelector('#fixture').innerHTML='');
  engine.deleteKey('普通测试新题');
  for(const p of [a,b])await p.waitForFunction(()=>!Object.hasOwn(JSON.parse(localStorage['dsl_qbank_'+location.hostname]||'{}'),'普通测试新题'));
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(root,'verified.json')))),['双开测试新题']);
});
