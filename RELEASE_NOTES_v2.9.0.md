# v2.9.0 — 兼容 DSH 0.4：`timer` 服务改名为 `std:timer`

## 问题

DSH 升级到 0.4.0-rc.1 后，本插件在插件管理里显示：

```
vocab-review (dsh-vocab-review): pending (waiting for service: timer)
```

原因是 DSH 0.4 把定时器辅助服务从 `timer` 改名为 `std:timer`。插件的 Host 半边原来把 `timer` 写进 `inject` 并调用 `ctx.timer.interval/timeout`，新版本里这个服务不存在，于是插件一直停在待激活状态——**面板、背单词、QQ 推送、提醒全部不会工作**。

## 修复

- `inject` 不再硬依赖 `timer`；
- 运行时先尝试 `ctx.get('std:timer')`（DSH 0.4 的写法），找不到再退回旧的 `ctx.timer`，两者都没有就用标准 `setInterval/setTimeout`（带 unref），所以新旧 DSH 都能正常激活；
- 提醒、到期推送、每周复盘三个定时器都走这个统一的查找逻辑。

## 验证

- `npm run check` 通过；`npm test` 全绿（harness、会话、客户端加载、QQ 内置通道全部通过）；
- 本机 DSH 0.4.0-rc.1 上重载插件后 `application: applied`，`vocab_stats` 返回正常。

## 升级说明

- 版本 2.8.2 → **2.9.0**；
- 仅 Host 改动，无 Client 改动。
