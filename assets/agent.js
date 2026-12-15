/*
 * agent.js —— AI 商品维度洞察 · Agent 编排层
 * 定位：不改写核心引擎，而是把现有 Engine 的能力包装成「工具」，再按任务自动编排执行。
 * 架构（对应答辩可讲的三层）：
 *   ① 工具层 TOOLS  —— 每个工具有 name/description/input/output，风格对齐 MCP tool 规范
 *   ② 编排层 Agent.run —— 接收自然语言任务，自主分步调用工具，逐步回传进度
 *   ③ 呈现层（由 index.html 负责）—— 把每一步的执行结果显示成流水线
 * 对外暴露 window.Agent = { TOOLS, run, toolsManifest }
 */
(function (global) {
  "use strict";

  var Engine = global.Engine;
  var Segmenter = global.Segmenter;
  var DATA = global.APP_DATA || {};
  var DIM_ORDER = DATA.DIM_ORDER || [];

  // ================= ① 工具层（MCP 风格）=================
  // 每个工具：{ name, description, inputSchema, run }
  var TOOLS = {
    parse_input: {
      name: "parse_input",
      description: "解析原始文本/CSV，切分为一条条评论",
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      run: function (input) {
        var text = input.text || "";
        var list = (Engine && Engine.parseInput) ? Engine.parseInput(text) : text.split(/\n+/).filter(Boolean);
        return { comments: list, count: list.length };
      }
    },
    segment: {
      name: "segment",
      description: "中文分词与关键词提取（基于项目词典的最大匹配）",
      inputSchema: { type: "object", properties: { comments: { type: "array" } }, required: ["comments"] },
      run: function (input) {
        if (!Segmenter) return { items: [], keywords: [] };
        var items = Segmenter.segmentComments(input.comments || []);
        var freq = Object.create(null);
        items.forEach(function (it) {
          (it.keywords || []).forEach(function (w) { freq[w] = (freq[w] || 0) + 1; });
        });
        var kws = Object.keys(freq).map(function (w) { return { word: w, count: freq[w] }; })
          .sort(function (a, b) { return b.count - a.count; }).slice(0, 10);
        return { items: items, keywords: kws };
      }
    },
    sentiment: {
      name: "sentiment",
      description: "逐条识别情感倾向（正面/负面/中性）",
      inputSchema: { type: "object", properties: { comments: { type: "array" } }, required: ["comments"] },
      run: function (input) {
        var pos = 0, neg = 0, neu = 0;
        (input.comments || []).forEach(function (c) {
          var s = (Engine && Engine.sentimentOf) ? Engine.sentimentOf(c) : "neu";
          if (s === "pos") pos++; else if (s === "neg") neg++; else neu++;
        });
        return { pos: pos, neg: neg, neu: neu, total: (input.comments || []).length };
      }
    },
    classify_dimension: {
      name: "classify_dimension",
      description: "把评论按 9 大商品维度归类，统计各维度提及与负面",
      inputSchema: { type: "object", properties: { comments: { type: "array" }, product: { type: "string" } }, required: ["comments"] },
      run: function (input) {
        var result = (Engine && Engine.analyze) ? Engine.analyze(input.comments || [], input.product) : null;
        return { analysis: result };
      }
    },
    urgency_rank: {
      name: "urgency_rank",
      description: "按紧迫度 0.6×影响 + 0.4×严重度 给维度排序（引擎已内置）",
      inputSchema: { type: "object", properties: { analysis: { type: "object" } }, required: ["analysis"] },
      run: function (input) {
        var a = input.analysis || {};
        return { rows: a.rows || [], top: (a.rows && a.rows[0]) ? a.rows[0].dim : "" };
      }
    },
    chart_data: {
      name: "chart_data",
      description: "把分析结果整理成可视化图表数据（饼图 + 紧迫度排行）",
      inputSchema: { type: "object", properties: { analysis: { type: "object" } }, required: ["analysis"] },
      run: function (input) {
        var rows = (input.analysis && input.analysis.rows) || [];
        var pie = rows.map(function (r) { return { label: r.dim, value: r.neg }; });
        var rank = rows.map(function (r) { return { label: r.dim, score: r.score, negRate: r.neg_rate }; });
        return { pie: pie, rank: rank };
      }
    }
  };

  // MCP 工具清单（供「开发者接口 / MCP 服务端」复用与展示）
  function toolsManifest() {
    return Object.keys(TOOLS).map(function (k) {
      var t = TOOLS[k];
      return { name: t.name, description: t.description, inputSchema: t.inputSchema };
    });
  }

  // ================= ② 编排层 =================
  var STEPS = [
    { id: "parse", tool: "parse_input", label: "解析输入", desc: "切分评论文本" },
    { id: "segment", tool: "segment", label: "中文分词", desc: "词典最大匹配 + 关键词" },
    { id: "sentiment", tool: "sentiment", label: "情感识别", desc: "逐条判断正/负/中" },
    { id: "classify", tool: "classify_dimension", label: "维度归类", desc: "映射 9 大商品维度" },
    { id: "rank", tool: "urgency_rank", label: "紧迫度排序", desc: "0.6×影响 + 0.4×严重度" },
    { id: "chart", tool: "chart_data", label: "生成图表数据", desc: "饼图 + 排行" }
  ];

  /*
   * run —— 执行 Agent 任务
   * 参数 task: { text: 原始评论文本, comments: 评论数组(可选), product: 商品名, delay: 每步展示毫秒 }
   * 回调 onStep({ index, total, id, label, desc, tool, status, detail }) —— 每步开始/完成各调一次
   * 返回 Promise，resolve({ analysis, sentiment, segmentation, charts, steps, product })
   */
  function run(task, onStep) {
    task = task || {};
    var delay = typeof task.delay === "number" ? task.delay : 420;
    var product = task.product || "该商品";
    var ctx = {};           // 工具间共享的数据上下文
    var stepsLog = [];

    function emit(step, status, detail) {
      var payload = {
        index: step.index, total: STEPS.length, id: step.id, label: step.label,
        desc: step.desc, tool: step.tool, status: status, detail: detail || ""
      };
      if (typeof onStep === "function") onStep(payload);
    }
    function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

    var chain = Promise.resolve();

    STEPS.forEach(function (s, idx) {
      chain = chain.then(function () {
        s.index = idx + 1;
        emit(s, "running", "");
        return wait(delay).then(function () {
          var out = null;
          if (s.id === "parse") {
            out = TOOLS.parse_input.run({ text: task.text || "" });
            ctx.comments = task.comments && task.comments.length ? task.comments : out.comments;
            ctx.parse = out;
          } else if (s.id === "segment") {
            out = TOOLS.segment.run({ comments: ctx.comments });
            ctx.segmentation = out;
          } else if (s.id === "sentiment") {
            out = TOOLS.sentiment.run({ comments: ctx.comments });
            ctx.sentiment = out;
          } else if (s.id === "classify") {
            out = TOOLS.classify_dimension.run({ comments: ctx.comments, product: product });
            ctx.analysis = out.analysis;
          } else if (s.id === "rank") {
            out = TOOLS.urgency_rank.run({ analysis: ctx.analysis });
            ctx.topDim = out.top;
          } else if (s.id === "chart") {
            out = TOOLS.chart_data.run({ analysis: ctx.analysis });
            ctx.charts = out;
          }
          stepsLog.push({ id: s.id, label: s.label, tool: s.tool, output: out });
          if (s.id === "parse") out.count = (ctx.comments || []).length;
          var detail = stepDetail(s.id, out, ctx);
          emit(s, "done", detail);
        });
      });
    });

    return chain.then(function () {
      return {
        analysis: ctx.analysis,
        sentiment: ctx.sentiment,
        segmentation: ctx.segmentation,
        charts: ctx.charts,
        steps: stepsLog,
        product: product,
        comments: ctx.comments,
        topDim: ctx.topDim
      };
    });
  }

  function stepDetail(id, out, ctx) {
    if (id === "parse") return "识别 " + out.count + " 条评论";
    if (id === "segment") return "提取 " + out.keywords.length + " 个高频词 · 词典 " + ((Segmenter && Segmenter.dictSize) || 0) + " 条";
    if (id === "sentiment") return "负面 " + out.neg + " · 正面 " + out.pos + " · 中性 " + out.neu;
    if (id === "classify") return (out.analysis && out.analysis.rows ? out.analysis.rows.length : 0) + " 个维度命中";
    if (id === "rank") return out.top ? "最紧迫：" + out.top : "无有效维度";
    if (id === "chart") return "饼图 " + out.pie.length + " 项 · 排行 " + out.rank.length + " 项";
    return "";
  }

  global.Agent = {
    TOOLS: TOOLS,
    toolsManifest: toolsManifest,
    run: run,
    STEPS: STEPS
  };
})(window);
