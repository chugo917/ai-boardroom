# AI Boardroom

在本机运行的多 AI 群聊。双击 `start.cmd` 启动，会打开应用窗口，地址是 http://127.0.0.1:4317/ 。关闭运行窗口即停止。

## 说明

- “分工合作”：第一位 AI 决定怎么分工并先做自己的部分，最后由没参与的成员独立检查并交付。简单问题只用 1 次发言。
- AI 只在聊天里产出文字，不能改动电脑上的文件。
- Claude 通过官方 Claude Code 命令行调用，使用 Claude 订阅额度。检测到 API key 或非订阅登录时会拒绝调用。
- GPT 通过官方 Codex 程序（`codex app-server`）调用，使用 ChatGPT 会员的 Codex 额度，不用 API key，额度用完时停止。需要先在 Codex 桌面版登录。
- Gemini 使用你自己的谷歌免费 API key，在界面里填写，保存在 `data/gemini-key.txt`，不会提交到 Git。免费版的内容会被谷歌用来改进产品，不要发机密内容。
- 任务做到一半时软件被关闭，下次打开会停在原处，点“继续”接着做。
- 聊天记录保存在 `data/boardroom.db`，不会提交到 Git。发给 AI 的内容是摘要加最近的消息，不是完整历史。
- 可以上传 PDF、Word（docx）、图片和文本文件，每个最大 10 MB。内容只发给需要的成员。
- 语音输入使用浏览器自带的识别，声音会发给浏览器厂商（Edge 是微软）。应用不保存录音。
- “模拟成员”只说固定台词，不用额度。

## 结构

| 文件 | 作用 |
| --- | --- |
| `src/server.js` | 本机网页服务和接口 |
| `src/engine.js` | 谁发言、暂停和继续 |
| `src/plan.js` | AI 分工的格式和规则 |
| `src/context.js` | 组织发给 AI 的内容和摘要 |
| `src/files.js` | 读取上传的文件 |
| `src/store.js` | SQLite 存储 |
| `src/adapters/` | 各种 AI 的接入，新模型加在这里 |
| `public/` | 界面 |

需要 Node.js 24 或更新版本，没有其他依赖。没有单独安装 Node.js 时，`start.cmd` 会使用 Codex 桌面版自带的那一份。

测试：`npm test`（不使用额度）。
