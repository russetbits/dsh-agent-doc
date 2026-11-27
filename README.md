# dsh-agent-doc

给 AI agent 看的工作方法文档集，提炼自长期生产使用的 agent 工作区（DeepSeek Harness / DSH 环境）。

## 内容

| 文件 | 内容 | 什么时候注入 |
|---|---|---|
| [PRINCIPLES.md](PRINCIPLES.md) | 23 条行为准则（准确性 9 / 效率 7 / 成本 6 / 故障恢复 1），含单流引擎的派活模式分支 | 整篇注入 system prompt，或按任务取节 |
| [TOOLRECIPES.md](TOOLRECIPES.md) | 7 张复杂工具调用方法卡（语义检索 / LLM 网关 / headless 浏览器 / 网页抓取 / ffmpeg / 日志解析 / 固件打包）+ 通用原则 | 涉及对应工具类别时注入 |
| [PLUGINS.md](PLUGINS.md) | 插件配置与 agent 使用方法（上下文压缩 / 记忆 / 搜索 / 抓取 / 精读 / 图片兜底）+ 选型决策树 | 建环境或回答「该用什么工具」时注入 |
| [TEMPFILES.md](TEMPFILES.md) | 临时文件两层落点、删除观察区流程、覆盖前备份纪律 | 所有涉及文件创建/删除/覆盖的任务 |
| [scripts/](scripts/) | 2 个实用脚本（见下） | 参照 README 内说明使用 |

## scripts/

- **read-v4-session.mjs**（88 行，Node 标准库，零依赖）——正确读取 DSH v4 会话文件（`.v4.jsonl.zstd`）。核心坑：v4 文件是**拼接 zstd 帧**，`zstdDecompressSync` 只解第一帧且静默无错，直接用会让每个真实会话看起来像「1 行空壳」（真实事故：302 个会话被误判删除）。本脚本按 zstd magic（`28 B5 2F FD`）切帧逐帧解压，支持 `--filter` / `--json` / `--count`
- **acp-session-audit.mjs**（298 行）——只读审计会话文件，验证上下文压缩插件部署后行为：宿主抢跑检出、旧模板残留、块账本对账、注入回弹、死行、指针块悬挂、foldCost 对账。会话根目录用 `--root` 或环境变量 `SESSION_ROOT` 指定

## 设计原则（给 AI 看的文档和给人看的写法不同）

- **指令式**：每条是行为规则，不是散文
- **带 rationale**：纯命令 AI 机械执行，带「为什么」才能推广到文本没写的边界情况
- **带触发信号**：告诉 agent 什么场景该想起这条
- **单文件可注入**：整篇注入会话，或按任务取一节
- **方法卡统一结构**：定位 → 调用模式 → 已知坑（带触发症状）→ 验证方式——坑描述里带症状，agent 靠症状匹配，不靠工具名
- **中文为主**：实测英文内容灌入过多会导致模型思考语言漂移；代码、命令、API 名保留原文

## 用法

```text
# 整篇注入（自定义 agent 的 system prompt）
cat PRINCIPLES.md

# 按需取节：写外部系统前注入 PRINCIPLES §1，派活前 §2，
# 长会话前 §3，删文件前 TEMPFILES，调工具前 TOOLRECIPES 对应卡
```

## 来源

规则原始形态来自真实 agent 工作区的纪律手册与 skill 沉淀，每条都有对应的实际踩坑案例（重复写入、压缩失败误判、拼接 zstd 帧误判空壳会话、误杀共享进程等），此处只保留抽象后的方法，事件背景全部剥离。
