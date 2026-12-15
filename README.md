# ⚡ 网课观看辅助

浏览器油猴脚本，优化学习通 / WeLearn / ULearning 网课平台的观看与做题体验：

- **倍速播放**：0.5x ~ 16x，调用浏览器原生 `video.playbackRate`，与平台自带倍速同一机制
- **记忆播放位置**：每个视频的进度自动存入 localStorage，刷新页面后自动续播
- **章节跳转**：列出当前页面检测到的章节/课程链接，点击直达（支持普通链接与框架渲染的 JS 菜单）
- **自动下一章节（连播）**：默认关闭。在面板勾选后，脚本每 3 秒检查一次进度。学习通会等待当前卡片内的视频和课件都完成，再点击“下一节”。
- **自动答题**：默认关闭，需在面板手动勾选；开启后遇到题目页自动选择答案，配合“自动提交”可自动完成答题并继续推进。当前未内置题库，正确率取决于平台与题型；脚本已预留答案源接口，可通过 `window._courseHelperQuestionBank` 注入题库，或注入 `window._courseHelperAnswerSource` 自定义答案源

> 自动答题当前为基础框架，默认按“选择首个选项 / 填空填占位符”处理，正确率取决于平台与题型。如需高正确率，请自行接入题库或扩展各平台 `answerXxx` 函数。高倍速 + 连播 + 自动答题可能被平台判定为异常，风险自担。

## 扩展答案源

自动答题默认未内置题库，采用"首个选项 / 占位符"兜底策略，优先保证作答完成率。如需提高正确率，可通过以下方式扩展：

### 方式一：注入题库对象（推荐）

在页面加载后、脚本执行前（或在脚本管理器中新建一个前置脚本），注入题库：

```javascript
window._courseHelperQuestionBank = {
  "题目文本1": 0,                 // 单选：选第 0 个选项
  "题目文本2": { type: "index", index: 2 },
  "题目文本3": { type: "multiple", indexes: [0, 2] },
  "题目文本4": { type: "text", value: "正确答案" }
};
```

题库匹配规则：精确匹配 → 去掉题号后匹配 → 前 30 字模糊匹配。

### 方式二：自定义答案源

注入一个符合 AnswerSource 接口的对象：

```javascript
window._courseHelperAnswerSource = {
  name: "my-source",
  getAnswer: function (question) {
    // question = { text, platform, type, el }
    // 返回 { type: 'index', index: 0 } / { type: 'multiple', indexes: [0,2] } / { type: 'text', value: '...' } / { type: 'unknown' }
    return { type: "unknown" };
  }
};
```

### 方式三：做题后自动积累（零配置）

脚本会自动把你做过的题目的正确答案存进本地 `localStorage`。下次再遇到同一道题时，会自动使用正确答案作答。

- 需要开启"自动提交"，这样提交后脚本才能看到正确答案
- 积累的题库只保存在本机当前域名下
- 可以在右下角面板点击"导出题库"备份，或"清空题库"重置

### 方式四：修改源码

编辑 `course-helper.user.js` 中的 `questionBankSource`、`llmAnswerSource` 或各平台 `answerXxx` 函数，接入本地/远程题库 API。

> 注意：油猴脚本中不建议同步发起网络请求，避免卡死页面。建议预加载题库到 `window._courseHelperQuestionBank`，或采用异步注入方式。

## 更新日志

见 [CHANGELOG.md](CHANGELOG.md)。

## 安装

支持 **Tampermonkey** 和 **脚本猫（ScriptCat）** 两种脚本管理器，任选其一：

### 方式一：Tampermonkey

