# Antigravity 会话 Token 实时监控面板

本地运行的 Token 监控面板：实时查看 **Antigravity Desktop / IDE / CLI** 每个会话、每个模型、每个时间段的精确 Token 消耗（`input_tokens`、`cache_read_tokens`、`output_tokens`）。

数据只读、只监听本机，不上传任何会话内容。

## 文件结构

```text
public/
  index.html       页面结构（唯一入口）
  styles.css       全部样式
  app.js           全部前端逻辑
  Google-Antigravity-Icon-Full-Color.ico  页面图标
server.py          本地 HTTP + SSE 服务
start.bat          启动脚本
```

页面通过 `/styles.css`、`/app.js` 加载样式与脚本，`server.py` 已为这两个文件添加静态路由。

## 启动

把仓库克隆到本地任意目录（路径含中文、空格也可以），双击 [start.bat](start.bat)，或者在仓库目录里执行：

```powershell
python server.py --open
```

只依赖 Python 3.9+ 标准库，不需要 `pip install` 任何东西。

默认 `http://127.0.0.1:18920`。如果端口被占用，服务会自动顺延到下一个可用端口（18921、18922…），无需手动处理；如果面板已经在运行，再次启动只会打开浏览器，不会报 `WinError 10048`。

可选参数：

```text
--host 127.0.0.1     绑定地址（默认仅本机）
--port 18920         起始端口（自动顺延）
--strict-port        端口被占用时直接报错，不顺延
--open / --no-browser 是否自动打开浏览器
```

## 界面

- **顶部总览**：累计总 Token（含 mini sparkline 和预计费用）、对话数 / 模型步数、新增输入、缓存命中、模型输出，以及输入 / 缓存 / 输出占比条。
- **Token 趋势**：位于总览与模型分布之下、会话表格之上。
  - 三条折线：新增输入（蓝 #6b7fc0）、缓存命中（绿 #4f9c8b）、模型输出（橙 #c09a63）；
  - 支持「分布 / 累计」切换：分布看每个时间桶的用量，累计看总消耗的增长曲线；
  - 图例可点击隐藏 / 恢复单条曲线；鼠标悬停显示时间、三项数值与合计；
  - 时间桶由后端按范围自动选择：今天按小时，7 天按 6 小时，30 天按天，全部按数据跨度自动聚合。
- **模型分布**：点击模型胶囊即可只看该模型的对话，KPI 与表格同步过滤。
- **所有对话明细**：支持按标题 / 模型 / 步数 / 输入 / 缓存 / 输出 / 总 Token / 最近活跃排序；总 Token 使用柔和热度色阶，下方显示该会话的预计费用；支持复制会话 ID、导出每步明细 CSV。
- **实时**：SSE（`/api/events`）每秒推送变更；可暂停、跟随最新对话。

视觉上以近白底 + 白色卡片为主，按钮为浅色玻璃质感（半透明底 + 细边 + 顶部高光 + 轻微模糊），只在输入 / 缓存 / 输出 / 费用等对应组件上保留少量蓝、绿、橙、红点缀。

## 预计费用

面板按 **Gemini Developer API 官方定价**估算当前筛选范围（时间范围 / 搜索 / 模型过滤）的费用，并同时换算成人民币。切换范围、暂停、筛选时，顶部「累计总 Token」卡片里的预计费用会同步更新（主显示 ¥，旁边附带 $）；表格「总 Token」下方显示单会话人民币费用（悬停可看美元）。

| 模型 | 输入 | 缓存读取 | 输出 |
| --- | --- | --- | --- |
| Gemini 4 Hydrogen（`*hydrogen*`） | $1.50 | $0.075 | $7.50 |
| Gemini 3.8 Flash（`*flash*`） | $0.75 | $0.075 | $3.75 |

- 单位：美元 / 百万 Token；3.8 Flash 为 2026-12-31 前的官方优惠价。
- 人民币按 **1 USD = 7.10 CNY** 估算；改 [server.py](server.py) 顶部的 `USD_TO_CNY` 即可调整。
- 未计入缓存存储费（按 Token·小时）、免费额度、Batch/Flex 折扣和税费，所以是“预计”而非账单。
- 修改 [server.py](server.py) 顶部的 `PRICING_TIERS` 即可调整价格；`PRICING_MODEL_RULES` 控制模型名匹配（先匹配 Flash，再匹配 Hydrogen/Pro 等）。
- 价格来源：[Gemini Developer API pricing](https://ai.google.dev/gemini-api/docs/pricing)。

## 数据来源

- 默认读取 `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl` 与 `~/.gemini/antigravity-cli/brain/...`；
- 可用环境变量 `ANTIGRAVITY_DATA_DIRS` 指定目录（`;` 分隔）；
- 会话标题优先从 `conversation_summaries.db` 只读读取，失败时回退到会话的首条用户提问。

## 接口

| 路径 | 说明 |
| --- | --- |
| `GET /api/health` | 服务状态、版本、PID、端口、数据目录 |
| `GET /api/summary?min_ms=` | 会话汇总 + 总览 + Token 趋势 |
| `GET /api/trend?min_ms=` | 仅返回 Token 趋势时间桶 |
| `GET /api/conversations/<id>` | 单个会话的逐步骤明细 |
| `GET /api/events?min_ms=` | SSE 实时推送 |

## 隐私

面板只读本机的 Antigravity 日志，只监听 `127.0.0.1`，不上传任何会话内容，也没有任何外部请求。仓库里不包含任何日志、数据库或会话数据。

## 免责声明

非官方项目，与 Google 无关。Antigravity 名称与图标归 Google 所有，仅用于标识兼容的数据来源。

## 许可

[MIT](LICENSE)
