    (() => {
      const PREFS_KEY = 'agv-panel-prefs';
      const prefs = (() => {
        try { return JSON.parse(localStorage.getItem(PREFS_KEY) || '{}'); }
        catch { return {}; }
      })();
      const pick = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);

      const state = {
        allConversations: [],
        timeFilteredConversations: [],
        filteredConversations: [],
        insights: null,
        selectedId: null,
        selectedModel: null,
        followLatest: true,
        paused: false,
        range: pick(prefs.range, ['all', 'today', '7d', '30d'], 'all'),
        search: '',
        sortCol: 5, // 最近活跃（7 列布局）
        sortDir: 'descending',
        showEmpty: false,
        eventSource: null,
        prevNumbers: new Map(),
        fingerprint: '',
        trend: null,
        trendTrim: pick(prefs.trendTrim, ['all', 'active'], 'all'),
        trendMetric: pick(prefs.trendMetric, ['cost', 'tokens'], 'cost'),
        trendMode: pick(prefs.trendMode, ['per', 'cum'], 'per'),
        series: {
          input: prefs.series?.input !== false,
          cache: prefs.series?.cache !== false,
          output: prefs.series?.output !== false,
        },
        trendSig: '',
        showAvg: prefs.showAvg !== false,
        drawerId: null,
        drawerFingerprint: '',
      };
      if (!state.series.input && !state.series.cache && !state.series.output) {
        state.series = { input: true, cache: true, output: true };
      }

      function savePrefs() {
        try {
          localStorage.setItem(PREFS_KEY, JSON.stringify({
            theme: document.documentElement.dataset.theme || 'dark',
            range: state.range,
            trendTrim: state.trendTrim,
            trendMetric: state.trendMetric,
            trendMode: state.trendMode,
            series: state.series,
            showAvg: state.showAvg,
          }));
        } catch { /* localStorage unavailable */ }
      }

      // Series colors come from CSS variables so charts follow the theme.
      const SERIES = [
        { key: 'input', label: '新增输入', varName: '--data-input' },
        { key: 'cache', label: '缓存命中', varName: '--data-cache' },
        { key: 'output', label: '模型输出', varName: '--data-output' },
      ];
      function seriesColor(series) {
        return getComputedStyle(document.documentElement)
          .getPropertyValue(series.varName).trim() || '#888';
      }

      const MODEL_DOT_COLORS = ['#3b82f6', '#10b981', '#f59e0b', '#06b6d4', '#f43f5e'];
      const RANGE_LABEL = { all: '全部', today: '今天', '7d': '近 7 天', '30d': '近 30 天' };
      const UNIT_LABEL = { hour: '按小时', '6h': '每 6 小时', '12h': '每 12 小时', day: '按天', week: '按周' };

      const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
      const fmtInt = new Intl.NumberFormat('zh-CN');
      const USD_TO_CNY = 7.10;

      const $ = (id) => document.getElementById(id);
      const table = $('conv-table');
      const tbody = $('conv-tbody');
      const tableStatus = $('table-status');

      function fmtCompact(n) {
        n = Number(n) || 0;
        if (n >= 1_000_000_000) return (n / 1_000_000_000).toFixed(2) + 'B';
        if (n >= 1_000_000) return (n / 1_000_000).toFixed(2) + 'M';
        if (n >= 10_000) return (n / 1_000).toFixed(1) + 'K';
        return fmtInt.format(Math.round(n));
      }

      function fmtCost(v) {
        v = Number(v) || 0;
        if (v >= 1000) return '$' + fmtInt.format(Math.round(v));
        if (v >= 1) return '$' + v.toFixed(2);
        if (v >= 0.01) return '$' + v.toFixed(3);
        return '$' + v.toFixed(4);
      }

      function fmtCny(v) {
        v = Number(v) || 0;
        if (v >= 1000) return '¥' + fmtInt.format(Math.round(v));
        if (v >= 1) return '¥' + v.toFixed(2);
        if (v >= 0.01) return '¥' + v.toFixed(3);
        return '¥' + v.toFixed(4);
      }

      function fmtPct(ratio) {
        return (ratio * 100).toFixed(1) + '%';
      }

      function fmtRelative(ms) {
        if (!ms) return '-';
        const diff = Math.max(0, Date.now() - ms);
        const s = Math.floor(diff / 1000);
        if (s < 15) return '刚刚';
        if (s < 60) return `${s} 秒前`;
        const m = Math.floor(s / 60);
        if (m < 60) return `${m} 分钟前`;
        const h = Math.floor(m / 60);
        if (h < 24) return `${h} 小时前`;
        const d = Math.floor(h / 24);
        return `${d} 天前`;
      }

      function modelDotColor(name) {
        let hash = 0;
        for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
        return MODEL_DOT_COLORS[hash % MODEL_DOT_COLORS.length];
      }

      function shortModelName(name) {
        if (!name || name === '-') return '-';
        return name.replace(/^gemini-/i, '');
      }

      function flashIfChanged(el, key, newVal) {
        const had = state.prevNumbers.has(key);
        const oldVal = state.prevNumbers.get(key);
        state.prevNumbers.set(key, newVal);
        if (had && oldVal !== newVal && el) {
          el.classList.remove('flash-update');
          void el.offsetWidth;
          el.classList.add('flash-update');
        }
      }

      function setLiveBadge(mode, text) {
        const badge = $('live-badge');
        badge.classList.remove('paused', 'error');
        if (mode === 'paused') badge.classList.add('paused');
        if (mode === 'error') badge.classList.add('error');
        $('live-text').textContent = text;
      }

      function getRangeMinMs() {
        const now = Date.now();
        if (state.range === 'today') {
          const d = new Date();
          d.setHours(0, 0, 0, 0);
          return d.getTime();
        }
        if (state.range === '7d') return now - 7 * 86400 * 1000;
        if (state.range === '30d') return now - 30 * 86400 * 1000;
        return 0;
      }

      /* ------------------------------ 估算单价加权（供趋势按费用切换使用） ------------------------------ */
      function getEffectiveRatesCnyPerToken() {
        const list = state.filteredConversations;
        const inp = list.reduce((a, c) => a + c.input_tokens, 0);
        const cache = list.reduce((a, c) => a + c.cache_read_tokens, 0);
        const out = list.reduce((a, c) => a + c.output_tokens, 0);
        const totalCny = list.reduce((a, c) => {
          if (typeof c.estimated_cost_cny === 'number') return a + c.estimated_cost_cny;
          return a + (Number(c.estimated_cost_usd) || 0) * USD_TO_CNY;
        }, 0);

        const baseInp = (1.50 * USD_TO_CNY) / 1_000_000;
        const baseCache = (0.075 * USD_TO_CNY) / 1_000_000;
        const baseOut = (7.50 * USD_TO_CNY) / 1_000_000;
        const baseSum = inp * baseInp + cache * baseCache + out * baseOut;

        if (totalCny > 0 && baseSum > 0) {
          const scale = totalCny / baseSum;
          return { input: baseInp * scale, cache: baseCache * scale, output: baseOut * scale };
        }
        return { input: baseInp, cache: baseCache, output: baseOut };
      }

      /* ------------------------------ 过滤与 KPI 渲染 ------------------------------ */
      function filterConversations() {
        const q = state.search.trim().toLowerCase();
        state.timeFilteredConversations = state.allConversations.filter((c) => {
          if (!q) return true;
          return (
            (c.title || '').toLowerCase().includes(q) ||
            (c.id || '').toLowerCase().includes(q) ||
            (c.primary_model || '').toLowerCase().includes(q) ||
            (c.workspace || '').toLowerCase().includes(q)
          );
        });

        if (state.selectedModel) {
          state.filteredConversations = state.timeFilteredConversations.filter((c) =>
            Object.prototype.hasOwnProperty.call(c.models || {}, state.selectedModel)
          );
        } else {
          state.filteredConversations = state.timeFilteredConversations;
        }
      }

      function renderOverview() {
        const list = state.filteredConversations;
        const inp = list.reduce((a, c) => a + c.input_tokens, 0);
        const cache = list.reduce((a, c) => a + c.cache_read_tokens, 0);
        const out = list.reduce((a, c) => a + c.output_tokens, 0);
        const steps = list.reduce((a, c) => a + c.steps_count, 0);
        const total = inp + cache + out;
        const promptAll = inp + cache;
        const cacheRate = promptAll > 0 ? cache / promptAll : 0;

        $('scope-label').textContent = state.selectedModel
          ? `${RANGE_LABEL[state.range] || '全部'} · ${state.selectedModel}`
          : (RANGE_LABEL[state.range] || '全部');

        $('kpi-total').textContent = fmtCompact(total);
        $('kpi-total').title = fmtInt.format(total);
        flashIfChanged($('kpi-total'), 'kpi-total', total);
        $('kpi-conv-steps').textContent = `${fmtInt.format(list.length)} 对话 · ${fmtInt.format(steps)} 步`;

        // Estimated money is a secondary reference only (list-price
        // conversion, not actual spend on a subscription).
        const costCny = list.reduce((a, c) => {
          if (typeof c.estimated_cost_cny === 'number') return a + c.estimated_cost_cny;
          return a + (Number(c.estimated_cost_usd) || 0) * USD_TO_CNY;
        }, 0);
        $('kpi-cost-ref').textContent = `≈ ${fmtCny(costCny)} 估算`;

        const widths = total > 0
          ? [(inp / total) * 100, (cache / total) * 100, (out / total) * 100]
          : [0, 0, 0];
        $('bar-input').style.width = widths[0].toFixed(2) + '%';
        $('bar-cache').style.width = widths[1].toFixed(2) + '%';
        $('bar-output').style.width = widths[2].toFixed(2) + '%';
        $('kpi-input').textContent = fmtCompact(inp);
        $('kpi-input').title = `${fmtInt.format(inp)}（占 ${total > 0 ? fmtPct(inp / total) : '0.0%'}）`;
        $('kpi-cache').textContent = fmtCompact(cache);
        $('kpi-cache').title = `${fmtInt.format(cache)}（占 ${total > 0 ? fmtPct(cache / total) : '0.0%'}）`;
        $('kpi-output').textContent = fmtCompact(out);
        $('kpi-output').title = `${fmtInt.format(out)}（占 ${total > 0 ? fmtPct(out / total) : '0.0%'}）`;

        $('kpi-cache-rate').textContent = promptAll > 0 ? fmtPct(cacheRate) : '-';
        flashIfChanged($('kpi-cache-rate'), 'kpi-cache-rate', Math.round(cacheRate * 1000));
        $('kpi-cache-detail').textContent =
          `缓存 ${fmtCompact(cache)} / 输入侧 ${fmtCompact(promptAll)}`;

        renderInsights();
        renderModels();
      }

      // Today / yesterday / last-hour facts from the server. Independent of
      // the range filter; follows the model filter via insights.by_model.
      function renderInsights() {
        const ins = state.insights;
        const src = !ins
          ? null
          : state.selectedModel
            ? (ins.by_model?.[state.selectedModel] || null)
            : ins;
        const today = src?.today || { tokens: 0, steps: 0 };
        const yesterday = src?.yesterday || { tokens: 0, steps: 0 };
        const lastHour = src?.last_hour || { tokens: 0, steps: 0 };

        $('kpi-today').textContent = fmtCompact(today.tokens);
        $('kpi-today').title = fmtInt.format(today.tokens);
        flashIfChanged($('kpi-today'), 'kpi-today', today.tokens);
        $('kpi-today-steps').textContent = `${fmtInt.format(today.steps)} 步`;

        const deltaEl = $('kpi-today-delta');
        if (!ins) {
          deltaEl.textContent = '较昨日 -';
          deltaEl.className = '';
        } else if (yesterday.tokens > 0) {
          const ratio = (today.tokens - yesterday.tokens) / yesterday.tokens;
          const arrow = ratio > 0.005 ? '▲' : ratio < -0.005 ? '▼' : '·';
          deltaEl.textContent =
            `较昨日 ${arrow} ${fmtPct(Math.abs(ratio))}（昨日 ${fmtCompact(yesterday.tokens)}）`;
          deltaEl.className = ratio > 0.005 ? 'delta-up' : ratio < -0.005 ? 'delta-down' : '';
        } else {
          deltaEl.textContent = today.tokens > 0 ? '昨日无用量' : '较昨日 -';
          deltaEl.className = '';
        }

        $('kpi-last-hour').textContent = fmtCompact(lastHour.tokens);
        $('kpi-last-hour').title = fmtInt.format(lastHour.tokens);
        flashIfChanged($('kpi-last-hour'), 'kpi-last-hour', lastHour.tokens);
        $('kpi-last-hour-steps').textContent = `${fmtInt.format(lastHour.steps)} 步`;
      }

      function renderModels() {
        const byModel = new Map();
        for (const c of state.timeFilteredConversations) {
          for (const [m, stats] of Object.entries(c.models || {})) {
            const cur = byModel.get(m) || { total: 0, steps: 0 };
            cur.total += stats.total;
            cur.steps += stats.steps;
            byModel.set(m, cur);
          }
        }

        const wrap = $('models-list');
        wrap.replaceChildren();
        const sorted = [...byModel.entries()].sort((a, b) => b[1].total - a[1].total);

        if (!sorted.length) {
          const empty = document.createElement('span');
          empty.className = 'panel-sub';
          empty.textContent = '暂无模型记录';
          wrap.appendChild(empty);
          return;
        }

        for (const [model, stats] of sorted) {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'model-chip';
          chip.style.setProperty('--chip-color', modelDotColor(model));
          const pressed = state.selectedModel === model;
          chip.setAttribute('aria-pressed', String(pressed));
          chip.title = pressed ? '点击取消模型过滤' : `仅查看 ${model}`;

          const dot = document.createElement('span');
          dot.className = 'model-dot';
          dot.setAttribute('aria-hidden', 'true');

          const nm = document.createElement('span');
          nm.className = 'name';
          nm.textContent = model;

          const val = document.createElement('span');
          val.className = 'val';
          val.textContent = `${fmtCompact(stats.total)} · ${stats.steps}步`;

          chip.append(dot, nm, val);
          chip.addEventListener('click', () => {
            state.selectedModel = state.selectedModel === model ? null : model;
            filterConversations();
            renderOverview();
            renderTable();
          });
          wrap.appendChild(chip);
        }

        if (state.selectedModel) {
          const clearBtn = document.createElement('button');
          clearBtn.type = 'button';
          clearBtn.className = 'filter-clear-link';
          clearBtn.textContent = '清除过滤';
          clearBtn.addEventListener('click', () => {
            state.selectedModel = null;
            filterConversations();
            renderOverview();
            renderTable();
          });
          wrap.appendChild(clearBtn);
        }
      }

      /* ------------------------------ 趋势图（防零值穿底 + 活跃时段折叠 + 峰值锚点 & 均线） ------------------------------ */
      function niceMax(value) {
        if (!value || value <= 0) return 1;
        const exponent = Math.floor(Math.log10(value));
        const base = Math.pow(10, exponent);
        const norm = value / base;
        const steps = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
        const step = steps.find((s) => norm <= s) || 10;
        return step * base;
      }

      function axisTimeLabel(ms, unit, spanMs) {
        const d = new Date(ms);
        const md = `${d.getMonth() + 1}/${d.getDate()}`;
        if (unit === 'day' || unit === 'week') return md;
        const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        return spanMs > 36 * 3600 * 1000 ? `${md} ${hm}` : hm;
      }

      function fullTimeLabel(ms, unit) {
        const d = new Date(ms);
        const md = `${d.getMonth() + 1}/${d.getDate()}`;
        if (unit === 'day' || unit === 'week') return `${d.getFullYear()}/${md}`;
        return `${md} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      }

      function chartPoints() {
        let raw = (state.trend && state.trend.points) || [];

        // 仅活跃时段模式：折叠前置连续为 0 的空白时间点（保留第一个活跃点前一个 0 点作起步基准）
        if (state.trendTrim === 'active' && raw.length > 2) {
          const firstActiveIdx = raw.findIndex((p) => (Number(p.total) || 0) > 0);
          if (firstActiveIdx > 1) {
            raw = raw.slice(firstActiveIdx - 1);
          }
        }

        // Keep the line sparse: merge neighbouring buckets until <= 32 points.
        if (raw.length > 32) {
          const group = Math.ceil(raw.length / 32);
          const merged = [];
          for (let i = 0; i < raw.length; i += group) {
            const slice = raw.slice(i, i + group);
            merged.push({
              t: slice[0].t,
              input: slice.reduce((a, p) => a + (Number(p.input) || 0), 0),
              cache: slice.reduce((a, p) => a + (Number(p.cache) || 0), 0),
              output: slice.reduce((a, p) => a + (Number(p.output) || 0), 0),
              total: slice.reduce((a, p) => a + (Number(p.total) || 0), 0),
              steps: slice.reduce((a, p) => a + (Number(p.steps) || 0), 0),
            });
          }
          raw = merged;
        }

        const isCost = state.trendMetric === 'cost';
        const rates = isCost ? getEffectiveRatesCnyPerToken() : { input: 1, cache: 1, output: 1 };

        const mapped = raw.map((p) => {
          const iVal = (Number(p.input) || 0) * rates.input;
          const cVal = (Number(p.cache) || 0) * rates.cache;
          const oVal = (Number(p.output) || 0) * rates.output;
          return {
            t: p.t,
            input: iVal,
            cache: cVal,
            output: oVal,
            total: iVal + cVal + oVal,
            steps: p.steps,
          };
        });

        if (state.trendMode !== 'cum') return mapped;
        let ci = 0, cc = 0, co = 0, ct = 0;
        return mapped.map((p) => {
          ci += p.input;
          cc += p.cache;
          co += p.output;
          ct += p.total;
          return { t: p.t, input: ci, cache: cc, output: co, total: ct, steps: p.steps };
        });
      }

      function fmtChartVal(v) {
        return state.trendMetric === 'cost' ? fmtCny(v) : fmtCompact(v);
      }

      function fmtTooltipVal(v) {
        return state.trendMetric === 'cost' ? fmtCny(v) : fmtInt.format(Math.round(v));
      }

      // Straight segments between real data points (no spline smoothing,
      // which invents peaks between buckets).
      function lineSegments(pts) {
        return pts.slice(1).map((pt) => ` L${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join('');
      }

      function renderTrend(force = false) {
        const host = $('trend-chart');
        const points = chartPoints();
        const width = Math.max(320, host.clientWidth || 900);
        const height = width < 640 ? 210 : 254;
        const unit = (state.trend && state.trend.granularity) || 'hour';
        const sig = [
          state.fingerprint,
          state.trendTrim,
          state.trendMetric,
          state.trendMode,
          state.showAvg,
          document.documentElement.dataset.theme,
          SERIES.filter((s) => state.series[s.key]).map((s) => s.key).join(','),
          width,
          points.length,
        ].join('|');

        $('trend-unit').textContent = UNIT_LABEL[unit] || '按小时';
        const visible = SERIES.filter((s) => state.series[s.key]);

        const peakVisible = points.reduce((m, p) => {
          const rowMax = visible.reduce((rm, s) => Math.max(rm, Number(p[s.key]) || 0), 0);
          return Math.max(m, rowMax);
        }, 0);

        const statLabel = state.trendMode === 'cum' ? '累计峰值' : '单点峰值';
        const metricLabel = state.trendMetric === 'cost' ? '费用估算视图（牌价折算）' : 'Token 吞吐视图';
        $('trend-sub').textContent = `${RANGE_LABEL[state.range] || '全部'} · ${metricLabel} · ${points.length} 个时间点 · ${statLabel} ${fmtChartVal(peakVisible)}`;

        if (!points.length) {
          host.innerHTML = '<div class="chart-empty">暂无趋势数据，等待会话产生记录…</div>';
          $('chart-tooltip').hidden = true;
          state.trendSig = '';
          return;
        }
        if (!force && sig === state.trendSig) return;
        state.trendSig = sig;

        const pad = { l: 58, r: 22, t: 26, b: 28 };
        const plotW = width - pad.l - pad.r;
        const plotH = height - pad.t - pad.b;
        const baseY = height - pad.b;
        const n = points.length;
        const spanMs = n > 1 ? points[n - 1].t - points[0].t : 0;
        const yMax = niceMax(Math.max(peakVisible, state.trendMetric === 'cost' ? 0.01 : 1));
        const x = (i) => (n === 1 ? pad.l + plotW / 2 : pad.l + (i / (n - 1)) * plotW);
        const y = (v) => pad.t + (1 - (Number(v) || 0) / yMax) * plotH;

        let svg = `<svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="presentation">`;
        svg += `<defs>
          <linearGradient id="area-grad-primary" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${seriesColor(SERIES.find((x) => x.key === (state.trendMetric === 'cost' ? 'input' : 'cache')))}" stop-opacity="0.10"></stop>
            <stop offset="100%" stop-color="${seriesColor(SERIES.find((x) => x.key === (state.trendMetric === 'cost' ? 'input' : 'cache')))}" stop-opacity="0.0"></stop>
          </linearGradient>
        </defs>`;

        const ticks = 4;
        for (let ti = 0; ti <= ticks; ti++) {
          const value = (yMax * ti) / ticks;
          const yy = y(value);
          svg += `<line class="${ti === 0 ? 'chart-baseline' : 'chart-grid'}" x1="${pad.l}" y1="${yy.toFixed(1)}" x2="${width - pad.r}" y2="${yy.toFixed(1)}"></line>`;
          svg += `<text class="chart-label" x="${pad.l - 9}" y="${(yy + 3.5).toFixed(1)}" text-anchor="end">${fmtChartVal(value)}</text>`;
        }

        // 主导系列面积填充与均值虚线
        const dominantKey = state.trendMetric === 'cost'
          ? (state.series.input ? 'input' : (visible[0]?.key || 'input'))
          : (state.series.cache ? 'cache' : (visible[0]?.key || 'cache'));

        if (n > 1 && visible.some((s) => s.key === dominantKey)) {
          const domPts = points.map((p, i) => ({ x: x(i), y: y(p[dominantKey]) }));
          svg += `<path fill="url(#area-grad-primary)" d="M${domPts[0].x.toFixed(1)},${baseY} L${domPts[0].x.toFixed(1)},${domPts[0].y.toFixed(1)}${lineSegments(domPts)} L${domPts[n - 1].x.toFixed(1)},${baseY} Z"></path>`;

          if (state.trendMode === 'per' && state.showAvg) {
            const avgVal = points.reduce((acc, p) => acc + (Number(p[dominantKey]) || 0), 0) / n;
            if (avgVal > 0) {
              const avgY = y(avgVal);
              svg += `<line class="chart-avg" x1="${pad.l}" y1="${avgY.toFixed(1)}" x2="${width - pad.r}" y2="${avgY.toFixed(1)}"></line>`;
              svg += `<text class="chart-avg-label" x="${width - pad.r}" y="${(avgY - 5).toFixed(1)}" text-anchor="end">均值 ${fmtChartVal(avgVal)}</text>`;
            }
          }
        }

        const maxLabels = Math.max(2, Math.floor(plotW / 110));
        const step = Math.max(1, Math.ceil(n / maxLabels));
        const labelIdx = [];
        for (let i = 0; i < n; i += step) labelIdx.push(i);
        if (labelIdx[labelIdx.length - 1] !== n - 1) {
          // Drop the previous label if the final one would crowd it.
          if (n - 1 - labelIdx[labelIdx.length - 1] < step * 0.7 && labelIdx.length > 1) {
            labelIdx.pop();
          }
          labelIdx.push(n - 1);
        }
        for (const i of labelIdx) {
          const anchor = i === 0 ? 'start' : (i === n - 1 ? 'end' : 'middle');
          svg += `<text class="chart-label" x="${x(i).toFixed(1)}" y="${height - 8}" text-anchor="${anchor}">${axisTimeLabel(points[i].t, unit, spanMs)}</text>`;
        }

        for (const s of visible) {
          const pts = points.map((p, i) => ({ x: x(i), y: y(p[s.key]) }));
          const d = `M${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}${lineSegments(pts)}`;
          svg += `<path class="chart-line" d="${d}" stroke="${seriesColor(s)}" fill="none"></path>`;
          const last = pts[pts.length - 1];
          svg += `<circle cx="${last.x.toFixed(1)}" cy="${last.y.toFixed(1)}" r="2.6" fill="${seriesColor(s)}"></circle>`;
        }

        // 全局最高峰值锚点小气泡
        let maxIdx = -1;
        let maxVal = 0;
        let maxColor = seriesColor(SERIES[0]);
        points.forEach((p, idx) => {
          for (const s of visible) {
            const v = Number(p[s.key]) || 0;
            if (v > maxVal) {
              maxVal = v;
              maxIdx = idx;
              maxColor = seriesColor(s);
            }
          }
        });

        if (maxIdx >= 0 && maxVal > 0) {
          const px = x(maxIdx);
          const py = y(maxVal);
          const tagText = `峰值 ${fmtChartVal(maxVal)} · ${axisTimeLabel(points[maxIdx].t, unit, spanMs)}`;
          const boxW = Math.max(76, tagText.length * 6.4 + 26);
          const boxH = 18;
          const bx = Math.max(pad.l, Math.min(width - pad.r - boxW, px - boxW / 2));
          const by = Math.max(2, py - boxH - 8);
          svg += `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="4" fill="${maxColor}" stroke="var(--surface)" stroke-width="1.8"></circle>`;
          svg += `<rect class="peak-tag-bg" x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${boxW}" height="${boxH}" rx="4"></rect>`;
          svg += `<text class="peak-tag-text" x="${(bx + boxW / 2).toFixed(1)}" y="${(by + 12.2).toFixed(1)}" text-anchor="middle">${tagText}</text>`;
        }

        svg += `<g class="chart-hover" opacity="0">
          <line class="chart-crosshair" y1="${pad.t}" y2="${baseY}"></line>
          ${visible.map((s) => `<circle class="chart-hover-dot" r="3.5" stroke="${seriesColor(s)}" data-key="${s.key}"></circle>`).join('')}
        </g>`;
        svg += `<rect class="chart-hit" x="${pad.l}" y="${pad.t}" width="${Math.max(1, plotW)}" height="${plotH}" fill="transparent"></rect>`;
        svg += '</svg>';

        host.innerHTML = svg;
        wireChartHover(host, points, x, y, pad, width, unit);
        $('chart-tooltip').hidden = true;
      }

      function wireChartHover(host, points, x, y, pad, width, unit) {
        const svgEl = host.querySelector('svg');
        if (!svgEl) return;
        const hover = svgEl.querySelector('.chart-hover');
        const crosshair = hover.querySelector('.chart-crosshair');
        const dots = [...hover.querySelectorAll('.chart-hover-dot')];
        const tooltip = $('chart-tooltip');
        const n = points.length;

        const hide = () => {
          hover.setAttribute('opacity', '0');
          tooltip.hidden = true;
        };

        const move = (event) => {
          const rect = svgEl.getBoundingClientRect();
          if (!rect.width || !n) return;
          const px = ((event.clientX - rect.left) / rect.width) * width;
          const plotW = width - pad.l - pad.r;
          let idx = n === 1 ? 0 : Math.round(((px - pad.l) / plotW) * (n - 1));
          idx = Math.max(0, Math.min(n - 1, idx));

          const point = points[idx];
          hover.setAttribute('opacity', '1');
          crosshair.setAttribute('x1', x(idx).toFixed(1));
          crosshair.setAttribute('x2', x(idx).toFixed(1));
          for (const dot of dots) {
            const key = dot.dataset.key;
            dot.setAttribute('cx', x(idx).toFixed(1));
            dot.setAttribute('cy', y(point[key]).toFixed(1));
          }

          const rows = SERIES.filter((s) => state.series[s.key]).map((s) => `
            <div class="tt-row"><i style="background:${seriesColor(s)}"></i><span>${s.label}</span><b>${fmtTooltipVal(point[s.key])}</b></div>
          `).join('');
          tooltip.innerHTML = `
            <div class="tt-time">${fullTimeLabel(point.t, unit)}</div>
            ${rows}
            <div class="tt-row tt-total"><span>合计</span><b>${fmtTooltipVal(point.total)}</b></div>
          `;
          tooltip.hidden = false;

          const left = Math.max(115, Math.min(window.innerWidth - 115, event.clientX));
          const below = event.clientY < 150;
          const top = below ? event.clientY + 18 : event.clientY - 12;
          tooltip.classList.toggle('below', below);
          tooltip.style.left = left + 'px';
          tooltip.style.top = top + 'px';
        };

        host.addEventListener('pointermove', move);
        host.addEventListener('pointerdown', move);
        host.addEventListener('pointerleave', hide);
      }

      /* ------------------------------ 明细表渲染（含命中率双色微条与防单条假红预警） ------------------------------ */
      function makeCell(text, value, className) {
        const td = document.createElement('td');
        if (className) td.className = className;
        if (value !== undefined && value !== null) td.dataset.value = String(value);
        td.textContent = text;
        return td;
      }

      async function copyConversationId(id, btn) {
        try {
          await navigator.clipboard.writeText(id);
          const orig = btn.textContent;
          btn.textContent = '已复制';
          setTimeout(() => { btn.textContent = orig; }, 1100);
        } catch {
          // ignore
        }
      }

      function csvEscape(v) {
        const s = String(v ?? '');
        if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
        return s;
      }

      async function exportConversationCsv(id, btn) {
        const orig = btn.textContent;
        btn.textContent = '导出中';
        try {
          const res = await fetch(`/api/conversations/${encodeURIComponent(id)}`);
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const data = await res.json();
          const conv = data.conversation;
          const lines = [
            ['会话ID', '标题', '步索引', '时间', '模型', '新增输入(input_tokens)', '缓存命中(cache_read_tokens)', '输出(output_tokens)', '单步总计(total_tokens)', '工具调用'].join(','),
          ];
          for (const s of conv.steps || []) {
            lines.push([
              csvEscape(conv.id),
              csvEscape(conv.title),
              csvEscape(s.step_index ?? ''),
              csvEscape(s.created_at),
              csvEscape(s.model),
              csvEscape(s.input_tokens),
              csvEscape(s.cache_read_tokens),
              csvEscape(s.output_tokens),
              csvEscape(s.total_tokens),
              csvEscape((s.tools || []).join('; ')),
            ].join(','));
          }
          const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `antigravity-tokens-${id.slice(0, 8)}.csv`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          URL.revokeObjectURL(url);
          btn.textContent = '已导出';
        } catch {
          btn.textContent = '失败';
        } finally {
          setTimeout(() => { btn.textContent = orig; }, 1200);
        }
      }

      function syncRow(tr, c, sumAllTokens, totalRowCount) {
        tr.dataset.convId = c.id;
        tr.classList.toggle('selected', c.id === state.selectedId);
        tr.setAttribute('aria-label', `查看会话详情：${c.title || c.id}`);

        const isLive = Date.now() - c.updated_ms < 30_000;
        if (tr.cells.length === 0) {
          const tdTitle = document.createElement('td');
          const titleDiv = document.createElement('div');
          titleDiv.className = 'conv-title';
          const metaDiv = document.createElement('div');
          metaDiv.className = 'conv-meta';
          tdTitle.append(titleDiv, metaDiv);

          // 构成列：迷你堆叠条（输入/缓存/输出）+ 命中率
          const tdComp = document.createElement('td');
          tdComp.className = 'num';
          const compWrap = document.createElement('div');
          compWrap.className = 'comp-cell-wrap';
          const compBar = document.createElement('div');
          compBar.className = 'comp-bar';
          compBar.setAttribute('aria-hidden', 'true');
          for (const cls of ['seg seg-input', 'seg seg-cache', 'seg seg-output']) {
            const seg = document.createElement('div');
            seg.className = cls;
            compBar.appendChild(seg);
          }
          const compHit = document.createElement('span');
          compHit.className = 'comp-hit';
          compWrap.append(compBar, compHit);
          tdComp.appendChild(compWrap);

          // 总 Token 列
          const tdTotal = document.createElement('td');
          tdTotal.className = 'num';
          const wrapTotal = document.createElement('div');
          wrapTotal.className = 'total-cell-wrap';
          const totalNum = document.createElement('span');
          totalNum.className = 'total-num';
          const track = document.createElement('div');
          track.className = 'share-track';
          const fill = document.createElement('div');
          fill.className = 'share-fill';
          track.appendChild(fill);
          const costSpan = document.createElement('div');
          costSpan.className = 'row-cost';
          wrapTotal.append(totalNum, track, costSpan);
          tdTotal.appendChild(wrapTotal);

          // 操作列（hover / focus 时显形，键盘可达）
          const tdActions = document.createElement('td');
          tdActions.className = 'col-actions';
          const wrap = document.createElement('div');
          wrap.className = 'row-actions';
          const copyBtn = document.createElement('button');
          copyBtn.type = 'button';
          copyBtn.className = 'row-btn';
          copyBtn.textContent = '复制 ID';
          copyBtn.title = '复制完整会话 ID';
          copyBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            copyConversationId(tr.dataset.convId, copyBtn);
          });

          const expBtn = document.createElement('button');
          expBtn.type = 'button';
          expBtn.className = 'row-btn';
          expBtn.textContent = '导出明细';
          expBtn.title = '导出该会话每步 Token 明细 CSV';
          expBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            exportConversationCsv(tr.dataset.convId, expBtn);
          });

          wrap.append(copyBtn, expBtn);
          tdActions.appendChild(wrap);

          tr.append(
            tdTitle,
            makeCell('', '', 'model-text'),
            makeCell('', 0, 'num'),
            tdComp,
            tdTotal,
            makeCell('', 0, 'num'),
            tdActions
          );
        }

        const tdTitle = tr.cells[0];
        tdTitle.dataset.value = c.title || c.id;
        tdTitle.firstElementChild.textContent = c.title || c.id;
        tdTitle.firstElementChild.title = `${c.title}
ID: ${c.id}`;
        const metaDiv = tdTitle.lastElementChild;
        metaDiv.replaceChildren();
        const idSpan = document.createElement('span');
        idSpan.className = 'meta-tag';
        idSpan.textContent = c.id.slice(0, 8);
        const srcSpan = document.createElement('span');
        srcSpan.className = 'meta-tag';
        srcSpan.textContent = c.source;
        metaDiv.append(idSpan, srcSpan);
        if (isLive) {
          const liveSpan = document.createElement('span');
          liveSpan.className = 'tag-live';
          liveSpan.textContent = 'LIVE';
          metaDiv.appendChild(liveSpan);
        }

        tr.cells[1].textContent = shortModelName(c.primary_model);
        tr.cells[1].title = c.primary_model || '';
        tr.cells[1].dataset.value = c.primary_model || '-';

        tr.cells[2].textContent = fmtInt.format(c.steps_count);
        tr.cells[2].dataset.value = String(c.steps_count);
        flashIfChanged(tr.cells[2], `row-steps-${c.id}`, c.steps_count);

        // 构成 + 命中率（按命中率排序）
        const tdComp = tr.cells[3];
        const promptSum = (c.input_tokens || 0) + (c.cache_read_tokens || 0);
        const hitRate = promptSum > 0 ? (c.cache_read_tokens || 0) / promptSum : 0;
        const totalTok = c.total_tokens || 0;
        const segs = tdComp.querySelectorAll('.comp-bar .seg');
        const parts = [c.input_tokens || 0, c.cache_read_tokens || 0, c.output_tokens || 0];
        segs.forEach((seg, i) => {
          seg.style.width = totalTok > 0 ? ((parts[i] / totalTok) * 100).toFixed(1) + '%' : '0%';
        });
        const compHit = tdComp.querySelector('.comp-hit');
        compHit.replaceChildren();
        if (promptSum > 0) {
          compHit.append('命中 ');
          const b = document.createElement('b');
          b.textContent = fmtPct(hitRate);
          b.classList.toggle('is-low', hitRate < 0.60);
          compHit.appendChild(b);
        } else {
          compHit.textContent = '-';
        }
        tdComp.dataset.value = String(hitRate);
        tdComp.title =
          `新增输入 ${fmtInt.format(parts[0])} · 缓存命中 ${fmtInt.format(parts[1])}` +
          ` · 输出 ${fmtInt.format(parts[2])} · 命中率 ${fmtPct(hitRate)}`;

        // 总 Token 与占比（费用仅小字估算参考）
        const tdTotal = tr.cells[4];
        const shareRatio = sumAllTokens > 0 ? Math.min(1, totalTok / sumAllTokens) : 0;
        const isHeavy = totalRowCount >= 2 && shareRatio >= 0.45;
        const totalNum = tdTotal.querySelector('.total-num');
        totalNum.textContent = fmtCompact(totalTok);
        totalNum.classList.toggle('is-heavy', isHeavy);
        tdTotal.title = `总计 ${fmtInt.format(totalTok)}（占当前列表 ${fmtPct(shareRatio)}）`;
        tdTotal.dataset.value = String(totalTok);
        flashIfChanged(totalNum, `row-total-${c.id}`, totalTok);

        const fillEl = tdTotal.querySelector('.share-fill');
        if (fillEl) {
          fillEl.style.width = `${Math.max(shareRatio > 0 ? 4 : 0, shareRatio * 100).toFixed(1)}%`;
          fillEl.classList.toggle('is-heavy', isHeavy);
        }

        const costEl = tdTotal.querySelector('.row-cost');
        if (costEl) {
          const hasCost = typeof c.estimated_cost_usd === 'number';
          const cny = typeof c.estimated_cost_cny === 'number'
            ? c.estimated_cost_cny
            : (Number(c.estimated_cost_usd) || 0) * USD_TO_CNY;
          costEl.textContent = hasCost ? `≈ ${fmtCny(cny)} 估算 · ${fmtPct(shareRatio)}` : fmtPct(shareRatio);
          costEl.title = '按官方牌价折算的估算参考，非实际支出';
        }

        tr.cells[5].textContent = fmtRelative(c.updated_ms);
        tr.cells[5].title = c.updated_at || '';
        tr.cells[5].dataset.value = String(c.updated_ms);
      }

      function sortRows(rows, index, type, direction) {
        const factor = direction === 'ascending' ? 1 : -1;
        const decorated = rows.map((row) => {
          const cell = row.cells[index];
          const raw = cell.dataset.value ?? cell.textContent.trim();
          return { row, val: type === 'number' ? Number(raw) || 0 : raw };
        });
        decorated.sort((a, b) =>
          factor * (type === 'number' ? a.val - b.val : collator.compare(a.val, b.val))
        );
        return decorated.map((d) => d.row);
      }

      function reorderRows(container, orderedRows) {
        const canMoveBefore = typeof container.moveBefore === 'function';
        for (const row of orderedRows) {
          if (canMoveBefore) container.moveBefore(row, null);
          else container.appendChild(row);
        }
      }

      function applyCurrentSort(announce = false) {
        const headers = table.tHead.rows[0].cells;
        const th = headers[state.sortCol];
        if (!th || !th.dataset.type) return;
        const dataRows = [...tbody.rows].filter((tr) => tr.dataset.convId);
        if (!dataRows.length) return;
        for (const h of headers) h.removeAttribute('aria-sort');
        th.setAttribute('aria-sort', state.sortDir);

        const rows = sortRows(dataRows, state.sortCol, th.dataset.type, state.sortDir);
        const run = () => {
          reorderRows(tbody, rows);
          const fold = tbody.querySelector('.fold-row');
          if (fold) tbody.appendChild(fold);
        };
        if (announce && typeof table.startViewTransition === 'function') {
          table.startViewTransition(run);
        } else {
          run();
        }
        if (announce) {
          const label = th.querySelector('span')?.textContent || '';
          tableStatus.textContent = `已按 ${label} ${state.sortDir === 'ascending' ? '升序' : '降序'}排列，共 ${rows.length} 行`;
        }
      }

      function sortBy(button) {
        const th = button.closest('th');
        const sameCol = th.cellIndex === state.sortCol;
        state.sortDir = sameCol
          ? (th.getAttribute('aria-sort') === 'ascending' ? 'descending' : 'ascending')
          : 'ascending';
        state.sortCol = th.cellIndex;
        applyCurrentSort(true);
      }

      function renderTable() {
        const existing = new Map();
        for (const tr of [...tbody.rows]) {
          if (tr.dataset.convId) existing.set(tr.dataset.convId, tr);
        }

        const visible = state.filteredConversations.filter(
          (c) => state.showEmpty || c.steps_count > 0
        );
        const emptyCount = state.filteredConversations.length - visible.length;
        const nextIds = new Set(visible.map((c) => c.id));
        for (const [id, tr] of existing.entries()) {
          if (!nextIds.has(id)) tr.remove();
        }
        for (const stale of tbody.querySelectorAll('.empty-row, .fold-row')) stale.remove();

        if (!state.filteredConversations.length) {
          for (const tr of [...tbody.rows]) tr.remove();
          const emptyTr = document.createElement('tr');
          emptyTr.className = 'empty-row';
          const td = document.createElement('td');
          td.colSpan = 7;
          const msg = document.createElement('div');
          msg.className = 'empty-state';
          msg.textContent = state.allConversations.length
            ? '没有匹配当前筛选条件的对话'
            : '还没有扫描到会话记录，等待 Antigravity 产生 transcript…';
          td.appendChild(msg);
          emptyTr.appendChild(td);
          tbody.appendChild(emptyTr);
          $('list-count').textContent = '0';
          return;
        }

        const sumAllTokens = state.filteredConversations.reduce(
          (sum, c) => sum + (c.total_tokens || 0),
          0
        );
        const totalRowCount = visible.length;

        for (const c of visible) {
          let tr = existing.get(c.id);
          if (!tr) {
            tr = document.createElement('tr');
            tr.tabIndex = 0;
            tbody.appendChild(tr);
          }
          syncRow(tr, c, sumAllTokens, totalRowCount);
        }

        // 0 步空会话折叠成一行，可展开/收起
        const folded = state.showEmpty
          ? state.filteredConversations.filter((c) => c.steps_count === 0).length
          : emptyCount;
        if (folded > 0) {
          const foldTr = document.createElement('tr');
          foldTr.className = 'fold-row';
          const td = document.createElement('td');
          td.colSpan = 7;
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'fold-btn';
          btn.setAttribute('aria-expanded', String(state.showEmpty));
          btn.textContent = state.showEmpty
            ? `收起 ${folded} 个空会话（0 步）`
            : `展开 ${folded} 个空会话（0 步）`;
          btn.addEventListener('click', () => {
            state.showEmpty = !state.showEmpty;
            renderTable();
          });
          td.appendChild(btn);
          foldTr.appendChild(td);
          tbody.appendChild(foldTr);
        }

        $('list-count').textContent = String(state.filteredConversations.length);
        applyCurrentSort(false);
      }

      /* ------------------------------ 全局汇总导出功能 ------------------------------ */
      async function copyMarkdownSummary() {
        const list = state.filteredConversations;
        const inp = list.reduce((a, c) => a + c.input_tokens, 0);
        const cache = list.reduce((a, c) => a + c.cache_read_tokens, 0);
        const out = list.reduce((a, c) => a + c.output_tokens, 0);
        const steps = list.reduce((a, c) => a + c.steps_count, 0);
        const total = inp + cache + out;
        const promptAll = inp + cache;
        const hitRate = promptAll > 0 ? cache / promptAll : 0;
        const costCny = list.reduce((a, c) => {
          if (typeof c.estimated_cost_cny === 'number') return a + c.estimated_cost_cny;
          return a + (Number(c.estimated_cost_usd) || 0) * USD_TO_CNY;
        }, 0);

        const scope = state.selectedModel
          ? `${RANGE_LABEL[state.range] || '全部'} (${state.selectedModel})`
          : (RANGE_LABEL[state.range] || '全部');

        const md = [
          `### Antigravity Token 消耗汇总 [${scope}]`,
          `- **累计总 Token**：${fmtCompact(total)}（${fmtInt.format(total)}，${list.length} 个对话 · ${steps} 次调用）`,
          `- **费用估算参考**：≈ ${fmtCny(costCny)}（官方牌价折算，非实际支出）`,
          `- **明细构成**：新增输入 ${fmtCompact(inp)} | 缓存命中 ${fmtCompact(cache)}（命中率 ${fmtPct(hitRate)}） | 模型输出 ${fmtCompact(out)}`,
        ].join('\n');

        try {
          await navigator.clipboard.writeText(md);
          const labelEl = $('copy-summary-label');
          const orig = labelEl.textContent;
          labelEl.textContent = '已复制 Markdown';
          setTimeout(() => { labelEl.textContent = orig; }, 1400);
        } catch {
          // ignore
        }
      }

      function exportFilteredListCsv() {
        const list = state.filteredConversations;
        if (!list.length) return;
        const headers = ['会话ID', '标题', '来源', '主力模型', '步数', '新增输入', '缓存命中', '模型输出', '缓存命中率', '总Token', '预计费用(CNY)', '最近活跃时间'];
        const lines = [headers.join(',')];
        for (const c of list) {
          const promptSum = (c.input_tokens || 0) + (c.cache_read_tokens || 0);
          const hitRate = promptSum > 0 ? ((c.cache_read_tokens || 0) / promptSum * 100).toFixed(1) + '%' : '0.0%';
          const cny = typeof c.estimated_cost_cny === 'number'
            ? c.estimated_cost_cny
            : (Number(c.estimated_cost_usd) || 0) * USD_TO_CNY;
          lines.push([
            csvEscape(c.id),
            csvEscape(c.title),
            csvEscape(c.source),
            csvEscape(c.primary_model),
            csvEscape(c.steps_count),
            csvEscape(c.input_tokens),
            csvEscape(c.cache_read_tokens),
            csvEscape(c.output_tokens),
            csvEscape(hitRate),
            csvEscape(c.total_tokens),
            csvEscape(cny.toFixed(4)),
            csvEscape(c.updated_at || ''),
          ].join(','));
        }
        const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `antigravity-summary-${state.range}-${new Date().toISOString().slice(0, 10)}.csv`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      }

      /* ------------------------------ 会话详情抽屉 ------------------------------ */
      function aggregateSteps(steps, maxBars) {
        if (steps.length <= maxBars) return steps.map((st) => ({ steps: [st] }));
        const group = Math.ceil(steps.length / maxBars);
        const out = [];
        for (let i = 0; i < steps.length; i += group) {
          out.push({ steps: steps.slice(i, i + group) });
        }
        return out;
      }

      function renderDrawer(conv) {
        const body = $('drawer-body');
        body.replaceChildren();
        const steps = conv.steps || [];
        const promptAll = (conv.input_tokens || 0) + (conv.cache_read_tokens || 0);
        const hitRate = promptAll > 0 ? conv.cache_read_tokens / promptAll : 0;
        const costCny = typeof conv.estimated_cost_cny === 'number'
          ? conv.estimated_cost_cny
          : (Number(conv.estimated_cost_usd) || 0) * USD_TO_CNY;

        $('drawer-title').textContent = conv.title || conv.id;
        const modelNames = Object.keys(conv.models || {});
        $('drawer-meta').textContent =
          `${conv.id.slice(0, 8)} · ${conv.source} · ${modelNames.join(' / ') || conv.primary_model || '-'}`;

        const stats = document.createElement('div');
        stats.className = 'drawer-stats';
        for (const [label, value, title] of [
          ['总 Token', fmtCompact(conv.total_tokens), fmtInt.format(conv.total_tokens || 0)],
          ['步数', fmtInt.format(conv.steps_count || steps.length), ''],
          ['缓存命中率', promptAll > 0 ? fmtPct(hitRate) : '-', ''],
        ]) {
          const cell = document.createElement('div');
          cell.className = 'drawer-stat';
          const l = document.createElement('div');
          l.className = 'label';
          l.textContent = label;
          const v = document.createElement('div');
          v.className = 'value';
          v.textContent = value;
          if (title) v.title = title;
          cell.append(l, v);
          stats.appendChild(cell);
        }
        body.appendChild(stats);

        const costRef = document.createElement('p');
        costRef.className = 'drawer-cost-ref';
        costRef.textContent = `费用估算参考 ≈ ${fmtCny(costCny)}（官方牌价折算，非实际支出）`;
        body.appendChild(costRef);

        if (!steps.length) {
          const empty = document.createElement('p');
          empty.className = 'drawer-note';
          empty.textContent = '这个会话还没有产生带 Token 记录的步骤。';
          body.appendChild(empty);
          return;
        }

        // 每步费用柱（聚合到 <= 80 柱），最贵一步高亮
        const stepCost = (st) => (typeof st.estimated_cost_cny === 'number'
          ? st.estimated_cost_cny
          : (Number(st.estimated_cost_usd) || 0) * USD_TO_CNY);
        const bars = aggregateSteps(steps, 80).map((g) => ({
          cost: g.steps.reduce((a, st) => a + stepCost(st), 0),
          tokens: g.steps.reduce((a, st) => a + (st.total_tokens || 0), 0),
          from: g.steps[0].step_index,
          to: g.steps[g.steps.length - 1].step_index,
          count: g.steps.length,
        }));
        const maxBar = bars.reduce((m, b) => Math.max(m, b.cost), 0);
        const priciestStep = steps.reduce(
          (best, st) => (stepCost(st) > stepCost(best) ? st : best), steps[0]);

        const barTitle = document.createElement('h3');
        barTitle.className = 'drawer-section-title';
        barTitle.textContent = bars.length < steps.length
          ? `每步费用估算（${steps.length} 步聚合为 ${bars.length} 柱）`
          : '每步费用估算';
        body.appendChild(barTitle);

        const bw = 420, bh = 120, bpad = 4;
        const slot = (bw - bpad * 2) / bars.length;
        let barSvg = `<svg viewBox="0 0 ${bw} ${bh}" role="img" aria-label="每步费用估算柱状图">`;
        bars.forEach((b, i) => {
          const h = maxBar > 0 ? Math.max(1.5, (b.cost / maxBar) * (bh - 18)) : 1.5;
          const label = b.count > 1
            ? `第 ${b.from}–${b.to} 步 · ≈ ${fmtCny(b.cost)} · ${fmtCompact(b.tokens)} Token`
            : `第 ${b.from} 步 · ≈ ${fmtCny(b.cost)} · ${fmtCompact(b.tokens)} Token`;
          barSvg += `<rect class="drawer-bar${b.cost === maxBar && maxBar > 0 ? ' is-max' : ''}" x="${(bpad + i * slot).toFixed(1)}" y="${(bh - 14 - h).toFixed(1)}" width="${Math.max(1, slot - 1.5).toFixed(1)}" height="${h.toFixed(1)}" rx="1"><title>${label}</title></rect>`;
        });
        barSvg += `<text class="drawer-axis-label" x="${bpad}" y="${bh - 2}">第 ${steps[0].step_index ?? 1} 步</text>`;
        barSvg += `<text class="drawer-axis-label" x="${bw - bpad}" y="${bh - 2}" text-anchor="end">第 ${steps[steps.length - 1].step_index ?? steps.length} 步</text>`;
        barSvg += '</svg>';
        const barWrap = document.createElement('div');
        barWrap.className = 'drawer-chart';
        barWrap.innerHTML = barSvg;
        body.appendChild(barWrap);

        const priceNote = document.createElement('p');
        priceNote.className = 'drawer-note';
        priceNote.textContent =
          `最贵一步：第 ${priciestStep.step_index ?? '-'} 步，≈ ${fmtCny(stepCost(priciestStep))} 估算，` +
          `${fmtCompact(priciestStep.total_tokens)} Token（${priciestStep.model}）`;
        body.appendChild(priceNote);

        // 上下文增长曲线（每步 input + cache，采样到 <= 120 点）
        const ctxTitle = document.createElement('h3');
        ctxTitle.className = 'drawer-section-title';
        ctxTitle.textContent = '上下文增长（每步输入侧 Token）';
        body.appendChild(ctxTitle);
        const stride = Math.max(1, Math.ceil(steps.length / 120));
        const ctxPts = steps.filter((_, i) => i % stride === 0 || i === steps.length - 1)
          .map((st) => (st.input_tokens || 0) + (st.cache_read_tokens || 0));
        const ctxMax = Math.max(...ctxPts, 1);
        const cw = 420, ch = 110, cpad = { l: 6, r: 6, t: 16, b: 16 };
        const cx = (i) => (ctxPts.length === 1
          ? cw / 2
          : cpad.l + (i / (ctxPts.length - 1)) * (cw - cpad.l - cpad.r));
        const cy = (v) => cpad.t + (1 - v / ctxMax) * (ch - cpad.t - cpad.b);
        const line = ctxPts.map((v, i) => `${i === 0 ? 'M' : 'L'}${cx(i).toFixed(1)},${cy(v).toFixed(1)}`).join(' ');
        const ctxWrap = document.createElement('div');
        ctxWrap.className = 'drawer-chart';
        ctxWrap.innerHTML =
          `<svg viewBox="0 0 ${cw} ${ch}" role="img" aria-label="上下文增长曲线">` +
          `<path class="drawer-ctx-area" d="${line} L${cx(ctxPts.length - 1).toFixed(1)},${ch - cpad.b} L${cx(0).toFixed(1)},${ch - cpad.b} Z"></path>` +
          `<path class="drawer-ctx-line" d="${line}"></path>` +
          `<text class="drawer-axis-label" x="${cpad.l}" y="11">峰值 ${fmtCompact(ctxMax)}</text>` +
          `<text class="drawer-axis-label" x="${cw - cpad.r}" y="${ch - 3}" text-anchor="end">末步 ${fmtCompact(ctxPts[ctxPts.length - 1])}</text>` +
          '</svg>';
        body.appendChild(ctxWrap);

        // 模型切换
        if (modelNames.length > 1) {
          const swTitle = document.createElement('h3');
          swTitle.className = 'drawer-section-title';
          swTitle.textContent = '模型切换';
          body.appendChild(swTitle);
          const list = document.createElement('ul');
          list.className = 'model-switch-list';
          let prev = null;
          for (const st of steps) {
            if (st.model !== prev) {
              const li = document.createElement('li');
              li.textContent = prev === null
                ? `第 ${st.step_index ?? '-'} 步起：${st.model}`
                : `第 ${st.step_index ?? '-'} 步切换为 ${st.model}`;
              list.appendChild(li);
              prev = st.model;
            }
          }
          body.appendChild(list);
        }
      }

      async function openDrawer(id) {
        state.drawerId = id;
        state.drawerFingerprint = state.fingerprint.split('|m=')[0];
        $('drawer').hidden = false;
        $('drawer-scrim').hidden = false;
        $('drawer-stale').hidden = true;
        $('drawer-body').innerHTML = '<p class="drawer-loading">加载中…</p>';
        try {
          const res = await fetch(`/api/conversations/${encodeURIComponent(id)}`);
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const data = await res.json();
          if (state.drawerId !== id) return; // user already moved on
          renderDrawer(data.conversation);
        } catch {
          if (state.drawerId !== id) return;
          $('drawer-body').innerHTML = '<p class="drawer-loading">详情加载失败，稍后再试。</p>';
        }
      }

      function closeDrawer() {
        state.drawerId = null;
        $('drawer').hidden = true;
        $('drawer-scrim').hidden = true;
      }

      /* ------------------------------ 数据流 ------------------------------ */
      function applyPayload(payload) {
        const rawConvs = payload.conversations || [];
        const minMs = getRangeMinMs();
        const backendSupportsRange = typeof payload.min_ms === 'number';
        state.staleBackend = !backendSupportsRange;

        if (!backendSupportsRange && minMs > 0) {
          state.allConversations = rawConvs.filter((c) => c.updated_ms >= minMs);
        } else {
          state.allConversations = rawConvs;
        }

        state.fingerprint = payload.fingerprint || '';
        state.trend = payload.trend || null;
        state.insights = payload.insights || null;

        if (payload.server && payload.server.version) {
          $('foot-version').textContent = `antigravity-token-panel v${payload.server.version}`;
        }

        if (state.staleBackend) {
          setLiveBadge('error', '检测到旧版后端，请重启 start.bat');
        }
        $('last-sync').textContent = `上次同步 ${new Date(payload.server_time_ms || Date.now()).toLocaleTimeString('zh-CN', { hour12: false })}`;

        if (state.followLatest && state.allConversations.length > 0) {
          state.selectedId = state.allConversations[0].id;
        } else if (!state.selectedId && state.allConversations.length > 0) {
          state.selectedId = state.allConversations[0].id;
        }

        filterConversations();
        renderOverview();
        renderTrend();
        renderTable();
        if (state.drawerId && state.fingerprint.split('|m=')[0] !== state.drawerFingerprint) {
          $('drawer-stale').hidden = false;
        }
      }

      async function fetchSummary() {
        try {
          const minMs = getRangeMinMs();
          const res = await fetch(`/api/summary?min_ms=${minMs}`);
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const data = await res.json();
          applyPayload(data);
        } catch {
          setLiveBadge('error', '无法连接本地服务');
        }
      }

      function connectSSE() {
        if (state.eventSource) {
          state.eventSource.close();
          state.eventSource = null;
        }
        if (state.paused) return;

        const minMs = getRangeMinMs();
        const es = new EventSource(`/api/events?min_ms=${minMs}`);
        state.eventSource = es;

        es.onopen = () => {
          if (!state.staleBackend) setLiveBadge('live', '实时监控中 · 1s');
        };
        es.addEventListener('update', (ev) => {
          try {
            const payload = JSON.parse(ev.data);
            if (typeof payload.min_ms === 'number') {
              setLiveBadge('live', '实时监控中 · 1s');
            }
            applyPayload(payload);
          } catch {
            // ignore
          }
        });
        es.onerror = () => {
          if (!state.paused) setLiveBadge('error', '重连中…');
        };
      }

      /* ------------------------------ 事件绑定 ------------------------------ */
      table.addEventListener('command', (event) => {
        if (event.command === '--sort') sortBy(event.source);
      });
      if (!('commandForElement' in HTMLButtonElement.prototype)) {
        for (const button of table.tHead.querySelectorAll('button[command="--sort"]')) {
          button.addEventListener('click', () => sortBy(button));
        }
      }

      const selectRow = (tr) => {
        const id = tr?.dataset?.convId;
        if (!id) return;
        state.followLatest = false;
        $('follow-latest-btn').classList.remove('active');
        $('follow-latest-btn').setAttribute('aria-pressed', 'false');
        state.selectedId = id;
        renderTable();
        openDrawer(id);
      };

      tbody.addEventListener('click', (e) => {
        if (e.target.closest('.row-btn, .fold-btn')) return;
        selectRow(e.target.closest('tr'));
      });
      tbody.addEventListener('keydown', (e) => {
        if (e.target.closest('.row-btn, .fold-btn')) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          selectRow(e.target.closest('tr'));
        }
      });

      $('drawer-close').addEventListener('click', closeDrawer);
      $('drawer-scrim').addEventListener('click', closeDrawer);
      $('drawer-refresh').addEventListener('click', () => {
        if (state.drawerId) openDrawer(state.drawerId);
      });
      $('drawer-copy-id').addEventListener('click', (e) => {
        if (state.drawerId) copyConversationId(state.drawerId, e.currentTarget);
      });
      $('drawer-export').addEventListener('click', (e) => {
        if (state.drawerId) exportConversationCsv(state.drawerId, e.currentTarget);
      });

      for (const btn of document.querySelectorAll('[data-range]')) {
        btn.addEventListener('click', () => {
          state.range = btn.dataset.range;
          for (const b of document.querySelectorAll('[data-range]')) {
            b.setAttribute('aria-pressed', String(b === btn));
          }
          // 切换至“今天”时自动启用活跃时段聚焦，减少前置全零空白
          state.trendTrim = state.range === 'today' ? 'active' : 'all';
          syncMenuChecks();
          savePrefs();
          state.prevNumbers.clear();
          state.fingerprint = '';
          state.trendSig = '';
          fetchSummary();
          connectSSE();
        });
      }

      $('search-input').addEventListener('input', (e) => {
        state.search = e.target.value;
        filterConversations();
        renderOverview();
        renderTable();
      });

      $('follow-latest-btn').addEventListener('click', () => {
        state.followLatest = !state.followLatest;
        $('follow-latest-btn').classList.toggle('active', state.followLatest);
        $('follow-latest-btn').setAttribute('aria-pressed', String(state.followLatest));
        if (state.followLatest && state.allConversations.length > 0) {
          // Only the highlight follows; an open drawer is never hijacked.
          state.selectedId = state.allConversations[0].id;
          renderTable();
        }
      });

      $('live-badge').addEventListener('click', () => {
        state.paused = !state.paused;
        if (state.paused) {
          if (state.eventSource) {
            state.eventSource.close();
            state.eventSource = null;
          }
          setLiveBadge('paused', '已暂停 · 点击恢复');
        } else {
          setLiveBadge('live', '重连中…');
          fetchSummary();
          connectSSE();
        }
      });

      $('refresh-btn').addEventListener('click', () => {
        fetchSummary();
      });

      $('copy-summary-btn').addEventListener('click', copyMarkdownSummary);
      $('export-list-btn').addEventListener('click', exportFilteredListCsv);

      /* ---- 主题 ---- */
      function syncThemeBtn() {
        const dark = document.documentElement.dataset.theme !== 'light';
        $('theme-btn').setAttribute('aria-pressed', String(dark));
        $('theme-label').textContent = dark ? '深色' : '浅色';
        document.querySelector('meta[name="theme-color"]')
          ?.setAttribute('content', dark ? '#0b0f17' : '#f8f9fb');
      }
      $('theme-btn').addEventListener('click', () => {
        const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
        document.documentElement.dataset.theme = next;
        syncThemeBtn();
        savePrefs();
        renderTrend(true); // chart colors come from CSS variables
      });

      /* ---- 视图菜单（单选圆圈 / 开关勾选框，键盘可达） ---- */
      function syncMenuChecks() {
        for (const b of document.querySelectorAll('[data-trend-mode]')) {
          b.setAttribute('aria-checked', String(b.dataset.trendMode === state.trendMode));
        }
        for (const b of document.querySelectorAll('[data-trend-trim]')) {
          b.setAttribute('aria-checked', String(b.dataset.trendTrim === state.trendTrim));
        }
        for (const b of document.querySelectorAll('[data-series]')) {
          b.setAttribute('aria-checked', String(!!state.series[b.dataset.series]));
        }
        document.querySelector('[data-toggle-avg]')
          ?.setAttribute('aria-checked', String(state.showAvg));
      }

      const viewMenu = $('view-menu');
      const viewMenuBtn = $('view-menu-btn');
      function setViewMenu(open, focusFirst = false) {
        viewMenu.hidden = !open;
        viewMenuBtn.setAttribute('aria-expanded', String(open));
        if (open && focusFirst) viewMenu.querySelector('.menu-item')?.focus();
      }
      viewMenuBtn.addEventListener('click', () => setViewMenu(viewMenu.hidden));
      document.addEventListener('click', (e) => {
        if (!viewMenu.hidden && !e.target.closest('.view-menu-wrap')) setViewMenu(false);
      });
      viewMenu.addEventListener('keydown', (e) => {
        const items = [...viewMenu.querySelectorAll('.menu-item')];
        const idx = items.indexOf(document.activeElement);
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          const next = e.key === 'ArrowDown'
            ? items[(idx + 1) % items.length]
            : items[(idx - 1 + items.length) % items.length];
          next.focus();
        } else if (e.key === 'Home') {
          e.preventDefault();
          items[0].focus();
        } else if (e.key === 'End') {
          e.preventDefault();
          items[items.length - 1].focus();
        }
        // Enter / Space activate the focused button natively.
      });

      $('chart-legend').addEventListener('click', (e) => {
        const btn = e.target.closest('[data-series]');
        if (!btn) return;
        const key = btn.dataset.series;
        const visibleCount = SERIES.filter((s) => state.series[s.key]).length;
        if (state.series[key] && visibleCount <= 1) return;
        state.series[key] = !state.series[key];
        syncMenuChecks();
        savePrefs();
        renderTrend(true);
      });

      document.querySelector('[data-toggle-avg]').addEventListener('click', () => {
        state.showAvg = !state.showAvg;
        syncMenuChecks();
        savePrefs();
        renderTrend(true);
      });

      for (const btn of document.querySelectorAll('[data-trend-trim]')) {
        btn.addEventListener('click', () => {
          state.trendTrim = btn.dataset.trendTrim;
          syncMenuChecks();
          savePrefs();
          renderTrend(true);
        });
      }

      for (const btn of document.querySelectorAll('[data-trend-metric]')) {
        btn.addEventListener('click', () => {
          state.trendMetric = btn.dataset.trendMetric;
          for (const b of document.querySelectorAll('[data-trend-metric]')) {
            b.setAttribute('aria-pressed', String(b === btn));
          }
          savePrefs();
          renderTrend(true);
        });
      }

      for (const btn of document.querySelectorAll('[data-trend-mode]')) {
        btn.addEventListener('click', () => {
          state.trendMode = btn.dataset.trendMode;
          syncMenuChecks();
          savePrefs();
          renderTrend(true);
        });
      }

      /* ---- 全局快捷键 ---- */
      document.addEventListener('keydown', (e) => {
        const target = e.target;
        const typing = target instanceof HTMLInputElement
          || target instanceof HTMLTextAreaElement
          || target.isContentEditable;
        if (e.key === '/' && !typing) {
          e.preventDefault();
          $('search-input').focus();
          $('search-input').select();
        } else if (e.key === 'Escape') {
          if (!viewMenu.hidden) {
            setViewMenu(false);
            viewMenuBtn.focus();
          } else if (state.drawerId) {
            closeDrawer();
          } else if (target === $('search-input') && state.search) {
            $('search-input').value = '';
            state.search = '';
            filterConversations();
            renderOverview();
            renderTable();
          }
        }
      });

      if (typeof ResizeObserver === 'function') {
        let lastWidth = 0;
        const ro = new ResizeObserver((entries) => {
          const width = Math.round(entries[0].contentRect.width);
          if (Math.abs(width - lastWidth) < 8) return;
          lastWidth = width;
          renderTrend(true);
        });
        ro.observe($('trend-chart'));
      } else {
        let lastWidth = window.innerWidth;
        window.addEventListener('resize', () => {
          if (Math.abs(window.innerWidth - lastWidth) < 8) return;
          lastWidth = window.innerWidth;
          renderTrend(true);
        });
      }

      setInterval(() => {
        if (!state.paused && state.filteredConversations.length > 0) {
          renderTable();
        }
      }, 10_000);

      /* ---- 初始化：把持久化偏好同步到控件 ---- */
      for (const b of document.querySelectorAll('[data-range]')) {
        b.setAttribute('aria-pressed', String(b.dataset.range === state.range));
      }
      for (const b of document.querySelectorAll('[data-trend-metric]')) {
        b.setAttribute('aria-pressed', String(b.dataset.trendMetric === state.trendMetric));
      }
      syncMenuChecks();
      syncThemeBtn();

      fetchSummary();
      connectSSE();
    })();
  