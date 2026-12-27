const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { openSlot } = require('../dual');

for (const slot of ['A', 'B']) test(slot + ': submission confirmation defaults off, clears callbacks and persists per slot', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'submit-confirm-'));
  let ctx;
  t.after(async () => { if (ctx) await ctx.close(); await fs.rm(root, {recursive:true, force:true, maxRetries:4}); });
  async function start() {
    ctx = await openSlot(slot, {root, headless:true});
    await ctx.route('**/*', r => r.fulfill({contentType:'text/html; charset=utf-8', body:'<!doctype html><div class="TiMu"><div class="title">确认开关模拟题</div><label><input type="radio" name="q">甲</label><label><input type="radio" name="q">乙</label></div><button onclick="window.sent=(window.sent||0)+1">提交</button>'}));
    const p = ctx.pages()[0] || await ctx.newPage();
    await p.clock.install({time:new Date('2026-01-01T00:00:00Z')});
    await p.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
    await p.goto('https://mooc1.chaoxing.com/course');
    await p.locator('#dsl-helper-btn').click({force:true});
    return p;
  }
  let p = await start();
  const confirm = p.locator('#dsl-helper-submitconfirm');
  assert.equal(await confirm.isChecked(), false);
  await p.locator('#dsl-helper-autoanswer').check();
  await p.locator('#dsl-helper-autosubmit').check();
  await p.clock.runFor(12000);
  assert.equal(await p.evaluate(() => window.sent || 0), 0, 'unknown answer still blocks submission');
  await p.evaluate(() => {
    window._courseHelperQuestionBank = {'确认开关模拟题':{type:'index',index:1,choiceTexts:['甲','乙']}};
  });
  await confirm.check();
  await p.clock.runFor(12000);
  assert.equal(await p.locator('#dsl-helper-approve').isVisible(), true);
  await p.locator('#dsl-helper-autosubmit').uncheck();
  assert.equal(await p.evaluate(() => document.querySelector('#dsl-helper-approve').onclick), null);
  assert.equal(await p.locator('#dsl-helper-approve').isVisible(), false);
  await p.locator('#dsl-helper-autosubmit').check();
  await p.clock.runFor(12000);
  assert.equal(await p.locator('#dsl-helper-approve').isVisible(), true);
  await p.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<div id="popcontent">确认提交</div>'));
  await confirm.uncheck();
  assert.equal(await p.evaluate(() => document.querySelector('#dsl-helper-approve').onclick), null);
  assert.equal(await p.locator('#dsl-helper-approve').isVisible(), false);
  await p.clock.runFor(6000);
  assert.equal(await p.evaluate(() => window.sent || 0), 0, 'existing platform prompt blocks submission');
  await p.evaluate(() => document.querySelector('#popcontent').remove());
  await p.clock.runFor(6000);
  assert.equal(await p.evaluate(() => window.sent), 1);
  await confirm.check();
  await p.evaluate(slot => {
    localStorage.setItem('dsl_submitconfirm_' + (slot === 'A' ? 'B' : 'A'), '0');
  }, slot);
  await ctx.close(); ctx = null;
  p = await start();
  assert.equal(await p.locator('#dsl-helper-submitconfirm').isChecked(), true);
  assert.equal(await p.evaluate(slot => localStorage.getItem('dsl_submitconfirm_' + slot), slot), '1');
});

