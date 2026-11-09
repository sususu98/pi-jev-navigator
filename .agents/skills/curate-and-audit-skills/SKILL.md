---
name: curate-and-audit-skills
description: "结合 Pi 会话日志 (~/.pi/agent/sessions/**/*.jsonl) 与 Jev 决策日志 (~/.pi/agent/jev-sessions/**/*.jsonl) 统计全盘 Skill 的真实读取频次与推荐转化率，治理并清理隐藏目录 (pi-hermes-memory/skills、projects-memory/*/skills)、下沉伪全局 Skill 到项目 ./.agents/skills/、归档 0 读取僵尸 Skill，控制 Jev (Clef-Flash) 题面 Token 预算。"
---

# 全盘 Skill 调用频次审计与目录治理 SOP

本 Skill 用于**定期盘点、治理和瘦身本机全局与各项目的 Skill 目录**，防止一次性探针或跨项目专属 Skill 污染全局基座，避免撑爆 Jev (`clef-flash` / `jev-latest`) 的 `Track B (Skills + Mem)` Token 预算与单卡 Prefill 延迟。

---

## 1. 目录职责边界与四条铁律

1. **标准目录唯一性**：
   - **全局通用 Skill**：只允许存放在 `~/.agents/skills/<skill-name>/SKILL.md`（必须是跨多个项目真正高频复用的通用工具，如 `local-cpa`、`clash-mihomo`、`mitm-mbp`、`obscura`、`officecli`、`pdf`、`tavily-search`、`reuse-local-tmux-ssh` 等，总规模控制在 **25 ~ 35 个** 以内）。
   - **项目专属 Skill**：必须存放在对应工作区根目录的 **`<repo>/.agents/skills/<skill-name>/SKILL.md`** 下。
2. **严禁使用隐藏野生目录**：
   - 严禁将新 Skill 写入 `~/.pi/agent/pi-hermes-memory/skills/` 或 `~/.pi/agent/projects-memory/<project>/skills/`。
   - 若 Hermes 后台自动复盘在这些隐藏目录生成了新 Skill，审计时应按真实跨会话读取频次（`sess >= 3`）择优晋升至 `<repo>/.agents/skills/`，其余一次性探针一律归档移除。
3. **单次探针禁令**：
   - 单次测试、一次性排障、某次 PR/worktree 专用的临时验证脚本严禁固化为 Skill（如 `sess <= 1` 且绑定特定历史分支/任务的条目）。
4. **排序与预算不变式**：
   - 发给 Jev 时，全局 Skill 固定排列在 `q2_skill_0 .. q2_skill_N` 前缀，项目专属 Skill 排在尾部；
   - 在 `clef-flash` (64K 上下文，单卡 4090 Prefill ~12.4K tok/s) 下，应保持 `Overview + Skills + Memories < 56K Safe Tokens`，使大仓库（如 `CPA`）也能稳定走单次 **`Unified`** 请求（避免触发 `Parallel` 双轨在单卡上自相抢占算力）。

---

## 2. 第一步：运行只读全量会话审计脚本

每次整理前，**必须先运行内置的只读统计脚本**，结合全量 `~/.pi/agent/sessions/**/*.jsonl`（统计助手实际执行 `read` 或 `codemode` `tools.read` 读取 `SKILL.md` 的真实次数与会话数）和 `~/.pi/agent/jev-sessions/**/*.jsonl`（统计 Jev 激活推荐次数）输出量化证据：

```bash
python3 /Users/sususu/workspace/pi-jev-navigator/.agents/skills/curate-and-audit-skills/scripts/audit_skills.py
```

