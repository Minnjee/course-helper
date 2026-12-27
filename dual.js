'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createStore, CHAOXING_ORIGIN_RE } = require('./shared-bank');
const { startBankBridge } = require('./bank-bridge');
const stores = new Map();
const { chromium } = require('playwright-core');

const home = 'https://i.chaoxing.com/';
const profileRoot = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share'),
  'CourseHelper', 'Edge');
const script = fs.readFileSync(path.join(__dirname, 'course-helper.user.js'), 'utf8');

function getStore(root) {
  if (!stores.has(root)) stores.set(root, createStore(root));
  return stores.get(root);
}

// A and B never share a user-data directory, including across restarts.
async function openSlot(slot, { root = profileRoot, headless = false, arkFactory = require('./ark').createArk } = {}) {
  if (!['A', 'B'].includes(slot)) throw new Error('无效的账号窗口');
  const context = await chromium.launchPersistentContext(path.join(root, slot), {
    channel: 'msedge', headless, chromiumSandbox: true, viewport: null,
    args: headless ? [] : ['--window-size=860,800', '--window-position=' + (slot === 'A' ? '0,0' : '460,55')]
  });
  try {
    await context.exposeBinding('__courseHelperExchange', getStore(root));
    await context.exposeBinding('__courseHelperExchangeV1', ({page,frame}, payload) => {
      if (frame !== page.mainFrame() || !CHAOXING_ORIGIN_RE.test(new URL(frame.url()).origin)) return null;
      if (Buffer.byteLength(JSON.stringify(payload) || '') > 1024 * 1024) return null;
      return getStore(root).engine.exchangeV1(payload);
    });
    const ark = arkFactory(root);
    await context.exposeBinding('__courseHelperArk', ark.handle);
    // Register before opening the portal. The listener also runs on new tabs and course frames.
    await context.addInitScript({ content: `(() => {
      if (location.protocol !== 'https:' || !/(^|\\.)chaoxing\\.com$/i.test(location.hostname)) return;
      const courseHelperSlot = "${slot}";
      const arkBridge = window.__courseHelperArk;
      const courseHelperArk = (op,data) => arkBridge('${ark.token}',op,data);
      document.addEventListener('DOMContentLoaded', () => {
        if (window === window.top) {
          const badge = document.createElement('div');
          badge.id = 'dsl-profile';
          badge.textContent = '账号 ' + courseHelperSlot;
          badge.style.cssText = 'position:fixed;top:8px;right:14px;z-index:2147483647;color:white;' +
            'border-radius:16px;padding:4px 12px;font:600 14px/22px sans-serif;pointer-events:none;background:' +
            (courseHelperSlot === 'A' ? '#165aba' : '#007557');
          document.documentElement.appendChild(badge);
        }
        if (/^(passport|sso|auth|login)/i.test(location.hostname) || /\\/(login|passport)(?:\\/|$)/i.test(location.pathname)) return;
        ${script}
      }, {once:true});
    })();` });
    return context;
  } catch (err) {
    await context.close();
    throw err;
  }
}

async function start(slot, onClose) {
  let context;
  try {
    context = await openSlot(slot);
    if (onClose) context.on('close', onClose);
    const page = context.pages()[0] || await context.newPage();
    await page.goto(home, { waitUntil: 'commit', timeout: 30000 });
    console.log('账号 ' + slot + ' 已打开，请在该窗口登录并选择课程。');
  } catch (err) {
    if (context && context.pages().length) {
      console.error('账号 ' + slot + ' 未能打开学习通，请检查网络，在对应窗口访问 ' + home);
    } else {
      console.error('账号 ' + slot + ' 启动失败。请检查 Edge 是否已安装，或该账号窗口是否已在运行。');
    }
    const detail = String(err.message || err).split(/\r?\n/);
    const cause = detail.find(line => /ProcessSingleton|user data directory is already in use|EACCES|EPERM|ENOENT|Access is denied/i.test(line) && !line.includes('--user-data-dir'));
    console.error('原因：' + detail[0]);
    if (cause && cause !== detail[0]) console.error(cause.trim().slice(0, 300));
    process.exitCode = 1;
    if (onClose) onClose();
  }
}

if (require.main === module) {
  console.log('双账号连播 · 请保持此窗口开启。关闭各自的 Edge 窗口即可结束对应会话。');
  const store = getStore(profileRoot);
  let bridge = null;
  let openCount = 2;
  const shutdownBridge = () => {
    if (bridge) {
      const target = bridge;
      bridge = null;
      target.close().catch(() => {});
    }
  };
  const onSlotClosed = () => {
    openCount--;
    if (openCount <= 0) shutdownBridge();
  };
  process.on('SIGINT', () => { shutdownBridge(); process.exit(0); });
  process.on('SIGTERM', () => { shutdownBridge(); process.exit(0); });

  startBankBridge(profileRoot, store.engine).then(started => {
    bridge = started;
    console.log('本机题库同步桥已启动：127.0.0.1:' + started.port + '（令牌保存在本机配置文件，勿外传）');
  }).catch(err => {
    console.error('本机题库同步桥不可用：' + (err && err.message ? err.message : '未知错误'));
  }).finally(() => {
    Promise.all(['A', 'B'].map(slot => start(slot, onSlotClosed)));
  });
}

module.exports = { openSlot, getStore };
