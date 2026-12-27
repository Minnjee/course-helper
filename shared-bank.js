'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MAX_BANK_BYTES = 8 * 1024 * 1024;
const MAX_BATCH_OPS = 100;
const MAX_ACK_HISTORY = 500;
const CHAOXING_ORIGIN_RE = /^https:\/\/(?:mooc\d+(?:-ans)?|i)\.chaoxing\.com$/;

// Only the reviewed-answer schema crosses between profiles. Never copy browser storage.
function isPositionOnlyChoice(answer) {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return false;
  const valid = n => Number.isInteger(n) && n >= 0 && n < 26;
  const isIndex = answer.type === 'index' && valid(answer.index);
  const isMulti = answer.type === 'multiple' && Array.isArray(answer.indexes) && answer.indexes.length &&
    answer.indexes.length <= 26 && answer.indexes.every(valid) &&
    new Set(answer.indexes).size === answer.indexes.length;
  return (isIndex || isMulti) && answer.choiceTexts === undefined;
}

function cleanAnswer(answer) {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer) || answer.verified === false || answer.source === 'doubao') return null;
  const valid = n => Number.isInteger(n) && n >= 0 && n < 26;
  function withChoices(clean) {
    const items = answer.choiceTexts;
    if (!Array.isArray(items) || items.length < 2 || items.length > 8 || new Set(items).size !== items.length ||
        !items.every(x => typeof x === 'string' && x.trim() && x.length <= 600) ||
        !(clean.indexes || [clean.index]).every(i => i < items.length)) return null;
    return { ...clean, choiceTexts: [...items] };
  }
  if (answer.type === 'index' && valid(answer.index)) return withChoices({ type: 'index', index: answer.index });
  if (answer.type === 'multiple' && Array.isArray(answer.indexes) && answer.indexes.length &&
      answer.indexes.length <= 26 && answer.indexes.every(valid) &&
      new Set(answer.indexes).size === answer.indexes.length) return withChoices({ type: 'multiple', indexes: [...answer.indexes] });
  if (answer.type === 'text' && typeof answer.value === 'string' && answer.value.trim() &&
      answer.value.length <= 2000) return { type: 'text', value: answer.value };
  return null;
}

function validKey(key) {
  return typeof key === 'string' && key.trim().length > 0 && key.length <= 4000 &&
    !['__proto__', 'constructor', 'prototype', '__doubao_unverified__'].includes(key);
}

// 读取本机私有屏蔽题干列表（不入 Git），防止旧客户端把已剔除的未溯源回填题传回共享库。
function loadBlockedKeys(root) {
  const file = path.join(root, 'blocked-keys.json');
  if (!fs.existsSync(file)) return new Set();
  const list = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(list) || !list.every(x => typeof x === 'string' && x.trim())) {
    throw new Error('屏蔽列表格式不正确');
  }
  return new Set(list);
}

function writeAtomic(file, content, writeFile = fs.writeFileSync, rename = fs.renameSync) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const temp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  try {
    writeFile(temp, content, { mode: 0o600 });
    rename(temp, file);
  } catch (err) {
    try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch {}
    throw err;
  }
}

function cloneEntries(entries) {
  const out = {};
  for (const [k, v] of Object.entries(entries)) {
    out[k] = v.type === 'text'
      ? { type: 'text', value: v.value }
      : v.type === 'index'
        ? { type: 'index', index: v.index, choiceTexts: [...v.choiceTexts] }
        : { type: 'multiple', indexes: [...v.indexes], choiceTexts: [...v.choiceTexts] };
  }
  return out;
}

