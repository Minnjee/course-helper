const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const path = require('node:path');

let browser;
before(async () => {
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'msedge' });
});
after(async () => { await browser?.close(); });

const next = '<button id="prevNextFocusNext" onclick="window.turns++">下一节</button>';
const chapters = '<a class="active">第一章</a><a onclick="window.turns++">第二章</a>';

async function course(t, html, host = 'mooc1.chaoxing.com', frames = {}, init, initArg) {
  const page = await browser.newPage();
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  // Intercept all requests. No login or live course is involved.
  await page.route('**/*', route => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: '<!doctype html>' + (route.request().frame() === page.mainFrame()
      ? html : frames[new URL(route.request().url()).pathname] || '<body></body>')
  }));
  if (init) await page.addInitScript(init, initArg);
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
  await page.goto('https://' + host + '/course');
  await page.evaluate(() => {
    window.turns = 0;
    localStorage.setItem('dsl_autonext', '1');
  });
  for (const frame of page.frames()) {
    await frame.addScriptTag({ path: path.resolve(__dirname, '../course-helper.user.js') });
  }
  async function check(seconds, expected) {
    // Yield between polls so the nested reader can answer via MessagePort
    // before virtual time reaches the next tick or the reply timeout.
    for (let elapsed = 0; elapsed < seconds; elapsed += 3) {
      await page.clock.runFor(Math.min(3, seconds - elapsed) * 1000);
    }
    assert.deepEqual(errors, []);
    assert.equal(await page.evaluate(() => window.turns), expected);
  }
  return { page, check };
}

// Stand in for the decoder only. Exercise actual DOM events, timers and button clicks.
async function videoState(page, index, ended) {
  await page.locator('video').nth(index).evaluate((video, ended) => {
    Object.defineProperties(video, {
      ended: { configurable: true, value: ended },
      paused: { configurable: true, value: ended },
      duration: { configurable: true, value: 100 },
      currentTime: { configurable: true, value: ended ? 100 : 99 }
    });
    video.dispatchEvent(new Event(ended ? 'ended' : 'timeupdate'));
  }, ended);
}

test('a sibling iframe cannot turn the card while a nested video plays', async t => {
  const { check } = await course(t, next + '<iframe srcdoc="<video></video>"></iframe><iframe></iframe>');
  await check(15, 0);
});

test('the final second is not completion, and a replay cancels a pending turn', async t => {
  const { page, check } = await course(t, next + '<video></video>');
  await check(3, 0);
  await videoState(page, 0, false);
  await check(12, 0);
  await videoState(page, 0, true);
  await check(3, 0);
  await videoState(page, 0, false);
  await check(12, 0);
  await videoState(page, 0, true);
  await check(18, 1);
});

test('polling never starts a sibling while another video is playing', async t => {
  const { page, check } = await course(t, next + '<video></video><video></video>');
  await page.evaluate(() => {
    window.starts = [];
    document.querySelectorAll('video').forEach((v, i) => {
      v.play = () => { window.starts.push(i); return Promise.resolve(); };
    });
  });
  await videoState(page, 0, false);
  await check(9, 0);
  assert.deepEqual(await page.evaluate(() => window.starts), []);
  await videoState(page, 0, true);
  await check(3, 0);
  assert.deepEqual(await page.evaluate(() => window.starts), [1]);
});

test('one ended video cannot trigger the chapter fallback past another video', async t => {
  const { page, check } = await course(t, chapters + '<video></video><video></video>');
  await check(3, 0);
  await videoState(page, 0, true);
  await check(15, 0);
});

test('all videos and the last slide are required even when another next button exists', async t => {
  const { page, check } = await course(t, next + '<video></video><video></video>' +
    '<div class="file-ppt"><input id="pageNum" value="2"><span id="totalPage">8</span></div>' +
    '<button class="next-page-btn cursor" onclick="turns++">下一页</button>');
  await videoState(page, 0, true);
  await check(9, 0);
  await videoState(page, 1, true);
  await check(12, 0);
  await page.evaluate(() => document.querySelector('#pageNum').value = '8');
  await check(15, 1);
});

test('a scrollable PPT must stay at the bottom after lazy content loads', async t => {
  const { page, check } = await course(t, next +
    '<div class="file-ppt" style="height:200px;overflow:auto"><div style="height:900px"></div></div>');
  await check(9, 0);
  const ppt = page.locator('.file-ppt');
  assert.equal(await ppt.evaluate(el => el.scrollTop), 700);
  await ppt.evaluate(el => el.firstChild.style.height = '1200px');
  await check(6, 0);
  assert.equal(await ppt.evaluate(el => el.scrollTop), 1000);
  await check(18, 1);
});

for (const [name, html] of [
  ['empty loading card', ''],
  ['unreadable document', '<iframe class="ans-insertdoc-online" src="https://other.example/doc"></iframe>'],
  ['unknown PPT progress', '<div class="file-ppt"></div>'],
  ['missing nested player', '<iframe class="ans-insertvideo-online"></iframe>'],
  ['unsubmitted quiz', '<div class="TiMu"></div>']
]) {
  test(name + ' never times out into a chapter skip', async t => {
    const { check } = await course(t, next + chapters + html);
    await check(24, 0);
  });
}

test('a completed quiz can still advance', async t => {
  const { check } = await course(t, next + '<div class="TiMu">已完成</div>');
  await check(12, 1);
});

test('ULearning still uses its own next-page button', async t => {
  const { check } = await course(t, '<button class="next-page-btn cursor" onclick="turns++">下一页</button>', 'ua.ulearning.cn');
  await check(3, 1);
});

test('PPT in a nested task frame blocks a finished video until its own final page', async t => {
  const { page, check } = await course(t, next + '<video></video>' +
    '<iframe class="ans-insertdoc-online" srcdoc="<input id=pageNumber value=1><span id=numPages> / 3</span>"></iframe>');
  await videoState(page, 0, true);
  await check(12, 0);
  await page.frames()[1].evaluate(() => document.querySelector('#pageNumber').value = '3');
  await check(15, 1);
});

test('an unready player frame holds a card even after another player finishes', async t => {
  const { page, check } = await course(t, next + '<video></video><iframe class="ans-insertvideo-online"></iframe>');
  await check(3, 0);
  await videoState(page, 0, true);
  await check(18, 0);
});

test('an open shadow player must finish alongside a regular video', async t => {
  const { page, check } = await course(t, next + '<video></video><div id="player"></div>');
  await page.evaluate(() => document.querySelector('#player').attachShadow({mode:'open'}).innerHTML = '<video></video>');
  await check(3, 0);
  await videoState(page, 0, true);
  await check(12, 0);
  await videoState(page, 1, true);
  await check(15, 1);
});

test('turning off auto-next cancels any delayed chapter action', async t => {
  const { page, check } = await course(t, chapters + '<video></video>');
  await check(3, 0);
  await videoState(page, 0, true);
  await page.evaluate(() => localStorage.setItem('dsl_autonext', '0'));
  await check(15, 0);
});

test('a replacement card must earn its own turn without re-clicking the previous one', async t => {
  const { page, check } = await course(t, next + '<video></video>');
  await check(3, 0);
  await videoState(page, 0, true);
  await check(18, 1);
  await page.evaluate(() => document.querySelector('video').outerHTML = '<video></video>');
  await check(12, 1);
  await videoState(page, 0, true);
  await check(18, 2);
});

test('an empty task placeholder cannot be skipped when a sibling video ends', async t => {
  const { page, check } = await course(t, next + '<video></video>' +
    '<div class="ans-attach-ct"><span class="ans-job-icon"></span><iframe></iframe></div>');
  await videoState(page, 0, true);
  await check(15, 0);
});

test('the last page of a tall slide must also be scrolled to the bottom', async t => {
  const { page, check } = await course(t, next +
    '<div class="file-ppt"><span id="pageNum">5</span><span id="totalPage">共5页</span>' +
    '<div id="viewerContainer" style="height:100px;overflow:auto"><div style="height:800px"></div></div></div>');
  await check(9, 0);
  assert.equal(await page.locator('#viewerContainer').evaluate(el => el.scrollTop), 700);
  await check(12, 1);
});

test('a disabled or invisible next button is not activated', async t => {
  const { page, check } = await course(t, '<video></video>' +
    '<button class="nextChapter" style="visibility:hidden" onclick="turns++">Next</button>');
  await videoState(page, 0, true);
  await check(15, 0);
  await page.evaluate(() => {
    const button = document.querySelector('.nextChapter');
    button.style.visibility = 'visible';
    button.setAttribute('aria-disabled', 'true');
  });
  await check(12, 0);
  await page.evaluate(() => document.querySelector('.nextChapter').removeAttribute('aria-disabled'));
  await check(6, 1);
});

test('PPT scrolls 100 computed lines every 10 ms, clamps at the end and waits to turn', async t => {
  const { page, check } = await course(t, next +
    '<div class="file-ppt" style="height:200px;line-height:21px;overflow:auto"><div style="height:4600px"></div></div>');
  const top = () => page.locator('.file-ppt').evaluate(el => el.scrollTop);
  await check(3, 0);
  await page.clock.runFor(9);
  assert.equal(await top(), 0);
  await page.clock.runFor(1);
  assert.equal(await top(), 2100);
  await page.clock.runFor(10);
  assert.equal(await top(), 4200);
  await page.clock.runFor(10);
  assert.equal(await top(), 4400);
  await check(6, 0);
  await check(6, 1);
});

test('turning off auto-next interrupts an active 10 ms PPT timer', async t => {
  const { page, check } = await course(t, next +
    '<div class="file-ppt" style="height:200px;line-height:16px;overflow:auto"><div style="height:9000px"></div></div>');
  await check(3, 0);
  await page.clock.runFor(10);
  await page.evaluate(() => localStorage.dsl_autonext = '0');
  await check(6, 0);
  assert.equal(await page.locator('.file-ppt').evaluate(el => el.scrollTop), 1600);
});

test('a replay immediately halts a running PPT without waiting for the 3 s course poll', async t => {
  const { page, check } = await course(t, next + '<video></video>' +
    '<div class="file-ppt" style="height:100px;line-height:20px;overflow:auto"><div style="height:20000px"></div></div>');
  await videoState(page, 0, true);
  await check(3, 0);
  await page.clock.runFor(10);
  await videoState(page, 0, false);
  await check(3, 0);
  assert.equal(await page.locator('.file-ppt').evaluate(el => el.scrollTop), 2000);
});

test('a paginated deck uses 10 ms steps and does not double-click a slow page', async t => {
  const { page, check } = await course(t, next +
    '<div class="file-ppt"><input id="pageNum" value="1"><span id="totalPage">3</span>' +
    '<button id="nextPage" onclick="this.dataset.calls=Number(this.dataset.calls||0)+1;setTimeout(()=>pageNum.value++,35)">下一页</button></div>');
  await check(3, 0);
  await page.clock.runFor(10);
  assert.equal(await page.locator('#nextPage').getAttribute('data-calls'), '1');
  await page.clock.runFor(30);
  assert.equal(await page.locator('#nextPage').getAttribute('data-calls'), '1');
  await page.clock.runFor(60);
  assert.equal(await page.locator('#pageNum').inputValue(), '3');
  await check(15, 1);
  assert.equal(await page.locator('#nextPage').getAttribute('data-calls'), '2');
});

const cardFrame = '<iframe src="/mooc-ans/knowledge/cards"></iframe>';
const readerFrames = {
  '/mooc-ans/knowledge/cards': '<div class="ans-attach-ct"><iframe src="/ananas/modules/pdf/index.html"></iframe></div>',
  '/ananas/modules/pdf/index.html': '<iframe src="https://pan-yz.chaoxing.com/screen/v2/file_sample"></iframe>',
  '/screen/v2/file_sample': '<div id="slides" style="height:100px;overflow:auto"><div style="height:305px"></div></div>'
};