test('dual: two persistent Edge profiles isolate sessions, playback, quiz pauses and settings', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'course-helper-test-'));
  const running = new Set();
  t.after(async()=>{
    await Promise.all([...running].map(ctx=>ctx.close()));
    await fs.rm(root,{recursive:true,force:true,maxRetries:4,retryDelay:200});
  });
  const url = 'https://mooc1.chaoxing.com/course';
  const fixture = '<!doctype html><video muted></video><button id="prevNextFocusNext" onclick="turns++">下一节</button>';
  async function start(slot) {
    const ctx = await openSlot(slot, {root, headless:true});
    running.add(ctx);
    ctx.on('close',()=>running.delete(ctx));
    ctx.setDefaultTimeout(5000);
    await ctx.route('**/*', r=>r.fulfill({contentType:'text/html; charset=utf-8',body:fixture}));
    const p = ctx.pages()[0] || await ctx.newPage();
    await p.clock.install({time:new Date('2026-01-01T00:00:00Z')});
    await p.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
    await p.goto(url);
    await p.evaluate(()=>{
      window.turns=0;
      window.plays=0;
      const v=document.querySelector('video');
      Object.defineProperties(v,{
        paused:{writable:true,value:true},ended:{writable:true,value:false},
        duration:{value:120},currentTime:{value:10,writable:true}
      });
      v.play=()=>{window.plays++;v.paused=false;return Promise.resolve();};
    });
    assert.equal(await p.locator('#dsl-profile').textContent(), '账号 '+slot);
    return p;
  }
  const [a,b]=await Promise.all(['A','B'].map(start));
  const set=(p,id)=>p.evaluate(id=>{
    document.cookie='sample='+id+'; Max-Age=3600; Path=/; Secure';
    localStorage.dsl_speed=id==='A'?'1.5':'2';
    localStorage.dsl_qbank_test=id;
    localStorage.dsl_autoanswer=localStorage.dsl_autosubmit='1';
  },id);
  await Promise.all([set(a,'A'),set(b,'B')]);
  await a.evaluate(()=>{
    localStorage.dsl_doubao_bank_test = 'unverified-a';
    document.body.insertAdjacentHTML('beforeend','<div class="TiMu"><div class="title">共享测试题</div><label><input type="radio" name="s">A. 甲</label><label><input type="radio" name="s">B. 乙</label><div class="right_answer">正确答案：B</div></div>');
  });
  const tick=async(ms)=>Promise.all([a.clock.runFor(ms),b.clock.runFor(ms)]);
  await tick(3000);
  await a.waitForFunction(()=>document.querySelector('#dsl-helper-bankcount').textContent.includes('双账号已同步'));
  await a.evaluate(()=>document.querySelector('.TiMu').remove());
  await tick(3000);
  await b.waitForFunction(()=>!!localStorage['dsl_qbank_'+location.hostname]);
  const expectedShared={'共享测试题':{type:'index',index:1,choiceTexts:['甲','乙']}};
  assert.deepEqual(await b.evaluate(()=>JSON.parse(localStorage['dsl_qbank_'+location.hostname])),expectedShared);
  assert.equal(await b.evaluate(()=>localStorage.dsl_doubao_bank_test),undefined);
  await b.locator('#dsl-helper-btn').click({force:true});
  await b.getByPlaceholder('搜索共享题库').fill('共享测试');
  assert.match(await b.locator('#dsl-helper').textContent(),/共享测试题\s*B/);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root,'verified.json'),'utf8')),expectedShared);
  for(const [p,id] of [[a,'A'],[b,'B']]) {
    assert.deepEqual(await p.evaluate(()=>[document.cookie,localStorage.dsl_qbank_test,plays,document.querySelector('video').playbackRate]),
      ['sample='+id,id,1,id==='A'?1.5:2]);
    assert.equal(await p.locator('#dsl-helper-autonext').isChecked(),true);
    assert.equal(await p.locator('#dsl-helper-autoanswer').isEnabled(),true);
  }
  await b.evaluate(()=>document.body.insertAdjacentHTML('beforeend',
    '<div class="TiMu"><div class="title">测试</div><input type="radio"></div><button onclick="turns++">提交</button>'));
  await Promise.all([a,b].map(p=>p.evaluate(()=>{
    const v=document.querySelector('video'); v.ended=v.paused=true;v.currentTime=120;
    v.dispatchEvent(new Event('ended'));
  })));
  await tick(15000);
  assert.equal(await a.evaluate(()=>turns),1);
  assert.equal(await b.evaluate(()=>turns),0);
  assert.equal(await b.locator('.TiMu input').isChecked(),false);
  await b.evaluate(()=>{
    document.querySelector('.TiMu').outerHTML='<div class="TiMu"><div class="title">共享测试题</div><label><input type="radio" name="r">甲</label><label><input type="radio" name="r">乙</label></div>';
  });
  await b.locator('#dsl-helper-autoanswer').check();
  await b.locator('#dsl-helper-submitconfirm').check();
  await b.locator('#dsl-helper-autosubmit').check();
  await tick(12000);
  assert.equal(await b.locator('.TiMu input').nth(1).isChecked(),true);
  const approve=b.locator('#dsl-helper-approve');
  assert.equal(await approve.isVisible(),true);
  await approve.evaluate(el=>el.click());
  await tick(6000);
  assert.equal(await b.evaluate(()=>turns),0);
  await approve.click();
  await tick(6000);
  assert.equal(await b.evaluate(()=>turns),1);
  await a.evaluate(()=>document.getElementById('dsl-helper-autonext').click());
  await a.context().close();
  assert.equal(await b.evaluate(()=>document.cookie),'sample=B');
  const again=await start('A');
  assert.deepEqual(await again.evaluate(()=>[document.cookie,localStorage.dsl_qbank_test,document.getElementById('dsl-helper-autonext').checked]),['sample=A','A',false]);
  // Check that a new tab inherits the right slot and can play a real, offline video stream.
  const streams=await Promise.all([again,b].map(async p=>{
    const tab=await p.context().newPage();
    await tab.goto(url + '/stream');
    await tab.evaluate(()=>{
      localStorage.dsl_autonext='1';
      const canvas=document.createElement('canvas');
      canvas.width=160;canvas.height=90;
      const ctx=canvas.getContext('2d');
      setInterval(()=>{ctx.fillStyle=Date.now()%200<100?'red':'blue';ctx.fillRect(0,0,160,90);},70);
      document.querySelector('video').srcObject=canvas.captureStream(12);
    });
    await tab.clock.resume();
    return tab;
  }));
  await Promise.all(streams.map(tab=>tab.waitForFunction(()=>{
    const v=document.querySelector('video');
    return !v.paused && v.currentTime>0.2;
  },null,{timeout:12000})));
  assert.deepEqual(await Promise.all(streams.map(tab=>tab.locator('#dsl-profile').textContent())),['账号 A','账号 B']);
  await b.goto('https://chaoxing.com.example.org/course');
  assert.equal(await b.locator('#dsl-profile, #dsl-helper-btn').count(),0);
  assert.equal(await b.evaluate(()=>window.__courseHelperExchange(-1,[])),null);
  await b.goto('https://passport2.chaoxing.com/login');
  assert.equal(await b.locator('#dsl-helper-btn').count(),0);
});

