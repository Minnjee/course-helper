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

async function course(t, html, host = 'mooc1.chaoxing.com') {
  const page = await browser.newPage();
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  // Intercept all requests. No login or live course is involved.
  await page.route('**/*', route => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: route.request().frame() === page.mainFrame() ? '<!doctype html>' + html : '<body></body>'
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
    await page.clock.runFor(seconds * 1000);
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
