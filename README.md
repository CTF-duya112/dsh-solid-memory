# dsh-solid-memory

面向 **DeepSeek Harness (DSH)** 的本地长期记忆插件（纯 Node，零第三方依赖）。

它把对话“养”在本机的 SQLite + FTS5 里：每轮回答前自动检索相关记忆，**只注入压缩摘要**（受字符预算限制）；需要细节时再把**完整原文**按需回注上下文。压缩摘要与相关性筛查可以交给任意 OpenAI 兼容聊天接口（默认智谱 GLM 免费模型），并且**模型、接口地址、API Key 都能在 DSH 设置页里直接选**。

> DSH 插件包（bundle），Host 端 + 浏览器设置页各一个文件入口；零构建，改完直接生效。

---

## 功能

| 功能 | 说明 |
|---|---|
| 🐟 自动捕获 | 监听 `session/event`，把每条真实用户消息和每轮最终助手回复写入 `observations`（历史片段）；过滤 system-reminder / 工具通知等合成消息 |
| 🔍 自动召回 | 监听 `agent/pre-step`，用最新用户消息先经本地 FTS 初筛，再由所选模型做语义筛查与排序，只把 top-N **压缩摘要** 注入本轮上下文 |
| 📄 按需读原文 | 摘要带引用 `M<id>` / `H<id>`；模型可调 `solid_memory_read` 读完整原文，或 `solid_memory_search(detail=true)` 直接取原文；用户消息含“详细/完整/原文/细节…”时自动展开 top 命中的完整原文 |
| 🧠 语义压缩 | 新捕获的记忆/片段由所选模型在后台批量生成语义摘要；原文永远完整保留，永不因摘要而改写 |
| ⚖️ 智能筛查 | 本地 FTS 取候选池 → 模型判相关性并打分排序 → 低于阈值丢弃；模型判定都不相关则本轮不注入任何记忆 |
| 🔑 安全存 Key | 设置页保存的 API Key 只进 DSH 凭证服务（`SOLID_MEMORY_API_KEY`），不写配置文件，接口只返回脱敏预览 |
| 🛟 自动回退 | 没配 Key / 模型失败 / 超时 → 使用本地摘要 + 本地排序，不阻塞对话；失败后冷却，避免每条消息都等待 |
| 🗂️ 固化记忆 | `/remember`、`solid_memory_save` 写入 `memories` 表（内容去重）；`/memories [关键词]`、`/forget <id>`、`/memory-status` 管理 |
| ⏪ 存量回填 | `scripts/backfill.mjs` 扫描 DSH 会话日志（多帧 zstd），幂等导入历史；`scripts/glm-compress.mjs` 可离线补压缩 |

## 安装

要求：DSH `^0.3.0-rc.4`、Node.js 24+（使用内置 `node:sqlite`，无需编译原生模块、无需 Python）。

1. 克隆/下载本仓库到本机任意目录，例如 `D:\plugins\dsh-solid-memory`。
2. 在 DSH 的 **插件管理 → 添加** 选择这个本地目录（或把目录路径交给 `plugin_manager install_bundle`）。
3. 插件生效后，打开 **设置 → 固化记忆** 配置模型与 API Key（可选；不配也能用本地模式）。

默认数据库：`$DSH_HOME/solid-memory/solid-memory.db`（`DSH_HOME` 通常是 `~/.dsh`）。
想把数据放到别处，在 profile 的 `cordis.patch.yml` 里覆盖该行配置：

```yaml
- id: dsh-solid-memory
  config:
    dbPath: 'D:/data/solid-memory/solid-memory.db'
```

> 覆盖行的 `config` 会替换 bundle 自带的整份 config；只写 `dbPath` 时其他项使用插件默认值（见「默认值与配置」）。

## 设置页（设置 → 固化记忆）

