# Antigravity Token 监控

本地运行的 **Antigravity 会话 Token 实时监控面板**：把 Antigravity Desktop / IDE / CLI 写在磁盘上的会话日志，汇总成「每个会话、每个模型、每个时间段」的 Token 消耗和预估费用。

零依赖（Python 标准库 + 原生 JS）、只读本地文件、只监听 `127.0.0.1`，不上传任何内容。

![面板截图](docs/overview.png)

---

## 为什么需要它

Antigravity 会把每次模型调用的 `input_tokens`、`cache_read_tokens`、`output_tokens` 写进本地日志，但官方界面只给你一个孤零零的用量数字，没法回答这些问题：

- 昨天那个 200 步的长对话到底烧了多少 Token、折合多少钱？
- 缓存命中率有没有掉？哪一步开始掉的？
- 今天和上周比，用量涨在哪个模型上？
- 哪个会话是「贵」的那一个，值不值得复盘？

这个面板把分散在 `transcript.jsonl` 里的记录按会话聚合，再加一条时间趋势线，几秒钟就能看出来。

## 功能

**总览 KPI**

- 预计总费用：人民币为主、美元附注，并给出「每步均价」；范围跟着时间筛选 / 搜索 / 模型过滤实时变化
- 累计总 Token：附输入 / 缓存 / 输出的三段占比条
- 新增输入、缓存命中、模型输出：各占多少、缓存命中率多少
- 对话数 / 模型调用步数

**消耗趋势**

- 折线图三系列：新增输入（蓝）、缓存命中（绿）、模型输出（橙），图例可点击单独隐藏
- 「分时 / 累计」切换：看每个时间桶的用量，或看总消耗的增长曲线
- 「按 Token / 按费用 (¥)」切换：同一张图，换成钱来看
- 「全部时段 / 仅活跃」：数据跨度大时可以折叠掉没有调用的空桶
- 时间桶按跨度自动选择：今天按小时，7 天按 6 小时，30 天按天，全部按数据跨度聚合
- 悬停显示该时间点三项数值与合计，图上标注峰值与均值

**模型过滤**

- 每个模型一枚胶囊（如 `gemini-4-hydrogen-high`），点一下只看这个模型的 KPI、趋势和表格

**所有对话明细**

- 列：对话、主力模型、步数、新增输入、缓存命中、输出、命中率、总 Token 及占比、最近活跃
- 点击任意表头排序；总 Token 带柔和热度色阶；下方显示该会话的人民币费用（悬停看美元）
- 每行的进度条 = 该会话占当前列表总消耗的比例

**导出与复制**

- 「复制汇总」：当前筛选范围的 Markdown 账单，粘到笔记 / issue 里就能用
- 「导出列表 CSV」：当前表格
- 单会话「导出明细」：该会话逐步的 CSV
- 单会话「复制 ID」

**实时**

- SSE（`/api/events`）每秒推送变更，页面不用刷新
- 顶部徽标可点击暂停 / 恢复；「跟随」开关会自动高亮最新活跃的会话
- 右上角显示上次同步时间

**搜索**

- 按会话标题、会话 ID、模型名即时过滤

## 环境要求

| 项 | 要求 |
| --- | --- |
| Python | 3.9 及以上（**只用标准库**，不需要 `pip install`） |
| 数据 | 本机装过 Antigravity 并实际使用过（Desktop / IDE / CLI 任一），否则没有日志可读 |
| 浏览器 | 较新的 Chrome / Edge / Firefox / Safari |
| 系统 | Windows / macOS / Linux 都可以跑（`start.bat` 是 Windows 专用的便利脚本） |

> 没有 `requirements.txt`，因为真的没有第三方依赖。`pip install -r requirements.txt` 会报错，不用试。

## 快速开始

```bash
git clone https://github.com/<your-name>/antigravity-token-panel.git
cd antigravity-token-panel
```

**Windows**：双击 `start.bat`（它会检查 Python、判断面板是否已在运行，然后带 `--open` 启动）。

