'use strict';
// Explicit paid smoke test. Edge sees only a synthetic page. The launcher sends the real request.
const fs=require('node:fs/promises');
const path=require('node:path');
const {chromium}=require('playwright-core');
const {createArk}=require('../ark');
const letter=i=>String.fromCharCode(65+i);
const examples=[
  ['单选','以下哪个数严格小于 0.2？',['.25','.15','1.5','2.5'],'B'],
  ['多选','下列哪些不是质数？',['1','2','9','17'],'AC',true],
  ['判断','所有能被 6 整除的整数都能被 3 整除。',['错误','正确'],'B'],
  ['单选','在十六进制表示法中，十进制的十三写成哪个符号？',['A','C','D','F'],'C'],
  ['多选','三位数 210 能被以下哪些整数整除？',['6','8','14','15'],'ACD'],
  ['单选','某指标由 25% 上升至 30%，相对增长率是多少？',['5%','16.67%','20%','30%'],'C',true],
  ['单选','甲比乙高，丙比乙矮，丁与甲等高。下列哪项不能成立？',['丁比乙高','甲比丙高','丙比丁高','甲与丁等高'],'C'],
  ['填空','十进制整数 13 除以 5 的余数为（只填阿拉伯数字）。',[],'3']
];
async function run(){
  if(!process.argv.includes('--live')) throw Error('Paid model call requires --live');
  const script=await fs.readFile(path.join(__dirname,'../course-helper.user.js'),'utf8');
  const root=path.join(process.env.LOCALAPPDATA,'CourseHelper','Edge');
  const ark=createArk(root);
  const browser=await chromium.launch({channel:'msedge'});
  try{
    const page=await browser.newPage();
    let calls=0,usage,status;
    const html=examples.map(([type,question,options,,image],n)=>
      '<div class="TiMu '+(image?'font-cxsecret':'')+'"><h3 class="title">【'+type+'题】'+question+'</h3>'+
      (options.length?options.map((v,i)=>'<label><input name="q'+n+'" type="'+(type==='多选'?'checkbox':'radio')+'">'+letter(i)+'. '+v+'</label>').join(''):'<textarea></textarea>')+'</div>').join('');
    await page.route('**/*',r=>r.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html>'+html}));
    await page.exposeBinding('mockCourseRequest',async(src,op,data)=>{
      if(op!=='answer'||++calls>1) throw Error('Request limit reached');
      const res=await ark.handle(src,ark.token,op,data);
      status=res?.status;

      if(status===200)usage=JSON.parse(res.responseText).usage?.total_tokens;
      return res;
    });
    await page.goto('https://mooc1.chaoxing.com/course');
    await page.evaluate(()=>{
      localStorage.dsl_autoanswer_B='1';
      localStorage['dsl_ark_enabled_'+location.hostname+'_B']='1';
      localStorage.dsl_autonext='0';
    });
    await page.addScriptTag({content:"(()=>{const courseHelperSlot='B',courseHelperArk=window.mockCourseRequest;\n"+script+"\n})()"});
    await page.waitForFunction(()=>{const msg=document.querySelector('#dsl-helper-quiz')?.textContent||'';return msg.includes('已填')&&!msg.includes('正在请求')},null,{timeout:195000});
    const actual=await page.locator('.TiMu').evaluateAll(qs=>qs.map(q=>q.querySelector('textarea')?.value??Array.from(q.querySelectorAll('input')).map((v,i)=>v.checked?String.fromCharCode(65+i):'').join('')));
    console.log({status,calls,usage,actual,correct:actual.filter((a,i)=>a===examples[i][3]).length,blank:actual.filter(a=>!a).length,summary:await page.locator('#dsl-helper-quiz').textContent()});
    if(status!==200)process.exitCode=1;
  }finally{await browser.close()}
}
run().catch(error=>{console.error(error.name);process.exitCode=1});