脚本会自动输出 4 张核心报表：
1. **`1. DIRECTORY BUCKET SUMMARY`**：各目录（`~/.agents/skills`、`<repo>/.agents/skills`、`~/.pi/agent/skills`、`pi-hermes-memory/skills`、`projects-memory/*/skills`）的文件数、Jev 推荐数、Pi 真实读取数及 **0 推荐 0 读取僵尸数**。
2. **`2. TOP ACTIVE SKILLS ON DISK`**：全盘按 Pi 真实读取次数排序的核心高频 Skill。
3. **`3. GLOBAL SKILLS CANDIDATES FOR PROJECT RELOCATION OR ARCHIVAL`**：躺在全局目录（每个项目每轮都在陪跑耗 Token），但实际只被单个项目使用或 0 次读取的“伪全局”Skill。
4. **`4. HIDDEN HERMES SKILLS STILL ON DISK`**：残留在 `pi-hermes-memory/skills` 与 `projects-memory/*/skills` 中的隐藏 Skill，并按 `sess >= 3` 自动标记 `PROMOTE -> <repo>/.agents/skills` 或 `ARCHIVE / PRUNE`。

---

## 3. 第二步：分类处置准则（晋升 / 下沉 / 合并 / 归档）

根据脚本输出的量化指标（独立读取会话数 `sess`、总读取数 `reads`、Jev 推荐分布 `rec_in`），按以下四类动作执行整理：

| 诊断现象 | 量化判据 | 标准处置动作 |
| :--- | :--- | :--- |
| **A. 隐藏目录中的高频真 SOP** | 位于 `projects-memory/<proj>/skills`，且 **`sess >= 3`**（跨 3 个以上独立会话真实读取） | **晋升（Promote）**：`mv` 迁移至对应仓库的 `<repo>/.agents/skills/<name>/` |
| **B. 全局目录中的“项目专属”Skill** | 位于 `~/.agents/skills` 或 `~/.pi/agent/skills`，但 90%+ 的读取/推荐集中在单一项目（如仅在 `network-work` 或 `CPA` 使用） | **下沉（Sink）**：`mv` 迁移至对应项目的 `<repo>/.agents/skills/<name>/`，释放全局基座配额 |
| **C. 同主题碎片化 Skill** | 同一仓库下存在多个围绕同一组件的小探针（如多个 `3x-ui-*`、`easytier-*`、`mihomo-*`） | **合并（Consolidate）**：将有效排障条目并入主 Skill（如 `3x-ui-ops`、`easytier-config`、`clash-mihomo`），归档碎片目录 |
| **D. 一次性探针 / 已完结 Worktree 遗留** | 位于隐藏目录或 `.pi/agent/skills`，且 **`sess <= 1`** 或所属临时 worktree 已合并销毁 | **归档（Archive）**：移入备份目录 `~/.pi/agent/archived-skills/<date>/<bucket>/`（绝不直接 `rm -rf` 裸删，保留可逆备份） |

---

## 4. 第三步：安全归档与迁移操作规范

1. **必须先创建带时间戳的归档目录（非破坏性归档）**：
   ```bash
   ARCHIVE_ROOT="$HOME/.pi/agent/archived-skills/$(date +%Y-%m-%d)"
   mkdir -p "$ARCHIVE_ROOT"
   ```
2. **检查同名冲突**：
   - 在将某个 Skill 迁入 `<repo>/.agents/skills/<name>` 前，先检查目标路径是否已存在同名目录；若已存在，对比两者的 `SKILL.md` 修改时间与正文完整性，保留更完整的一份并将另一份移入 `$ARCHIVE_ROOT`。
3. **验证各核心仓库的最终候选数**：
   整理完成后，在 `/Users/sususu/workspace/pi-jev-navigator` 下运行以下命令核验各项目的最终候选池大小与排序（全局在前、项目在后）：
   ```bash
   bun -e '
   import { SkillCollector } from "./src/skills/collector.ts";
   const c = new SkillCollector();
   for (const p of ["/Users/sususu/workspace/pi-jev-navigator", "/Users/sususu/workspace/network-work", "/Users/sususu/workspace/CPA"]) {
     const s = c.collectSkills(p);
     console.log(p.split("/").pop(), "count =", s.length);
   }
   '
   ```
   - **健康水位目标**：
     - 全局基座：`<= 35` 个；
     - `pi-jev-navigator` / `network-work` 总候选：`<= 50` 个（`clef-flash` 单次 Unified 耗时 `< 1.5s`）；
     - `CPA` 总候选：`<= 65` 个（与 CodeGraph Overview 合计 `< 56K` 安全预算，100% 走单次 `Unified` 请求，避免拆 `Parallel`）。