- **接口预设**：智谱开放平台 `https://open.bigmodel.cn/api/paas/v4`、Z.ai 国际站 `https://api.z.ai/api/paas/v4`、自定义 OpenAI 兼容地址（任何以 `<baseURL>/chat/completions` 提供 Chat Completions 的服务）。
- **模型 ID**：输入框 + 下拉建议（`glm-4-flash`、`glm-4.7-flash`、`glm-4.5-flash`、`glm-4-plus`、`glm-4-air`、`glm-4-long`、`glm-4-flashx`）；也可以直接输入任意模型 ID（例如中转站的 `z-ai/glm-4.7-flash` 或自部署模型名）。
- **API Key**：密码框输入，点「保存并应用」后写入 DSH 凭证服务；页面只显示「已配置 + 来源 + 脱敏值」。可一键清除已保存的 Key。
- **开关与参数**：语义压缩开/关、智能筛查开/关、每条摘要字数上限（40–1000）、每次筛查候选数（2–40）、最低相关度（0–1）。
- **测试连接**：用当前 Base URL / 模型 / Key 发一条最小请求，显示耗时、模型回复或原始错误。
- **状态**：固化记忆条数、历史片段条数、用户/助手分布、原文与摘要总字符、摘要来源（模型/本地）计数、数据库路径、压缩队列（待压缩/已处理/失败/批次数/运行状态/最近错误/冷却）。
- **立即压缩**：触发后台队列消化积压（进度自动刷新）。

没有配置 Key 时保存其他选项也完全可用（继续本地摘要与本地排序）。

## 默认值与配置

不写任何配置即可运行，默认值：

| 项 | 默认 | 说明 |
|---|---|---|
| `dbPath` | `$DSH_HOME/solid-memory/solid-memory.db` | SQLite 数据库（WAL） |
| `settingsFile` | `<dbPath 所在目录>/solid-memory.settings.json` | 设置页保存的模型/开关（不含 Key） |
| `recall.enabled` | `true` | 自动召回总开关 |
| `recall.maxItems` | `5` | 每轮最多注入条数 |
| `recall.maxChars` | `800` | 每轮注入总字符预算 |
| `recall.maxItemChars` | `220` | 单条摘要窗口 |
| `recall.minScore` | `0.55` | 本地模式最低分 |
| `recall.includeCurrentSession` | `false` | 是否也召回当前会话的历史片段 |
| `capture.enabled` / `capture.assistant` | `true` / `true` | 自动捕获开关 / 是否也存助手回复 |
| `compression.enabled` | `true` | 语义压缩（模型摘要 + 自动展开原文） |
| `compression.digestChars` | `180` | 每条摘要字数上限（设置页可改） |
| `compression.fullMaxChars` | `8000` | 单次读取/展开一条原文的上限 |
| `compression.fullMaxTotal` | `12000` | 单次读取/展开总量上限 |
| `compression.autoExpandItems` | `2` | 细节意图时自动展开前几条完整原文 |
| `glm.enabled` | `true` | 是否允许使用外部模型（总开关） |
| `glm.baseURL` / `glm.model` | `https://open.bigmodel.cn/api/paas/v4` / `glm-4-flash` | 设置页可改 |
| `glm.credentialRef` | `SOLID_MEMORY_API_KEY` | 设置页保存 Key 使用的 DSH 凭证引用名 |
| `glm.apiKeyEnv` | `ZHIPU_API_KEY` | 环境变量 fallback 名（另外也识别 `SOLID_MEMORY_API_KEY`、`Z_AI_API_KEY`、`GLM_API_KEY`、`BIGMODEL_API_KEY`） |
| `glm.timeoutMs` | `30000` | 单次请求超时 |
| `glm.batchSize` | `6` | 每批合并多少条让模型写摘要 |
| `glm.compressExisting` | `true` | 启动后自动消化未压缩的积压 |
| `glm.screenEnabled` | `true` | 智能筛查（设置页可开关） |
| `glm.screenCandidates` | `16` | 送模型筛选的候选数（设置页可改） |
| `glm.screenMinScore` | `0.35` | 最低相关度（设置页可改） |

