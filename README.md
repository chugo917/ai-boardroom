# AI Boardroom

在你自己的 Windows 电脑上，把不同公司的 AI 放进同一个群聊。你说一件事，他们自己讨论、反驳、改主意，最后给你一个结论。你说“去做”，他们才分工动手。

*A local group chat for Windows where AIs from different companies discuss your question, disagree, and agree on a conclusion. It runs the official Claude Code and Codex programs you installed and signed in to yourself, plus your own free Gemini API key. No npm dependencies. The interface is in Chinese. Early test version.*

![Claude 和 Gemini 真实讨论的截图](docs/screenshot.png)

## 现在的状态

这是早期测试版，由一个人和 AI 一起做，没有经过专业的安全审查。

| 部分 | 实际测试过吗 |
| --- | --- |
| Claude 和 Gemini 一起讨论 | 是，用真实账号跑过多次 |
| Claude 写文件，Gemini 检查 | 是，做过几个小网页 |
| GPT | 只测过登录状态和额度读取，**还没有成功收到过一次回复** |
| 三家一起讨论 | **还没有测试** |
| macOS、Linux | 没有测试，启动脚本只支持 Windows |

## 安装

1. 安装 [Node.js](https://nodejs.org) 24 或更新版本。
2. 点本页的 Code，再点 Download ZIP，然后解压。用 Git 的话，克隆这个仓库也可以。
3. 至少准备一个 AI，两个以上才讨论得起来：
   - **Claude**：按[官方说明](https://code.claude.com/docs/en/setup)安装 Claude Code，在终端运行 `claude auth login` 登录。需要 Claude 付费会员。
   - **Gemini**：打开软件后，在右侧点“连接 Gemini”，填你自己的[免费 API key](https://aistudio.google.com/apikey)。
   - **GPT**：安装 Codex 桌面版并登录 ChatGPT。
4. 双击 `start.cmd`，会打开 http://127.0.0.1:4317/ 。关闭运行窗口就停止。Windows 如果提示来源未知，请先看过代码再决定要不要运行。

没有 AI 也想看看界面，可以添加“模拟成员”，它只说固定台词，不用额度。

## 使用前请知道

- 这是独立的个人项目，与 Anthropic、OpenAI、Google 无关，也没有得到他们的认可。
- **账号**：软件不处理你的 Claude 或 ChatGPT 登录，也不读取登录凭据和 Cookie，只启动你自己装好、登录好的官方程序。用量算在你自己的账号里，请只给自己用，不要给别人代跑。
- **条款会变**：各公司对会员额度能怎么用有自己的规定，使用前请自己看一遍：[Claude Code](https://code.claude.com/docs/en/legal-and-compliance)、[OpenAI](https://openai.com/policies/)、[Gemini API](https://ai.google.dev/gemini-api/terms)。Anthropic 建议开发产品时使用 API key。
- **不会偷偷花钱**：默认发现 Claude 会按 API 计费时就停止。想用 API key 的话，把环境变量 `BOARDROOM_ALLOW_API_KEY` 设为 `1`，费用由你自己的账号承担。
- **Gemini**：要年满 18 岁。免费版的内容会被谷歌用来改进产品，也可能有人工查看，不要发隐私或机密。在欧洲经济区、瑞士和英国，谷歌的条款只允许这类应用使用付费版 key。
- **写文件默认关闭**：在右侧打开“可以动手做东西”后，Claude 才能在这个聊天室的专用文件夹（`用户文件夹\AI Boardroom\`）里写文件，每次改动都可以撤销。运行命令、删除文件、打开网页或碰文件夹外面的东西，每次都要你点允许。允许的命令不受文件夹限制，请看清楚再点。

## 数据放在哪里

- 聊天记录、“关于我”和上传的文件在 `data/boardroom.db`，Gemini key 在 `data/gemini-key.txt`。都是没有加密的普通文件，只在你的电脑上，不会进 Git。
- 你说的话、“关于我”和附件会发给群里的 AI 公司，这是他们能回答的前提。发的是摘要加最近的消息，不是完整历史。
- 语音输入用浏览器自带的识别，声音会发给浏览器厂商（Edge 是微软）。软件不保存录音。
- 聊天记录不会自动备份。想打开时，把环境变量 `BOARDROOM_BACKUP` 设为一个文件夹，每天留一份，保留最近 14 天。恢复时先关闭软件，再双击 `restore.cmd`。

## 怎么用

- **一起讨论**（默认）：每位 AI 看着彼此的话决定接话、反驳或补充，谈拢就停，由开头那位给结论。最多 8 次发言，可以调。用 @ 可以指定谁开头，小问题只用 1 次。
- **单独回答**：只有你点名的那位回答。
- 可以随时插话、暂停，也可以加入、替换或移除成员。
- 做到一半关掉软件，下次打开点“继续”就接着做。
- 可以上传 PDF、Word（docx）、图片和文本文件，每个最大 10 MB。

## 代码结构

| 文件 | 作用 |
| --- | --- |
| `src/server.js` | 本机网页服务和接口 |
| `src/engine.js` | 谁发言、暂停和继续 |
| `src/lead.js` | 带头人的计划、派活、交接和收尾规则 |
| `src/talk.js` | 讨论的规则：谁接话、什么时候停 |
| `src/context.js` | 组织发给 AI 的内容和摘要 |
| `src/work.js` | 工作文件夹的改动和撤销 |
| `src/backup.js` | 备份和恢复 |
| `src/files.js` | 读取上传的文件 |
| `src/store.js` | SQLite 存储 |
| `src/adapters/` | 各种 AI 的接入，新模型加在这里 |
| `public/` | 界面 |

测试：`npm test`，不使用任何额度。

## 许可证

[MIT](LICENSE)
