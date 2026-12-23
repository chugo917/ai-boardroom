# AI Boardroom

在本机运行的多 AI 群聊。双击 `start.cmd` 启动，会打开应用窗口，地址是 http://127.0.0.1:4317/ 。关闭运行窗口即停止。

## 说明

- Claude 通过官方 Claude Code 命令行调用，使用 Claude 订阅额度。检测到 API key 或非订阅登录时会拒绝调用。
- 聊天记录保存在 `data/boardroom.db`，不会提交到 Git。发给 Claude 的内容是摘要加最近的消息，不是完整历史。
- “模拟成员”只说固定台词，不用额度。
- Codex 接口在 `src/adapters/codex-cli.js` 中预留，尚未接入。

## 结构

| 文件 | 作用 |
| --- | --- |
| `src/server.js` | 本机网页服务和接口 |
| `src/engine.js` | 谁发言、发言几次、暂停和继续 |
| `src/context.js` | 组织发给 AI 的内容和摘要 |
| `src/store.js` | SQLite 存储 |
| `src/teams.js` | 新聊天室的现成阵容和角色说明 |
| `src/adapters/` | 各种 AI 的接入，新模型加在这里 |
| `public/` | 界面 |

需要 Node.js 24 或更新版本，没有其他依赖。没有单独安装 Node.js 时，`start.cmd` 会使用 Codex 桌面版自带的那一份。

测试：`npm test`（不使用额度）。