// Import only explicit exports. Model suggestions stay separate from reviewed answers.
function importBank(root, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('题库格式错误');
  const blocked = loadBlockedKeys(root);
  const reviewed = Object.create(null), unverified = Object.create(null);
  for (const [key, value] of Object.entries(data)) {
    if (key === '__doubao_unverified__') continue;
    if (blocked.has(key)) throw new Error('发现已屏蔽的未溯源题干，未导入');
    const answer = cleanAnswer(value);
    if (!validKey(key) || !answer) throw new Error('发现无效或仅位置答案，未导入');
    reviewed[key] = answer;
  }
  for (const [id, entry] of Object.entries(data.__doubao_unverified__ || {})) {
    const parts = JSON.parse(id);
    if (!Array.isArray(parts) || parts.length !== 4 || entry.source !== 'doubao' || entry.verified !== false ||
        !Array.isArray(entry.options) || typeof entry.value !== 'string' || typeof entry.question !== 'string')
      throw new Error('豆包缓存格式错误');
    const { question, type, options, rendered, savedAt, selected, value } = entry;
    unverified[id] = { source: 'doubao', verified: false, question, type, options, rendered, savedAt, selected, value };
  }
  fs.mkdirSync(root, { recursive: true });
  const files = [['verified.json', reviewed], ['unverified-mooc1.json', unverified]].map(([name, incoming]) => {
    const file = path.join(root, name);
    const old = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    if (!old || Array.isArray(old) || typeof old !== 'object') throw new Error('已有题库异常');
    // 冲突策略：保留本机已有的合规校正记录（经 cleanAnswer 净化），仅用导入补充缺失题。
    const cleanOld = name === 'verified.json'
      ? Object.fromEntries(Object.entries(old).flatMap(([k, v]) => {
          if (blocked.has(k)) return [];
          const cleaned = validKey(k) ? cleanAnswer(v) : null;
          return cleaned ? [[k, cleaned]] : [];
        }))
      : old;
    const merged = { ...incoming, ...cleanOld };
    const json = JSON.stringify(merged);
    if (Buffer.byteLength(json) > MAX_BANK_BYTES) throw new Error('合并题库太大');
    return { file, json, name, merged };
  });
  for (const { file, json } of files) {
    writeAtomic(file, json);
  }
  // 如果权威同步状态已存在，同步把导入的新增题合并进去，避免重启后被旧 sync-state 覆盖。
  const stateFile = path.join(root, 'sync-state.json');
  if (fs.existsSync(stateFile)) {
    const engine = createBankEngine(root);
    const mergedReviewed = files[0].merged;
    const ops = [];
    for (const [k, v] of Object.entries(mergedReviewed)) {
      if (!Object.prototype.hasOwnProperty.call(engine.getSnapshot().entries, k) &&
          !Object.prototype.hasOwnProperty.call(engine.getSnapshot().tombstones, k)) {
        ops.push({ opId: 'import-' + crypto.randomUUID(), kind: 'upsert', key: k, baseVersion: null, answer: v });
      }
    }
    for (let i = 0; i < ops.length; i += MAX_BATCH_OPS) {
      engine.exchangeV1({
        protocol: 1,
        clientId: 'import-cli',
        epoch: engine.epoch,
        revision: engine.getRevision(),
        operations: ops.slice(i, i + MAX_BATCH_OPS)
      });
    }
  }
  return [Object.keys(reviewed).length, Object.keys(unverified).length];
}