**macOS / Linux**（或手动启动）：

```bash
python3 server.py --open
```

浏览器打开 <http://127.0.0.1:18920> 即可。终端里会打印实际监听的端口。

如果 18920 被占用，服务会自动顺延到 18921、18922……不会报 `WinError 10048`；如果面板已经在跑，再启动一次只会打开浏览器。

### 启动参数

```text
--host 127.0.0.1      绑定地址，默认仅本机
--port 18920          起始端口，被占用时自动顺延
--open                启动后自动打开浏览器
--no-browser          从不打开浏览器
--port-tries 12       顺延时最多尝试多少个连续端口
--strict-port         端口被占用时直接报错，不顺延
```

```bash
python3 server.py --port 19000 --no-browser   # 换个端口、不弹浏览器
python3 server.py --help                      # 查看全部参数
```

## 数据从哪里来

面板**只读**，不写、不改、不删任何 Antigravity 文件。默认扫描两个根目录：

```text
~/.gemini/antigravity/brain/<会话ID>/.system_generated/logs/transcript.jsonl        ← Desktop / IDE
~/.gemini/antigravity-cli/brain/<会话ID>/.system_generated/logs/transcript.jsonl    ← CLI
```

- 每个 `transcript.jsonl` 是一次会话的完整事件流，面板从中提取模型名和每次调用的 token 计数；
- 会话标题优先从同目录下的 `conversation_summaries.db` 只读读取（SQLite，若有 `-wal` 文件也会处理），读不到就回退成会话里的首条用户提问；
- 同一个文件的 mtime 没变就不会重复解析，因此每秒刷新也很轻。

**数据放在别处？** 用环境变量指定，多个目录用系统分隔符隔开（Windows `;`，macOS/Linux `:`）：

```powershell
# Windows PowerShell
$env:ANTIGRAVITY_DATA_DIRS="D:\my-data\antigravity;D:\my-data\antigravity-cli"
python server.py --open
```

```bash
# macOS / Linux
ANTIGRAVITY_DATA_DIRS="$HOME/custom/antigravity" python3 server.py --open
```

设了 `ANTIGRAVITY_DATA_DIRS` 就会**完全替换**默认目录，不再是叠加。

## 费用是怎么算的

按 **Gemini Developer API 官方牌价** 估算：单价 × token 数 ÷ 1000000，缓存读取按「缓存输入价」计费。

| 模型匹配 | 输入 | 缓存读取 | 输出 | 说明 |
| --- | --- | --- | --- | --- |
| 名字含 `flash` | $0.75 | $0.075 | $3.75 | 优惠价，截至 2026-12-31 |
| 名字含 `hydrogen` / `hydro` / `pro` / `carbon` / `argon` / `neon` | $1.50 | $0.075 | $7.50 | 其余模型 |
| 都不匹配 | $1.50 | $0.075 | $7.50 | 兜底 |

单位为 **美元 / 百万 Token**。人民币按 `1 USD = 7.10 CNY` 估算。

改价格：编辑 `server.py` 顶部的 `PRICING_TIERS`；改模型匹配规则：`PRICING_MODEL_RULES`；改汇率：`USD_TO_CNY`。改完重启服务即可，前端不用动。

**没算进去的**：缓存存储费（按 Token·小时）、免费额度、Batch / Flex 折扣、税费、价格调整前的历史价差。所以标题写的是「预计」，不是账单，别拿去对账。

## 指标口径

| 指标 | 含义 |
| --- | --- |
| 新增输入 | 本次请求中未命中缓存、按输入价计费的 token |
| 缓存命中 | 命中提示缓存的 token，按缓存输入价计费，便宜约 20 倍 |
| 模型输出 | 模型生成的 token，通常是最贵的一档 |
| 累计总 Token | 新增输入 + 缓存命中 + 模型输出 |
| 命中率 | 缓存命中 ÷ (新增输入 + 缓存命中) |
| 步数 | 该会话里的模型调用次数，不是对话轮数 |
| 占比 | 当前排序/筛选后的列表内，该会话占全部会话总 Token 的比例 |

