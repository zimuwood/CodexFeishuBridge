# Codex Feishu Bridge

本项目是在当前电脑上运行的飞书长连接 agent。它通过飞书开放平台 WebSocket 接收消息，过滤 `/codex` 命令，然后在本机固定目录执行 `codex exec`，最后把输出回复到飞书。

## 使用步骤

1. 安装依赖：

   ```powershell
   npm install
   ```

2. 复制配置：

   ```powershell
   Copy-Item .env.example .env
   ```

3. 编辑 `.env`，填入飞书应用的 `FEISHU_APP_ID` 和 `FEISHU_APP_SECRET`。

4. 在飞书开放平台中：

   - 启用机器人能力
   - 事件订阅选择长连接模式
   - 订阅 `im.message.receive_v1`
   - 给应用开通发送消息、接收消息相关权限，并发布或重新发布应用

5. 先确认 Codex CLI 可用：

   ```powershell
   codex exec --skip-git-repo-check "只回复 pong"
   ```

6. 启动 agent：

   ```powershell
   npm start
   ```

7. 在飞书里发送：

   ```text
   /codex 只回复 pong
   ```

## 安全默认值

- 只处理 `/codex` 前缀消息。
- `codex exec` 的工作目录固定为 `CODEX_WORKDIR`。
- 同一时间只执行一个 Codex 任务，后续任务排队。
- Codex 子进程有超时控制，默认 20 分钟。
- 可以通过 `ALLOWED_OPEN_IDS`、`ALLOWED_USER_IDS`、`ALLOWED_CHAT_IDS` 限制触发者。