function createBankEngine(root, options = {}) {
  const verifiedFile = path.join(root, 'verified.json');
  const stateFile = path.join(root, 'sync-state.json');
  const importedFile = path.join(root, 'unverified-mooc1.json');
  const writeStateFile = options.writeStateFile || fs.writeFileSync;
  const renameStateFile = options.renameStateFile || fs.renameSync;
  const writeExportFile = options.writeExportFile || fs.writeFileSync;
  const renameExportFile = options.renameExportFile || fs.renameSync;

  const epoch = crypto.randomUUID();
  const blocked = loadBlockedKeys(root);
  const suggestions = fs.existsSync(importedFile) ? JSON.parse(fs.readFileSync(importedFile, 'utf8')) : null;

  let revision = 0;
  const entries = Object.create(null);
  const versions = Object.create(null);
  const tombstones = Object.create(null);
  const ackHistory = new Map();

  function serializeState(nextRev, nextEntries, nextVersions, nextTombstones, nextAcks) {
    const stateObj = {
      protocol: 1,
      revision: nextRev,
      entries: nextEntries,
      versions: nextVersions,
      tombstones: nextTombstones,
      acks: Array.from(nextAcks.entries())
    };
    const stateJson = JSON.stringify(stateObj);
    const verifiedJson = JSON.stringify(nextEntries);
    if (Buffer.byteLength(verifiedJson) > MAX_BANK_BYTES || Buffer.byteLength(stateJson) > MAX_BANK_BYTES * 2) {
      throw new Error('共享题库已达到容量限制');
    }
    return { stateJson, verifiedJson };
  }

  function persistState(nextRev, nextEntries, nextVersions, nextTombstones, nextAcks) {
    const { stateJson, verifiedJson } = serializeState(nextRev, nextEntries, nextVersions, nextTombstones, nextAcks);
    // 先原子落盘权威 sync-state.json，失败则不推进内存状态；成功后导出兼容 verified.json。
    writeAtomic(stateFile, stateJson, writeStateFile, renameStateFile);
    try {
      writeAtomic(verifiedFile, verifiedJson, writeExportFile, renameExportFile);
    } catch (exportErr) {
      if (options.throwOnExportError) throw exportErr;
    }
  }

  let needInitialExport = false;
  let needInitialStateWrite = false;

  if (fs.existsSync(stateFile)) {
    const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.protocol !== 1 ||
        !Number.isInteger(raw.revision) || raw.revision < 0 ||
        !raw.entries || typeof raw.entries !== 'object' || Array.isArray(raw.entries) ||
        !raw.versions || typeof raw.versions !== 'object' || Array.isArray(raw.versions) ||
        !raw.tombstones || typeof raw.tombstones !== 'object' || Array.isArray(raw.tombstones)) {
      throw new Error('同步状态文件格式不正确');
    }
    revision = raw.revision;
    for (const [k, v] of Object.entries(raw.entries)) {
      if (!validKey(k)) throw new Error('同步状态题干不合法');
      if (blocked.has(k)) {
        revision++;
        tombstones[k] = revision;
        needInitialStateWrite = true;
        continue;
      }
      const cleaned = cleanAnswer(v);
      if (!cleaned) throw new Error('同步状态答案格式不正确');
      entries[k] = cleaned;
      const ver = raw.versions[k];
      versions[k] = Number.isInteger(ver) && ver >= 1 ? ver : Math.max(1, revision);
    }
    for (const [k, v] of Object.entries(raw.tombstones)) {
      if (validKey(k) && Number.isInteger(v) && v >= 1 && !Object.prototype.hasOwnProperty.call(entries, k)) {
        tombstones[k] = v;
      }
    }
    for (const k of blocked) {
      if (!Object.prototype.hasOwnProperty.call(tombstones, k)) {
        revision++;
        tombstones[k] = revision;
        needInitialStateWrite = true;
      }
    }
    if (Array.isArray(raw.acks)) {
      for (const item of raw.acks.slice(-MAX_ACK_HISTORY)) {
        if (Array.isArray(item) && typeof item[0] === 'string' && item[1] && typeof item[1] === 'object') {
          ackHistory.set(item[0], item[1]);
        }
      }
    }
    // 启动时以权威状态恢复兼容文件 verified.json，修复上次导出中断。
    needInitialExport = true;
  } else if (fs.existsSync(verifiedFile)) {
    const saved = JSON.parse(fs.readFileSync(verifiedFile, 'utf8'));
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('题库文件格式不正确');
    let count = 0;
    for (const [key, value] of Object.entries(saved)) {
      if (blocked.has(key)) {
        needInitialStateWrite = true;
        continue;
      }
      const answer = cleanAnswer(value);
      if (!validKey(key) || !answer) throw new Error('题库记录格式不正确');
      entries[key] = answer;
      versions[key] = 1;
      count++;
    }
    if (count > 0) revision = 1;
    for (const k of blocked) {
      revision = Math.max(1, revision + 1);
      tombstones[k] = revision;
      needInitialStateWrite = true;
    }
    if (count > 0 || needInitialStateWrite) needInitialStateWrite = true;
  } else if (blocked.size > 0) {
    for (const k of blocked) {
      revision++;
      tombstones[k] = revision;
    }
    needInitialStateWrite = true;
  }

  if (needInitialStateWrite) {
    persistState(revision, entries, versions, tombstones, ackHistory);
  } else if (needInitialExport) {
    const expectedVerified = JSON.stringify(entries);
    const currentVerified = fs.existsSync(verifiedFile) ? fs.readFileSync(verifiedFile, 'utf8') : null;
    if (currentVerified !== expectedVerified) {
      writeAtomic(verifiedFile, expectedVerified, writeExportFile, renameExportFile);
    }
  }

  function recordAck(map, opId, ack) {
    if (map.has(opId)) map.delete(opId);
    map.set(opId, ack);
    while (map.size > MAX_ACK_HISTORY) {
      const oldest = map.keys().next().value;
      map.delete(oldest);
    }
  }

  function getSnapshot() {
    return {
      entries: cloneEntries(entries),
      versions: { ...versions },
      tombstones: { ...tombstones }
    };
  }

  function exchangeV1(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { error: 'invalid_request' };
    if (payload.protocol !== 1) return { error: 'unsupported_protocol' };
    if (typeof payload.clientId !== 'string' || !payload.clientId.trim() || payload.clientId.length > 128) {
      return { error: 'invalid_client_id' };
    }
    if (payload.epoch !== null && (typeof payload.epoch !== 'string' || payload.epoch.length > 128)) {
      return { error: 'invalid_epoch' };
    }
    if (!Number.isInteger(payload.revision) || payload.revision < -1) {
      return { error: 'invalid_revision' };
    }
    if (!Array.isArray(payload.operations) || payload.operations.length > MAX_BATCH_OPS) {
      return { error: 'invalid_operations' };
    }

    // 先验证整包操作结构；畸形结构整包拒绝，不部分执行。
    for (const op of payload.operations) {
      if (!op || typeof op !== 'object' || Array.isArray(op)) return { error: 'malformed_operation' };
      if (typeof op.opId !== 'string' || !op.opId.trim() || op.opId.length > 128) return { error: 'malformed_operation' };
      if (typeof op.kind !== 'string' || !op.kind.trim()) return { error: 'malformed_operation' };
      if (typeof op.key !== 'string' || !op.key.trim() || op.key.length > 4000) return { error: 'malformed_operation' };
      if (op.baseVersion !== null && (!Number.isInteger(op.baseVersion) || op.baseVersion < 0)) {
        return { error: 'malformed_operation' };
      }
      if (op.kind === 'upsert' && (op.answer === null || typeof op.answer !== 'object' || Array.isArray(op.answer))) {
        return { error: 'malformed_operation' };
      }
    }

    // 在草稿副本上应用操作，只有写盘成功后才提交到内存状态。
    let nextRev = revision;
    const nextEntries = cloneEntries(entries);
    const nextVersions = { ...versions };
    const nextTombstones = { ...tombstones };
    const nextAcks = new Map(ackHistory);
    let dirty = false;
    const acks = [];

    for (const op of payload.operations) {
      const receiptKey = JSON.stringify([payload.clientId, op.opId]);
      const fingerprint = JSON.stringify([op.kind, op.key, op.baseVersion, op.answer]);
      if (nextAcks.has(receiptKey)) {
        const receipt = nextAcks.get(receiptKey);
        acks.push(receipt.fingerprint === fingerprint ? { ...receipt.ack } :
          { opId: op.opId, status: 'rejected', reason: 'op_id_reused' });
        continue;
      }
      if (op.kind !== 'upsert') {
        const ack = { opId: op.opId, status: 'rejected', reason: 'unsupported_kind' };
        acks.push(ack);
        continue;
      }
      if (blocked.has(op.key)) {
        const ack = { opId: op.opId, status: 'rejected', reason: 'blocked' };
        acks.push(ack);
        continue;
      }
      if (!validKey(op.key) || isPositionOnlyChoice(op.answer)) {
        const ack = { opId: op.opId, status: 'rejected', reason: 'invalid_answer' };
        acks.push(ack);
        continue;
      }
      // 明确拒绝未验证模型答案混入（如 source/verified 字段标记）。
      if (op.answer.verified === false || op.answer.source === 'doubao') {
        const ack = { opId: op.opId, status: 'rejected', reason: 'unverified_answer' };
        acks.push(ack);
        continue;
      }
      const cleaned = cleanAnswer(op.answer);
      if (!cleaned) {
        const ack = { opId: op.opId, status: 'rejected', reason: 'invalid_answer' };
        acks.push(ack);
        continue;
      }

      if (Object.prototype.hasOwnProperty.call(nextTombstones, op.key)) {
        const ack = {
          opId: op.opId,
          status: 'conflict',
          reason: 'deleted',
          deletedVersion: nextTombstones[op.key]
        };
        acks.push(ack);
        continue;
      }

      const exists = Object.prototype.hasOwnProperty.call(nextEntries, op.key);
      if (!exists) {
        if (op.baseVersion !== null) {
          const ack = { opId: op.opId, status: 'conflict', reason: 'missing_base' };
          acks.push(ack);
          continue;
        }
        nextRev++;
        nextEntries[op.key] = cleaned;
        nextVersions[op.key] = nextRev;
        const ack = { opId: op.opId, status: 'accepted', version: nextRev };
        recordAck(nextAcks, receiptKey, { fingerprint, ack });
        acks.push(ack);
        dirty = true;
        continue;
      }

      const current = nextEntries[op.key];
      const currentVersion = nextVersions[op.key];
      if (JSON.stringify(current) === JSON.stringify(cleaned)) {
        const ack = { opId: op.opId, status: 'unchanged', version: currentVersion };
        recordAck(nextAcks, receiptKey, { fingerprint, ack });
        acks.push(ack);
        dirty = true;
        continue;
      }

      if (op.baseVersion === currentVersion) {
        nextRev++;
        nextEntries[op.key] = cleaned;
        nextVersions[op.key] = nextRev;
        const ack = { opId: op.opId, status: 'accepted', version: nextRev };
        recordAck(nextAcks, receiptKey, { fingerprint, ack });
        acks.push(ack);
        dirty = true;
      } else {
        const ack = {
          opId: op.opId,
          status: 'conflict',
          reason: 'version_mismatch',
          current: cloneEntries({ [op.key]: current })[op.key],
          currentVersion
        };
        acks.push(ack);
      }
    }

    if (dirty) {
      persistState(nextRev, nextEntries, nextVersions, nextTombstones, nextAcks);
      revision = nextRev;
      for (const k of Object.keys(entries)) delete entries[k];
      Object.assign(entries, nextEntries);
      for (const k of Object.keys(versions)) delete versions[k];
      Object.assign(versions, nextVersions);
      for (const k of Object.keys(tombstones)) delete tombstones[k];
      Object.assign(tombstones, nextTombstones);
      ackHistory.clear();
      for (const [k, v] of nextAcks.entries()) ackHistory.set(k, v);
    }

    const reset = payload.epoch !== epoch;
    const needSnapshot = reset || payload.revision !== revision;
    return {
      protocol: 1,
      epoch,
      revision,
      reset,
      acks,
      snapshot: needSnapshot ? getSnapshot() : null
    };
  }

  // 仅限本机管理/迁移操作调用，不开放网页自动发起共享删除。
  function deleteKey(key) {
    if (!validKey(key)) throw new Error('无效题干');
    const nextRev = revision + 1;
    const nextEntries = cloneEntries(entries);
    const nextVersions = { ...versions };
    const nextTombstones = { ...tombstones };
    const nextAcks = new Map(ackHistory);
    delete nextEntries[key];
    delete nextVersions[key];
    nextTombstones[key] = nextRev;
    persistState(nextRev, nextEntries, nextVersions, nextTombstones, nextAcks);
    revision = nextRev;
    delete entries[key];
    delete versions[key];
    tombstones[key] = nextRev;
    return { revision, deletedVersion: nextRev };
  }

  // 兼容 A/B 既有的 Playwright binding（与 HTTP 桥共用同一份内存状态和落盘逻辑）。
  function exchangeLegacy({ page, frame }, version, rows = []) {
    if (frame !== page.mainFrame() || !CHAOXING_ORIGIN_RE.test(new URL(frame.url()).origin)) return null;
    if (!Array.isArray(rows) || rows.length > 500) return null;

    let nextRev = revision;
    const nextEntries = cloneEntries(entries);
    const nextVersions = { ...versions };
    const nextTombstones = { ...tombstones };
    const nextAcks = new Map(ackHistory);
    let dirty = false;

    for (const row of rows) {
      if (!Array.isArray(row) || !validKey(row[0])) return null;
      if (blocked.has(row[0]) || isPositionOnlyChoice(row[1])) continue;
      if (Object.prototype.hasOwnProperty.call(nextTombstones, row[0])) continue;
      if (row[1] && (row[1].verified === false || row[1].source === 'doubao')) continue;
      const answer = cleanAnswer(row[1]);
      if (!answer) return null;
      // 无基准版本的旧客户端只能补新题，不能覆盖已有校正。
      if (Object.prototype.hasOwnProperty.call(nextEntries, row[0])) continue;
      if (JSON.stringify(nextEntries[row[0]]) !== JSON.stringify(answer)) {
        nextRev++;
        nextEntries[row[0]] = answer;
        nextVersions[row[0]] = nextRev;
        dirty = true;
      }
    }

    if (dirty) {
      persistState(nextRev, nextEntries, nextVersions, nextTombstones, nextAcks);
      revision = nextRev;
      for (const k of Object.keys(entries)) delete entries[k];
      Object.assign(entries, nextEntries);
      for (const k of Object.keys(versions)) delete versions[k];
      Object.assign(versions, nextVersions);
    }

    const result = {
      revision,
      bank: version === revision ? null : cloneEntries(entries),
      tombstones: version === revision ? null : { ...tombstones }
    };
    if (version === -1 && suggestions && new URL(frame.url()).origin === 'https://mooc1.chaoxing.com') {
      result.unverified = suggestions;
    }
    return result;
  }

  return {
    epoch,
    getRevision: () => revision,
    getSnapshot,
    exchangeV1,
    deleteKey,
    exchangeLegacy
  };
}

function createStore(root) {
  const engine = createBankEngine(root);
  const fn = (source, version, rows = []) => engine.exchangeLegacy(source, version, rows);
  fn.engine = engine;
  return fn;
}

module.exports = {
  CHAOXING_ORIGIN_RE,
  MAX_BANK_BYTES,
  MAX_BATCH_OPS,
  cleanAnswer,
  createBankEngine,
  createStore,
  importBank,
  isPositionOnlyChoice,
  loadBlockedKeys,
  validKey
};

if (require.main === module) {
  const input = process.argv[2];
  if (!input || !/^course-helper-bank-mooc1\.chaoxing\.com(?: \(\d+\))?\.json$/i.test(path.basename(input)))
    throw new Error('请选择 mooc1.chaoxing.com 的题库导出文件');
  const root = path.join(process.env.LOCALAPPDATA, 'CourseHelper', 'Edge');
  const counts = importBank(root, JSON.parse(fs.readFileSync(input, 'utf8')));
  console.log('普通题库 %d 条，豆包未验证 %d 条。', ...counts);
}