test('nested Chaoxing cloud reader scrolls, pauses when disabled, and reports a stable end', async t => {
  const { page, check } = await course(t, next + cardFrame, 'mooc1.chaoxing.com', readerFrames);
  const reader = page.frame({ url: /pan-yz/ });
  const top = () => reader.evaluate(() => document.querySelector('#slides').scrollTop);
  await reader.evaluate(() => {
    const slides = document.querySelector('#slides');
    slides.style.lineHeight = '18px';
    slides.firstChild.style.height = '20000px';
  });
  // The clock is virtual but MessagePort delivery runs on the browser task queue.
  // Yield between 10 ms ticks so each reply can schedule the following step.
  async function runUntil(position) {
    for (let i = 0; i < 60 && await top() < position; i++) await page.clock.runFor(10);
    assert.equal(await top(), position);
  }
  await check(3, 0);
  await runUntil(1800);
  await page.evaluate(() => localStorage.setItem('dsl_autonext', '0'));
  await check(18, 0);
  assert.equal(await top(), 1800);
  await page.evaluate(() => localStorage.setItem('dsl_autonext', '1'));
  await check(3, 0);
  await runUntil(19900);
  await check(6, 0);
  await check(15, 1);
  assert.equal(await page.evaluate(() => window.scrollY), 0);
});

test('an unloaded cloud reader cannot be replaced by scrolling the PDF shell', async t => {
  const frames = {
    ...readerFrames,
    '/ananas/modules/pdf/index.html': '<div style="height:1000px">' + readerFrames['/ananas/modules/pdf/index.html'] + '</div>',
    '/screen/v2/file_sample': '<span>加载中</span>'
  };
  const { page, check } = await course(t, next + cardFrame, 'mooc1.chaoxing.com', frames);
  await check(30, 0);
  assert.equal(await page.frame({ url: /modules\/pdf/ }).evaluate(() => window.scrollY), 0);
});

const mixedFrames = {
  ...readerFrames,
  '/mooc-ans/knowledge/cards': '<div class="ans-attach-ct ans-job-finished">' +
    '<iframe src="/ananas/modules/video/index.html"></iframe></div>' +
    readerFrames['/mooc-ans/knowledge/cards'],
  '/ananas/modules/video/index.html': '<div id="video" class="video-js vjs-ended">' +
    '<video id="video_html5_api"></video><button title="重播"></button></div>',
  '/screen/v2/file_sample': '<ul id="slides" style="height:100px;overflow:auto;margin:0">' +
    [1,2,3].map(i => '<li style="height:100px" id="anchor' + i + '"></li>').join('') + '</ul>'
};

test('mixed card waits through the final second, reveals the deck, reads the slide list and turns once', async t => {
  const { page, check } = await course(t, next + cardFrame, 'mooc1.chaoxing.com', mixedFrames);
  const video = page.frame({ url: /modules\/video/ });
  const card = page.frame({ url: /knowledge\/cards/ });
  const reader = page.frame({ url: /pan-yz/ });
  const position = () => reader.evaluate(() => document.querySelector('#slides').scrollTop);
  await videoState(video, 0, false);
  await check(15, 0);
  assert.equal(await position(), 0);
  assert.equal(await card.evaluate(() => window.scrollY), 0);
  await videoState(video, 0, true);
  await check(6, 0);
  assert.ok(await card.evaluate(() => window.scrollY > 0));
  assert.equal(await position(), 200);
  await check(18, 1);
});

test('mixed card handles Video.js replay at the exact end even if native ended has reset', async t => {
  const { page, check } = await course(t, next + cardFrame, 'mooc1.chaoxing.com', {
    ...mixedFrames, '/screen/v2/file_sample': readerFrames['/screen/v2/file_sample']
  });
  const video = page.frame({ url: /modules\/video/ });
  await videoState(video, 0, true);
  await video.locator('video').evaluate(v => {
    v.play = () => { window.restarted = true; };
    Object.defineProperty(v, 'ended', { value: false });
    Object.defineProperty(v, 'currentTime', { value: 99, configurable: true });
  });
  await check(12, 0);
  const top = () => page.frame({ url: /pan-yz/ }).evaluate(() => document.querySelector('#slides').scrollTop);
  assert.equal(await top(), 0);
  await video.locator('video').evaluate(v => {
    window.restarted = false;
    Object.defineProperty(v, 'currentTime', { value: 100 });
  });
  await check(6, 0);
  assert.equal(await video.evaluate(() => window.restarted), false);
  assert.ok(await top() > 0);
  await check(30, 1);
});

test('mixed card does not treat a PDF module with a player class as a missing video', async t => {
  const { page, check } = await course(t, next + cardFrame, 'mooc1.chaoxing.com', {
    ...mixedFrames,
    '/mooc-ans/knowledge/cards': mixedFrames['/mooc-ans/knowledge/cards'].replace(
      'src="/ananas/modules/pdf/', 'class="ans-insertvideo-online" src="/ananas/modules/pdf/'),
    '/screen/v2/file_sample': readerFrames['/screen/v2/file_sample']
  });
  await videoState(page.frame({url:/modules\/video/}), 0, true);
  await check(42, 1);
});

const activeCard = {
  ...mixedFrames,
  '/mooc-ans/knowledge/cards': '<main id="pageDiv">' + mixedFrames['/mooc-ans/knowledge/cards'] +
    '</main><iframe hidden src="/copy"></iframe>',
  '/copy': '<iframe></iframe><iframe class="ans-insertvideo-online" src="https://other.example/preview"></iframe>'
};

test('only the active card body matters when a hidden document mirrors an inaccessible player', async t => {
  const { page, check } = await course(t, next + cardFrame, 'mooc1.chaoxing.com', activeCard);
  await videoState(page.frame({url:/modules\/video/}), 0, true);
  await check(6, 0);
  assert.ok(await page.frame({url:/pan-yz/}).evaluate(() => document.querySelector('#slides').scrollTop > 0));
  await check(30, 1);
});

test('an inaccessible video task inside the active card still prevents a turn', async t => {
  const { page, check } = await course(t, next + cardFrame, 'mooc1.chaoxing.com', {
    ...activeCard,
    '/mooc-ans/knowledge/cards': activeCard['/mooc-ans/knowledge/cards'].replace('</main>',
      '<div class="ans-attach-ct"><iframe class="ans-insertvideo-online" src="https://other.example/preview"></iframe></div></main>')
  });
  await videoState(page.frame({url:/modules\/video/}), 0, true);
  await check(45, 0);
  assert.match(await page.locator('#dsl-helper-status').textContent(), /等待播放器/);
});

// Quiz fixtures use the same intercepted Edge session and virtual clock as playback.
async function enableQuiz(page, bank = {}, submit = true) {
  await page.evaluate(({ bank, submit }) => {
    window._courseHelperQuestionBank = bank;
    localStorage.dsl_autoanswer = '1';
    localStorage.dsl_autosubmit = submit ? '1' : '0';
  }, { bank, submit });
}

test('quiz: graded points are not results, nested questions submit once and confirm', async t => {
  const { page, check } = await course(t, next + '<div class="preview_title">章节测验</div><iframe src="/work"></iframe>',
    'mooc1.chaoxing.com', {
      '/work': `<div class="TiMu"><div class="Zy_TItle">1. 【单选题】首都 (5分)</div>
        <input type="radio" name="a"><input type="radio" name="a"></div>
        <div class="singleQuesId"><div class="question-stem">颜色</div>
        <input type="checkbox"><input type="checkbox"><input type="checkbox"></div>
        <div class="questionLi"><div class="title">填空</div>
        <textarea oninput="this.dataset.input=this.value" onchange="this.dataset.change=this.value"></textarea></div>
        <div class="Zy_bottom"><button onclick="top.turns+=100">暂存</button>
        <a id="go" onclick="top.turns++;document.querySelector('#confirmSubWin').hidden=false">提交</a></div>
        <div hidden id="confirmSubWin">确定提交？<button onclick="top.turns+=10">确定</button></div>`
    });
  await enableQuiz(page, { 首都: 'B', 颜色: 'AC', 填空: '内容' });
  await check(15, 11);
  const work = page.frames()[1];
  assert.deepEqual(await work.locator('input').evaluateAll(xs => xs.map(x => x.checked)),
    [false, true, true, false, true]);
  assert.deepEqual(await work.locator('textarea').evaluate(x => [x.dataset.input, x.dataset.change]), ['内容', '内容']);
});

test('quiz: prefilled answers wait for a late submit button and honor toggles', async t => {
  const { page, check } = await course(t, `<div class="TiMu"><b class="title">范围（5分）</b>
    <input type="radio" checked></div><button disabled type="submit" onclick="turns++">提交</button>` + next);
  await enableQuiz(page, { 范围: 0 });
  await check(12, 0);
  await page.evaluate(() => {
    localStorage.dsl_autosubmit = '0';
    document.querySelector('button[type=submit]').disabled = false;
  });
  await check(6, 0);
  await enableQuiz(page, { 范围: 0 });
  await check(12, 1);
});

test('quiz: late review in replacement frame saves only correct answers and reuses them', async t => {
  const { page, check } = await course(t, '<iframe src="/work"></iframe>', 'mooc1.chaoxing.com', {
    '/work': '<div class="TiMu"><div class="title">原题</div><span class="answer">我的答案：B</span></div>',
    '/review': `<div class="mark_item"><h3 class="mark_name">1、【多选题】颜色（5.0分）</h3>
      <ul class="Zy_ulTop"><li>A. 红</li><li>B. 绿</li><li>C. 蓝</li></ul>
      <div class="mark_answer">我的答案：B 正确答案：A、C 答案解析：说明</div></div>
      <div class="TiMu"><div class="Zy_TItle">首都</div>
      <ul class="Zy_ulTop"><li>A. 上海</li><li>B. 北京</li></ul>
      <div class="right_answer">正确答案：B</div></div>
      <div class="TiMu"><div class="title">错误</div><div class="answer">我的答案：D</div></div>`,
    '/retry': `<div class="TiMu"><div class="Zy_TItle">2. 首都</div>
      <label><input type="radio" name="x">A. 上海</label><label><input type="radio" name="x">B. 北京</label></div>
      <div class="TiMu"><div class="title">颜色</div>
      <label><input type="checkbox">A. 红</label><label><input type="checkbox">B. 绿</label><label><input type="checkbox">C. 蓝</label></div>`
  });
  await page.evaluate(() => { localStorage.dsl_autonext = '0'; });
  await check(6, 0);
  await page.frames()[1].goto('https://mooc1.chaoxing.com/review');
  await check(6, 0);
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage['dsl_qbank_' + location.hostname] || '{}')), {
    颜色: { type: 'multiple', indexes: [0, 2], choiceTexts: ['红', '绿', '蓝'] },
    首都: { type: 'index', index: 1, choiceTexts: ['上海', '北京'] }
  });
  assert.match(await page.locator('#dsl-helper-bankcount').textContent(), /2 道题/);
  await page.frames()[1].goto('https://mooc1.chaoxing.com/retry');
  await enableQuiz(page, {}, false);
  await check(9, 0);
  assert.deepEqual(await page.frames()[1].locator('input').evaluateAll(xs => xs.map(x => x.checked)),
    [false, true, true, false, true]);
});

