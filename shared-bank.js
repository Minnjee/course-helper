'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Only the reviewed-answer schema crosses between profiles. Never copy browser storage.
function cleanAnswer(answer) {
  if (!answer || typeof answer !== 'object') return null;
  const valid = n => Number.isInteger(n) && n >= 0 && n < 26;
  if (answer.type === 'index' && valid(answer.index)) return {type:'index',index:answer.index};
  if (answer.type === 'multiple' && Array.isArray(answer.indexes) && answer.indexes.length &&
      answer.indexes.length <= 26 && answer.indexes.every(valid) &&
      new Set(answer.indexes).size === answer.indexes.length) return {type:'multiple',indexes:answer.indexes};
  if (answer.type === 'text' && typeof answer.value === 'string' && answer.value.trim() &&
      answer.value.length <= 2000) return {type:'text',value:answer.value};
  return null;
}

function validKey(key) {
  return typeof key === 'string' && key.trim().length > 0 && key.length <= 4000 &&
    !['__proto__','constructor','prototype','__doubao_unverified__'].includes(key);
}

function createStore(root) {
  const file = path.join(root, 'verified.json');
  const bank = Object.create(null);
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
    return {revision, bank:version === revision ? null : {...bank}};
  };
}

module.exports = {createStore};