修改 `cordis.patch.yml` 中的 `glm` / `compression` 可改变默认值；设置页的保存值（`solid-memory.settings.json`）优先于默认值。**API Key 不进这个文件**。

### API Key 的解析顺序

1. 配置里的明文 `glm.apiKey`（不推荐，仅兼容）
2. DSH 凭证服务：先 `glm.credentialRef`（默认 `SOLID_MEMORY_API_KEY`，即设置页保存位置），再 `glm.apiKeyEnv`
3. 进程环境变量：`SOLID_MEMORY_API_KEY`、`ZHIPU_API_KEY`、`Z_AI_API_KEY`、`GLM_API_KEY`、`BIGMODEL_API_KEY`
4. 与数据库同目录的 `glm-api-key.txt`（一行一个 key，旧版兼容）
5. `$DSH_HOME/.credentials.yaml` 的 refs（供离线 CLI 脚本复用设置页保存的 Key）

每次调用前重新解析，改 Key/换模型不需要重启 DSH。

## 分层记忆的工作方式

```
每轮 agent/pre-step（真实用户消息）：
  本地 FTS 初筛候选池（最多 glm.screenCandidates 条）
        │
        ├─ 已配置模型且开启筛查 → 模型判相关性/打分/排序
        └─ 否则 / 模型失败      → 本地 BM25+覆盖度+时效+类型权重排序（并冷却 2 分钟）
        ▼
  按预算打包：recall.maxItems 条、recall.maxChars 字符、单条 recall.maxItemChars
        ▼
  作为 <system-reminder> 注入在触发它的用户消息之后（source.kind = 'solid-memory'）

模型需要细节：
  A. solid_memory_read(ref="M1" | "H42", offset?, maxChars?) → 完整原文进入上下文（可分段）
  B. solid_memory_search(query, detail=true)                 → 直接返回命中条目的完整原文
  C. 用户消息含「详细/完整/原文/细节/具体/全部/展开/全文/逐字…」
     → pre-step 自动把 top autoExpandItems 条完整原文展开进同一段上下文
```

- **原文不失真**：`memories.content`（≤200000 字符）与 `observations.content`（≤500000 字符）保存完整原文；FTS5 索引的是原文分词，因此摘要里没出现的关键词也能命中原文。
- **摘要双来源**：`digest_source='glm'` 为模型生成；未配置/失败/关闭时为 `digest_source='local'`（`makeDigest` 规则截取，零成本兜底）。模型摘要永远是锦上添花，不会让系统不可用。
- **幂等捕获**：`observations` 按 `(session_id, seq, role)` 唯一；回填可反复运行。
- **注入安全**：记忆/历史正文里的 `</system-reminder>` 会被转义，避免正文闭合上下文壳；注入内容标注为“仅供参考，与当前用户说法冲突以当前为准”。
- **不重复注入**：同一用户消息已注入过则不再注入（step 重试安全）；`reject` 决策原样透传。
- **智能筛查不相关就不注入**：省上下文，也避免旧对话里的无关片段干扰当前回答。
- **压缩的批处理与容错**：每批 `glm.batchSize` 条合并一个请求，要求输出 `{"digests":{"M1":"…"}}`；模型偶尔输出损坏 JSON（键写到对象外）时用正则兜底提取 `"ID":"摘要"`，仍缺失的条目逐条回退单条请求。批量全失败时冷却 `retryDelayMs`（默认 60s）。

### 存储结构（`lib/store.js`）

- `memories(id, content, digest, digest_source, digest_model, digest_at, kind, tags, source, session_id, source_seq, confidence, active, created_at, updated_at, last_used_at, use_count, content_hash)`
- `observations(id, session_id, seq, role, content, digest, digest_source, digest_model, digest_at, full_chars, cwd, created_at)`，`UNIQUE(session_id, seq, role)`
- `memories_fts(tokens)` / `observations_fts(tokens)`：FTS5 `unicode61`，存中英文混合分词（中文按 bigram，英文/数字按词小写；查询过滤常见停用词）。
- `meta(key, value)`：预留。