test('quiz: custom options use zero index, avoid prefix guesses and skip unrelated dialogs', async t => {
  const { page, check } = await course(t, `<div class="TiMu"><span class="title">题目</span>
    <ul class="Zy_ulTop"><li onclick="this.classList.toggle('check_answer_dx')">A. 甲</li>
    <li onclick="this.classList.toggle('check_answer_dx')">B. 乙</li></ul></div>
    <a class="Btn_blue_1" onclick="turns++">提 交</a>
    <div role="dialog">删除记录？<button onclick="turns+=10">确定</button></div>`);
  await enableQuiz(page, { 题目扩展: 1, 题目: 0 });
  await check(15, 1);
  assert.equal(await page.locator('li.check_answer_dx').textContent(), 'A. 甲');
});

test('quiz: unresolved question blocks submission until rendered, including fallback', async t => {
  const { page, check } = await course(t, `<div class="TiMu"><span class="title">判断</span>
    <label><input type="radio" name="x">对</label><label><input type="radio" name="x">错</label></div>
    <div class="TiMu" id="late"></div><button type="submit" onclick="turns++">提交</button>`);
  await enableQuiz(page, { 判断: '错误' });
  await check(9, 0);
  await page.evaluate(() => {
    document.querySelector('#late').innerHTML = '<b class="title">未知题</b><input type="radio">';
  });
  await check(12, 1);
  assert.equal(await page.locator('input').nth(1).isChecked(), true);
  assert.equal(await page.locator('input').nth(2).isChecked(), true);
});


test('quiz: ignore another form, hidden result templates and inactive quiz frames', async t => {
  const { page, check } = await course(t, `<form><button onclick="turns+=100;return false">提交</button></form>
    <iframe hidden src="/inactive"></iframe><div hidden class="submit-success"></div>
    <form><div class="TiMu"><span class="Zy_TItle">1. (单选题, 5.0分) 题目</span>
      <input type="radio" name="a"><input type="radio" name="a"><span hidden class="right_answer">正确答案：A</span></div>
    <button onclick="turns++;return false">提交</button></form>`, 'mooc1.chaoxing.com', {
      '/inactive': '<div class="TiMu"><input type="radio"></div><button onclick="top.turns+=10">提交</button>'
    });
  await enableQuiz(page, { 题目: 1 });
  await check(12, 1);
  assert.equal(await page.locator('input[name=a]').last().isChecked(), true);
  assert.equal(await page.evaluate(() => localStorage.getItem('dsl_qbank_' + location.hostname)), null);
});

test('quiz: partial results with static options never trigger guesses or pollute the bank', async t => {
  const { page, check } = await course(t, `<div class="TiMu"><div class="title">有效</div>
    <div class="option" onclick="turns++">A. 甲</div><div class="option" onclick="turns++">B. 乙</div><div class="answer_p">正确答案：A</div></div>
    <div class="TiMu"><div class="title">保密</div><div class="option" onclick="turns++">A. 对</div><div class="option" onclick="turns++">B. 错</div>
      <div class="answer_p">我的答案：A 正确答案：未公布</div></div>`);
  await enableQuiz(page);
  await check(9, 0);
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage['dsl_qbank_' + location.hostname])), {
    有效: { type: 'index', index: 0, choiceTexts: ['甲', '乙'] }
  });
  await page.evaluate(() => { window.confirm = () => true; document.getElementById('dsl-helper-clearbank').click(); });
  await check(6, 0);
  assert.equal(await page.evaluate(() => localStorage.getItem('dsl_qbank_' + location.hostname)), null);
});

test('quiz: a new paper in the same document has its own submit state', async t => {
  const { page, check } = await course(t, `<section><div class="questionLi"><b class="title">第一题</b>
    <input type="radio"></div></section><button onclick="turns++">交卷</button>`);
  await enableQuiz(page);
  await check(9, 1);
  await page.evaluate(() => {
    document.querySelector('section').innerHTML = '<div class="questionLi"><b class="title">第二题</b><input type="text"></div>';
  });
  await enableQuiz(page, { 第二题: '乙' });
  await check(12, 2);
  assert.equal(await page.locator('section input').inputValue(), '乙');
});

test('quiz: manual submit with auto-next paused saves delayed feedback and resumes once', async t => {
  const { page, check } = await course(t, next + `<div class="TiMu"><b class="title">【填空题】字母</b>
    <input type="text"><button id="manual" onclick="setTimeout(() => this.parentNode.innerHTML =
    '<b class=title>【填空题】字母</b><span class=right_answer>正确答案：B</span>', 4800)">提交</button></div>`);
  await check(6, 0);
  await page.evaluate(() => document.getElementById('manual').click());
  await check(6, 0);
  await check(9, 1);
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage['dsl_qbank_' + location.hostname])), {
    字母: { type: 'text', value: 'B' }
  });
});

test('quiz: an outer quiz heading does not hold playback after a graded frame returns', async t => {
  const { page, check } = await course(t, next + '<h2 class="preview_title">章节测验</h2><iframe src="/work"></iframe>',
    'mooc1.chaoxing.com', {
      '/work': '<div class="TiMu"><input type="radio"></div>',
      '/graded': `<div class="mark_item"><b class="mark_name">甲</b>
        <ul class="Zy_ulTop"><li>A. 选项一</li><li>B. 选项二</li></ul>
        <div class="mark_answer">我的答案：B <span>回答正确</span></div></div>
        <div class="mark_item"><b class="mark_name">乙</b>
        <ul class="Zy_ulTop"><li>A. 选项一</li><li>B. 选项二</li><li>C. 选项三</li></ul>
        <div class="mark_answer">我的答案：C 回答错误</div></div>`
    });
  await check(9, 0);
  await page.frames()[1].goto('https://mooc1.chaoxing.com/graded');
  await check(12, 1);
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage['dsl_qbank_' + location.hostname])), {
    甲: { type: 'index', index: 1, choiceTexts: ['选项一', '选项二'] }
  });
});

for (const host of ['www.ulearning.cn', 'u.unipus.cn']) {
  test('quiz: shared question-box on ' + host + ' uses the right source and emits only one submit', async t => {
    const { page, check } = await course(t, `<div class="question-box"><div class="stem">字母</div>
      <input type="radio" name="a"><input type="radio" name="a"></div>
      <button class="btn-submit" onclick="turns++">Submit</button>`, host);
    await page.evaluate(() => {
      localStorage.dsl_autonext = '0';
      window._courseHelperAnswerSource = {
        getAnswer: q => q.platform === location.hostname.split('.')[1] ? 1 : 0
      };
    });
    await enableQuiz(page);
    await check(12, 1);
    assert.equal(await page.locator('input[name=a]').last().isChecked(), true);
  });
}

test('quiz: panel switches drive fill, confirmation, late feedback and the next chapter', async t => {
  const { page, check } = await course(t, next + `<section id="work"><div class="TiMu">
    <h3 class="Zy_TItle">1. 【单选题】颜色</h3><input type="radio" name="opt"><input type="radio" name="opt">
    </div><a class="Btn_blue_1" onclick="document.getElementById('dialog').hidden=false">提交</a>
    <div id="dialog" role="dialog" hidden>确认提交？
    <button onclick="window.turns+=10;setTimeout(() => document.querySelector('#work').innerHTML =
    '<div class=TiMu><h3 class=Zy_TItle>颜色</h3><ul class=Zy_ulTop><li>A. 红</li><li>B. 蓝</li></ul><span class=Py_answer>我的答案：A 正确答案：B</span></div>', 4100)">确定</button></div></section>`);
  await page.evaluate(() => {
    document.getElementById('dsl-helper-btn').click();
    document.getElementById('dsl-helper-autoanswer').click();
  });
  await check(9, 0);
  assert.equal(await page.locator('input[name=opt]').first().isChecked(), true);
  await page.evaluate(() => document.getElementById('dsl-helper-autosubmit').click());
  await check(9, 10);
  await check(15, 11);
  assert.equal(await page.locator('#dsl-helper-bankcount').textContent(), '本地积累 1 道题');
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage['dsl_qbank_' + location.hostname])), {
    颜色: { type: 'index', index: 1, choiceTexts: ['红', '蓝'] }
  });
});

test('quiz: Chaoxing rich text frames accept input and report real progress', async t => {
  const { page, check } = await course(t, `<div class="TiMu"><div class="Zy_TItle">41 【填空题】填词（5.0分）</div>
    <textarea hidden></textarea><div class="edui-editor-iframeholder"><iframe src="/editor"></iframe></div></div>
    <div class="TiMu"><div class="Zy_TItle">42 【填空题】第二空</div><iframe src="/locked"></iframe></div>
    <button onclick="turns++">提交</button>`, 'mooc1.chaoxing.com', {
      '/editor': '<body contenteditable="true" oninput="this.dataset.saved=this.innerText"><p><br></p></body>',
      '/locked': '<body>外部内容</body>'
    });
  await enableQuiz(page, { 填词: '测试内容' });
  await check(9, 0);
  assert.equal(await page.frames()[1].locator('body').getAttribute('data-saved'), '测试内容');
  assert.match(await page.locator('#dsl-helper-quiz').textContent(), /1\/2.*第 2 题/);
  await page.frames()[2].evaluate(() => {
    document.body.textContent = '';
    document.body.contentEditable = 'true';
  });
  await check(9, 1);
  assert.equal(await page.frames()[2].locator('body').textContent(), '1');
  assert.match(await page.locator('#dsl-helper-quiz').textContent(), /2\/2.*等待/);
});

test('quiz: each choice row is counted once when the selected mark surrounds the letter', async t => {
  const { page, check } = await course(t, `<div class="TiMu"><div class="Zy_TItle">1 【多选题】颜色</div>
    <ul class="Zy_ulTop"><li onclick="this.classList.toggle('check_answer_duo')"><span class="answerBg">A</span>红</li>
    <li onclick="this.classList.toggle('check_answer_duo')"><span class="answerBg">B</span>绿</li>
    <li onclick="this.classList.toggle('check_answer_duo')"><span class="answerBg">C</span>蓝</li></ul></div>
    <button onclick="turns++">提交</button>`);
  await enableQuiz(page, { 颜色: 'AC' });
  await check(15, 1);
  assert.deepEqual(await page.locator('li.check_answer_duo').allTextContents(), ['A红','C蓝']);
});

test('quiz: the outer Chaoxing confirmation can confirm only the pending paper', async t => {
  const { page, check } = await course(t,
    `<div id="pop" hidden><div id="popcontent">确认提交？</div><button id="popok" onclick="turns++">确定</button></div>
    <iframe src="/work"></iframe>`, 'mooc1.chaoxing.com', {
      '/work': '<div class="TiMu"><input type="radio"></div><button onclick="top.document.querySelector(\'#pop\').hidden=false">提交</button>'
    });
  await enableQuiz(page);
  await check(6, 0);
  await page.evaluate(() => document.getElementById('popcontent').innerText = '仍有未答题，确认提交？');
  await check(3, 0);
  await page.evaluate(() => document.getElementById('popcontent').innerText = '确认提交？');
  await check(9, 1);
});