test('shared bank: reload from disk, reject foreign origins and keep only answer fields', async t=>{
  const {createStore}=require('../shared-bank');
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'verified-test-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const src=url=>{
    const frame={url:()=>url};
    return {frame,page:{mainFrame:()=>frame}};
  };
  const local=src('https://mooc1.chaoxing.com/course');
  const store=createStore(root);
  assert.equal(store(src('https://mooc1.chaoxing.com.example.com'),-1),null);
  assert.equal(store(src('https://passport2.chaoxing.com'),-1),null);
  assert.equal(store({...local,frame:src('https://mooc1.chaoxing.com').frame},-1),null);
  assert.equal(store(local,-1,[['__proto__',{type:'index',index:0}]]),null);
  assert.equal(store(local,-1,[['bad',{type:'multiple',indexes:[0,0]}]]),null);
  const rows=[['题目',{type:'multiple',indexes:[0,2],choiceTexts:['甲','乙','丙','丁'],unrelated:'ignored'}]];
  const {revision}=store(local,-1,rows);
  assert.equal(store(local,revision,rows).bank,null);
  assert.deepEqual(createStore(root)(local,-1).bank,{'题目':{type:'multiple',indexes:[0,2],choiceTexts:['甲','乙','丙','丁']}});
});

for(const slot of ['A','B']) test(slot+': model settings stay in launcher, mock answers cached locally, submit waits',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'slot-b-'));
  const {createArk}=require('../ark');
  let requests=0;
  const arkFactory=dir=>createArk(dir,async()=>({model:'doubao-test',key:'private-unit-key'}),async(url,opts)=>{
    requests++;
    assert.equal(url,'https://ark.cn-beijing.volces.com/api/v3/chat/completions');
    assert.equal(opts.headers.Authorization,'Bearer private-unit-key');
    const sent=JSON.parse(opts.body);
    assert.equal(sent.model,slot==='A'?'doubao-test':'ep-test-alt');
    assert.deepEqual(sent.thinking,{type:slot==='A'?'enabled':'disabled'});
    assert.equal(sent.max_tokens,slot==='A'?8192:1536);
    return {status:200,text:async()=>JSON.stringify({choices:[{finish_reason:'stop',
      message:{content:JSON.stringify({answers:[{id:1,answer:'B'}]})}}]})};
  });
  const ctx=await openSlot(slot,{root,headless:true,arkFactory});
  t.after(async()=>{await ctx.close();await fs.rm(root,{recursive:true,force:true,maxRetries:4});});
  await ctx.route('**/*',route=>route.fulfill({contentType:'text/html; charset=utf-8',
    body:'<!doctype html><video></video><div class="TiMu"><div class="Zy_TItle">1 【单选题】天空颜色</div><label><input name="color" type="radio">A. 绿色</label><label><input name="color" type="radio">B. 蓝色</label></div><button onclick="window.sent=true">提交</button>'}));
  const p=ctx.pages()[0];
  p.setDefaultTimeout(6000);
  await p.goto('https://mooc1.chaoxing.com/course');
  await p.locator('#dsl-helper-btn').click();
  await p.locator('#dsl-helper-arkconfig').click();
  await p.locator('#dsl-helper-doubao').check();
  await p.waitForFunction(slot=>localStorage['dsl_ark_enabled_'+location.hostname+'_'+slot]==='1',slot);
  if(slot==='B') await p.locator('#dsl-helper-arkthinking').uncheck();
  if(slot==='B') {
    p.once('dialog',d=>d.accept('ep-test-alt'));
    await p.locator('#dsl-helper-arkmodel').focus();
    await p.keyboard.press('ArrowDown');
  }
  await p.locator('#dsl-helper-autoanswer').check();
  await p.locator('#dsl-helper-submitconfirm').check();
    await p.locator('#dsl-helper-autosubmit').check();
  await p.locator('#dsl-helper-approve').waitFor({timeout:16000});
  assert.equal(await p.locator('.TiMu input').nth(1).isChecked(),true);
  assert.equal(requests,1);
  assert.equal(await p.evaluate(()=>!!window.sent),false);
  assert.equal(await p.evaluate(()=>JSON.stringify(localStorage).includes('private-unit-key')),false);
  assert.equal(await p.evaluate(()=>Object.keys(localStorage).some(k=>k.includes('doubao_bank'))),true);
  assert.equal(await p.evaluate(()=>window.__courseHelperArk('bad','check')),null);
  await assert.rejects(fs.access(path.join(root,'verified.json')));
});

