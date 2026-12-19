'use strict';
// Explicit paid smoke test. Edge sees only a synthetic page. The launcher sends the real request.
const fs=require('node:fs/promises');
const path=require('node:path');
const {chromium}=require('playwright-core');
const {createArk}=require('../ark');
const letter=i=>String.fromCharCode(65+i);
const fast=process.argv.includes('--fast');
const examples=process.argv.includes('--compare') ? [
  ['填空','某比例由40%升至52%，增加____个百分点（只填数字）。',[],'12',true],
  ['填空','“创新、协调、绿色、开放、____”是新发展理念的五个方面（两个汉字）。',[],'共享',true],
  ['多选','甲、乙、丙三人分别得80、90、100分。以下成立的有？',['均值为90','中位数为90','极差为10','有三分之一高于均值'],'ABD',true],
  ['判断','先涨价20%再降价20%，最终价格不变。',['错误','正确'],'A'],
  ['单选','某单位共有100人，参加甲组的有65人，乙组有55人，两个组都未参加的有10人，同时参加两组的有多少人？',['20人','30人','40人','45人'],'B'],
  ['多选','依据材料“所有甲都是乙，有些乙是丙”，哪些结论不一定成立？',['有些甲是丙','有些丙是乙','所有乙都是甲','所有甲都是丙'],'ACD'],
  ['填空','中国式现代化是全体人民____的现代化（填四个汉字）。',[],'共同富裕',true],
  ['单选','不属于社会保障体系中社会保险的是哪一项？',['基本养老保险','工伤保险','失业保险','商业人寿保险'],'D']
] : process.argv.includes('--fill') ? [
  ['填空','一个世纪有____年（填阿拉伯数字）。',[],'100'],
  ['填空','中国的首都是____（填两个汉字）。',[],'北京'],
  ['填空','成语“守株____”最后两个字是？',[],'待兔'],
  ['填空','一公顷等于____平方米（只填数字）。',[],'10000'],
  ['填空','中国古代四大发明中的____术以蔡伦改进而闻名（填两个汉字）。',[],'造纸'],
  ['填空','十进制 21 转换成二进制是____（只填 0 和 1）。',[],'10101'],
  ['填空','“五位一体”总体布局包括经济建设、政治建设、文化建设、社会建设、____建设（四个汉字）。',[],'生态文明'],
  ['填空','“两个维护”中的第一个维护是坚决维护习近平总书记党中央的核心、全党的____地位（两个汉字）。',[],'核心']
] : [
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
  const script=process.argv.includes('--baseline') ?
    require('node:child_process').execFileSync('git',['show','v0.8.8:course-helper.user.js'],{cwd:__dirname,encoding:'utf8'}) :
    await fs.readFile(path.join(__dirname,'../course-helper.user.js'),'utf8');
  const root=path.join(process.env.LOCALAPPDATA,'CourseHelper','Edge');
  let ark, altId=process.env.COURSE_HELPER_ALT_MODEL;
  if(process.argv.includes('--iam')){
    const identity=require('../ark-iam');
    const auth=await identity.iam();
    altId=auth.model;
    console.log({auth:'IAM',endpoint:auth.model});
    ark=createArk(identity.folder,async()=>auth,async(url,options)=>{
      if(JSON.parse(options.body).model!==auth.model) throw Error('Unexpected endpoint');
      return fetch(url,options);
    });
  }else ark=createArk(root);
  if(process.argv.includes('--alt')&&!/^ep-[a-zA-Z0-9_-]{3,128}$/.test(altId)) throw Error('Set COURSE_HELPER_ALT_MODEL');
  const browser=await chromium.launch({channel:'msedge'});
  try{
    const page=await browser.newPage();
    let calls=0,usage,status,apiMs,mode;
    const html=(process.argv.includes('--fill')?'<style>.title{font-family:cxsecret,sans-serif}</style>':'')+examples.map(([type,question,options,,image],n)=>
      '<div class="TiMu '+(image?'font-cxsecret':'')+'"><h3 class="title">【'+type+'题】'+question+'</h3>'+
      (options.length?options.map((v,i)=>'<label><input name="q'+n+'" type="'+(type==='多选'?'checkbox':'radio')+'">'+letter(i)+'. '+v+'</label>').join(''):'<textarea></textarea>')+'</div>').join('');
    await page.route('**/*',r=>r.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html>'+html}));
    await page.exposeBinding('mockCourseRequest',async(src,op,data)=>{
      if(op!=='answer'||++calls>1) throw Error('Request limit reached');
      mode=JSON.parse(data).thinking?.type;
      const started=performance.now();
      const res=await ark.handle(src,ark.token,op,data);
      apiMs=Math.round(performance.now()-started);
      status=res?.status;

      if(status===200)usage=JSON.parse(res.responseText).usage?.total_tokens;
      return res;
    });
    await page.goto('https://mooc1.chaoxing.com/course');
    await page.evaluate(({fast,alt,altId})=>{
      localStorage.dsl_ark_thinking_B=fast?'0':'1';
      if(alt) localStorage.dsl_ark_profile_id_B=altId;
      localStorage.dsl_ark_profile_B=alt?'alt':'primary';
      localStorage.dsl_autoanswer_B='1';
      localStorage['dsl_ark_enabled_'+location.hostname+'_B']='1';
      localStorage.dsl_autonext='0';
    },{fast,altId,alt:process.argv.includes('--alt')});
    const start=performance.now();
    await page.addScriptTag({content:"(()=>{const courseHelperSlot='B',courseHelperArk=window.mockCourseRequest;\n"+script+"\n})()"});
    await page.waitForFunction(()=>{const msg=document.querySelector('#dsl-helper-quiz')?.textContent||'';return (msg.includes('字体未就绪')||msg.includes('已填'))&&!msg.includes('正在请求')},null,{timeout:195000});
    const actual=await page.locator('.TiMu').evaluateAll(qs=>qs.map(q=>q.querySelector('textarea')?.value??Array.from(q.querySelectorAll('input')).map((v,i)=>v.checked?String.fromCharCode(65+i):'').join('')));
    console.log({mode,apiMs,totalMs:Math.round(performance.now()-start),baseline:process.argv.includes('--baseline'),status,calls,usage,actual,wrong:actual.filter((a,i)=>a&&a!==examples[i][3]).length,correct:actual.filter((a,i)=>a===examples[i][3]).length,blank:actual.filter(a=>!a).length,summary:await page.locator('#dsl-helper-quiz').textContent()});
    if(status!==200)process.exitCode=1;
  }finally{await browser.close()}
}
run().catch(error=>{console.error(error.name);process.exitCode=1});