test('quiz: only full marks count on a graded page without a public answer key', async t => {
  const review = (id, kind, title, answer, score) => `<div class="TiMu">
    <div class="Zy_TItle">${id} 【${kind}题】${title}（5.0分）</div>
    <ul class="Zy_ulTop"><li onclick="top.turns+=100">A. 甲</li><li>B. 乙</li><li>C. 丙</li></ul>
    <div>我的答案：<span>${answer}</span><i>\ue902</i><span>${score}</span> 分</div>AI讲解</div>`;
  const path = '/mooc-ans/work/selectWorkQuestionYiPiYue';
  const { page, check } = await course(t, next + '<iframe src="' + path + '"></iframe>', 'mooc1.chaoxing.com', {
    [path]: '<h1>本次成绩</h1>' + review(1,'单选','单选得分','A','5.0') + review(2,'多选','半分','A','2.5') +
      review(3,'判断','判断得分','对','5.0') + review(4,'判断','错误','错','0.0') + review(5,'多选','多选得分','AC','5.0')
  });
  await enableQuiz(page);
  await check(12, 1);
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage['dsl_qbank_' + location.hostname])), {
    单选得分: { type: 'index', index: 0, choiceTexts: ['甲', '乙', '丙'] }, 判断得分: { type: 'text', value: '对' },
    多选得分: { type: 'multiple', indexes: [0, 2], choiceTexts: ['甲', '乙', '丙'] }
  });
});

async function nestedQuizPrompt(t, button, text = '确认提交？') {
  const result = await course(t, `<div hidden><div id="popcontent">旧对话框</div>
    <button id="popok" onclick="turns+=100">确定</button></div>
    <div id="popup" hidden><div id="popcontent">${text}</div>${button}
    <button id="popno" onclick="turns+=10">取消</button></div><iframe src="/cards"></iframe>`,
  'mooc1.chaoxing.com', {
    '/cards': '<iframe src="/module"></iframe>',
    '/module': '<iframe src="/work"></iframe>',
    '/work': `<div class="TiMu"><span class="title">判断</span><input type="radio"></div>
      <button onclick="setTimeout(() => top.document.querySelector('#popup').hidden=false, 400)">提交</button>`
  });
  await enableQuiz(result.page);
  return result;
}

test('quiz: confirm a delayed top-level prompt over three frames using a spaced input label', async t => {
  const { check } = await nestedQuizPrompt(t, '<input id="popok" type="button" value="确 定" onclick="turns++">');
  await check(8, 1);
  await check(18, 1);
});

test('quiz: normalize white space in the visible prompt and confirmation link', async t => {
  const { check } = await nestedQuizPrompt(t, '<a role="button" id="popok" onclick="turns++">确&nbsp;定</a>', '确认 提交 ？');
  await check(12, 1);
});

test('quiz: do not confirm after opt-out or a different prompt', async t => {
  const { page, check } = await nestedQuizPrompt(t, '<button id="popok" onclick="turns++">确定</button>', '提交后不可修改，确认提交？');
  await check(12, 0);
  await page.evaluate(() => {
    localStorage.dsl_autosubmit = '0';
    document.querySelector('#popup #popcontent').textContent = '确认提交？';
  });
  await check(6, 0);
});

test('quiz: a removed work frame cannot confirm the parent prompt', async t => {
  const { page, check } = await nestedQuizPrompt(t, '<button id="popok" onclick="turns++">确定</button>');
  await check(6, 0);
  await page.evaluate(() => {
    document.querySelector('iframe').remove();
    document.querySelector('#popup').hidden = false;
  });
  await check(12, 0);
});

test('quiz: Chaoxing shows 提交 on popok even when its accessible name is 确定', async t => {
  const { check } = await nestedQuizPrompt(t, '<a role="button" id="popok" aria-label="确定" onclick="turns++">提交</a>');
  await check(9, 1);
  await check(18, 1);
});

// The extension API is entirely simulated. Never send a real question or API key.
function mockArk(optedIn = true) {
  const values = new Map([['dsl_ark_config', { model: 'ep-test', key: 'fake-secret' }],
    ['dsl_ark_enabled_' + location.hostname, true]]);
  if (!optedIn) values.clear();
  window.GM_getValue = (k, fallback) => values.has(k) ? values.get(k) : fallback;
  window.GM_setValue = (k, v) => values.set(k, v);
  window.arkRequests = [];
  window.GM_xmlhttpRequest = req => {
    window.arkRequests.push(req);
    return { abort: () => { req.cancelled = true; } };
  };
  window.replyArk = (answers, status = 200) => {
    window.arkRequests.at(-1).onload({ status, responseText: JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ answers }) } }]
    }) });
  };
}

const aiChoice = '<div class="TiMu"><div class="Zy_TItle">1 【单选题】天空颜色</div>' +
  '<label><input name="color" type="radio">A. 绿色</label><label><input name="color" type="radio">B. 蓝色</label></div>';
const aiSubmit = '<button onclick="turns++">提交</button>';

test('doubao: local hits stay local, misses are batched and applied before a single submit', async t => {
  const { page, check } = await course(t, '<div>private-user</div>' + aiChoice +
    '<div class="TiMu"><div class="title">本地题目</div><input name="known" type="radio"></div>' +
    '<div class="TiMu"><div class="title">多选题</div><ul class="Zy_ulTop"><li><label><input type="checkbox">甲</label></li>' +
    '<li><label><input type="checkbox">乙</label></li><li><label><input type="checkbox">丙</label></li></ul></div>' +
    '<div class="TiMu"><div class="title">填空题</div><textarea></textarea></div>' + aiSubmit,
    'mooc1.chaoxing.com', {}, mockArk);
  await enableQuiz(page, { 本地题目: 0 });
  await check(12, 0);
  assert.equal(await page.locator('input[name=known]').isChecked(), true);
  assert.equal(await page.locator('input[name=color]:checked').count(), 0);
  const request = await page.evaluate(() => {
    const req = arkRequests[0];
    return [arkRequests.length, req.url, req.anonymous, req.headers.Authorization, JSON.parse(req.data)];
  });
  assert.deepEqual(request.slice(0, 4), [1, 'https://ark.cn-beijing.volces.com/api/v3/chat/completions', true, 'Bearer fake-secret']);
  assert.equal(request[4].model, 'ep-test');
  assert.deepEqual(request[4].thinking, { type: 'enabled' });
  assert.equal(request[4].max_tokens, 8192);
  assert.match(request[4].messages[0].content, /不确定时 answer 填 null/);
  const payload = request[4].messages[1].content;
  assert.match(payload, /天空颜色/);
  assert.match(payload, /蓝色/);
  assert.doesNotMatch(payload, /本地题目|private-user|fake-secret|chaoxing.com/);
  await page.evaluate(() => replyArk([{ id: 1, answer: 'B' }, { id: 2, answer: 'AC' }, { id: 3, answer: '赤道' }]));
  await check(12, 1);
  assert.equal(await page.locator('input[name=color]').last().isChecked(), true);
  assert.deepEqual(await page.locator('.TiMu input[type=checkbox]').evaluateAll(els => els.map(x => x.checked)), [true,false,true]);
  assert.equal(await page.locator('textarea').inputValue(), '赤道');
  assert.equal(await page.evaluate(() => arkRequests.length), 1);
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage) + document.body.innerHTML), /fake-secret|dsl_qbank/);
});

test('doubao bank: answers cached before thinking mode are not reused', async t => {
  const { page, check } = await course(t, aiChoice + aiSubmit, 'mooc1.chaoxing.com', {}, mockArk);
  const id = JSON.stringify(['单选', false, '天空颜色', ['绿色', '蓝色']]);
  await page.evaluate(({ id }) => {
    localStorage['dsl_doubao_bank_' + location.hostname] = JSON.stringify({
      [id]: { source: 'doubao', verified: false, question: '天空颜色', type: '单选',
        options: ['绿色', '蓝色'], rendered: false, selected: ['蓝色'], value: 'B', savedAt: 1 }
    });
  }, { id });
  await enableQuiz(page);
  await check(6, 0);
  assert.equal(await page.evaluate(() => arkRequests.length), 1);
  assert.equal(await page.locator('input[name=color]:checked').count(), 0);
  await page.evaluate(() => replyArk([{ id: 1, answer: 'A' }]));
  await check(6, 1);
  const stored = await page.evaluate(() =>
    Object.values(JSON.parse(localStorage['dsl_doubao_bank_' + location.hostname])));
  assert.equal(stored.length, 1);
  assert.equal(stored[0].engine, 'thinking-v2');
  assert.equal(stored[0].value, 'A');
});

test('doubao: thinking switch off sends fast-mode request and caches separately', async t => {
  const { page, check } = await course(t, aiChoice + aiSubmit, 'mooc1.chaoxing.com', {}, mockArk);
  await page.locator('#dsl-helper-btn').click();
  assert.equal(await page.locator('#dsl-helper-arkthinking').isChecked(), true);
  await page.locator('#dsl-helper-arkthinking').uncheck();
  await enableQuiz(page, {}, false);
  await check(6, 0);
  const request = await page.evaluate(() => JSON.parse(arkRequests[0].data));
  assert.deepEqual(request.thinking, { type: 'disabled' });
  assert.equal(request.max_tokens, 1536);
  await page.evaluate(() => replyArk([{ id: 1, answer: 'B' }]));
  await check(6, 0);
  const stored = await page.evaluate(() =>
    Object.values(JSON.parse(localStorage['dsl_doubao_bank_' + location.hostname])));
  assert.equal(stored[0].engine, 'fast-v1');
});

test('doubao: model switch uses the alternate endpoint and keeps the original API config', async t => {
  const { page, check } = await course(t, aiChoice + aiSubmit, 'mooc1.chaoxing.com', {}, mockArk);
  await page.locator('#dsl-helper-btn').click();
  assert.equal(await page.locator('#dsl-helper-arkmodel').inputValue(), 'primary');
  page.once('dialog',d=>d.accept('ep-test-alt'));
  await page.locator('#dsl-helper-arkmodel').focus();
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.locator('#dsl-helper-arkmodel').inputValue(), 'alt');
  await enableQuiz(page, {}, false);
  await check(6, 0);
  const request = await page.evaluate(() => JSON.parse(arkRequests[0].data));
  assert.equal(request.model, 'ep-test-alt');
  assert.equal(request.thinking.type, 'enabled');
  assert.deepEqual(await page.evaluate(() => GM_getValue('dsl_ark_config')),
    { model: 'ep-test', key: 'fake-secret' });
  await page.evaluate(() => replyArk([{ id: 1, answer: 'B' }]));
  await check(6, 0);
  const stored = await page.evaluate(() =>
    Object.values(JSON.parse(localStorage['dsl_doubao_bank_' + location.hostname])));
  assert.equal(stored[0].engine, 'alt-ep-test-alt-thinking-v2');
});

test('doubao: retry replaces a request stuck in busy state and starts a new one', async t => {
  const { page, check } = await course(t, aiChoice + aiSubmit, 'mooc1.chaoxing.com', {}, mockArk);
  await page.locator('#dsl-helper-btn').click();
  await enableQuiz(page, {}, false);
  await check(3, 0);
  assert.equal(await page.evaluate(() => arkRequests.length), 1);
  assert.match(await page.locator('#dsl-helper-quiz').textContent(), /正在请求/);
  await page.locator('#dsl-helper-arkretry').click();
  await check(3, 0);
  assert.equal(await page.evaluate(() => arkRequests.length), 2);
  assert.equal(await page.evaluate(() => arkRequests[0].cancelled), true);
  await page.evaluate(() => replyArk([{ id: 1, answer: 'B' }]));
  await check(6, 0);
  assert.equal(await page.locator('input[name=color]').last().isChecked(), true);
});

test('doubao: HTTP failure blocks guesses, submission and automatic retries', async t => {
  const { page, check } = await course(t, aiChoice + aiSubmit, 'mooc1.chaoxing.com', {}, mockArk);
  await enableQuiz(page);
  await check(3, 0);
  await page.evaluate(() => replyArk([], 401));
  await check(30, 0);
  assert.equal(await page.evaluate(() => arkRequests.length), 1);
  assert.equal(await page.locator('input[name=color]:checked').count(), 0);
  assert.match(await page.locator('#dsl-helper-quiz').textContent(), /401/);
});