数据库迁移是增量的：旧库自动 `ALTER TABLE ADD COLUMN` 并补齐缺失摘要，不丢数据。

## 命令

| 命令 | 说明 |
|---|---|
| `/remember <内容> [#标签 …]` | 固化一条长期记忆；`#标签` 自动提取为 tags；相同内容去重并刷新索引 |
| `/memories` | 列出最近 20 条固化记忆（摘要 + 原文字符数） |
| `/memories <关键词>` | 检索固化记忆 + 历史片段（经模型的智能筛查，若可用） |
| `/forget <id>` | 软删除固化记忆并移出 FTS 索引（`active=0`） |
| `/memory-status` | 查看库统计、摘要来源、Key 来源（脱敏）、模型/地址、语义开关、压缩队列 |

## 模型工具

| 工具 | 参数 | 说明 |
|---|---|---|
| `solid_memory_search` | `query`(必填), `limit`(1–20，默认 6), `detail`(默认 false) | 默认返回压缩摘要 + 引用；`detail=true` 返回命中条目完整原文（受 `fullMaxChars/fullMaxTotal` 限制） |
| `solid_memory_read` | `ref`(必填：`M1`/`H42`，可逗号分隔多个), `offset`(默认 0), `maxChars`(默认 `fullMaxChars`) | 读完整原文并注入上下文；超长按 `offset` 分段（返回 totalChars/returnedChars/nextOffset 提示） |
| `solid_memory_save` | `content`(必填), `tags`(可选，逗号/空格分隔) | 写入固化记忆（仅用户明确要求记住或确认值得长期保存时使用；普通对话已自动捕获） |

## 存量回填 / 离线压缩

```powershell
# 1) 把 ~/.dsh/sessions 下的会话日志（多帧 zstd）导入 observations；幂等，可反复跑
node scripts/backfill.mjs --db D:\data\solid-memory.db --sessions C:\Users\me\.dsh\sessions

# 2) 用设置页当前模型/地址把摘要全部升级为模型摘要（Key 由凭证服务/环境变量/同目录 key 文件提供）
node scripts/glm-compress.mjs --db D:\data\solid-memory.db
#   可选：--limit 50 --batch 6 --model glm-4-flash --base-url https://open.bigmodel.cn/api/paas/v4 --dry-run
```

- `backfill.mjs` 提取 `user/message` 中 `source.kind === 'user'` 的真实用户消息，以及 `turn/end` 前最后一条含文本的 `assistant/message`；跳过合成消息。
- `glm-compress.mjs` 默认读取数据库目录的 `solid-memory.settings.json` 里的 model/baseURL；支持 `--settings` 指定。部分失败会逐条回退，遇连续失败停止并保留剩余条目（下次可重跑）。

## HTTP API（设置页使用，同源）

