'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Only the reviewed-answer schema crosses between profiles. Never copy browser storage.
function cleanAnswer(answer) {
  if (!answer || typeof answer !== 'object') return null;
  const valid = n => Number.isInteger(n) && n >= 0 && n < 26;
  function withChoices(clean) {
    const items=answer.choiceTexts;
    if (items===undefined) return clean;
    if (!Array.isArray(items) || items.length<2 || items.length>8 || new Set(items).size!==items.length ||
        !items.every(x=>typeof x==='string' && x.trim() && x.length<=600) ||
        !(clean.indexes||[clean.index]).every(i=>i<items.length)) return null;
    return {...clean,choiceTexts:items};
  }
  if (answer.type === 'index' && valid(answer.index)) return withChoices({type:'index',index:answer.index});
  if (answer.type === 'multiple' && Array.isArray(answer.indexes) && answer.indexes.length &&
      answer.indexes.length <= 26 && answer.indexes.every(valid) &&
      new Set(answer.indexes).size === answer.indexes.length) return withChoices({type:'multiple',indexes:answer.indexes});
  if (answer.type === 'text' && typeof answer.value === 'string' && answer.value.trim() &&
      answer.value.length <= 2000) return {type:'text',value:answer.value};
  return null;
}

function validKey(key) {
  return typeof key === 'string' && key.trim().length > 0 && key.length <= 4000 &&
    !['__proto__','constructor','prototype','__doubao_unverified__'].includes(key);
}

// Import only explicit exports. Model suggestions stay separate from reviewed answers.
function importBank(root, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('题库格式错误');
  const reviewed = Object.create(null), unverified = Object.create(null);
  for (const [key, value] of Object.entries(data)) {
    if (key === '__doubao_unverified__') continue;
    const answer = cleanAnswer(value);
    if (!validKey(key) || !answer) throw new Error('发现无效答案，未导入');
    reviewed[key] = answer;
  }
  for (const [id, entry] of Object.entries(data.__doubao_unverified__ || {})) {
    const parts = JSON.parse(id);
    if (!Array.isArray(parts) || parts.length !== 4 || entry.source !== 'doubao' || entry.verified !== false ||
        !Array.isArray(entry.options) || typeof entry.value !== 'string' || typeof entry.question !== 'string')
      throw new Error('豆包缓存格式错误');
    const {question,type,options,rendered,savedAt,selected,value} = entry;
    unverified[id] = {source:'doubao',verified:false,question,type,options,rendered,savedAt,selected,value};
  }
  fs.mkdirSync(root,{recursive:true});
  const files = [['verified.json', reviewed],['unverified-mooc1.json',unverified]].map(([name, incoming])=>{
    const file=path.join(root,name);
    const old=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{};
    if (!old || Array.isArray(old) || typeof old!=='object') throw new Error('已有题库异常');
    const merged = {...incoming,...old};
    if (name === 'verified.json') {
      for (const [k, v] of Object.entries(incoming)) {
        if (Array.isArray(v.choiceTexts) && old[k] && !Array.isArray(old[k].choiceTexts)) merged[k] = v;
      }
    }
    const json=JSON.stringify(merged);
    if (Buffer.byteLength(json)>8*1024*1024) throw new Error('合并题库太大');
    return {file,json};
  });
  for(const {file,json} of files) {
    const tmp=file+'.'+process.pid+'.tmp';
    fs.writeFileSync(tmp,json,{mode:0o600,flag:'wx'});
    fs.renameSync(tmp,file);
  }
  return [Object.keys(reviewed).length,Object.keys(unverified).length];
}

function createStore(root) {
  const file = path.join(root, 'verified.json');
  const bank = Object.create(null);
  const imported = path.join(root,'unverified-mooc1.json');
  const suggestions = fs.existsSync(imported) ? JSON.parse(fs.readFileSync(imported,'utf8')) : null;
  let revision = 0;
  if (fs.existsSync(file)) {
    const saved = JSON.parse(fs.readFileSync(file,'utf8'));
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('题库文件格式不正确');
    for (const [key, value] of Object.entries(saved)) {
      const answer = cleanAnswer(value);
      if (!validKey(key) || !answer) throw new Error('题库记录格式不正确');
      bank[key] = answer;
    }
  }
  return function exchange({page,frame}, version, rows = []) {
    if (frame !== page.mainFrame() || !/^https:\/\/(?:mooc\d+(?:-ans)?|i)\.chaoxing\.com$/.test(new URL(frame.url()).origin)) return null;
    if (!Array.isArray(rows) || rows.length > 500) return null;
    const edits = Object.create(null);
    for (const row of rows) {
      if (!Array.isArray(row) || !validKey(row[0])) return null;
      const answer = cleanAnswer(row[1]);
      if (!answer) return null;
      if (bank[row[0]] && Array.isArray(bank[row[0]].choiceTexts) && !Array.isArray(answer.choiceTexts)) continue;
      if (JSON.stringify(bank[row[0]]) !== JSON.stringify(answer)) edits[row[0]] = answer;
    }
    if (Object.keys(edits).length) {
      const json = JSON.stringify({...bank,...edits});
      if (Buffer.byteLength(json) > 8*1024*1024) throw new Error('共享题库已达到容量限制');
      fs.mkdirSync(root,{recursive:true});
      const temp = file + '.' + process.pid + '.tmp';
      fs.writeFileSync(temp,json,{mode:0o600});
      fs.renameSync(temp,file);
      Object.assign(bank,edits);
      revision++;
    }
    const result = {revision, bank:version === revision ? null : {...bank}};
    if (version === -1 && suggestions && new URL(frame.url()).origin === 'https://mooc1.chaoxing.com')
      result.unverified = suggestions;
    return result;
  };
}

module.exports = {createStore, importBank};

if (require.main === module) {
  const input = process.argv[2];
  if (!input || !/^course-helper-bank-mooc1\.chaoxing\.com(?: \(\d+\))?\.json$/i.test(path.basename(input)))
    throw new Error('请选择 mooc1.chaoxing.com 的题库导出文件');
  const root = path.join(process.env.LOCALAPPDATA,'CourseHelper','Edge');
  const counts=importBank(root,JSON.parse(fs.readFileSync(input,'utf8')));
  console.log('普通题库 %d 条，豆包未验证 %d 条。',...counts);
}