test('doubao: invalid option and unsupported image question cannot trigger a guess', async t => {
  const { page, check } = await course(t, aiChoice + '<div class="TiMu"><b class="title">图示<img src="/img"></b><textarea></textarea></div>' +
    aiSubmit, 'mooc1.chaoxing.com', {}, mockArk);
  await enableQuiz(page);
  await check(3, 0);
  await page.evaluate(() => replyArk([{ id: 1, answer: 'Z' }]));
  await check(15, 0);
  assert.equal(await page.locator('input[name=color]:checked').count(), 0);
  assert.equal(await page.locator('textarea').inputValue(), '');
  assert.equal(await page.evaluate(() => arkRequests.length), 1);
});

test('doubao: delayed reply for an old question cannot answer the replacement', async t => {
  const { page, check } = await course(t, aiChoice + aiSubmit, 'mooc1.chaoxing.com', {}, mockArk);
  await enableQuiz(page);
  await check(3, 0);
  await page.evaluate(() => {
    document.querySelector('.Zy_TItle').textContent = '另一道题';
    replyArk([{ id: 1, answer: 'B' }]);
  });
  await check(12, 0);
  assert.equal(await page.locator('input[name=color]:checked').count(), 0);
  assert.equal(await page.evaluate(() => arkRequests.length), 2);
});

test('doubao: trusted opt-in, configure, retry, cancel and clear credentials in the panel', async t => {
  const { page, check } = await course(t, aiChoice + aiSubmit, 'mooc1.chaoxing.com', {}, mockArk, false);
  await page.click('#dsl-helper-btn', {force:true});
  const toggle = page.locator('#dsl-helper-doubao');
  assert.equal(await toggle.isChecked(), false);
  const responses = ['', 'ep-demo', 'demo-secret', '-', ''];
  page.on('dialog', dialog => dialog.accept(responses.shift()));
  await toggle.click({force:true});
  assert.equal(await toggle.isChecked(), true);
  await check(6, 0);
  assert.equal(await page.evaluate(() => arkRequests.length), 0);
  await enableQuiz(page, {}, false);
  await check(3, 0);
  assert.equal(await page.evaluate(() => arkRequests[0].headers.Authorization), 'Bearer demo-secret');
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage) + document.body.innerHTML), /demo-secret/);
  await page.evaluate(() => arkRequests[0].ontimeout());
  await check(6, 0);
  assert.equal(await page.evaluate(() => arkRequests.length), 1);
  await page.click('#dsl-helper-arkretry', {force:true});
  await check(6, 0);
  assert.equal(await page.evaluate(() => arkRequests.length), 2);
  await page.click('#dsl-helper-arkconfig', {force:true});
  assert.deepEqual(await page.evaluate(() => GM_getValue('dsl_ark_config')), {});
  assert.equal(await page.evaluate(() => arkRequests[1].cancelled), true);
  assert.equal(await toggle.isChecked(), false);
  assert.equal(await page.evaluate(() => localStorage.dsl_autoanswer), '0');
  assert.deepEqual(responses, []);
  await page.evaluate(() => replyArk([{ id: 1, answer: 'B' }]));
  await check(6, 0);
  assert.equal(await page.locator('input[name=color]:checked').count(), 0);
});

test('doubao: deduplicate within paper and send batches sequentially, including judgment questions', async t => {
  const html = Array.from({length: 10}, (_, i) => aiChoice.replaceAll('color', 'color' + i)
    .replace('天空颜色', '判断内容' + Math.min(i, 8)).replace('单选题', '判断题')
    .replace('绿色', '正确').replace('蓝色', '错误')).join('');
  const { page, check } = await course(t, html + aiSubmit, 'mooc1.chaoxing.com', {}, mockArk);
  await enableQuiz(page);
  await check(12, 0);
  const sizes = () => page.evaluate(() => arkRequests.map(req => JSON.parse(JSON.parse(req.data).messages[1].content).length));
  assert.deepEqual(await sizes(), [8]);
  await page.evaluate(() => replyArk(Array.from({ length: 8 }, (_, i) => ({id: 8 - i, answer: 'B'}))));
  await check(9, 0);
  assert.deepEqual(await sizes(), [8,1]);
  await page.evaluate(() => replyArk([{id: 1, answer: 'A'}]));
  await check(9, 1);
  assert.equal(await page.locator('.TiMu input:checked').count(), 10);
  assert.deepEqual(await sizes(), [8,1]);
});

test('doubao: no stored key blocks submission without using the old fallback', async t => {
  const { page, check } = await course(t, aiChoice + aiSubmit, 'mooc1.chaoxing.com', {}, mockArk);
  await page.evaluate(() => GM_setValue('dsl_ark_config', {}));
  await enableQuiz(page);
  await check(12, 0);
  assert.equal(await page.evaluate(() => arkRequests.length), 0);
  assert.equal(await page.locator('input[name=color]:checked').count(), 0);
});

test('doubao: duplicate IDs, null, and malformed replies never become answers', async t => {
  const { page, check } = await course(t, aiChoice + '<div class="TiMu"><div class="title">填空题</div><textarea></textarea></div>' +
    aiSubmit, 'mooc1.chaoxing.com', {}, mockArk);
  await enableQuiz(page);
  await check(3, 0);
  await page.click('#dsl-helper-btn', {force:true});
  await page.evaluate(() => replyArk([{id:1, answer:'A'}, {id:1, answer:'B'}]));
  await check(9, 0);
  await page.click('#dsl-helper-arkretry', {force:true});
  await check(3, 0);
  await page.evaluate(() => arkRequests.at(-1).onload({status: 200, responseText:'<html>error'}));
  await check(9, 0);
  await page.click('#dsl-helper-arkretry', {force:true});
  await check(3, 0);
  await page.evaluate(() => replyArk([{id:1, answer:null}, {id:2, answer:null}]));
  await check(9, 0);
  assert.equal(await page.evaluate(() => arkRequests.length), 3);
  assert.equal(await page.locator('input[name=color]:checked').count(), 0);
  assert.equal(await page.locator('textarea').inputValue(), '');
});

test('doubao: inactive by default and no requests on synthetic clicks', async t => {
  const { page, check } = await course(t, aiChoice + aiSubmit, 'mooc1.chaoxing.com', {}, mockArk, false);
  await page.evaluate(() => {
    GM_setValue('dsl_ark_config', { model: 'ep-test', key: 'fake-secret' });
    window.confirm = () => true;
    document.querySelector('#dsl-helper-doubao').click();
  });
  await enableQuiz(page, {}, false);
  await check(9, 0);
  assert.equal(await page.evaluate(() => arkRequests.length), 0);
  assert.equal(await page.locator('input[name=color]').first().isChecked(), true);
});

test('doubao: only the parent sends visible Chaoxing question text, options keep display order', async t => {
  const { page, check } = await course(t, '<iframe src="/work"></iframe>', 'mooc1.chaoxing.com', {
    '/work': '<div class="TiMu"><div class="Zy_TItle">1 【多选题】颜色<span hidden>private-field</span></div>' +
      '<ul class="Zy_ulTop">' + ['红', '绿', '蓝'].map((label, i) =>
        '<li onclick="this.classList.toggle(\'check_answer_duo\')"><span class="answerBg">' +
        'ABC'[i] + '</span>' + label + '</li>').join('') + '</ul></div>'
  }, mockArk);
  await enableQuiz(page, {}, false);
  await check(6, 0);
  assert.equal(await page.frames()[1].evaluate(() => arkRequests.length), 0);
  assert.deepEqual(await page.evaluate(() => JSON.parse(JSON.parse(arkRequests[0].data).messages[1].content)),
    [{id: 1, question: '颜色', type: '多选', options: ['A. 红', 'B. 绿', 'C. 蓝']}]);
  await page.evaluate(() => replyArk([{ id:1, answer:'BC' }]));
  await check(9, 0);
  assert.equal(await page.frames()[1].locator('.check_answer_duo').count(), 2);
  assert.equal(await page.evaluate(() => arkRequests.length), 1);
});

test('doubao: a custom source miss still checks graded local answers before any paid request', async t => {
  const { page, check } = await course(t, aiChoice + aiSubmit, 'mooc1.chaoxing.com', {}, mockArk);
  await enableQuiz(page, {}, false);
  await page.evaluate(() => {
    window._courseHelperAnswerSource = { getAnswer: () => ({type: 'unknown'}) };
    localStorage.setItem('dsl_qbank_' + location.hostname, JSON.stringify({ '天空颜色': { type: 'index', index: 1, choiceTexts: ['绿色', '蓝色'] } }));
  });
  await check(12, 0);
  assert.equal(await page.evaluate(() => arkRequests.length), 0);
  assert.equal(await page.locator('input[name=color]').last().isChecked(), true);
});

test('doubao: uncertain answers do not block the next batch, only explicit retry resends them', async t => {
  const html = Array.from({ length: 9 }, (_, i) => aiChoice.replaceAll('color', 'color' + i)
    .replace('天空颜色', '单选测试' + i)).join('');
  const { page, check } = await course(t, html + aiSubmit, 'mooc1.chaoxing.com', {}, mockArk);
  await enableQuiz(page);
  await check(3, 0);
  await page.evaluate(() => replyArk(Array.from({ length: 8 }, (_, i) => ({ id: i + 1, answer: i ? 'B' : null }))));
  await check(6, 0);
  const batches = () => page.evaluate(() => arkRequests.map(r => JSON.parse(JSON.parse(r.data).messages[1].content).map(q => q.question)));
  assert.deepEqual((await batches()).slice(1), [['单选测试8']]);
  await page.evaluate(() => replyArk([{ id: 1, answer: 'B' }]));
  await check(21, 0);
  assert.equal((await batches()).length, 2);
  assert.equal(await page.locator('.TiMu input:checked').count(), 8);
  await page.click('#dsl-helper-btn', {force:true});
  await page.click('#dsl-helper-arkretry', {force:true});
  await check(6, 0);
  assert.deepEqual((await batches()).slice(2), [['单选测试0']]);
  await page.evaluate(() => replyArk([{ id: 1, answer: 'A' }]));
  await check(9, 1);
});

