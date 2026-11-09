---
name: "validate-hermes-recall-prompts"
description: "优化 Gemini 提词或 Hermes 召回精度；短续问漏记忆、memory 0 selected、检索提示词 A/B 验证。"
version: 2
created: "2026-10-03"
updated: "2026-10-03"
---
## When to Use
调整 src/memory/gemini-keyword-extractor.ts 的固定指令，或需要区分 Gemini 规划、SQLite 候选召回与 Jev 最终拒选时。

## Procedure
1. 先读 gemini-keyword-extractor.ts、hermes-retriever.ts、hermes-scope.ts，确认 target/category、内容 FTS5 trigram、查询组 AND/OR 与全局/当前项目边界；不硬编码主题词表。
2. 从 Pi session JSONL 提取原始短续问之前的 active-branch 用户/助手文本，并通过 collectTaskContext 生成与生产相同的有界上下文；不要把后来补充的详情或导航尾包混入对照。
3. 用只读 SQLite 确认已知应召回 memory 的 ID、真实 target 和 scope；技术偏好也可能 target=user，不能按技术主题推断存储目标。
4. 通过临时 fetch 适配器仅替换 Gemini systemInstruction，保持模型、schema、thinkingBudget=0、超时、current_request 和 recent_context 相同；交错重复旧/新版本，记录 ready/error、查询组、targets、延迟和候选是否含预期 ID，不输出凭证或整库。
5. 若响应为 STOP 但 extractor 返回 error，检查结构化字段和组内字串长度；尤其两字中文不能进入三元组精确查询。分类目标遗漏与词法表达不匹配分开诊断。
6. 新增固定指令字节一致性、长度上限、数据隔离与模拟计划到只读召回集成测试；模拟成功不等于真实模型效果提升。
7. 修改完成后执行 bun run build && bun test && node scripts/check-package.mjs；报告真实效果和未解决的漏召回，不仅报告测试通过。

## Pitfalls
- 仅添加存储知识不保证轻量模型遵从指令或生成存储措辞；不可把候选数量增加当作精度提升。
- 不要因为词法查询没命中而做整库回退、放宽跨项目范围或动态修改主 Agent 系统前缀。
- 前置提词只规划 memory 召回；SOP 选拔与最终 memory 适用性由 Jev 决定。
- 长实测按 case/variant/repeat 逐条落盘并分批续跑，跳过已完成组合；不要在超时或暂停后覆盖原结果。
- 实时 memory DB 可能被其他会话更新。记录 corpus 身份/版本或使用不迁移、不写源库的只读快照；作用域切换会改变 eligible，必须区分 navigator 与 CPA canonical scope。
- 将提词 ready、error/timeout 的基线回退与 Jev bypass 分开计数；不能把回退后的召回收益归因于新 LLM 提示词。暂停/休眠可能让 Date.now 墙钟延迟异常，应排除或单独标记。
- 除了预先指定的关键 memory ID 命中，还需人工审查其他选中项的协议/对象相关性；不要把 xAI、Antigravity 等其他协议的缓存经验自动视为 Codex 当前任务适用。
## Verification
1. 固定 systemInstruction 不随请求或 scope 改变，任务数据只在 contents。
2. 相同短问/上下文的真实旧新对照记录了预期 memory ID 命中，而非仅检查 LLM 输出正常。
3. 项目三项强制构建、全量测试和包验证全部通过。