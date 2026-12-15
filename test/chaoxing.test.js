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

async function course(t, html, host = 'mooc1.chaoxing.com', frames = {}) {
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
  await check(12, 0);
  const ppt = page.locator('.file-ppt');
  await ppt.evaluate(el => el.scrollTop = el.scrollHeight);
  await check(3, 0);
  await ppt.evaluate(el => el.firstChild.style.height = '1200px');
  await check(9, 0);
  await ppt.evaluate(el => el.scrollTop = el.scrollHeight);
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
  await check(15, 0);
  await page.locator('#viewerContainer').evaluate(el => el.scrollTop = el.scrollHeight);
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

test('auto-next scrolls a local slide deck in overlapping steps and waits at the end', async t => {
  const { page, check } = await course(t, next +
    '<div class="file-ppt" style="height:200px;overflow:auto"><div style="height:620px"></div></div>');
  const top = () => page.locator('.file-ppt').evaluate(el => el.scrollTop);
  await check(3, 0);
  assert.equal(await top(), 0);
  await check(6, 0);
  assert.ok(await top() > 0 && await top() < 200);
  await check(12, 0);
  assert.equal(await top(), 420);
  await check(6, 0);
  await check(12, 1);
});

test('a paginated deck uses its own next-page control and stops at the last slide', async t => {
  const { page, check } = await course(t, next +
    '<div class="file-ppt"><input id="pageNum" value="1"><span id="totalPage">3</span>' +
    '<button aria-label="下一页" onclick="pageNum.value++">下一页</button></div>');
  await check(9, 0);
  assert.equal(await page.locator('#pageNum').inputValue(), '2');
  await check(6, 0);
  assert.equal(await page.locator('#pageNum').inputValue(), '3');
  await check(18, 1);
  assert.equal(await page.locator('#pageNum').inputValue(), '3');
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
  await check(9, 0);
  const first = await top();
  assert.ok(first > 0 && first < 100);
  await page.evaluate(() => localStorage.setItem('dsl_autonext', '0'));
  await check(18, 0);
  assert.equal(await top(), first);
  await page.evaluate(() => localStorage.setItem('dsl_autonext', '1'));
  await check(18, 0);
  assert.equal(await top(), 205);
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
  await check(12, 0);
  assert.ok(await card.evaluate(() => window.scrollY > 0));
  assert.ok(await position() > 0 && await position() < 200);
  assert.match(await page.locator('#dsl-helper-status').textContent(), /PPT/);
  await check(12, 0);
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
  await check(12, 0);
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
  await check(15, 0);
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
