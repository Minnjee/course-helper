'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStore, importBank } = require('../shared-bank');

const userJsPath = path.join(__dirname, '..', 'course-helper.user.js');
const userJs = fs.readFileSync(userJsPath, 'utf8');
const alignReviewed = new Function(
  'arkQuestion',
  userJs.slice(userJs.indexOf('  function normalizeAnswer('), userJs.indexOf('  function questionBankSource(')) + ';return alignReviewed'
)(q => q);

test('alignReviewed: remaps reordered single and multiple choices by full option text', () => {
  const single = { type: 'index', index: 3, choiceTexts: ['60%', '80%', '70%', '90%'] };
  const mappedSingle = alignReviewed(single, { options: ['90%', '70%', '60%', '80%'] });
  assert.deepEqual(mappedSingle, { type: 'index', index: 0 });

  const multi = { type: 'multiple', indexes: [0, 2], choiceTexts: ['甲', '乙', '丙', '丁'] };
  const mappedMulti = alignReviewed(multi, { options: ['丁', '丙', '乙', '甲'] });
  assert.deepEqual(mappedMulti, { type: 'multiple', indexes: [1, 3] });

  const changed = alignReviewed(single, { options: ['60%', '80%', '70%', '95%'] });
  assert.equal(changed.type, 'unknown');
  assert.equal(changed.changedChoices, true);

  // 本地题库开启 requireChoices 时，拒绝旧位置缓存（纯数字/无 choiceTexts）
  for (const legacy of [1, { type: 'index', index: 1 }, { type: 'multiple', indexes: [0, 2] }]) {
    const blocked = alignReviewed(legacy, { options: ['60%', '80%', '70%', '90%'] }, true);
    assert.equal(blocked.type, 'unknown');
    assert.equal(blocked.positionOnly, true);
  }
});

test('shared-bank: rejects position-only choices from exchange and importBank while syncing valid entries', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-bank-guard-'));
  try {
    const frame = { url: () => 'https://mooc1.chaoxing.com/course' };
    const ctx = { frame, page: { mainFrame: () => frame } };
    const store = createStore(root);

    const pos = { type: 'index', index: 1 };
    const posMulti = { type: 'multiple', indexes: [0, 2] };
    const full = { type: 'index', index: 1, choiceTexts: ['选项A', '选项B', '选项C', '选项D'] };
    const txt = { type: 'text', value: '对' };

    // Position-only choices must be ignored without blocking valid entries in the same batch
    const res = store(ctx, -1, [['旧位置单选', pos], ['旧位置多选', posMulti], ['完整选择题', full], ['判断题', txt]]);
    assert.deepEqual(res.bank, { '完整选择题': full, '判断题': txt });

    // Incoming position-only entry must NOT downgrade existing choiceTexts
    store(ctx, -1, [['完整选择题', pos]]);
    assert.deepEqual(store(ctx, -1).bank['完整选择题'], full);

    // importBank rejects any position-only choice, and accepts full choices + text
    const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-import-guard-'));
    try {
      assert.throws(() => importBank(root2, { '位置题': pos }), /仅位置/);
      assert.throws(() => importBank(root2, { '位置多选': posMulti }), /仅位置/);
      // 预先写入带多余字段的旧合规记录，验证 importBank 保存 cleanAnswer() 净化结果且保留原校正
      fs.writeFileSync(path.join(root2, 'verified.json'), JSON.stringify({
        '完整题': { ...full, extraField: 'should-be-stripped' },
        '历史遗留位置题': pos
      }));
      assert.deepEqual(importBank(root2, { '完整题': { ...full, index: 0 }, '文本题': txt }), [2, 0]);
      const saved = JSON.parse(fs.readFileSync(path.join(root2, 'verified.json'), 'utf8'));
      assert.deepEqual(saved, { '完整题': full, '文本题': txt });
    } finally {
      fs.rmSync(root2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('course-helper.user.js and ark.js syntax check and no hardcoded alt endpoint', () => {
  new Function(userJs);
  const arkJs = fs.readFileSync(path.join(__dirname, '..', 'ark.js'), 'utf8');
  assert.equal(/ep-2026\d+/.test(userJs), false, 'user.js 不应硬编码个人备用接入点');
  assert.equal(/ep-2026\d+/.test(arkJs), false, 'ark.js 不应硬编码个人备用接入点');
});

test('shared-bank: blocks unverified keys listed in local blocked-keys.json across exchange, load and import', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-bank-blocked-'));
  try {
    const blockedStem = '未溯源回填示例题干';
    const validStem = '已核对合规示例题干';
    const full = { type: 'index', index: 1, choiceTexts: ['甲', '乙'] };
    fs.writeFileSync(path.join(root, 'blocked-keys.json'), JSON.stringify([blockedStem]));
    fs.writeFileSync(path.join(root, 'verified.json'), JSON.stringify({ [blockedStem]: full, [validStem]: full }));

    const frame = { url: () => 'https://mooc1.chaoxing.com/course' };
    const ctx = { frame, page: { mainFrame: () => frame } };
    const store = createStore(root);

    // 启动加载时自动过滤已屏蔽题干，只保留合规题
    assert.deepEqual(store(ctx, -1).bank, { [validStem]: full });

    // 旧客户端上传已屏蔽题干会被静默忽略，同批合法新题正常入库
    const res = store(ctx, -1, [[blockedStem, full], ['新合规题', { type: 'text', value: '对' }]]);
    assert.deepEqual(res.bank, { [validStem]: full, '新合规题': { type: 'text', value: '对' } });

    // importBank 拒绝包含已屏蔽题干的数据
    assert.throws(() => importBank(root, { [blockedStem]: full }), /已屏蔽/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