## 接口

服务本身就是一个本地 HTTP 服务，接口可以直接拿去接别的脚本：

| 路径 | 说明 |
| --- | --- |
| `GET /api/health` | 服务状态、版本、PID、端口、实际数据目录 |
| `GET /api/summary?min_ms=` | 会话汇总 + 总览 KPI + 趋势时间桶（`min_ms` 是时间下限，毫秒时间戳） |
| `GET /api/trend?min_ms=` | 只返回趋势时间桶 |
| `GET /api/conversations/<id>` | 单个会话的逐步明细 |
| `GET /api/events?min_ms=` | SSE 实时推送，约 1 秒一次 |

```bash
curl http://127.0.0.1:18920/api/health
curl "http://127.0.0.1:18920/api/trend?min_ms=0" | python -m json.tool | head -40
```

## 目录结构

```text
.
├── server.py              本地 HTTP + SSE 服务（扫描日志、聚合、估费）
├── public/
│   ├── index.html         页面结构（唯一入口）
│   ├── styles.css         全部样式
│   ├── app.js             全部前端逻辑（无框架、无构建步骤）
│   └── Google-Antigravity-Icon-Full-Color.ico
├── docs/
│   └── overview.png       README 截图
├── start.bat              Windows 一键启动
├── LICENSE                MIT
├── .gitignore
└── .gitattributes
```

前端没有打包步骤：改 `public/` 下的文件，刷新浏览器即可；改 `app.js` 或 `styles.css` 时如果怕缓存，把 `index.html` 里 `?v=` 的版本号加一。

## 常见问题

**页面一片空白 / 显示「等待同步」**
先看 `curl http://127.0.0.1:18920/api/health`，里面的 `roots` 就是实际扫描的目录。如果目录不对，检查是否装过 Antigravity、数据是否在默认位置，或用 `ANTIGRAVITY_DATA_DIRS` 指过去。

**数据一直是 0**
面板只统计「有 `.system_generated/logs/transcript.jsonl` 的会话目录」。如果 Antigravity 里确实聊过但文件不存在，说明数据目录不是默认路径。

**端口被占用**
会自动顺延并打印新端口。想固定端口就加 `--strict-port`，然后手动杀掉占用的进程。

**提示找不到 python**
装 Python 3.9+ 并勾选「Add Python to PATH」，或改用 `py -3 server.py`。

**能给别人看吗**
可以 `--host 0.0.0.0` 让局域网访问，但**没有鉴权**，会话标题会暴露给同一网络的人。不要暴露到公网。

**价格和账单对不上**
见上面的「没算进去的」。改了价目表记得重启服务。

**支持 Windows 以外的路径吗**
支持。路径用 `pathlib` 处理，`~` 会自动展开；含中文、空格的路径也能跑。

## 隐私

面板只读本机日志，只监听 `127.0.0.1`，不上传任何会话内容，也没有任何外部网络请求（唯一一次 HTTP 是启动时探测本机端口上是否已有面板）。仓库里不包含任何日志、数据库或会话数据——但也意味着，**不要把 `~/.gemini` 下的东西提交进仓库**。

## 免责声明

非官方项目，与 Google 无关。Antigravity 名称与图标归 Google 所有，此处仅用于标识兼容的数据来源。费用为按公开牌价估算的结果，仅供参考，不作为计费依据。

## English

A zero-dependency, local-only dashboard for Antigravity token usage. It reads `transcript.jsonl` files under `~/.gemini/antigravity{,-cli}/brain/`, aggregates tokens per conversation / model / time bucket, estimates cost from Gemini API list prices, and streams updates to the browser over SSE. Python 3.9+ standard library only; no build step, no telemetry, binds to `127.0.0.1` by default. Run `python3 server.py --open`.

## 许可

[MIT](LICENSE)