// Synthetic test font maps 捩 to a solid rectangle, so we can verify pixels, not just a MIME type.
const blockFace = '<style>@font-face{font-family:cxsecret;src:url(data:font/ttf;base64,AAEAAAAKAIAAAwAgT1MvMqhIsbUAAAEoAAAAYGNtYXAADGO8AAABkAAAADRnbHlmJ1M1xAAAAcwAAAAYaGVhZDGNoooAAACsAAAANmhoZWEHbgOGAAAA5AAAACRobXR4A+gAAAAAAYgAAAAGbG9jYQAMAAAAAAHEAAAABm1heHAABAAGAAABCAAAACBuYW1lVnWN4gAAAeQAAABgcG9zdG11aM0AAAJEAAAALAABAAAAAQAABIrM6V8PPPUAAwPoAAAAAOdHr0UAAAAA50evRQAAAAAD6AMgAAAAAwACAAAAAAAAAAEAAAOE/5wAAAPoAAAAAAPoAAEAAAAAAAAAAAAAAAAAAAABAAEAAAACAAQAAQAAAAAAAgAAAAAAAAAAAAAAAAAAAAAAAwPoAZAABQAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAAAAAAAAAAAAAAPz8/PwAAY2ljaQOE/5wAAAOEAGQAAAAAAAAAAAAAAAAAAAAgAAAD6AAAAAAAAAAAAAIAAAADAAAAFAADAAEAAAAUAAQAIAAAAAQABAABAABjaf//AABjaf//nJgAAQAAAAAAAAAAAAwAAAABAAAAAAPoAyAAAwAAMREhEQPoAyD84AAAAAQANgABAAAAAAABAAcAAAABAAAAAAACAAcABwADAAEECQABAA4ADgADAAEECQACAA4AHEZpeHR1cmVSZWd1bGFyAEYAaQB4AHQAdQByAGUAUgBlAGcAdQBsAGEAcgACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAECBWJsb2Nr)}.font-cxsecret{font-family:cxsecret}</style>';
const painted = '<span class="font-cxsecret">捩捩</span>';
test('doubao: render nested custom glyphs in both stem and choices without sending garbled text', async t => {
  const html = blockFace + '<p>private</p>' + aiChoice.replace('天空颜色', painted + '<span hidden>hidden</span>')
    .replace('蓝色', painted) + aiSubmit;
  const { page, check } = await course(t, '<iframe src="/quiz"></iframe>', 'mooc1.chaoxing.com', {'/quiz':html}, mockArk);
  await page.frames()[1].evaluate(() => document.fonts.ready.then(() => true));
  await enableQuiz(page, {}, false);
  await check(9, 0);
  const content = await page.evaluate(() => JSON.parse(arkRequests[0].data).messages[1].content);
  assert.ok(Array.isArray(content));
  assert.doesNotMatch(JSON.stringify(content), /捩|hidden|private|fake-secret/);
  const url = content.find(part => part.type === 'image_url').image_url.url;
  assert.match(url, /^data:image\/png;base64,/);
  const solidRows = await page.evaluate(async src => {
    const img = new Image();
    img.src = src;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = img.width;
    canvas.height = img.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img,0,0);
    const pixels = ctx.getImageData(0,0,img.width,img.height).data;
    let count = 0;
    for(let y=0;y<img.height;y++) {
      let run=0;
      for(let x=0;x<img.width;x++) {
        run = pixels[(y*img.width+x)*4]<145 ? run+1 : 0;
        if(run>37) { count++; break; }
      }
    }
    return count;
  }, url);
  assert.ok(solidRows >= 32, 'both lines must contain the two adjacent solid glyphs');
  await page.evaluate(() => replyArk([{id:1,answer:'B'}]));
  await check(12, 0);
  assert.equal(await page.frames()[1].locator('[name=color]').last().isChecked(), true);
  assert.equal(await page.evaluate(() => arkRequests.length), 1);
});

test('doubao: fill-in with unavailable font alias uses visible glyphs, keeps garbled questions pending', async t => {
  const fill = text => '<div class="TiMu"><h3 class="title">【填空题】'+text+'</h3><textarea></textarea></div>';
  const html = '<style>.title{font-family:cxsecret,sans-serif}</style>' +
    fill('中国的首都是____。') + fill('捩捩____') + fill('私用字形&#xe012;____') + fill('替换字符&#xfffd;____');
  const {page,check} = await course(t, html + aiSubmit, 'mooc1.chaoxing.com', {}, mockArk);
  await enableQuiz(page, {}, false);
  await check(9, 0);
  assert.equal(await page.evaluate(()=>arkRequests.length),1);
  const content=await page.evaluate(()=>JSON.parse(arkRequests[0].data).messages[1].content);
  assert.deepEqual(content.map(x=>x.type),['text','text','image_url']);
  assert.doesNotMatch(JSON.stringify(content),/首都|捩|私用字形|替换字符/);
  await page.evaluate(()=>replyArk([{id:1,answer:'北京'}]));
  await check(9,0);
  assert.deepEqual(await page.locator('textarea').evaluateAll(es=>es.map(e=>e.value)),['北京','','','']);
  assert.match(await page.locator('#dsl-helper-quiz').textContent(),/已填 1\/4.*3 题填空题字形无法确认/);
});

test('doubao: a missing label font does not block a loaded custom fill-in stem', async t => {
  const html = blockFace + '<div class="TiMu"><h3 class="title"><span style="font-family:cxsecret-other">填空题</span>' +
    painted + '____</h3><textarea></textarea></div>';
  const {page,check}=await course(t,html+aiSubmit,'mooc1.chaoxing.com',{},mockArk);
  await page.evaluate(()=>document.fonts.ready.then(()=>true));
  await enableQuiz(page, {}, false);
  await check(9,0);
  assert.equal(await page.evaluate(()=>arkRequests.length),1);
  await page.evaluate(()=>replyArk([{id:1,answer:'示例'}]));
  await check(9,0);
  assert.equal(await page.locator('textarea').inputValue(),'示例');
});

test('doubao: missing custom font does not send unreadable text or submit', async t => {
  const { page, check } = await course(t, '<style>.font-cxsecret{font-family:cxsecret}</style>' +
    aiChoice.replace('蓝色',painted) + aiSubmit,'mooc1.chaoxing.com',{},mockArk);
  await enableQuiz(page);
  await check(15, 0);
  assert.equal(await page.evaluate(() => arkRequests.length), 0);
  assert.match(await page.locator('#dsl-helper-quiz').textContent(), /字体/);
});

test('doubao: keep IDs aligned across plain and rendered questions, even with reversed responses', async t => {
  const html = blockFace + aiChoice + aiChoice.replaceAll('color', 'second')
    .replace('绿色', painted).replace('天空颜色','第二题');
  const {page, check} = await course(t, html + aiSubmit, 'mooc1.chaoxing.com', {}, mockArk);
  await page.evaluate(() => document.fonts.ready.then(() => true));
  await enableQuiz(page, {}, false);
  await check(6, 0);
  const parts = await page.evaluate(() => JSON.parse(arkRequests[0].data).messages[1].content);
  assert.deepEqual(parts.map(x => x.type), ['text','text','image_url']);
  assert.match(parts[0].text,/天空颜色/);
  assert.doesNotMatch(parts[0].text,/捩|第二题/);
  assert.match(parts[1].text,/id=2/);
  await page.evaluate(() => replyArk([{id:2,answer:'A'},{id:1,answer:'B'}]));
  await check(12, 0);
  assert.equal(await page.locator('[name=second]').first().isChecked(), true);
  assert.equal(await page.locator('[name=color]').last().isChecked(), true);
  assert.equal(await page.evaluate(() => arkRequests.length), 1);
});

test('doubao: accept letter arrays only for multiselect and reject malformed or duplicate entries', async t => {
  const html = ['甲','乙','丙','丁'].map(n=>'<div class="TiMu"><h3 class="title">【多选题】第'+n+'组</h3>'+
    ['苹果','西瓜','香蕉'].map((label,i)=>'<label><input type="checkbox">'+'ABC'[i]+'. '+label+'</label>').join('')+'</div>').join('');
  const {page,check} = await course(t, html + aiChoice + aiSubmit, 'mooc1.chaoxing.com', {}, mockArk);
  await enableQuiz(page, {}, false);
  await check(6,0);
  await page.evaluate(()=>replyArk([['C','A'],['A','A'],['AB','C'],['D'],['B']].map((answer,i)=>({id:i+1,answer}))));
  await check(9,0);
  assert.deepEqual(await page.locator('.TiMu input').evaluateAll(nodes=>nodes.flatMap((n,i)=>n.checked?[i]:[])),[0,2]);
});

test('doubao: checkbox decoration and inherited font marker do not block multiselect', async t => {
  const html = blockFace + '<div class="TiMu font-cxsecret" style="font-family:Arial"><h3 class="title">【多选题】多项测试</h3>' +
    '<ul class="Zy_ulTop">' + ['甲','乙','丙'].map((x,i) => '<li><label><input type=checkbox>' +
    '<i class="iconfont">&#xe001;</i>' + 'ABC'[i] + '. ' + x + '</label></li>').join('') + '</ul></div>';
  const {page, check} = await course(t, html + aiSubmit, 'mooc1.chaoxing.com', {}, mockArk);
  await enableQuiz(page, {}, false);
  await check(9, 0);
  assert.equal(await page.evaluate(() => arkRequests.length), 1);
  await page.evaluate(() => replyArk([{id:1,answer:'AC'}]));
  await check(9, 0);
  assert.equal(await page.locator('.TiMu input:checked').count(), 2);
  assert.match(await page.locator('#dsl-helper-quiz').textContent(), /已填 1\/1/);
});

test('doubao bank: reuse after navigation, remap reordered choices, replace on review', async t => {
  const {page, check} = await course(t, aiChoice + aiSubmit, 'mooc1.chaoxing.com', {}, mockArk);
  await enableQuiz(page, {}, false);
  await check(3, 0);
  await page.evaluate(() => replyArk([{ id:1,answer:'B' }]));
  await check(9, 0);
  const stored = () => page.evaluate(() => Object.values(JSON.parse(localStorage['dsl_doubao_bank_' + location.hostname] || '{}')));
  assert.equal((await stored()).length,1);
  assert.equal((await stored())[0].verified,false);
  assert.match(await page.locator('#dsl-helper-bankcount').textContent(),/豆包未验证 1/);
  await page.reload();
  await page.evaluate(() => {
    window.turns=0;
    const labels = document.querySelectorAll('.TiMu label');
    labels[0].lastChild.data='A. 蓝色';
    labels[1].lastChild.data='B. 绿色';
  });
  await page.addScriptTag({path:path.resolve(__dirname, '../course-helper.user.js')});
  await check(9, 0);
  assert.equal(await page.evaluate(() => arkRequests.length),0);
  assert.equal(await page.locator('input[name=color]').first().isChecked(),true);
  await page.evaluate(() => document.querySelector('.TiMu').insertAdjacentHTML('beforeend','<div class="right_answer">正确答案：B</div>'));
  await check(6, 0);
  assert.equal((await stored()).length,0);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage['dsl_qbank_'+location.hostname])['天空颜色'].index),1);
});

test('doubao bank: only accepted answers persist, clearing removes them without silent repopulation', async t => {
  const {page,check}=await course(t,aiChoice+'<div class="TiMu"><div class="title">填空题</div><textarea></textarea></div>','mooc1.chaoxing.com',{},mockArk);
  await enableQuiz(page,{},false);
  await check(3,0);
  await page.evaluate(()=>replyArk([{id:1,answer:null},{id:2,answer:'蓝色'}]));
  await check(6,0);
  const stored=()=>page.evaluate(()=> JSON.parse(localStorage['dsl_doubao_bank_'+location.hostname]||'{}'));
  assert.equal(Object.keys(await stored()).length,1);
  assert.doesNotMatch(JSON.stringify(await stored()),/fake-secret|天空颜色/);
  await page.click('#dsl-helper-btn',{force:true});
  page.once('dialog',d=>d.accept());
  await page.click('#dsl-helper-clearbank',{force:true});
  await check(9,0);
  assert.deepEqual(await stored(),{});
});

test('doubao bank: rendered multiselect survives reload without storing an image or requesting again', async t => {
  const html = blockFace + '<div class="TiMu"><h3 class="title">【多选题】' + painted + '</h3>' +
    ['甲','乙','丙'].map(x => '<label><input type=checkbox>' + x + '</label>').join('') + '</div>';
  const {page, check} = await course(t, html, 'mooc1.chaoxing.com', {}, mockArk);
  await page.evaluate(() => document.fonts.ready.then(() => true));
  await enableQuiz(page,{},false);
  await check(6, 0);
  await page.evaluate(() => replyArk([{id:1,answer:'AC'}]));
  await check(6, 0);
  const stored=await page.evaluate(()=>localStorage['dsl_doubao_bank_'+location.hostname]);
  assert.doesNotMatch(stored,/data:image|fake-secret/);
  assert.equal(Object.values(JSON.parse(stored))[0].value,'AC');
  await page.reload();
  await page.evaluate(() => {window.turns=0;return document.fonts.ready.then(() => true);});
  await page.addScriptTag({path:path.resolve(__dirname, '../course-helper.user.js')});
  await check(9,0);
  assert.equal(await page.evaluate(()=>arkRequests.length),0);
  assert.equal(await page.locator('.TiMu input:checked').count(),2);
  assert.match(await page.locator('#dsl-helper-quiz').textContent(),/复用 1 题/);
});

