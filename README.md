# Antigravity Token 监控

本地运行的 Antigravity 会话 Token 监控面板：把 Desktop / IDE / CLI 写在磁盘上的会话日志，汇总成每个会话、每个模型、每个时间段的 Token 消耗和预估费用。只读本地文件、只监听 `127.0.0.1`、零依赖。

![面板截图](docs/overview.png)

## 功能

- **总览**：预计费用（¥ / $）、总 Token 与输入 / 缓存 / 输出占比、命中率、对话数与步数
- **消耗趋势**：三系列折线，可分时 / 累计、按 Token / 按费用切换，时间桶按跨度自动聚合
- **模型过滤**：点模型胶囊只看该模型的 KPI、趋势和表格
- **对话明细**：排序、单会话费用、命中率、复制 ID、导出 CSV 与汇总
- **实时**：SSE 每秒推送，可暂停、可跟随最新会话

## 运行

需要 Python 3.9+，只用标准库，不用装任何依赖。

```bash
git clone https://github.com/Luoqiaocong/agv-token-panel.git
cd agv-token-panel
python3 server.py --open        # Windows 也可以直接双击 start.bat
```

打开 <http://127.0.0.1:18920>。端口被占用会自动顺延。

参数：`--host` 绑定地址、`--port` 起始端口、`--open / --no-browser`、`--strict-port` 不顺延。详见 `python3 server.py --help`。

## 数据来源

只读以下路径，不写不改：

```text
~/.gemini/antigravity/brain/<会话ID>/.system_generated/logs/transcript.jsonl
~/.gemini/antigravity-cli/brain/<会话ID>/.system_generated/logs/transcript.jsonl
```

数据在别处就用 `ANTIGRAVITY_DATA_DIRS` 指定（Windows 用 `;` 分隔，macOS/Linux 用 `:`），设了会替换默认目录。会话标题读自 `conversation_summaries.db`，读不到则回退首条提问。

## 费用

按 Gemini Developer API 牌价估算，美元/百万 Token：

| 模型 | 输入 | 缓存读取 | 输出 |
| --- | --- | --- | --- |
| 名字含 `flash` | 0.75 | 0.075 | 3.75 |
| 其余（`hydrogen` / `pro` 等） | 1.50 | 0.075 | 7.50 |

人民币按 7.10 折算。改价改 `server.py` 里的 `PRICING_TIERS`，改汇率改 `USD_TO_CNY`。不含缓存存储费、免费额度与折扣，所以是估算。

## 接口

| 路径 | 说明 |
| --- | --- |
| `GET /api/health` | 状态、版本、端口、实际数据目录 |
| `GET /api/summary?min_ms=` | 会话汇总 + 总览 + 趋势 |
| `GET /api/trend?min_ms=` | 仅趋势时间桶 |
| `GET /api/conversations/<id>` | 单会话逐步明细 |
| `GET /api/events?min_ms=` | SSE 实时推送 |

## 说明

非官方项目，与 Google 无关；Antigravity 名称与图标归 Google 所有。仓库不含任何日志或会话数据。

[MIT](LICENSE)
