---
name: "audit-jev-session-memory-evidence"
description: "验证 Jev Memory 是否有效、DigUp 向量召回与词法 A/B、Pi session 与 Jev session 的 tail 缺失或记忆误选。"
version: 1
created: "2026-10-27"
updated: "2026-10-27"
---
## When to Use
用户要求结合真实 Pi 和 Jev 会话验证记忆召回、筛选、注入和实际行为时使用。

## Procedure
1. 只读匹配 Jev session_file 与 Pi session，以完整用户消息、时间和 userEntryId 确认对应记录，拒绝歧义并分别统计缺失。
2. 对照候选 candidateIds 与 q5_memory_N 分数、阈值和选中结果，再核对 Pi 持久化 tail 以及后续助手行为，分别标注证据层级。
3. 用真实用户问题、预先指定的相关事实，在相同 scope 和预算下比较纯词法与 DigUp 向量融合；明确上下文是否重建，记录双方新增和被挤掉的候选、预算及耗时。
4. 对疑似过时记忆核验历史事件发生时的规则与后续修订，避免以当前规范误判历史，并查找更新规则是否进入候选。
5. 单独检查取消、错误、分支和旧格式造成的 tail 缺失；仅在可复现时定性为缺陷。

## Pitfalls
- 持久化 tail 与后续助手节点不能证明线上 wire 送达或因果关系。
- 候选向量命中并不证明向量独有召回或最终选择；单样本与人工指定 ID 无法推导整体精度。
- 历史 candidateIds 缺失或版本不同不能按位置强行匹配；同步变化的语料不可称冻结对照。
- 不得把业务用户问题替换成代理的测试指令并称作业务样本。

## Verification
1. 报告完整样本分母、不可匹配数、成功失败及每项统计时间范围。
2. 说明真实 API 是否调用、是否修改数据、索引或配置，以及冷暖耗时和测试失败。