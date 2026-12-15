/*
 * segment.js —— 中文分词工具（Agent 的「分词」工具）
 * 算法：基于词典的最大正向匹配（Maximum Matching）+ 停用词过滤 + 词频统计。
 * 词典来源：① 本项目 9 大维度触发词（APP_DATA.DIM_TRIGGERS）
 *          ② 情感词（NEG_WORDS / POS_WORDS）
 *          ③ 电商/农产品通用词与常见中文虚词兜底
 * 纯前端、离线可跑，不依赖任何 CDN。
 * 对外暴露 window.Segmenter = { segment, keywords, segmentComments }
 */
(function (global) {
  "use strict";

  var DATA = global.APP_DATA || {};

  // ---------- 构建词典 ----------
  var dict = Object.create(null);   // 词 -> true
  function add(word) {
    word = (word || "").trim();
    if (word.length >= 2 && /^[\u4e00-\u9fa5A-Za-z0-9]+$/.test(word)) dict[word] = true;
  }

  // 维度触发词
  var triggers = DATA.DIM_TRIGGERS || {};
  Object.keys(triggers).forEach(function (dim) {
    (triggers[dim] || []).forEach(add);
  });
  // 情感词
  ["NEG_WORDS", "POS_WORDS"].forEach(function (k) {
    (DATA[k] || []).forEach(add);
  });
  // 9 大维度名本身
  (DATA.DIM_ORDER || []).forEach(add);
  // 通用电商 / 农产品 / 日常词兜底（让分词覆盖评论里的常见表达）
  var EXTRA = (
    "商品 产品 东西 宝贝 快递 物流 包装 盒子 箱子 袋子 冰袋 泡沫 防震 " +
    "新鲜 不新鲜 腐烂 坏果 烂果 发霉 虫蛀 挤压 破损 损坏 变质 干瘪 蔫了 " +
    "口感 味道 甜不甜 很甜 不甜 太甜 酸甜 酸涩 水分 汁水 多汁 化渣 入口 " +
    "大小 个头 颗粒 果粒 规格 分量 重量 斤两 克重 公斤 缺斤少两 足斤足两 " +
    "价格 便宜 贵了 实惠 性价比 划算 值这个价 不值 花钱 退款 退货 换货 " +
    "服务 客服 态度 回复 响应 商家 卖家 老板 店家 售后 投诉 差评 好评 " +
    "发货 收货 签收 到货 运输 速度 很快 太慢 延迟 催单 服务态度 " +
    "阳光玫瑰 晴王 巨峰 葡萄 提子 果实 果穗 果串 产地 品种 正宗 " +
    "整体 感觉 觉得 真的 非常 特别 比较 有点 一下 一直 还是 但是 而且 " +
    "购买 再次 回购 推荐 试用 体验 满意 失望 惊讶 一般 不错 可以 不行 " +
    "这个 那个 什么 怎么 为什么 多少 一个 一些 这些 那些 自己 大家 " +
    "收到 打开 食用 放进 拿出 拍照 联系 说明 解释 解决 处理 承诺"
  ).split(/\s+/);
  EXTRA.forEach(add);

  // 单字词兜底表（中文里可独立成词的单字）
  var SINGLE = "好坏甜酸大小多少贵贱新陈鲜烂霉虫快慢好坏真假".split("");
  SINGLE.forEach(function (c) { dict[c] = true; });

  // 停用词（分词后过滤，不计入关键词）
  var STOP = Object.create(null);
  ("的 了 和 是 在 我 你 他 她 它 这 那 有 就 都 而 及 与 很 也 还 啊 吧 呢 吗 哦 嗯 " +
   "一个 一些 这些 那些 这个 那个 什么 怎么 为什么 但是 而且 还是 就是 真的 感觉 觉得 " +
   "一下 一直 可以 不行 不错 一般 已经 自己 大家 我们 你们 他们 以及 或者 并且").split(/\s+/)
    .forEach(function (w) { if (w) STOP[w] = true; });

  var MAX_LEN = 8; // 词典最长词（阳光玫瑰=4，缺斤少两=4，留余量）

  // ---------- 分词：最大正向匹配 ----------
  function segment(text) {
    text = String(text == null ? "" : text);
    var out = [];
    var i = 0;
    while (i < text.length) {
      var ch = text.charAt(i);
      // 跳过空白与标点
      if (/\s/.test(ch) || /[\u3000-\u303f\uff00-\uffef]/.test(ch) || /[.,!?;:'"()\[\]{}<>~@#$%^&*+=|\\\-_]/.test(ch)) {
        i++;
        continue;
      }
      // 英文/数字连续串整体成词
      if (/[A-Za-z0-9]/.test(ch)) {
        var m = text.slice(i).match(/^[A-Za-z0-9]+/);
        if (m) { out.push(m[0]); i += m[0].length; continue; }
      }
      // 中文：取最长匹配
      var matched = "";
      var max = Math.min(MAX_LEN, text.length - i);
      for (var L = max; L >= 2; L--) {
        var cand = text.substr(i, L);
        if (dict[cand]) { matched = cand; break; }
      }
      if (matched) {
        out.push(matched);
        i += matched.length;
      } else {
        // 单字：词典里有就保留，否则丢弃（避免噪声单字）
        if (dict[ch]) out.push(ch);
        i++;
      }
    }
    return out;
  }

  // ---------- 关键词：词频统计 + 停用词过滤 ----------
  function keywords(text, topN) {
    topN = topN || 12;
    var words = segment(text).filter(function (w) { return !STOP[w] && w.length >= 2; });
    var freq = Object.create(null);
    words.forEach(function (w) { freq[w] = (freq[w] || 0) + 1; });
    var arr = Object.keys(freq).map(function (w) { return { word: w, count: freq[w] }; });
    arr.sort(function (a, b) { return b.count - a.count || a.word.localeCompare(b.word); });
    return arr.slice(0, topN);
  }

  // ---------- 批量分词评论 ----------
  function segmentComments(comments) {
    return (comments || []).map(function (c, idx) {
      var toks = segment(c);
      return {
        index: idx + 1,
        text: c,
        tokens: toks,
        keywords: toks.filter(function (w) { return !STOP[w] && w.length >= 2; })
      };
    });
  }

  global.Segmenter = {
    segment: segment,
    keywords: keywords,
    segmentComments: segmentComments,
    dictSize: Object.keys(dict).length
  };
})(window);
