# Antigravity Token 监控

本地运行的 Antigravity 会话 Token 监控面板：把 Desktop / IDE / CLI 写在磁盘上的会话日志，汇总成每个会话、每个模型、每个时间段的 Token 消耗和预估费用。只读本地文件、只监听 `127.0.0.1`、零依赖。

![面板截图](docs/overview.png)

> 截图为旧版浅色界面，改版后默认深色，待本地重新截图更新。

## 功能

- **总览**：累计总 Token 与输入 / 缓存 / 输出构成、今日 Token 与较昨日变化、最近 1 小时用量、缓存命中率；费用只作小字估算参考（官方牌价折算，非实际支出）
- **消耗趋势**：三系列折线（直线段连接、点数自适应聚合保持稀疏），默认按费用估算、可切按 Token，分时 / 累计、仅活跃、系列显隐与均值线收在「视图」菜单
- **模型过滤**：点模型胶囊只看该模型的 KPI、趋势和表格
- **对话明细**：7 列简化表（构成条 + 命中率、0 步空会话折叠），排序、复制 ID、导出 CSV 与汇总；点击行打开详情抽屉（每步费用估算柱、上下文增长曲线、模型切换）
- **深色 / 浅色**：默认深色，顶栏可切换；主题、时间范围与趋势偏好存 localStorage
- **实时**：SSE 推送，可暂停、可跟随最新会话；`/` 聚焦搜索、`Esc` 清除/关闭抽屉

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

## 接口

| 路径 | 说明 |
| --- | --- |
| `GET /api/health` | 状态、版本、端口、实际数据目录 |
| `GET /api/summary?min_ms=` | 会话汇总 + 总览 + 趋势 + insights（今日 / 昨日 / 最近 1 小时 Token，含按模型拆分） |
| `GET /api/trend?min_ms=` | 仅趋势时间桶 |
| `GET /api/conversations/<id>` | 单会话逐步明细 |
| `GET /api/events?min_ms=` | SSE 实时推送 |

## 说明

非官方项目，与 Google 无关；Antigravity 名称与图标归 Google 所有。仓库不含任何日志或会话数据。

[MIT](LICENSE)