1. 浏览器安装 [Tampermonkey](https://www.tampermonkey.net/)（Chrome / Edge 扩展商店均可）
2. 打开 [course-helper.user.js](course-helper.user.js) 原始文件，Tampermonkey 会提示安装；或手动新建脚本后粘贴保存

### 方式二：脚本猫（ScriptCat）

1. 浏览器安装 [脚本猫 ScriptCat](https://github.com/scriptscat/scriptcat)（Chrome / Edge / Firefox 扩展商店均有；MV3 浏览器上如无法运行，需在扩展管理中开启「允许用户脚本」或开发者模式）
2. 打开 [course-helper.user.js](course-helper.user.js) 原始文件（Raw 链接），脚本猫会提示安装；或在脚本猫面板中新建脚本后粘贴保存

3. 打开网课页面，右下角出现 ⚡ 按钮即生效

> 从 0.5.4 起，脚本通过 jsDelivr 检查本仓库的更新。旧版用户请先[手动更新一次](https://raw.githubusercontent.com/Minnjee/course-helper/main/course-helper.user.js)，确认脚本管理器里只启用一个版本，再刷新课程页面。

## 支持平台

| 平台 | 域名 |
|---|---|
| 学习通 (Chaoxing) | `*.chaoxing.com` |
| WeLearn / U校园 | `*.unipus.cn` |
| ULearning | `*.ulearning.cn` / `*.ulearning.com.cn` |

## 使用提示

### 学习通何时翻页

- 同一卡片有多个视频时，所有视频都要实际播放结束。暂停、缓冲、还剩最后一秒或重新播放时，脚本都会等待。
- 视频和 PPT 在同一页时，视频播完后会自动定位到课件。点右下角 ⚡，可在连播开关下查看视频时间、云盘 PPT 的滚动百分比或当前等待原因。
- 勾选「自动下一章节（连播）」后，脚本会在 PPT 内每 6 秒向下滚动约 85% 的可视高度，保留少量重叠内容。分页课件会使用阅读器自己的「下一页」按钮。取消勾选即可停止。
- 支持学习通内嵌的云盘阅读器。仅在确认滚到底、页码已到末页（如有）后才允许切节。阅读器未响应或进度不明时停留在原节。
- 在能识别章节正文的学习页，脚本只检查正文及其中的嵌入框，避免正文以外的播放器副本阻塞切节。
- 上述条件持续满足至少 6 秒后，脚本才会点击一次可用的“下一节”。等待期间关闭连播即可取消。
- 纯文字卡、无法读取进度的跨域播放器、页码无法识别的课件或没有“下一节”按钮的页面，请看完后手动切换。脚本不会通过章节目录跳过当前卡。

### 通用设置

- 页面右下角 ⚡ 按钮打开/收起面板
- 倍速档位：0.5x / 1x / 1.25x / 1.5x / 1.75x / 2x / 3x / 4x / 8x / 16x
- 高倍速（4x 以上）会明显跳帧，且可能被平台判定为异常观看或超出视频解码能力，建议按需使用
- 章节列表为通用链接扫描，个别平台的目录结构特殊时可能列不全
- **自动答题**：默认关闭；开启后脚本会自动选择每道题的第一个可见选项，并自动提交（需同时开启“自动提交”）。当前未内置题库，正确率有限，适合快速刷过不计分或允许重做的任务
- **扩展答案源**：支持通过 `window._courseHelperQuestionBank` 注入题库对象，或注入 `window._courseHelperAnswerSource` 自定义答案源，也可做题后自动积累正确答案

## 扩展答案源

自动答题默认未内置题库，采用"首个选项 / 占位符"兜底策略，优先保证作答完成率。如需提高正确率，可通过以下方式扩展：

### 方式一：注入题库对象（推荐）

在页面加载后、脚本执行前（或在脚本管理器中新建一个前置脚本），注入题库：

```javascript
window._courseHelperQuestionBank = {
  "题目文本1": 0,                 // 单选：选第 0 个选项
  "题目文本2": { type: "index", index: 2 },
  "题目文本3": { type: "multiple", indexes: [0, 2] },
  "题目文本4": { type: "text", value: "答案" }
};
```

题库匹配规则：精确匹配 → 去掉题号后匹配 → 前 30 字模糊匹配。

### 方式二：自定义答案源

注入一个符合 AnswerSource 接口的对象：

```javascript
window._courseHelperAnswerSource = {
  name: "my-source",
  getAnswer: function (question) {
    // question = { text, platform, type, el }
    // 返回 { type: 'index', index: 0 } / { type: 'multiple', indexes: [0,2] } / { type: 'text', value: '...' } / { type: 'unknown' }
    return { type: "unknown" };
  }
};
```

### 方式三：做题后自动积累（零配置）

脚本会自动把你做过的题目的正确答案存进本地 `localStorage`。下次再遇到同一道题时，会自动使用正确答案作答。

- 需要开启"自动提交"，这样提交后脚本才能看到正确答案
- 积累的题库只保存在本机当前域名下
- 可以在右下角面板点击"导出题库"备份，或"清空题库"重置

### 方式四：修改源码

编辑 `course-helper.user.js` 中的 `questionBankSource`、`llmAnswerSource` 或各平台 `answerXxx` 函数，接入本地/远程题库 API。

> 注意：油猴脚本中不建议同步发起网络请求，避免卡死页面。建议预加载题库到 `window._courseHelperQuestionBank`，或采用异步注入方式。