test('doubao: multiselect with an unused font alias renders after the real quiz font loads', async t => {
  const html = blockFace + '<div class="TiMu"><div class="Zy_TItle">21 【多选题】' + painted +
    '</div><ul class="Zy_ulTop">' + ['甲','乙','丙'].map((label,i) =>
      '<li onclick="this.classList.toggle(\'check_answer_duo\')"><span class="answerBg">' +
      'ABC'[i] + '</span><span style="font-family:cxsecretUnused, sans-serif">' + label + '</span></li>').join('') +
    '</ul></div>';
  const {page, check} = await course(t, html, 'mooc1.chaoxing.com', {}, mockArk);
  await page.evaluate(() => document.fonts.ready.then(() => true));
  await enableQuiz(page,{},false);
  await check(6,0);
  assert.equal(await page.evaluate(()=>arkRequests.length),1);
  assert.equal(await page.evaluate(()=>JSON.parse(arkRequests[0].data).messages[1].content.at(-1).type),'image_url');
  await page.evaluate(()=>replyArk([{id:1,answer:'AC'}]));
  await check(9,0);
  assert.equal(await page.locator('.check_answer_duo').count(),2);
  assert.match(await page.locator('#dsl-helper-bankcount').textContent(),/豆包未验证 1/);
});

test('correction: zero and partial credit use the visible key, not the wrong Doubao response', async t => {
  const path = '/mooc-ans/work/selectWorkQuestionYiPiYue';
  const {page,check}=await course(t, '<iframe src="'+path+'"></iframe>', 'mooc1.chaoxing.com', {
    [path]: '<div class="TiMu"><div class="Zy_TItle">1 【单选题】首都（5分）</div>' +
      '<ul class="Zy_ulTop"><li>A. 上海</li><li>B. 北京</li><li>C. 广州</li><li>D. 深圳</li></ul>' +
      '<div>我的答案：D<i>\ue902</i>0分</div><div><span class="right_answer">正确答案：</span><b>B</b><i>\ue902</i></div>AI讲解</div>' +
      '<div class="TiMu"><div class="Zy_TItle">2 【多选题】颜色（5分）</div>' +
      '<ul class="Zy_ulTop"><li>A. 红</li><li>B. 绿</li><li>C. 蓝</li></ul>' +
      '<div>我的答案：A 2.5分</div><div>正确答案：<b>A</b>、<b>C</b></div>答案解析：略</div>' +
      '<div class="TiMu"><div class="title">【判断题】判断</div><p>标准答案：错误</p><p>我的答案：对</p></div>' +
      '<div class="TiMu"><div class="title">【填空题】填词</div><p>我的答案：甲</p><p>参考答案：乙</p>AI讲解</div>' +
      '<div class="TiMu"><div class="title">保密</div><div>我的答案：A 0分</div><span hidden>正确答案：B</span>AI讲解</div>'
  });
  await page.evaluate(() => {
    localStorage.dsl_autonext='0';
    localStorage['dsl_doubao_bank_'+location.hostname]=JSON.stringify({a:{question:'首都',value:'D'},b:{question:'颜色',value:'A'},c:{question:'无关',value:'C'}});
  });
  await check(6,0);
  const [known,ai]=await page.evaluate(()=>['dsl_qbank_', 'dsl_doubao_bank_'].map(k=>JSON.parse(localStorage[k+location.hostname]||'{}')));
  assert.deepEqual(known,{
    首都:{type:'index',index:1,choiceTexts:['上海','北京','广州','深圳']},
    颜色:{type:'multiple',indexes:[0,2],choiceTexts:['红','绿','蓝']},
    判断:{type:'text',value:'错'},
    填词:{type:'text',value:'乙'}
  });
  assert.deepEqual(Object.keys(ai),['c']);
});

test('correction: plain answer rows, delayed keys and misleading text in the stem', async t => {
  const {page,check}=await course(t, '<div class="TiMu"><h3 class="title">【单选题】选择正确答案：A 或 B</h3>' +
    '<label><input type=radio>正确答案：D</label><textarea>正确答案：C</textarea></div>' +
    '<div class="TiMu"><h3 class="title">【单选题】迟到的答案</h3><ul class="Zy_ulTop"><li>A. 甲</li><li>B. 乙</li><li>C. 丙</li></ul><div>我的答案：A 回答错误</div>' +
    '<div id="key">正确答案：暂未公布</div></div>');
  await page.evaluate(()=>{localStorage.dsl_autonext='0';});
  await check(6,0);
  assert.equal(await page.evaluate(()=>localStorage.getItem('dsl_qbank_'+location.hostname)),null);
  await page.evaluate(()=>{document.getElementById('key').innerHTML='正确答案：<b>Ｃ</b> 解析：说明';});
  await check(6,0);
  assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage['dsl_qbank_'+location.hostname]||'{}')), {迟到的答案:{type:'index',index:2,choiceTexts:['甲','乙','丙']}});
});

test('correction: ignore hidden stem metadata and reuse published option instead of stale AI on retry', async t => {
  const {page,check}=await course(t, '<div class="TiMu"><h3 class="Zy_TItle">1 【单选题】天空颜色<span hidden>原始题号</span>（2分）</h3>' +
    '<ul class="Zy_ulTop"><li>A. 绿色</li><li>B. 蓝色</li></ul>' +
    '<div>我的答案：A 0分</div><div>正确答案为：B. 蓝色</div>AI讲解</div>', 'mooc1.chaoxing.com',{},mockArk);
  await page.evaluate(()=>{
    localStorage.dsl_autonext='0';
    localStorage['dsl_doubao_bank_'+location.hostname]=JSON.stringify({old:{question:'天空颜色',value:'A'}});
  });
  await check(6,0);
  await page.evaluate(html=>{document.querySelector('.TiMu').outerHTML=html;},aiChoice);
  await enableQuiz(page,{},false);
  await check(9,0);
  assert.equal(await page.evaluate(()=>arkRequests.length),0);
  assert.equal(await page.locator('[name=color]').last().isChecked(),true);
  assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage['dsl_doubao_bank_'+location.hostname])),{});
});

test('review bank: three feedback rows persist ABD over ABCD and show actual saved values', async t => {
  const path = '/mooc-ans/work/selectWorkQuestionYiPiYue';
  const {page,check} = await course(t,'<iframe src="'+path+'"></iframe>', 'mooc1.chaoxing.com', {
    [path]: '<div class="TiMu"><div class="Zy_TItle">21 【多选题】选择三项</div>' +
      '<ul class="Zy_ulTop"><li>A、甲</li><li>B、乙</li><li>C、丙</li><li>D、丁</li></ul>' +
      '<div><div><b>我的答案：</b>ABCD</div><div><b>正确答案：</b>ABD</div><div>答案解析：参见第29页</div></div></div>' +
      '<div class="TiMu"><div class="Zy_TItle">41 【填空题】填写行业</div>' +
      '<div>我的答案：<p>第一空：</p></div><div>正确答案：<p>第一空： 未来产业</p></div><div>答案解析：第33页</div></div>' +
      '<div class="TiMu"><div class="Zy_TItle">51 【判断题】判断题示例</div><div>我的答案：错</div>' +
      '<div>正确答案：对</div><div>答案解析：第31页</div></div>'
  });
  await page.evaluate(()=>{localStorage.dsl_autonext='0';});
  await check(6,0);
  const saved=await page.evaluate(()=>JSON.parse(localStorage['dsl_qbank_'+location.hostname]));
  assert.deepEqual(saved['选择三项'],{type:'multiple',indexes:[0,1,3],choiceTexts:['甲','乙','丙','丁']});
  assert.deepEqual(saved['填写行业'],{type:'text',value:'未来产业'});
  assert.deepEqual(saved['判断题示例'],{type:'text',value:'对'});
  const details=page.locator('#dsl-helper-review');
  assert.match(await details.textContent(),/第 21 题 · ABD/);
  assert.match(await details.textContent(),/第 41 题 · 未来产业/);
  assert.doesNotMatch(await details.textContent(),/ABCD|参见/);
  await page.evaluate(()=>localStorage.removeItem('dsl_qbank_'+location.hostname));
  await check(6,0);
  assert.doesNotMatch(await details.textContent(),/ABD/);
});

test('review bank: nested feedback rows override a misleading answer class without treating commentary as an answer', async t => {
  const path = '/mooc-ans/work/selectWorkQuestionYiPiYue';
  const {page,check}=await course(t,'<iframe src="'+path+'"></iframe>','mooc1.chaoxing.com',{
    [path]:'<div class="TiMu"><div class="title">【多选题】嵌套排版</div><ul class="Zy_ulTop"><li>A. 甲</li><li>B. 乙</li><li>C. 丙</li><li>D. 丁</li></ul><div class="answer-item">' +
      '<p>我的答案：<span class="right_answer">ABCD</span></p><p>正确答案：<span>ABD</span></p><p>答案解析：详细说明</p></div></div>' +
      '<div class="TiMu"><div class="title">【单选题】不公布</div><ul class="Zy_ulTop"><li>A. 甲</li><li>B. 乙</li><li>C. 丙</li><li>D. 丁</li></ul><div>我的答案：C</div><div>答案解析：正确答案：D</div></div>'
  });
  await page.evaluate(()=>{localStorage.dsl_autonext='0';});
  await check(6,0);
  assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage['dsl_qbank_'+location.hostname]||'{}')),
    {'嵌套排版':{type:'multiple',indexes:[0,1,3],choiceTexts:['甲','乙','丙','丁']}});
});

test('graded scores: promote only confirmed full-credit attempts and remove matching AI cache',async t=>{
  const route='/mooc-ans/work/selectWorkQuestionYiPiYue';
  const opts='<ul class="Zy_ulTop"><li>A. 甲</li><li>B. 乙</li><li>C. 丙</li><li>D. 丁</li></ul>';
  const q=(title,body)=>'<div class="TiMu"><div class="Zy_TItle">'+title+'</div>'+body+'</div>';
  const {page,check}=await course(t,'<iframe src="'+route+'"></iframe>','mooc1.chaoxing.com',{
    [route]:'<p>满分 100 分</p>'+
      q('1 【多选题，5分】多项',opts+'<p>我的答案：Ａ、Ｃ</p><div>本题得分：5.00 分</div>答案解析：略')+
      q('【判断题】判断（2分）','<p>学生答案：正确</p><div>得分 2 分</div>')+
      q('【填空题】填词（3分）','<div>我的答案：第一空： 科技创新</div><div>得分：3分</div>')+
      q('【单选题】比值',opts+'<div>我的答案：b 得分 4 / 4 分</div>')+
      q('【多选题】部分（5分）',opts+'<div>我的答案：AC 本题得分：2.5分</div>')+
      q('【单选题】未批改',opts+'<p>我的答案：A 满分 100分</p>')+
      q('【单选题】错误（2分）',opts+'<p>我的答案：B 回答错误 得分 2分</p>')+
      q('【单选题】有标准答案（2分）',opts+'<p>我的答案：A 得分 2分</p><p>正确答案：D</p>')+
      q('【单选题】只有分值（3分）',opts+'<p>我的答案：A</p>答案解析：得分 3分')
  });
  await page.evaluate(()=>{
    localStorage.dsl_autonext='0';
    localStorage['dsl_doubao_bank_'+location.hostname]=JSON.stringify({a:{question:'多项'},b:{question:'部分'}});
  });
  await check(6,0);
  const [saved,ai]=await page.evaluate(()=>['dsl_qbank_','dsl_doubao_bank_'].map(k=>JSON.parse(localStorage[k+location.hostname])));
  const c=['甲','乙','丙','丁'];
  assert.deepEqual(saved,{'多项':{type:'multiple',indexes:[0,2],choiceTexts:c},'判断':{type:'text',value:'对'},
    '填词':{type:'text',value:'科技创新'},'比值':{type:'index',index:1,choiceTexts:c},'有标准答案':{type:'index',index:3,choiceTexts:c}});
  assert.deepEqual(Object.keys(ai),['b']);
});