插件在 DSH `webServer` 上注册前缀 `/solid-memory/api`：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/solid-memory/api/state` | 当前配置、预设、库统计、压缩队列状态、Key 脱敏状态（不含明文 Key） |
| POST | `/solid-memory/api/save` | `{config:{...}, apiKey?:string, clearKey?:boolean}` → 保存设置；Key 写 DSH 凭证服务 |
| POST | `/solid-memory/api/test` | 用当前配置发最小 chat 请求验证连通性（返回耗时/回复/错误） |
| POST | `/solid-memory/api/compress` | 立即触发后台压缩积压条目 |

请求走 DSH 自身的 Web 鉴权；任何响应都不包含完整 API Key。

## 目录结构

```
index.js              Host 插件入口：pre-step 召回、session/event 捕获、命令、工具、生命周期
client.js             浏览器设置页（window.__ModuleLoader__ 零构建 bundle，注册 settings.section）
lib/store.js          SQLite + FTS5 存储、召回候选、打包、读原文、摘要规则
lib/tokenize.js       中英文混合分词（中文 bigram / 英文词）
lib/glm.js            OpenAI 兼容 chat 客户端：摘要、筛查、容错解析、Key 解析、连通性测试
lib/compressor.js     后台压缩队列（批处理、冷却、暂停/立即执行）
lib/settings.js       设置校验/持久化/预设列表
lib/api.js            设置页 HTTP API（state/save/test/compress）
scripts/backfill.mjs  会话日志回填
scripts/glm-compress.mjs  离线批量压缩
test/                 node:test 测试（26 项，含设置页渲染冒烟）
```

## 开发 / 测试

```powershell
node --test test/*.test.mjs
```

覆盖：分词、固化/去重/召回、会话隔离与预算、软删除、注入格式转义、长文保真与摘要压缩、detail 展开、原文分段读取、细节意图自动展开、GLM 客户端/筛查/失败回退/损坏 JSON 容错、后台自动压缩、设置校验/持久化/Key 只进凭证服务、HTTP 路由注册、重启后恢复设置、设置页组件渲染等。

依赖：仅 Node 24 内置模块（`node:sqlite`、`node:http`、`node:zlib`、`node:crypto`、`node:fs`…）；零 npm dependencies。

## 隐私与安全

- 数据都在本机：SQLite 数据库 + 设置 JSON + DSH 凭证库。**不向任何服务上传整个记忆库**；只有被选中压缩的片段摘要，或本地候选摘要 + 当前用户问题，会发给**你自己在设置页配置的**模型接口。
- API Key：设置页只写入 DSH 凭证服务，不回显、不写设置文件、不写日志；状态接口只返回 `configured / source / masked`。也可完全不用设置页，改用环境变量/本地密钥文件。
- `/remember`、`observations` 以明文存放在本地 SQLite；请自行注意磁盘/备份安全。
- 模型摘要可能丢失细节（任何压缩都有损）：精确信息以 `solid_memory_read` 的原文为准。

## 已知限制

- 检索是**词法 + 模型重排**的混合，不是向量检索；本地模式对同义改写、跨语言表述不敏感。
- 模型摘要/筛查依赖所选模型的速率与额度；`glm-4.7-flash` 在高峰可能返回 429（实测 `glm-4-flash` 更稳定）。失败自动回退本地，不影响可用性。
- 自动展开“细节意图”基于规则词（详见 `index.js` 的 `DETAIL_INTENT_RE`），可能误触发或漏触发；误触发只多用一些上下文，漏触发时模型仍可调用 `solid_memory_read`。
- 当前会话的历史片段默认不参与自动召回（它本来就在上下文里）；需要时设 `recall.includeCurrentSession: true`。
- DSH 的 `agent/pre-step` 注入是附加的 user 角色上下文消息（自定义 `source.kind='solid-memory'`），前端渲染为注入条目，不是用户发言。

## 致谢 / 许可

**The No Anthropic License 1.0**（MIT 许可正文 + 一条额外的 EXCLUDED PARTIES 条件：不向 Anthropic, PBC 及其关联实体授予任何权利）© 2026 CTF-duya112。详见 [LICENSE](./LICENSE)。

> 说明：该许可在 MIT 基础上额外排除了 Anthropic 及其关联公司（按实体排除，不针对在其中工作的个人），因此不属于 OSI 定义的开源许可；SPDX 标识为 `LicenseRef-NoAnthropic`。除 Anthropic/关联实体外，其他所有人的权利与 MIT 相同：可自由使用、修改、分发、再许可、销售，只需保留版权与许可声明，并让该排除条件随副本与衍生作品传递。

如果这个插件对你有帮助，欢迎给个 ⭐ 或提 Issue/PR。