test('import: preserve existing corrections and keep model answers separate on the original host', async t=>{
  const {importBank,createStore}=require('../shared-bank');
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'bank-import-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const original={type:'index',index:1,choiceTexts:['甲','乙']};
  const id=JSON.stringify(['单选',false,'题目',['甲','乙']]);
  const data={test:original,__doubao_unverified__:{[id]:{
    question:'题目',source:'doubao',verified:false,options:['甲','乙'],value:'A',selected:['甲']
  }}};
  assert.deepEqual(importBank(root,data),[1,1]);
  importBank(root,{test:{type:'index',index:0,choiceTexts:['甲','乙']}});
  const store=createStore(root);
  const source=host=>{const frame={url:()=> 'https://'+host+'.chaoxing.com/course'};return {frame,page:{mainFrame:()=>frame}};};
  const initial=store(source('mooc1'),-1);
  assert.deepEqual(initial.bank,{test:original});
  assert.equal(initial.unverified[id].value,'A');
  assert.equal(store(source('i'),-1).unverified,undefined);
  assert.equal(store(source('mooc1'),initial.revision).unverified,undefined);
  assert.throws(()=>importBank(root,{test:{type:'index',index:-1}}));
});

test('A and B share saved settings but never accept each other’s request tokens', async t=>{
  const {createArk}=require('../ark');
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'dual-ark-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const file=path.join(root,'ark-B.xml');
  const read=async dir=>({model:'doubao-test',key:await fs.readFile(path.join(dir,'ark-B.xml'),'utf8')});
  const used=[];
  const send=async (_,options)=>{
    used.push(options.headers.Authorization);
    return {status:200,text:async()=>'{}'};
  };
  const a=createArk(root,read,send), b=createArk(root,read,send);
  const frame={url:()=> 'https://mooc1.chaoxing.com/course'};
  const src={frame,page:{mainFrame:()=>frame}};
  const body=JSON.stringify({messages:[{role:'system'},{role:'user'}]});
  await fs.writeFile(file,'mock-one');
  assert.equal(await a.handle(src,b.token,'check'),null);
  assert.equal(await a.handle(src,a.token,'check'),'doubao-test');
  await a.handle(src,a.token,'answer',body);
  await fs.writeFile(file,'mock-two');
  await fs.utimes(file,100000,100000);
  assert.equal(await b.handle(src,b.token,'configure'),'doubao-test');
  await a.handle(src,a.token,'answer',body);
  assert.deepEqual(used,['Bearer mock-one','Bearer mock-two']);
});

test('dual: both profiles leave the reading notice once, then wait for the video', async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'dual-reading-'));
  const contexts=[];
  t.after(async()=>{
    await Promise.all(contexts.map(ctx=>ctx.close()));
    await fs.rm(root,{recursive:true,force:true,maxRetries:4});
  });
  await Promise.all(['A','B'].map(async slot=>{
    const ctx=await openSlot(slot,{root,headless:true});
    contexts.push(ctx);
    await ctx.route('**/*',r=>{
      const path=new URL(r.request().url()).pathname;
      const body=path==='/mooc-ans/knowledge/cards'
        ? '<main id="pageDiv"><h2>请认真阅读</h2><p>本课程共有六个专题，包含专家视频讲解和章节测试。请留意课程安排。</p></main>'
        : '<iframe src="/mooc-ans/knowledge/cards"></iframe><button id="prevNextFocusNext" onclick="window.turns++;document.querySelector(\'iframe\').contentDocument.querySelector(\'main\').innerHTML=\'&lt;video&gt;&lt;/video&gt;\'">下一节</button>';
      return r.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html>'+body});
    });
    const tab=ctx.pages()[0];
    await tab.goto('https://mooc1.chaoxing.com/mycourse/studentstudy');
    await tab.evaluate(()=>window.turns=0);
    await tab.waitForFunction(()=>window.turns===1,null,{timeout:18000});
    await tab.waitForFunction(()=>document.querySelector('#dsl-helper-status')?.textContent.includes('视频 1/1'),null,{timeout:8000});
    assert.equal(await tab.evaluate(()=>window.turns),1);
  }));
});
