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
});

test('shared-bank: never downgrades choiceTexts to position-only, but allows upgrade', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-bank-guard-'));
  try {
    const frame = { url: () => 'https://mooc1.chaoxing.com/course' };
    const ctx = { frame, page: { mainFrame: () => frame } };
    const store = createStore(root);

    const pos = { type: 'index', index: 1 };
    const full = { type: 'index', index: 1, choiceTexts: ['选项A', '选项B', '选项C', '选项D'] };

    // Initial position-only entry can be upgraded to choiceTexts
    store(ctx, -1, [['测试题', pos]]);
    assert.deepEqual(store(ctx, -1).bank['测试题'], pos);
    store(ctx, -1, [['测试题', full]]);
    assert.deepEqual(store(ctx, -1).bank['测试题'], full);

    // Incoming position-only entry must NOT downgrade existing choiceTexts
    store(ctx, -1, [['测试题', pos]]);
    assert.deepEqual(store(ctx, -1).bank['测试题'], full);

    // importBank also upgrades position-only old entry when incoming has choiceTexts
    const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-import-upgrade-'));
    try {
      importBank(root2, { '升级题': pos, '保留题': { type: 'index', index: 2 } });
      importBank(root2, { '升级题': full, '保留题': { type: 'index', index: 0 } });
      const saved = JSON.parse(fs.readFileSync(path.join(root2, 'verified.json'), 'utf8'));
      assert.deepEqual(saved['升级题'], full);
      assert.deepEqual(saved['保留题'], { type: 'index', index: 2 });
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
