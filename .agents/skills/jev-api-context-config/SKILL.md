---
name: "jev-api-context-config"
description: "修改 Jev API 连接、模型、headers 或上下文容量配置；排查 baseUrl/endpoint 优先级、长上下文被本地容量校验拒绝、分批预算不一致。"
version: 2
created: "2026-10-15"
updated: "2026-10-15"
---
## When to Use
为本项目增加或调整 API 连接和上下文容量配置时使用。

## Procedure
1. 同步 src/types.ts 和 config-store.ts 的字段、默认值及校验。连接参数与 headers 加入 PROTECTED_PROJECT_KEYS，验证项目文件和 projects 规则不能覆盖或保存可信连接。
2. baseUrl 规范化使用 config/endpoint.ts，完整 endpoint 同层优先；切换 baseUrl 保存时移除旧 endpoint，测试重新加载。认证继续走 apiKey/keyFilePath。
3. headers 使用 config/headers.ts 校验，拒绝认证及传输保留头。redact.ts 覆盖所有 header 值及其回显，包括失效层和未使用项目规则。
4. capacity.ts resolveCapacityLimits 统一计算预算，fitsRequest、两个 partition 函数、pipeline 和 client 最终校验均传相同预算；保留 255-choice 限制。
5. 确认 Navigator 把可信配置传入 JevClient；用离线 transport 集成测试实际 URL、模型、认证头、自定义头及超默认容量请求。
6. 同步 README、AGENTS，执行 bun run build && bun test && node scripts/check-package.mjs 以及 git diff --check。

## Pitfalls
- 只改 pipeline 不改 client 会在发送前拒绝。
- 长上下文请求头与本地容量独立配置；不能依据模型名猜测容量。
- headers 应复制且整图替换，避免对象共享变异或逐字段隐式合并。
- 配置展示可屏蔽所有头值，但不得把公共 Long Context 的 true/false 当作自由文本秘密做全局子串替换，否则会破坏路由任务语义。
- 运行时替换配置不会重建旧客户端；旧客户端实际使用的自定义认证头必须持续加入 Navigator 的 knownSecrets，避免旧凭据失去脱敏保护。
## Verification
1. 默认预算仍为 56000/28000；262000 容量乘 0.875 得两项 229250。
2. 小容量触发分轨分批不丢候选，大容量通过 Unified 与 client 校验。
3. 配置隔离、落盘重载和凭据脱敏测试通过。