test('graded scores: a perfect attempt needs both the earned score and the maximum',async t=>{
  const path='/mooc-ans/work/selectWorkQuestionYiPiYue';
  const {page,check}=await course(t,'<iframe src="'+path+'"></iframe>','mooc1.chaoxing.com',{
    [path]:'<div>已完成 题量: 2 满分: 100.0</div><div id="grade">本次成绩：80</div>'+
      '<div class="TiMu"><div class="title">【多选题】试题</div><ul class="Zy_ulTop"><li>A. 甲</li><li>B. 乙</li><li>C. 丙</li><li>D. 丁</li></ul><p>我的答案：AD</p></div>'+
      '<div class="TiMu"><div class="title">【判断题】反例（5分）</div><p>我的答案：错 得分：0分</p></div>'
  });
  await page.evaluate(()=>localStorage.dsl_autonext='0');
  const bank=()=>page.evaluate(()=>JSON.parse(localStorage['dsl_qbank_'+location.hostname]||'{}'));
  await check(3,0);
  assert.deepEqual(await bank(),{});
  await page.frames()[1].evaluate(()=>document.querySelector('#grade').textContent='本次成绩：100分');
  await check(6,0);
  assert.deepEqual(await bank(),{'试题':{type:'multiple',indexes:[0,3],choiceTexts:['甲','乙','丙','丁']}});
});
test('graded card: compare the visible score beside a checkmark with this question’s own maximum', async t=>{
  const path='/mooc-ans/work/selectWorkQuestionYiPiYue';
  const title='2025年国家统计局调查数据显示，（　）的受访群众对中央八项规定精神贯彻成效表示肯定。';
  function card(n,stem,score,icon='✓',outside=false) {
    const limit='<span>（5.0分）</span>';
    return '<div class="TiMu"><div><span class="Zy_TItle">'+n+' 【单选题】'+stem+(outside?'':limit)+'</span>'+(outside?limit:'')+'</div>'+
      '<ul class="Zy_ulTop"><li>A、95.5%</li><li>B、92.2%</li><li>C、75%</li><li>D、80%</li></ul>'+
      '<div class="mark_answer"><b>我的答案：</b>A<div style="float:right"><i>'+icon+'</i><strong>'+score+'</strong> 分</div></div></div>';
  }
  const {page,check}=await course(t,'<iframe src="'+path+'"></iframe>','mooc1.chaoxing.com',{
    [path]:card(6,title,'5.0')+card(7,'分值独立','5','✔',true)+card(8,'部分分','2.5')+
      card(9,'零分','0.0','✗')+card(10,'判错','5.0','✘')+card(11,'没有得分','','✓')+card(12,'后置标记','5.0','').replace(' 分</div>',' 分✔</div>')
  });
  await page.evaluate(()=>localStorage.dsl_autonext='0');
  await check(6,0);
  const result=await page.evaluate(()=>JSON.parse(localStorage['dsl_qbank_'+location.hostname]||'{}'));
  const picked={type:'index',index:0,choiceTexts:['95.5%','92.2%','75%','80%']};
  assert.deepEqual(result,{[title.replace('　',' ')]:picked,'分值独立':picked,'后置标记':picked});
  assert.match(await page.locator('#dsl-helper-review').textContent(),/第 6 题 · A/);
});

const readingCard = '<main id="pageDiv"><h2>请认真阅读</h2><p>形势与政策课程说明。本课程共有六个专题，每个专题有专家视频讲解和章节测试。</p></main>';
async function readingLesson(t, body=readingCard) {
  return course(t,next+cardFrame,'mooc1.chaoxing.com',{'/mooc-ans/knowledge/cards':body});
}

test('text card: a stable reading notice advances once with continuous play enabled',async t=>{
  const {page,check}=await readingLesson(t);
  await page.evaluate(()=>localStorage.dsl_autonext='0');
  await check(15,0);
  await page.evaluate(()=>localStorage.dsl_autonext='1');
  await check(6,0);
  await check(6,1);
  await check(21,1);
});

test('text card: dynamic text resets the clock and a delayed player cancels the turn',async t=>{
  const {page,check}=await readingLesson(t);
  const card=page.frame({url:/knowledge\/cards/});
  await check(6,0);
  await card.locator('p').evaluate(p=>p.textContent+='补充说明。');
  await check(6,0);
  await card.locator('main').evaluate(el=>el.insertAdjacentHTML('beforeend','<video></video>'));
  await check(15,0);
});

test('text card: task placeholders, loading messages and quizzes never trigger a timeout skip',async t=>{
  const {page,check}=await readingLesson(t,readingCard.replace('</main>','<div class="ans-attach-ct"></div></main>'));
  const card=page.frame({url:/knowledge\/cards/});
  await check(15,0);
  for(const html of ['<p>正在加载，请稍候</p>','<div class="TiMu"></div>','<div class="file-ppt"></div>']){
    await card.locator('main').evaluate((el,html)=>el.lastElementChild.outerHTML=html,html);
    await check(15,0);
  }
});

test('doubao: preserve leading decimals and letter options, map reversed judgment labels, reject duplicates',async t=>{
  const row=(type,name,opts)=>'<div class="TiMu"><h3 class="title">【'+type+'题】'+name+'</h3>'+
    opts.map((s,i)=>'<label><input name="'+name+'" type="'+(type==='多选'?'checkbox':'radio')+'">'+'ABCD'[i]+'. '+s+'</label>').join('')+'</div>';
  const {page,check}=await course(t,row('单选','decimal',['.25','.15'])+row('单选','letters',['A','C','D','F'])+
    row('判断','reverse',['错误','正确'])+row('多选','repeat',['甲','乙']), 'mooc1.chaoxing.com',{},mockArk);
  await enableQuiz(page,{},false);
  await check(3,0);
  const data=await page.evaluate(()=>JSON.parse(JSON.parse(arkRequests[0].data).messages[1].content));
  assert.deepEqual(data[0].options,['A. .25','B. .15']);
  assert.deepEqual(data[1].options,['A. A','B. C','C. D','D. F']);
  await page.evaluate(()=>replyArk(['Ｂ','C','对','AA'].map((answer,i)=>({id:i+1,answer}))));
  await check(6,0);
  assert.deepEqual(await page.locator('.TiMu').evaluateAll(qs=>qs.map(q=>[...q.querySelectorAll('input')].findIndex(x=>x.checked))),[1,2,1,-1]);
});

test('reviewed choices follow content when reordered and miss on a changed distractor', async t=>{
  const {page,check}=await course(t,aiChoice,'mooc1.chaoxing.com',{},mockArk);
  await enableQuiz(page,{'天空颜色':{type:'index',index:0,choiceTexts:['蓝色','绿色']}},false);
  await check(6,0);
  assert.equal(await page.locator('[name=color]').last().isChecked(),true);
  assert.equal(await page.evaluate(()=>arkRequests.length),0);
  await page.evaluate(()=>document.querySelector('label').lastChild.data='A. 紫色');
  await check(6,0);
  assert.equal(await page.evaluate(()=>arkRequests.length),1);
});

test('review bank: reject choice answers when options are missing but still save text answers', async t => {
  const path = '/mooc-ans/work/selectWorkQuestionYiPiYue';
  const { page, check } = await course(t, '<iframe src="' + path + '"></iframe>', 'mooc1.chaoxing.com', {
    [path]: '<div class="TiMu"><div class="Zy_TItle">1 【单选题】无选项题</div><div>正确答案：B</div></div>' +
      '<div class="TiMu"><div class="Zy_TItle">2 【判断题】正常判断</div><div>正确答案：对</div></div>'
  });
  await page.evaluate(() => { localStorage.dsl_autonext = '0'; });
  await check(6, 0);
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage['dsl_qbank_' + location.hostname] || '{}')), {
    '正常判断': { type: 'text', value: '对' }
  });
});

test('review bank: reject choice answers while custom quiz font is still pending', async t => {
  const path = '/mooc-ans/work/selectWorkQuestionYiPiYue';
  const { page, check } = await course(t, '<iframe src="' + path + '"></iframe>', 'mooc1.chaoxing.com', {
    [path]: '<style>@font-face{font-family:cxsecret;src:url("/missing-font.ttf")}</style>' +
      '<div class="TiMu"><div class="Zy_TItle">1 【单选题】加密字体题</div>' +
      '<ul class="Zy_ulTop"><li class="font-cxsecret" style="font-family:cxsecret">A. 甲</li><li class="font-cxsecret" style="font-family:cxsecret">B. 乙</li></ul>' +
      '<div>正确答案：B</div></div>'
  });
  await page.evaluate(() => { localStorage.dsl_autonext = '0'; });
  await check(6, 0);
  assert.equal(await page.evaluate(() => localStorage.getItem('dsl_qbank_' + location.hostname)), null);
});

test('quiz: ignore legacy position-only local bank entries instead of guessing by index', async t => {
  const { page, check } = await course(t, aiChoice + aiSubmit, 'mooc1.chaoxing.com', {}, mockArk);
  await enableQuiz(page, {}, false);
  await page.evaluate(() => {
    localStorage.setItem('dsl_qbank_' + location.hostname, JSON.stringify({
      '天空颜色': { type: 'index', index: 1 }
    }));
  });
  await check(6, 0);
  // 本地旧位置缓存必须被忽略，不可跳过模型直接按 index 1 盲选
  assert.equal(await page.evaluate(() => arkRequests.length), 1);
  assert.equal(await page.locator('input[name=color]').nth(1).isChecked(), false);
});

test('review bank: allow stem image when options are plain text, reject choice image or math', async t => {
  const path = '/mooc-ans/work/selectWorkQuestionYiPiYue';
  const { page, check } = await course(t, '<iframe src="' + path + '"></iframe>', 'mooc1.chaoxing.com', {
    [path]: '<div class="TiMu"><div class="Zy_TItle">1 【单选题】带图题干<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></div>' +
      '<ul class="Zy_ulTop"><li>A. 甲项</li><li>B. 乙项</li></ul><div>正确答案：B</div></div>' +
      '<div class="TiMu"><div class="Zy_TItle">2 【单选题】选项带图</div>' +
      '<ul class="Zy_ulTop"><li>A. <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">图一</li><li>B. 图二</li></ul><div>正确答案：A</div></div>' +
      '<div class="TiMu"><div class="Zy_TItle">3 【单选题】选项带公式</div>' +
      '<ul class="Zy_ulTop"><li>A. <math><mi>x</mi></math>变量</li><li>B. 常量</li></ul><div>正确答案：A</div></div>'
  });
  await page.evaluate(() => { localStorage.dsl_autonext = '0'; });
  await check(6, 0);
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage['dsl_qbank_' + location.hostname] || '{}')), {
    '带图题干': { type: 'index', index: 1, choiceTexts: ['甲项', '乙项'] }
  });
});
