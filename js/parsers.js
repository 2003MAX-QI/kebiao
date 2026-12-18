/*
 * 课间 · 课表解析器
 *
 * 这个文件不依赖任何网络服务，也不上传课表。它把常见教务导出格式统一成：
 *   { name, teacher, sessions: [{ day, start, end, weeks, location }] }
 *
 * 支持：教务网页里的周课表/记录表/课程卡片、Excel、CSV、HTML、ICS、粘贴文本。
 * 解析是尽力而为的通用识别；导入前始终会显示预览，由用户确认后才写入。
 */
(function (root, factory) {
  var api = factory(root);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.KJ = root.KJ || {};
  root.KJ.parsers = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  var DAY_NAMES = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  var MAX_WEEK = 40;
  var MAX_PERIOD = 16;
  var MIN = 60000;
  var DAY_MS = 86400000;

  // ---------------------------------------------------------------------------
  // 基础工具
  // ---------------------------------------------------------------------------

  function toHalfWidth(value) {
    return String(value == null ? '' : value)
      .replace(/[\uFF01-\uFF5E]/g, function (ch) {
        return String.fromCharCode(ch.charCodeAt(0) - 0xFEE0);
      })
      .replace(/\u3000/g, ' ');
  }

  function normalizeText(value) {
    return String(value == null ? '' : value)
      .replace(/\u00a0/g, ' ')
      .replace(/\u200b|\ufeff/g, '')
      .replace(/\u3000/g, ' ')
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function compact(value) {
    return toHalfWidth(value).replace(/\s+/g, '').trim();
  }

  function clamp(value, min, max) {
    value = Number(value);
    if (!isFinite(value)) return min;
    return Math.max(min, Math.min(max, value));
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function minutesOf(time) {
    var m = String(time || '').match(/^(\d{1,2}):(\d{2})/);
    if (!m) return null;
    return Number(m[1]) * 60 + Number(m[2]);
  }

  function cnNumber(value) {
    var s = String(value || '').trim();
    if (/^\d+$/.test(s)) return Number(s);
    var digits = { '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
    if (s === '十') return 10;
    if (s.indexOf('十') >= 0) {
      var parts = s.split('十');
      var tens = parts[0] ? digits[parts[0]] : 1;
      var ones = parts[1] ? digits[parts[1]] : 0;
      if (tens != null && ones != null) return tens * 10 + ones;
    }
    if (s.length === 1 && digits[s] != null) return digits[s];
    return null;
  }

  function dateOnly(date) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 12, 0, 0, 0);
  }

  function addDays(date, days) {
    var d = new Date(date.getTime());
    d.setDate(d.getDate() + days);
    return dateOnly(d);
  }

  function mondayOf(date) {
    var d = dateOnly(date);
    return addDays(d, -((d.getDay() + 6) % 7));
  }

  function diffDays(a, b) {
    return Math.round((dateOnly(b).getTime() - dateOnly(a).getTime()) / DAY_MS);
  }

  function parseDateString(value) {
    var m = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return null;
    var d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0, 0);
    return isNaN(d.getTime()) ? null : d;
  }

  function ymd(date) {
    return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate());
  }

  function idSafe(value) {
    return compact(value).toLowerCase().replace(/[|｜]/g, '/');
  }

  function stripPunctuation(value) {
    return String(value || '')
      .replace(/^[\s,，;；、:：·•\-–—|｜]+/, '')
      .replace(/[\s,，;；、:：·•\-–—|｜]+$/, '')
      .trim();
  }

  // ---------------------------------------------------------------------------
  // 星期、周次、节次
  // ---------------------------------------------------------------------------

  function parseWeekday(value) {
    var s = compact(value);
    var m = s.match(/(?:星期|礼拜|周)([一二三四五六日天])/);
    if (m) {
      var ch = m[1] === '天' ? '日' : m[1];
      var index = '一二三四五六日'.indexOf(ch);
      if (index >= 0) return index + 1;
    }
    m = s.match(/(?:^|[^a-z])(mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)(?:$|[^a-z])/i);
    if (m) {
      var key = m[1].slice(0, 3).toLowerCase();
      return { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 7 }[key] || 0;
    }
    return 0;
  }

  function weekdayHeaderDay(value) {
    var s = compact(value);
    if (!s || s.length > 28) return 0;
    var day = parseWeekday(s);
    if (day) return day;
    // 部分教务表格用“一、二、三 …”作为表头。只接受单字。
    if (/^[一二三四五六日天]$/.test(s)) {
      return s === '天' ? 7 : '一二三四五六日'.indexOf(s) + 1;
    }
    return 0;
  }

  function expandWeekExpression(expr, parity) {
    var result = {};
    String(expr || '').split(',').forEach(function (piece) {
      piece = piece.trim();
      if (!piece) return;
      var range = piece.split('-');
      var start = parseInt(range[0], 10);
      var end = range.length > 1 ? parseInt(range[1], 10) : start;
      if (!isFinite(start) || !isFinite(end)) return;
      if (start > end) { var tmp = start; start = end; end = tmp; }
      start = Math.max(1, start);
      end = Math.min(MAX_WEEK, end);
      for (var n = start; n <= end; n++) {
        if (parity === '单' && n % 2 === 0) continue;
        if (parity === '双' && n % 2 === 1) continue;
        result[n] = true;
      }
    });
    return Object.keys(result).map(Number).sort(function (a, b) { return a - b; });
  }

  function prepareWeekText(value) {
    return toHalfWidth(value)
      .replace(/[－—–~～至]/g, '-')
      .replace(/[，、；;]/g, ',')
      .replace(/周\s*次/g, '周次');
  }

  /**
   * 解析“1-16周(单)”“1-8,10-16周”“第3-12周(双)”等周次描述。
   * 返回 [] 表示原文没有周次信息（调用方通常按全学期处理）。
   */
  function parseWeeks(value) {
    var s = prepareWeekText(value);
    if (!s) return [];
    var found = {};
    var matched = false;
    var hadParity = false;

    // “1-16周”“1-16周(单)”“1-16(单)周”“1-16周 单周”都归到这里。
    var reToken = /(?:第\s*)?(\d{1,2}(?:\s*-\s*\d{1,2})?(?:\s*,\s*\d{1,2}(?:\s*-\s*\d{1,2})?)*)\s*(?:\(\s*(单|双)\s*\)\s*)?周(?:\s*(?:\(\s*(单|双)\s*\)|(单|双)周?))?/g;
    var m;
    while ((m = reToken.exec(s))) {
      matched = true;
      var parity = m[2] || m[3] || m[4] || '';
      if (parity) hadParity = true;
      // “单双周”表示每周，不是单周。
      if (!parity && /单双周/.test(m[0])) parity = '';
      expandWeekExpression(m[1].replace(/\s+/g, ''), parity).forEach(function (n) { found[n] = true; });
    }

    var reAfter = /(\d{1,2}(?:\s*-\s*\d{1,2})?(?:\s*,\s*\d{1,2}(?:\s*-\s*\d{1,2})?)*)\s*(单周|双周)/g;
    while ((m = reAfter.exec(s))) {
      matched = true;
      hadParity = true;
      expandWeekExpression(m[1].replace(/\s+/g, ''), m[2] === '单周' ? '单' : '双').forEach(function (n) { found[n] = true; });
    }

    var reLabel = /(?:周次|起止周|上课周|教学周)\s*:?\s*(\d{1,2}(?:\s*-\s*\d{1,2})?(?:\s*,\s*\d{1,2}(?:\s*-\s*\d{1,2})?)*)\s*(?:\(\s*(单|双)\s*\))?\s*(?:周)?/g;
    while ((m = reLabel.exec(s))) {
      matched = true;
      if (m[2]) hadParity = true;
      expandWeekExpression(m[1].replace(/\s+/g, ''), m[2] || '').forEach(function (n) { found[n] = true; });
    }

    if (!matched) return [];

    // “1-16周 单周” / “1-16周 双周”：周次后没有紧跟单/双时的全局标记。
    var hasSingle = /单周/.test(s.replace(/单双周/g, ''));
    var hasDouble = /双周/.test(s.replace(/单双周/g, ''));
    if (!hadParity && hasSingle !== hasDouble) {
      var keys = Object.keys(found).map(Number);
      if (keys.length && (hasSingle || hasDouble)) {
        var wantOdd = hasSingle;
        var onlyMatching = keys.filter(function (n) { return wantOdd ? n % 2 === 1 : n % 2 === 0; });
        if (onlyMatching.length) {
          found = {};
          onlyMatching.forEach(function (n) { found[n] = true; });
        }
      }
    }

    return Object.keys(found).map(Number).sort(function (a, b) { return a - b; });
  }

  function removeWeekExpressions(value) {
    // 只改用于匹配的标点，不把整段文字转成半角，也不吞掉换行；否则课程名会被破坏。
    var s = String(value || '')
      .replace(/[－—–~～至]/g, '-')
      .replace(/[，、；;]/g, ',')
      .replace(/周\s*次/g, '周次');
    s = s.replace(/(?:第\s*)?(\d{1,2}(?:\s*-\s*\d{1,2})?(?:\s*,\s*\d{1,2}(?:\s*-\s*\d{1,2})?)*)\s*(?:[\(（]\s*(?:单|双)\s*[\)）]\s*)?周(?:\s*(?:[\(（]\s*(?:单|双)\s*[\)）]|(?:单|双)周?))?/g, ' ');
    s = s.replace(/(\d{1,2}(?:\s*-\s*\d{1,2})?(?:\s*,\s*\d{1,2}(?:\s*-\s*\d{1,2})?)*)\s*(?:单周|双周)/g, ' ');
    s = s.replace(/(?:周次|起止周|上课周|教学周)\s*:?\s*(?:\d{1,2}(?:\s*-\s*\d{1,2})?(?:\s*,\s*\d{1,2}(?:\s*-\s*\d{1,2})?)*)\s*(?:[\(（]\s*(?:单|双)\s*[\)）])?\s*(?:周)?/g, ' ');
    return s;
  }

  function parsePeriodsFromText(value, allowBare) {
    var s = toHalfWidth(value).replace(/[－—–~～至]/g, '-').replace(/[，、；;]/g, ',');
    var explicit = null;
    var big = null;
    var m;

    var reRange = /(?:第\s*)?(\d{1,2})\s*-\s*(\d{1,2})\s*(?:小)?节/g;
    while ((m = reRange.exec(s))) {
      var a = Number(m[1]), b = Number(m[2]);
      if (!explicit) explicit = { start: a, end: b };
    }
    var reList = /(?:第\s*)?(\d{1,2}(?:\s*,\s*\d{1,2})+)\s*(?:小)?节/g;
    while ((m = reList.exec(s))) {
      var nums = m[1].split(',').map(Number).filter(function (n) { return n >= 1 && n <= MAX_PERIOD; });
      if (nums.length && !explicit) explicit = { start: Math.min.apply(null, nums), end: Math.max.apply(null, nums) };
    }
    if (!explicit) {
      var reSingle = /(?:第\s*)?(\d{1,2})\s*(?:小)?节/g;
      while ((m = reSingle.exec(s))) {
        var one = Number(m[1]);
        if (one >= 1 && one <= MAX_PERIOD) { explicit = { start: one, end: one }; break; }
      }
    }
    var reBig = /第\s*([0-9一二三四五六七八九十]+)\s*大节/g;
    while ((m = reBig.exec(s))) {
      var number = cnNumber(m[1]);
      if (number && number <= MAX_PERIOD) big = number;
    }
    if (allowBare && !explicit && !big) {
      var bare = s.match(/^\s*(?:节次\s*:?\s*)?(?:第\s*)?(\d{1,2})(?:\s*-\s*(\d{1,2}))?\s*$/);
      if (bare) {
        var start = Number(bare[1]);
        var end = bare[2] ? Number(bare[2]) : start;
        if (start >= 1 && end <= MAX_PERIOD) explicit = { start: start, end: end };
      }
    }
    if (explicit) {
      explicit.start = clamp(explicit.start, 1, MAX_PERIOD);
      explicit.end = clamp(explicit.end, explicit.start, MAX_PERIOD);
      return { start: explicit.start, end: explicit.end, explicit: true, bigSection: big };
    }
    if (big) {
      var bs = clamp(big * 2 - 1, 1, MAX_PERIOD);
      return { start: bs, end: clamp(bs + 1, bs, MAX_PERIOD), explicit: false, bigSection: big };
    }
    return null;
  }

  function removePeriodExpressions(value) {
    var s = String(value || '').replace(/[－—–~～至]/g, '-').replace(/[，、；;]/g, ',');
    s = s.replace(/(?:第\s*)?\d{1,2}\s*-\s*\d{1,2}\s*(?:小)?节/g, ' ');
    s = s.replace(/(?:第\s*)?\d{1,2}(?:\s*,\s*\d{1,2})+\s*(?:小)?节/g, ' ');
    s = s.replace(/(?:第\s*)?\d{1,2}\s*(?:小)?节/g, ' ');
    s = s.replace(/第\s*[0-9一二三四五六七八九十]+\s*大节/g, ' ');
    s = s.replace(/节次\s*[:：]?\s*\d{1,2}(?:\s*-\s*\d{1,2})?/g, ' ');
    return s;
  }

  function removeDayExpression(value) {
    return String(value || '').replace(/(?:星期|礼拜|周)[一二三四五六日天]/g, ' ');
  }

  // ---------------------------------------------------------------------------
  // 单元格识别
  // ---------------------------------------------------------------------------

  function looksLikePlace(value) {
    var s = compact(value);
    if (!s || s.length > 42) return false;
    if (/(?:楼|室|馆|场|校区|中心|教室|机房|实验室|报告厅|体育场|操场|广场|基地|园区|书院|礼堂|实训|训练馆|阶梯)/.test(s)) return true;
    if (/[A-Za-z]+\s*[-]?\s*\d{2,4}/i.test(s)) return true;
    if (/\d{3,4}(?:室|教室)?$/.test(s) && s.length <= 16) return true;
    return false;
  }

  function looksLikePerson(value) {
    var s = compact(value);
    if (!s || s.length > 24) return false;
    if (/(?:老师|教师|教授|副教授|讲师|助教|博士|Prof\.?|Dr\.?)$/i.test(s)) return true;
    if (s.indexOf(',') >= 0 || s.indexOf('/') >= 0) return false;
    if (/^[\u4e00-\u9fa5]{2,4}$/.test(s)) return true;
    if (/^[\u4e00-\u9fa5]{2,4}[（(][^）)]{1,12}[）)]$/.test(s)) return true;
    return false;
  }

  function cleanFieldValue(value) {
    return stripPunctuation(normalizeText(value).replace(/\n+/g, ' ').replace(/\s+/g, ' '));
  }

  function isNoiseName(name) {
    var s = compact(name);
    if (!s) return true;
    if (/^(?:星期|周|礼拜)[一二三四五六日天]$/.test(s)) return true;
    if (/^(?:课程名称?|科目|时间|地点|教室|教师|老师|周次|节次|备注|星期一|星期二|星期三|星期四|星期五|星期六|星期日|上午|下午|晚上|午休)$/.test(s)) return true;
    return false;
  }

  /**
   * 解析一个课表单元格。单元格里可能有多门课（常见于把两个课程写在同一格）。
   * options: { day, start, end, totalWeeks }
   */
  function parseCourseCell(rawText, options) {
    options = options || {};
    var original = normalizeText(rawText).replace(/\t/g, '\n');
    if (!original) return [];
    original = original.replace(/\n{2,}/g, '\n\n');

    var blocks = original.split(/\n\s*\n+/).map(function (b) { return b.trim(); }).filter(Boolean);
    var result = [];

    blocks.forEach(function (block) {
      segmentBlock(block).forEach(function (segment) {
        var parsed = parseOneCourseBlock(segment, options);
        if (parsed) result.push(parsed);
      });
    });
    return result;
  }

  function segmentBlock(block) {
    var lines = block.split('\n').map(function (l) { return l.trim(); }).filter(Boolean);
    if (lines.length <= 1) return [block];
    var weekLineIndexes = [];
    lines.forEach(function (line, i) {
      // 含周次标记，或形如“1-16(单)”这样前后没有“周”的紧凑写法。
      if (/(?:^|\D)\d{1,2}\s*-\s*\d{1,2}\s*(?:周|\([单双]\)|（[单双]）)/.test(line) || /\d+\s*周/.test(line)) weekLineIndexes.push(i);
    });
    if (weekLineIndexes.length <= 1) return [block];

    var boundaries = [0];
    for (var k = 0; k < weekLineIndexes.length - 1; k++) {
      var currentWeek = weekLineIndexes[k];
      var nextWeek = weekLineIndexes[k + 1];
      var nextStart = currentWeek + 1;
      // 周次行的下一行若像教室，则归到当前课程；否则它已经是下一门课的名称。
      if (nextStart < nextWeek) {
        var possiblePlace = lines[nextStart].replace(/^(?:地点|教室|上课地点)\s*[:：]\s*/, '');
        if (looksLikePlace(possiblePlace)) nextStart += 1;
      }
      if (nextStart <= currentWeek) nextStart = currentWeek + 1;
      boundaries.push(Math.min(nextStart, nextWeek));
    }
    boundaries.push(lines.length);
    boundaries = boundaries.filter(function (v, i, arr) { return i === 0 || v > arr[i - 1]; });

    var segments = [];
    for (var i = 0; i < boundaries.length - 1; i++) {
      var segment = lines.slice(boundaries[i], boundaries[i + 1]).join('\n').trim();
      if (segment) segments.push(segment);
    }
    return segments.length ? segments : [block];
  }

  function parseOneCourseBlock(block, options) {
    var work = normalizeText(block);
    var meta = { teacher: '', location: '', weeks: {}, periodInfo: null, day: 0, explicitDay: false, explicitPeriod: false };

    // 带标签的字段，先拿出来，避免标签文字被当成课程名。
    var labelSpecs = [
      { key: 'teacher', re: /(?:任课教师|授课教师|主讲教师|教师|老师)\s*[:：]\s*([^\n;；|]+)/g },
      { key: 'location', re: /(?:上课地点|教学地点|上课教室|教室|地点)\s*[:：]\s*([^\n;；|]+)/g },
      { key: 'weeks', re: /(?:上课周次|教学周|周次)\s*[:：]\s*([^\n;；|]+)/g },
      { key: 'period', re: /(?:上课节次|上课时间|节次)\s*[:：]\s*([^\n;；|]+)/g }
    ];
    labelSpecs.forEach(function (spec) {
      var m;
      spec.re.lastIndex = 0;
      while ((m = spec.re.exec(work))) {
        var value = stripPunctuation(m[1]);
        if (!value) continue;
        if (spec.key === 'weeks') {
          parseWeeks(value).forEach(function (n) { meta.weeks[n] = true; });
        } else if (spec.key === 'period') {
          var p = parsePeriodsFromText(value, true);
          if (p) meta.periodInfo = mergePeriodInfo(meta.periodInfo, p);
          var labelledDay = parseWeekday(value);
          if (labelledDay) { meta.day = labelledDay; meta.explicitDay = true; }
          parseWeeks(value).forEach(function (n) { meta.weeks[n] = true; });
        } else {
          meta[spec.key] = cleanFieldValue(value);
        }
      }
      work = work.replace(spec.re, ' ');
    });

    // 没有标签的周次。
    var unlabeledWeeks = parseWeeks(work);
    unlabeledWeeks.forEach(function (n) { meta.weeks[n] = true; });
    work = removeWeekExpressions(work);

    // 没有标签的节次。
    var pInfo = parsePeriodsFromText(work, false);
    if (pInfo) meta.periodInfo = mergePeriodInfo(meta.periodInfo, pInfo);
    work = removePeriodExpressions(work);

    // 单元格自带的星期（例如“周一第1-2节”）。
    var dayMatches = work.match(/(?:星期|礼拜|周)[一二三四五六日天]/g);
    if (dayMatches && dayMatches.length) {
      var foundDay = parseWeekday(dayMatches[0]);
      if (foundDay) { meta.day = foundDay; meta.explicitDay = true; }
    }
    work = removeDayExpression(work);

    // 清理被移除信息留下的空括号和分隔符。
    work = work
      .replace(/[\(（\[【]\s*[\)）\]】]/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{2,}/g, '\n');

    var lines = work.split('\n').map(function (line) {
      return stripPunctuation(line.replace(/^(?:课程名称?|课程)\s*[:：]\s*/, '').replace(/\s+/g, ' ').trim());
    }).filter(function (line) {
      if (!line) return false;
      if (/^[（(【\[]?\s*(?:必修|选修|任选|限选|公选|实践|理论|考试|考查)\s*[)）】\]]?$/.test(line)) return false;
      return true;
    });

    if (!lines.length) return null;

    var teacher = meta.teacher;
    var location = meta.location;
    var name = '';

    if (lines.length === 1) {
      // “高等数学 张老师 教101” 这类没有换行的单元格：从右往左找地点/教师。
      var tokens = lines[0].split(/\s+/).filter(Boolean);
      var keep = tokens.slice();
      var foundTeacher = '';
      var placeParts = [];
      while (keep.length > 1) {
        var last = keep[keep.length - 1];
        if (!location && looksLikePlace(last)) {
          placeParts.unshift(last); keep.pop(); continue;
        }
        if (!teacher && !foundTeacher && looksLikePerson(last)) {
          foundTeacher = last; keep.pop(); continue;
        }
        break;
      }
      if (placeParts.length) location = placeParts.join(' ');
      if (foundTeacher) teacher = foundTeacher;
      // 有明确地点、还剩多个词时，紧挨地点的 2-4 字词可能是教师。
      if (!teacher && location && keep.length >= 2) {
        var maybeTeacher = keep[keep.length - 1];
        if (looksLikePerson(maybeTeacher)) { teacher = maybeTeacher; keep.pop(); }
      }
      name = keep.join(' ');
    } else {
      name = lines.shift();
      var rest = lines.slice();
      if (!location) {
        for (var i = rest.length - 1; i >= 0; i--) {
          if (looksLikePlace(rest[i])) {
            location = rest[i]; rest.splice(i, 1); break;
          }
        }
      }
      if (!teacher) {
        for (var j = rest.length - 1; j >= 0; j--) {
          if (looksLikePerson(rest[j])) {
            teacher = rest[j]; rest.splice(j, 1); break;
          }
        }
      }
      // 剩下的行通常是未带明显特征的教室/教师，按常见顺序兜底。
      if (!location && rest.length) {
        var tailIndex = rest.length - 1;
        var tail = rest[tailIndex];
        if (!teacher && rest.length === 1 && compact(tail).length <= 4 && /^[\u4e00-\u9fa5]{2,4}$/.test(compact(tail))) {
          teacher = tail; rest.splice(tailIndex, 1);
        } else if (compact(tail).length <= 36) {
          location = tail; rest.splice(tailIndex, 1);
        }
      }
      if (!teacher && rest.length) {
        var candidate = rest.shift();
        if (compact(candidate).length <= 24) teacher = candidate;
      }
      // 其他残余信息视为课程名的一部分（一般不会走到这里）。
      if (rest.length) name += ' ' + rest.join(' ');
    }

    name = cleanFieldValue(name)
      .replace(/^[、，,;；:：\-\s]+|[、，,;；:：\-\s]+$/g, '')
      .slice(0, 100);
    if (isNoiseName(name)) return null;

    teacher = cleanFieldValue(teacher).slice(0, 50);
    location = cleanFieldValue(location).replace(/^(?:地点|教室|上课地点)\s*[:：]\s*/, '').slice(0, 100);

    var periodInfo = meta.periodInfo;
    var start = periodInfo ? periodInfo.start : (options.start != null ? Number(options.start) : null);
    var end = periodInfo ? periodInfo.end : (options.end != null ? Number(options.end) : start);
    if (start == null) return null;
    start = clamp(start, 1, MAX_PERIOD);
    end = clamp(end == null ? start : end, start, MAX_PERIOD);

    var day = meta.explicitDay ? meta.day : (parseWeekday(options.day) || Number(options.day) || 0);
    if (!day || day < 1 || day > 7) return null;

    var weeks = Object.keys(meta.weeks).map(Number).filter(function (n) { return n >= 1 && n <= MAX_WEEK; }).sort(function (a, b) { return a - b; });
    // 特别紧凑的“1-16(单)”周次可能完全没有“周”字。
    if (!weeks.length && periodInfo === null) {
      var bareWeek = block.match(/(?:^|\n)\s*(\d{1,2}\s*-\s*\d{1,2})(?:\s*\(\s*([单双])\s*\))?\s*(?:\n|$)/);
      if (bareWeek) weeks = expandWeekExpression(bareWeek[1].replace(/\s+/g, ''), bareWeek[2] || '');
    }

    return {
      name: name,
      teacher: teacher,
      day: day,
      start: start,
      end: end,
      weeks: weeks,
      location: location,
      explicitDay: meta.explicitDay,
      explicitPeriod: !!(periodInfo && periodInfo.explicit)
    };
  }

  function mergePeriodInfo(a, b) {
    if (!a) return b;
    if (!b) return a;
    return {
      start: Math.min(a.start, b.start),
      end: Math.max(a.end, b.end),
      explicit: !!(a.explicit || b.explicit),
      bigSection: b.bigSection || a.bigSection
    };
  }

  // ---------------------------------------------------------------------------
  // 课程汇总与校验
  // ---------------------------------------------------------------------------

  function buildResult(drafts, meta) {
    meta = meta || {};
    var warnings = [];
    var grouped = {};
    var sessionKeys = {};
    var skipped = 0;
    var missingWeeks = 0;

    (drafts || []).forEach(function (draft) {
      if (!draft || !draft.name) { skipped++; return; }
      var name = cleanFieldValue(draft.name).slice(0, 100);
      var teacher = cleanFieldValue(draft.teacher || '').slice(0, 50);
      var location = cleanFieldValue(draft.location || '').slice(0, 100);
      var day = Number(draft.day), start = Number(draft.start), end = Number(draft.end);
      if (!name || isNoiseName(name) || !(day >= 1 && day <= 7) || !(start >= 1 && start <= MAX_PERIOD) || !(end >= start && end <= MAX_PERIOD)) {
        skipped++; return;
      }
      var weeks = Array.from(new Set((draft.weeks || []).map(Number).filter(function (n) { return n >= 1 && n <= MAX_WEEK; }))).sort(function (a, b) { return a - b; });
      if (!weeks.length) missingWeeks++;

      var key = idSafe(name) + '|' + idSafe(teacher);
      if (!grouped[key]) grouped[key] = { name: name, teacher: teacher, sessions: [] };
      var course = grouped[key];
      var sKey = key + '|' + day + '|' + start + '|' + end + '|' + weeks.join(',') + '|' + idSafe(location);
      if (sessionKeys[sKey]) return;
      sessionKeys[sKey] = true;
      course.sessions.push({ day: day, start: start, end: end, weeks: weeks, location: location });
    });

    var courses = Object.keys(grouped).map(function (key) { return grouped[key]; }).filter(function (course) { return course.sessions.length > 0; });
    courses.forEach(function (course) {
      course.sessions.sort(function (a, b) { return a.day - b.day || a.start - b.start || a.end - b.end; });
    });
    courses.sort(function (a, b) {
      var aMin = Math.min.apply(null, a.sessions.map(function (s) { return s.day * 100 + s.start; }));
      var bMin = Math.min.apply(null, b.sessions.map(function (s) { return s.day * 100 + s.start; }));
      return aMin - bMin || a.name.localeCompare(b.name, 'zh-CN');
    });

    if (skipped > 0) warnings.push('有 ' + skipped + ' 个单元格未能识别，已在预览中忽略。');
    if (missingWeeks > 0) warnings.push('有 ' + missingWeeks + ' 个上课时段没有写周次，已按「全学期」处理。');

    return {
      ok: courses.length > 0,
      sourceType: meta.sourceType || 'file',
      title: meta.title || '',
      suggestedTermName: meta.suggestedTermName || extractTermName(meta.rawText || meta.title || ''),
      courses: courses,
      warnings: warnings,
      stats: {
        courseCount: courses.length,
        sessionCount: courses.reduce(function (sum, c) { return sum + c.sessions.length; }, 0)
      }
    };
  }

  function extractTermName(text) {
    var s = toHalfWidth(text || '');
    var m = s.match(/(20\d{2})\s*[-—–至~]\s*(20\d{2})\s*学年\s*第?\s*([一二12])\s*学期/);
    if (m) {
      var num = m[3] === '一' || m[3] === '1' ? '第一' : '第二';
      return m[1] + '–' + m[2] + ' 学年' + num + '学期';
    }
    m = s.match(/(20\d{2})\s*年\s*(春|秋)\s*季学期/);
    if (m) return m[1] + ' ' + m[2] + '季学期';
    m = s.match(/(20\d{2})\s*[-—–]\s*(20\d{2})\s*学年/);
    if (m) return m[1] + '–' + m[2] + ' 学年';
    return '';
  }

  // ---------------------------------------------------------------------------
  // HTML 表格 / 网格
  // ---------------------------------------------------------------------------

  function stripHiddenNodes(node) {
    if (!node || !node.querySelectorAll) return;
    node.querySelectorAll('script,style,noscript,template,svg,[hidden],[aria-hidden="true"]').forEach(function (el) { el.remove(); });
    node.querySelectorAll('[style]').forEach(function (el) {
      var style = (el.getAttribute('style') || '').toLowerCase().replace(/\s+/g, '');
      if (style.indexOf('display:none') >= 0 || style.indexOf('visibility:hidden') >= 0) el.remove();
    });
  }

  function cellElementToText(cell) {
    if (!cell) return '';
    if (cell.nodeType === 3) return cell.nodeValue || '';
    var clone = cell.cloneNode(true);
    stripHiddenNodes(clone);
    var out = '';
    var BLOCK = /^(?:DIV|P|LI|UL|OL|TR|TABLE|SECTION|ARTICLE|HEADER|FOOTER|H[1-6]|BLOCKQUOTE|DL|DT|DD)$/;
    (function walk(node) {
      if (node.nodeType === 3) {
        out += node.nodeValue || '';
        return;
      }
      if (node.nodeType !== 1) return;
      var tag = (node.tagName || '').toUpperCase();
      if (tag === 'BR') { out += '\n'; return; }
      var block = BLOCK.test(tag);
      if (block) out += '\n';
      if (tag === 'TD' || tag === 'TH') out += '\n';
      Array.from(node.childNodes || []).forEach(walk);
      if (block) out += '\n';
    })(clone);
    // 网页单元格里的 div/br 经常一层套一层；这里统一压成单换行，保留行序即可。
    // 多门课写在同一格的情况，交给 parseCourseCell 的 segmentBlock 按周次行切分。
    return normalizeText(out).replace(/\n+/g, '\n');
  }

  function htmlTableToGrid(table) {
    var trs = Array.from(table.rows || []);
    if (!trs.length) return [];
    var rows = [];
    var occupied = {};
    var maxRows = Math.min(trs.length, 400);
    for (var r = 0; r < maxRows; r++) {
      rows[r] = rows[r] || [];
      var c = 0;
      var cells = Array.from(trs[r].cells || []);
      for (var ci = 0; ci < cells.length && c < 60; ci++) {
        while (occupied[r + ':' + c]) c++;
        var td = cells[ci];
        var rs = parseInt(td.getAttribute('rowspan') || '1', 10);
        var cs = parseInt(td.getAttribute('colspan') || '1', 10);
        rs = isFinite(rs) && rs > 0 ? Math.min(rs, maxRows - r) : 1;
        cs = isFinite(cs) && cs > 0 ? Math.min(cs, 40) : 1;
        var txt = cellElementToText(td);
        if (!txt && td.getAttribute && td.getAttribute('title')) txt = td.getAttribute('title');
        if (/^[0-9.]+$/.test(txt) && td.getAttribute && td.getAttribute('title')) txt = td.getAttribute('title');
        var anchor = { text: txt, row: r, col: c, rowSpan: rs, colSpan: cs, tag: (td.tagName || 'TD').toUpperCase() };
        for (var rr = r; rr < r + rs; rr++) {
          rows[rr] = rows[rr] || [];
          for (var cc = c; cc < c + cs; cc++) {
            occupied[rr + ':' + cc] = true;
            rows[rr][cc] = anchor;
          }
        }
        c += cs;
      }
    }
    return rows;
  }

  function stringRowsToGrid(rows) {
    return rows.map(function (row, r) {
      return row.map(function (text, c) {
        return { text: normalizeText(text), row: r, col: c, rowSpan: 1, colSpan: 1, tag: 'CELL' };
      });
    });
  }

  function findWeekdayHeader(grid) {
    var best = null;
    var limit = Math.min(grid.length, 14);
    for (var r = 0; r < limit; r++) {
      var map = {};
      var days = {};
      var rowCells = grid[r] || [];
      for (var c = 0; c < rowCells.length; c++) {
        var cell = rowCells[c];
        if (!cell || cell.row !== r) continue;
        var day = weekdayHeaderDay(cell.text);
        if (day) {
          for (var cc = cell.col; cc < cell.col + cell.colSpan; cc++) { map[cc] = day; days[day] = true; }
        }
      }
      var dayCount = Object.keys(days).length;
      if (dayCount >= 3) {
        var score = dayCount * 20 + Object.keys(map).length * 4 - r;
        if (!best || score > best.score) best = { row: r, map: map, score: score, dayCount: dayCount };
      }
    }
    return best;
  }

  function getHeaderLabelAnchors(grid, row) {
    var seen = {};
    return (grid[row] || []).filter(function (cell) {
      if (!cell || seen[cell.row + ':' + cell.col]) return false;
      seen[cell.row + ':' + cell.col] = true;
      return true;
    });
  }

  function computeRowPeriodRanges(grid, headerRow, minDayCol, lastRow) {
    var ranges = {};
    var nextPeriod = 1;
    for (var r = headerRow + 1; r <= lastRow; r++) {
      var cells = getHeaderLabelAnchors(grid, r).filter(function (cell) { return cell.col < minDayCol && cell.row === r; });
      var label = cells.map(function (cell) { return cell.text; }).join('\n');
      var info = parsePeriodsFromText(label, true) || parsePeriodsFromText(label, false);
      var hasCourseCell = false;
      for (var c = minDayCol; c < (grid[r] || []).length; c++) {
        var cell = grid[r][c];
        if (cell && cell.row === r && cell.col === c && cell.text && cell.text.trim()) { hasCourseCell = true; break; }
      }
      if (info) {
        var rowCell = cells.filter(function (cell) { return info && cell.text; })[0];
        var spanRows = rowCell ? rowCell.rowSpan : 1;
        var count = info.end - info.start + 1;
        if (spanRows > 1 && count === spanRows) {
          for (var k = 0; k < spanRows && r + k <= lastRow; k++) {
            ranges[r + k] = { start: info.start + k, end: info.start + k };
          }
        } else {
          ranges[r] = { start: info.start, end: info.end };
        }
        nextPeriod = Math.max(nextPeriod, info.end + 1);
      } else if (!ranges[r]) {
        if (/午休|休息|课间|午饭|晚饭/.test(label) && !hasCourseCell) {
          // 休息行不占周次，也不推进节次。
          ranges[r] = null;
        } else if (hasCourseCell || cells.some(function (cell) { return /第\s*\d/.test(cell.text); })) {
          ranges[r] = { start: nextPeriod, end: nextPeriod };
          nextPeriod += 1;
        } else {
          ranges[r] = null;
        }
      }
    }
    // 若某行没有独立标签但因上方 label 的 rowspan 而曾被填过，则保留。
    return ranges;
  }

  function analyzeWeekdayGrid(grid) {
    if (!grid || !grid.length) return null;
    var header = findWeekdayHeader(grid);
    if (!header) return null;
    var lastRow = grid.length - 1;
    var mappedCols = Object.keys(header.map).map(Number).sort(function (a, b) { return a - b; });
    if (mappedCols.length < 3) return null;
    var minDayCol = Math.min.apply(null, mappedCols);
    var lastCol = mappedCols[mappedCols.length - 1];
    var ranges = computeRowPeriodRanges(grid, header.row, minDayCol, lastRow);
    var drafts = [];
    var seenAnchors = {};
    var unrecognized = 0;

    for (var r = header.row + 1; r <= lastRow; r++) {
      for (var c = minDayCol; c <= lastCol; c++) {
        var cell = grid[r] && grid[r][c];
        if (!cell || !cell.text || !cell.text.trim()) continue;
        if (cell.row !== r || cell.col !== c) continue;
        var day = header.map[c];
        if (!day) continue;
        // 横向合并多个星期列的表头/装饰格不当作课程。
        if (cell.colSpan > 1 && c !== cell.col) continue;
        var anchorKey = cell.row + ':' + cell.col;
        if (seenAnchors[anchorKey]) continue;
        seenAnchors[anchorKey] = true;
        var rangeStart = ranges[r] && ranges[r].start;
        var endRow = Math.min(r + Math.max(1, cell.rowSpan) - 1, lastRow);
        var rangeEnd = ranges[endRow] ? ranges[endRow].end : (ranges[r] ? ranges[r].end : null);
        if (!rangeStart) {
          // 找不到节次标签的格子仍可尝试从格内文字提取；否则跳过。
          if (!/(?:第?\s*\d{1,2}\s*(?:-\s*\d{1,2}\s*)?(?:小)?节|第\s*\d+\s*大节)/.test(cell.text)) { unrecognized++; continue; }
          rangeStart = 1; rangeEnd = 1;
        }
        var parsed = parseCourseCell(cell.text, { day: day, start: rangeStart, end: rangeEnd || rangeStart });
        if (!parsed.length) unrecognized++;
        parsed.forEach(function (item) { drafts.push(item); });
      }
    }

    if (!drafts.length) return null;
    var result = buildResult(drafts, { sourceType: 'html', title: '' });
    if (unrecognized > 0) result.warnings.push('有 ' + unrecognized + ' 个课表格子未能识别。');
    result._score = result.stats.sessionCount * 12 + result.stats.courseCount * 3;
    return result;
  }

  function findRecordHeader(grid) {
    var best = null;
    var headerLimit = Math.min(grid.length, 10);
    for (var r = 0; r < headerLimit; r++) {
      var cells = getHeaderLabelAnchors(grid, r);
      var roles = {};
      var roleCount = {};
      cells.forEach(function (cell) {
        var t = compact(cell.text).replace(/[：:*（）()]/g, '');
        if (!t || t.length > 24) return;
        var role = '';
        if (/课程代码|课程编号|教学班|学分|课程性质|课程类别|考核方式|选课编号|班级|人数/.test(t)) return;
        if (/^(课程名称|课程名|课程|科目|教学班名称|课程标题)$/.test(t) || /(?:^|[^课程])(?:课程名称|课程名)$/.test(t)) role = 'name';
        else if (/(?:上课)?(?:星期|周几|上课日)/.test(t) || t === '上课星期') role = 'day';
        else if (/周次|周数|上课周|起止周/.test(t)) role = 'weeks';
        else if (/节次|节数|上课节/.test(t)) role = 'period';
        else if (/上课时间|排课时间|时间地点/.test(t)) role = 'time';
        else if (/教师|老师|任课|授课/.test(t)) role = 'teacher';
        else if (/地点|教室|上课地点|上课教室|场地/.test(t)) role = 'location';
        if (role) {
          for (var cc = cell.col; cc < cell.col + cell.colSpan; cc++) {
            roles[cc] = role;
            roleCount[role] = (roleCount[role] || 0) + 1;
          }
        }
      });
      if (!roleCount.name) continue;
      var hasDay = !!roleCount.day;
      var hasPeriod = !!roleCount.period;
      var hasTime = !!roleCount.time;
      if (!(hasDay && (hasPeriod || hasTime)) && !hasTime) continue;
      var score = 10 + (hasDay ? 8 : 0) + (hasPeriod ? 8 : 0) + (hasTime ? 10 : 0) + (roleCount.weeks ? 4 : 0) + (roleCount.location ? 2 : 0) + (roleCount.teacher ? 2 : 0) - r;
      if (!best || score > best.score) best = { row: r, roles: roles, score: score };
    }
    return best;
  }

  function analyzeRecordGrid(grid) {
    if (!grid || grid.length < 2) return null;
    var header = findRecordHeader(grid);
    if (!header) return null;
    var drafts = [];
    var skipped = 0;
    for (var r = header.row + 1; r < grid.length; r++) {
      var row = grid[r] || [];
      var byRole = {};
      var fullParts = [];
      var seen = {};
      row.forEach(function (cell) {
        if (!cell || seen[cell.col]) return;
        seen[cell.col] = true;
        var role = header.roles[cell.col] || header.roles[cell.col - 0];
        var text = normalizeText(cell.text);
        if (text) fullParts.push(text);
        if (role) {
          if (byRole[role]) byRole[role] += '\n' + text;
          else byRole[role] = text;
        }
      });
      var fullText = fullParts.join('\n');
      if (!fullText.trim()) continue;
      var name = cleanFieldValue((byRole.name || '').split('\n')[0] || '');
      // 有些记录表把课程名和教师用空格放在同一列，只取第一行/第一段。
      if (!name) { skipped++; continue; }
      var day = parseWeekday(byRole.day || '') || parseWeekday(byRole.time || '') || parseWeekday(fullText);
      var periodInfo = parsePeriodsFromText(byRole.period || '', true) || parsePeriodsFromText(byRole.time || '', false) || parsePeriodsFromText(fullText, false);
      if (!day || !periodInfo) { skipped++; continue; }
      var weeks = parseWeeks((byRole.weeks || '') + ' ' + (byRole.time || '') + ' ' + fullText.replace(name, ' '));
      var teacher = cleanFieldValue(byRole.teacher || '');
      var location = cleanFieldValue(byRole.location || '');
      // 时间列若把教师/地点也混在一起，按标签或换行尝试拆出。
      if (!teacher) {
        var tm = fullText.match(/(?:教师|老师)\s*[:：]\s*([^\n]+)/);
        if (tm) teacher = cleanFieldValue(tm[1]);
      }
      if (!location) {
        var lm = fullText.match(/(?:地点|教室)\s*[:：]\s*([^\n]+)/);
        if (lm) location = cleanFieldValue(lm[1]);
      }
      drafts.push({
        name: name, teacher: teacher, day: day, start: periodInfo.start, end: periodInfo.end,
        weeks: weeks, location: location
      });
    }
    if (!drafts.length) return null;
    var result = buildResult(drafts, { sourceType: 'html', title: '' });
    if (skipped > 0) result.warnings.push('有 ' + skipped + ' 行记录缺少星期或节次，已跳过。');
    result._score = result.stats.sessionCount * 12 + result.stats.courseCount * 3;
    return result;
  }

  // ---------------------------------------------------------------------------
  // 超星（学习通）导出的 Excel 课表
  // 结构：节次 | 时间 | 星期一 … 星期日；节次为 1、2、3 … 的小节，
  // 一大节课程会用合并单元格跨两行；一个格子里多门课用一行“…………”分隔。
  // 例：课程名 / 学校 / 教师【1-16周】 / 地点
  // ---------------------------------------------------------------------------

  function findXxtPeriodColumn(grid, headerRow, minDayCol) {
    var row = grid[headerRow] || [];
    for (var c = 0; c < minDayCol; c++) {
      var cell = row[c];
      if (cell && cell.row === headerRow && compact(cell.text).indexOf('节次') >= 0) return c;
    }
    return -1;
  }

  function isXxtBlockLine(line) {
    return /^(?:…{2,}|\.{4,}|·{4,}|—{4,}|-{4,})$/.test(String(line || '').trim());
  }

  function parseXxtCell(rawText, day, start, end) {
    var out = [];
    var text = normalizeText(rawText);
    // 超星把一个格子里的多门课用一整行“…………”隔开；先转成空行，复用多课切分。
    text = text.split('\n').reduce(function (lines, line) {
      if (isXxtBlockLine(line)) { if (lines.length && lines[lines.length - 1] !== '') lines.push(''); }
      else lines.push(line);
      return lines;
    }, []).join('\n');
    var blocks = text.split(/\n\s*\n+/).map(function (b) { return b.trim(); }).filter(Boolean);
    blocks.forEach(function (block) {
      var lines = block.split('\n').map(function (l) { return l.trim(); }).filter(Boolean);
      var weekLineIndex = -1;
      for (var i = 0; i < lines.length; i++) {
        if (/【[^【】]*周[^【】]*】/.test(lines[i]) || /\[[^\[\]]*周[^\[\]]*\]/.test(lines[i])) { weekLineIndex = i; break; }
      }
      if (weekLineIndex < 0) {
        // 没找到“【…周】”的行，交给通用格内解析兜底。
        parseCourseCell(block, { day: day, start: start, end: end }).forEach(function (item) { out.push(item); });
        return;
      }
      var teacher = '', weekText = '';
      var m = lines[weekLineIndex].match(/^(.*?)[【\[]\s*([^】\]]*?周[^】\]]*?)\s*[】\]]\s*$/);
      if (m) { teacher = cleanFieldValue(m[1]); weekText = m[2]; }
      else { weekText = lines[weekLineIndex]; }
      var before = [];
      for (var k = 0; k < weekLineIndex; k++) {
        var line = lines[k];
        // 第 2 行通常是学校名（长春科技学院 / 长春财经学院 等），不并入课程名。
        if (k > 0 && /^[\u4e00-\u9fa5A-Za-z0-9（）()·]{2,30}(?:大学|学院|校区|学校)(?:[（(][^）)]+[）)])?$/.test(compact(line))) continue;
        before.push(line);
      }
      var name = cleanFieldValue(before.join(' ')).replace(/[-—–]\s*$/, '').trim();
      if (!name || isNoiseName(name)) return;
      var after = lines.slice(weekLineIndex + 1).map(function (l) { return cleanFieldValue(l); }).filter(Boolean);
      var weeks = parseWeeks(weekText);
      if (!weeks.length && weekText.indexOf('周') < 0) weeks = parseWeeks(weekText + '周');
      out.push({
        name: name, teacher: teacher, day: day, start: start, end: end,
        weeks: weeks, location: after.join(' ')
      });
    });
    return out;
  }

  function analyzeXxtScheduleGrid(grid) {
    var header = findWeekdayHeader(grid);
    if (!header || header.dayCount < 5) return null;
    var mappedCols = Object.keys(header.map).map(Number).sort(function (a, b) { return a - b; });
    if (mappedCols.length < 5) return null;
    var minDayCol = mappedCols[0];
    var periodCol = findXxtPeriodColumn(grid, header.row, minDayCol);
    if (periodCol < 0) return null;
    var drafts = [], rowCount = 0;
    for (var r = header.row + 1; r < grid.length; r++) {
      var pCell = grid[r] && grid[r][periodCol];
      if (!pCell || pCell.row !== r) continue;
      var label = compact(pCell.text);
      var lm = label.match(/^(?:第)?(\d{1,2})(?:节)?$/);
      if (!lm) continue;
      var start = Number(lm[1]);
      if (!(start >= 1 && start <= MAX_PERIOD)) continue;
      rowCount++;
      for (var ci = 0; ci < mappedCols.length; ci++) {
        var c = mappedCols[ci];
        var cell = grid[r] && grid[r][c];
        if (!cell || cell.row !== r || cell.col !== c || !cell.text || !cell.text.trim()) continue;
        if (cell.colSpan > 1) continue;
        var day = header.map[c];
        if (!day) continue;
        var end = start + Math.max(1, cell.rowSpan) - 1;
        parseXxtCell(cell.text, day, start, end).forEach(function (item) { drafts.push(item); });
      }
    }
    if (!rowCount || !drafts.length) return null;
    var result = buildResult(drafts, { sourceType: 'html', title: '' });
    // 比通用周课表分析略高的权重：同一张表命中时优先采用这个更准确的专用解析。
    result._score = result.stats.sessionCount * 15 + result.stats.courseCount * 4;
    return result;
  }

  function parseGrid(grid, meta) {
    var best = null;
    var gridResult = analyzeWeekdayGrid(grid);
    if (gridResult) best = gridResult;
    var recordResult = analyzeRecordGrid(grid);
    if (recordResult && (!best || recordResult._score > best._score)) best = recordResult;
    var xxtResult = analyzeXxtScheduleGrid(grid);
    if (xxtResult && (!best || xxtResult._score > best._score)) best = xxtResult;
    if (!best) return null;
    if (meta) {
      if (meta.title) best.title = meta.title;
      if (meta.suggestedTermName) best.suggestedTermName = meta.suggestedTermName;
      if (meta.sourceType) best.sourceType = meta.sourceType;
    }
    delete best._score;
    return best;
  }

  function buildLeafCardsFromDocument(doc) {
    var nodes = doc.querySelectorAll('div,li,section,article,tr,dd,dl,a');
    var drafts = [];
    var count = 0;
    for (var i = 0; i < nodes.length && count < 900; i++) {
      var el = nodes[i];
      var text = cellElementToText(el);
      if (text.length < 10 || text.length > 600) continue;
      if (!/(?:周|星期|礼拜)[一二三四五六日天]/.test(text)) continue;
      if (!/(?:第?\s*\d{1,2}\s*(?:-\s*\d{1,2}\s*)?(?:小)?节|第\s*\d+\s*大节)/.test(text)) continue;
      if (!/\d{1,2}\s*(?:-\s*\d{1,2})?\s*(?:周|\([单双]\)|（[单双]）)/.test(text)) continue;
      // 只取最内层重复块，父容器文本很大，会被长度或子块条件过滤掉。
      var childHasSame = false;
      for (var j = 0; j < el.children.length; j++) {
        var ch = el.children[j];
        var ct = ch.textContent || '';
        var complete = /(?:周|星期|礼拜)[一二三四五六日天]/.test(ct) && /节/.test(ct) &&
          /(?:^|\D)\d{1,2}\s*(?:-\s*\d{1,2})?\s*(?:周|\(\s*[单双]\s*\)|（\s*[单双]\s*）)/.test(ct);
        if (complete) { childHasSame = true; break; }
      }
      if (childHasSame) continue;
      count++;
      var parsed = parseCourseCell(text, { day: 1, start: 1, end: 1 });
      parsed.forEach(function (draft) {
        if (draft.explicitDay && draft.explicitPeriod) drafts.push(draft);
      });
    }
    if (!drafts.length) return null;
    var result = buildResult(drafts, { sourceType: 'html' });
    result._score = result.stats.sessionCount * 10 + result.stats.courseCount * 2;
    return result;
  }

  function parseHtmlText(html, meta) {
    meta = meta || {};
    var doc;
    try {
      var Parser = root.DOMParser;
      if (!Parser) throw new Error('DOMParser unavailable');
      doc = new Parser().parseFromString(String(html || ''), 'text/html');
    } catch (err) {
      return { ok: false, sourceType: 'html', title: meta.title || '', courses: [], warnings: ['当前环境无法解析网页内容。'], stats: { courseCount: 0, sessionCount: 0 } };
    }
    stripHiddenNodes(doc);
    var title = normalizeText(doc.title || meta.title || '').slice(0, 120);
    var headingText = '';
    Array.from(doc.querySelectorAll('h1,h2,h3,.title,.page-title')).slice(0, 8).forEach(function (el) { headingText += ' ' + (el.textContent || ''); });
    var rawTop = normalizeText((doc.body ? doc.body.textContent : '').slice(0, 6000));
    var suggested = extractTermName(title + ' ' + headingText + ' ' + rawTop);

    var best = null;
    var tables = Array.from(doc.querySelectorAll('table')).slice(0, 120);
    tables.forEach(function (table) {
      var grid = htmlTableToGrid(table);
      var parsed = parseGrid(grid, { sourceType: 'html', title: title, suggestedTermName: suggested });
      if (parsed && (!best || parsed._score > best._score)) best = parsed;
    });
    var cards = buildLeafCardsFromDocument(doc);
    if (cards && (!best || cards._score > best._score)) best = cards;

    if (!best) {
      return { ok: false, sourceType: 'html', title: title, suggestedTermName: suggested, courses: [], warnings: ['没有在当前网页中识别到完整课表。请先登录教务系统，打开「我的课表 / 学期课表」周课表页面后再识别。'], stats: { courseCount: 0, sessionCount: 0 } };
    }
    if (title) best.title = title;
    if (suggested) best.suggestedTermName = suggested;
    delete best._score;
    return best;
  }

  // ---------------------------------------------------------------------------
  // CSV / 粘贴文本
  // ---------------------------------------------------------------------------

  function decodeBytes(input, fileName) {
    var bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
      return new TextDecoder('utf-8').decode(bytes.subarray(3));
    }
    if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
      return new TextDecoder('utf-16le').decode(bytes.subarray(2));
    }
    if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
      return new TextDecoder('utf-16be').decode(bytes.subarray(2));
    }
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (err) {
      try {
        return new TextDecoder('gb18030').decode(bytes);
      } catch (err2) {
        return new TextDecoder('utf-8').decode(bytes);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Safari .webarchive（iPhone Safari 分享 → 选项 → 网页归档 → 存储到文件）
  // ---------------------------------------------------------------------------

  function toUint8Array(input) {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (input && ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    return new Uint8Array(0);
  }

  function readBeUInt(data, offset, size) {
    var value = 0;
    for (var i = 0; i < size; i++) value = value * 256 + data[offset + i];
    return value;
  }

  function decodeUtf16Be(bytes) {
    try { return new TextDecoder('utf-16be').decode(bytes); }
    catch (err) {
      var out = '';
      for (var i = 0; i + 1 < bytes.length; i += 2) out += String.fromCharCode(bytes[i] * 256 + bytes[i + 1]);
      return out;
    }
  }

  /**
   * 轻量二进制 plist 解码器（bplist00），只实现 WebArchive 会用到的类型。
   * 返回普通 JS 对象/数组，二进制字段保持 Uint8Array。
   */
  function decodeBinaryPlist(input) {
    var data = toUint8Array(input);
    if (data.length < 40) throw new Error('plist too small');
    for (var m = 0; m < 8; m++) if (data[m] !== 'bplist00'.charCodeAt(m)) throw new Error('not a binary plist');
    var trailer = data.length - 32;
    var offsetSize = data[trailer + 6];
    var refSize = data[trailer + 7];
    var numObjects = readBeUInt(data, trailer + 8, 8);
    var topObject = readBeUInt(data, trailer + 16, 8);
    var offsetTable = readBeUInt(data, trailer + 24, 8);
    if (!offsetSize || !refSize || !numObjects || numObjects > 1000000 || offsetTable + numObjects * offsetSize > data.length) throw new Error('invalid plist trailer');
    var offsets = new Array(numObjects);
    for (var oi = 0; oi < numObjects; oi++) offsets[oi] = readBeUInt(data, offsetTable + oi * offsetSize, offsetSize);
    var cache = {};

    function readLength(offset, info) {
      if (info !== 0x0F) return { length: info, next: offset + 1 };
      var marker = data[offset + 1];
      var intSize = 1 << (marker & 0x0F);
      if ((marker >> 4) !== 0x1 || intSize > 8) throw new Error('invalid plist length');
      return { length: readBeUInt(data, offset + 2, intSize), next: offset + 2 + intSize };
    }

    function readObject(index, depth) {
      if (depth > 80) throw new Error('plist nested too deeply');
      if (cache[index] !== undefined) return cache[index];
      var offset = offsets[index];
      if (offset == null || offset >= data.length) throw new Error('invalid plist object offset');
      var marker = data[offset], type = marker >> 4, info = marker & 0x0F;
      var result, lengthInfo, next, end, i;

      if (type === 0x0) {
        result = info === 0x8 ? false : (info === 0x9 ? true : null);
      } else if (type === 0x1) {
        var intBytes = 1 << info;
        if (intBytes > 8) throw new Error('unsupported plist integer');
        result = intBytes === 8 ? Number(readBeUInt(data, offset + 1, 4)) * 4294967296 + readBeUInt(data, offset + 5, 4) : readBeUInt(data, offset + 1, intBytes);
      } else if (type === 0x2) {
        var realBytes = 1 << info, view = new DataView(data.buffer, data.byteOffset + offset + 1, realBytes);
        result = realBytes === 4 ? view.getFloat32(0, false) : view.getFloat64(0, false);
      } else if (type === 0x3) {
        var dateOffset = offset + 1;
        var dv = new DataView(data.buffer, data.byteOffset + dateOffset, 8);
        result = new Date((dv.getFloat64(0, false) + 978307200) * 1000);
      } else if (type === 0x4) {
        lengthInfo = readLength(offset, info); next = lengthInfo.next; end = next + lengthInfo.length;
        result = data.slice(next, Math.min(end, data.length));
      } else if (type === 0x5 || type === 0x7) {
        lengthInfo = readLength(offset, info); next = lengthInfo.next; end = next + lengthInfo.length;
        try { result = new TextDecoder('utf-8').decode(data.subarray(next, Math.min(end, data.length))); }
        catch (err) { result = ''; for (i = next; i < Math.min(end, data.length); i++) result += String.fromCharCode(data[i]); }
      } else if (type === 0x6) {
        lengthInfo = readLength(offset, info); next = lengthInfo.next; end = next + lengthInfo.length * 2;
        result = decodeUtf16Be(data.subarray(next, Math.min(end, data.length)));
      } else if (type === 0x8) {
        result = readBeUInt(data, offset + 1, info + 1);
      } else if (type === 0xA || type === 0xB || type === 0xC) {
        lengthInfo = readLength(offset, info); next = lengthInfo.next;
        result = []; cache[index] = result;
        for (i = 0; i < lengthInfo.length; i++) {
          var ref = readBeUInt(data, next + i * refSize, refSize);
          result.push(readObject(ref, depth + 1));
        }
      } else if (type === 0xD) {
        lengthInfo = readLength(offset, info); next = lengthInfo.next;
        result = {}; cache[index] = result;
        var refsStart = next, valuesStart = next + lengthInfo.length * refSize;
        for (i = 0; i < lengthInfo.length; i++) {
          var keyRef = readBeUInt(data, refsStart + i * refSize, refSize);
          var valRef = readBeUInt(data, valuesStart + i * refSize, refSize);
          var key = String(readObject(keyRef, depth + 1));
          Object.defineProperty(result, key, { value: readObject(valRef, depth + 1), writable: true, enumerable: true, configurable: true });
        }
      } else {
        throw new Error('unsupported plist marker 0x' + marker.toString(16));
      }
      cache[index] = result;
      return result;
    }

    return readObject(topObject, 0);
  }

  function parseXmlPlist(text) {
    var Parser = root.DOMParser;
    if (!Parser) throw new Error('DOMParser unavailable');
    var doc = new Parser().parseFromString(String(text || ''), 'application/xml');
    if (doc.querySelector('parsererror')) throw new Error('invalid XML plist');
    var plist = doc.querySelector('plist');
    if (!plist || !plist.firstElementChild) throw new Error('missing plist root');

    function valueOf(node) {
      var tag = node.tagName.toLowerCase();
      if (tag === 'dict') {
        var out = {}, kids = Array.from(node.children);
        for (var i = 0; i < kids.length; i++) {
          if (kids[i].tagName.toLowerCase() !== 'key') continue;
          if (i + 1 >= kids.length) break;
          Object.defineProperty(out, kids[i].textContent || '', { value: valueOf(kids[i + 1]), writable: true, enumerable: true, configurable: true });
          i++;
        }
        return out;
      }
      if (tag === 'array' || tag === 'set') return Array.from(node.children).map(valueOf);
      if (tag === 'data') {
        var b64 = (node.textContent || '').replace(/\s+/g, '');
        var bin = root.atob ? root.atob(b64) : '';
        var bytes = new Uint8Array(bin.length);
        for (var j = 0; j < bin.length; j++) bytes[j] = bin.charCodeAt(j);
        return bytes;
      }
      if (tag === 'true') return true;
      if (tag === 'false') return false;
      if (tag === 'integer') return parseInt(node.textContent || '0', 10);
      if (tag === 'real') return parseFloat(node.textContent || '0');
      if (tag === 'string' || tag === 'date' || tag === 'key') return node.textContent || '';
      return node.textContent || '';
    }
    return valueOf(plist.firstElementChild);
  }

  function extractWebArchiveHtml(root) {
    var main = root && (root.WebMainResource || root.webMainResource);
    var candidates = [];
    function addResource(resource) {
      if (!resource || !resource.WebResourceData) return;
      var mime = String(resource.WebResourceMIMEType || '').toLowerCase();
      var looksHtml = !mime || mime.indexOf('html') >= 0 || mime.indexOf('xhtml') >= 0;
      if (!looksHtml) return;
      var data = toUint8Array(resource.WebResourceData);
      if (!data.length) return;
      candidates.push(decodeBytes(data, ''));
    }
    addResource(main);
    var subs = root && (root.WebSubresources || root.webSubresources);
    if (Array.isArray(subs)) subs.forEach(addResource);
    return candidates;
  }

  /**
   * 读取 Safari 的 .webarchive（二进制或 XML plist）。它是旧版 iPhone Safari 上
   * “存储到文件”最方便的网页归档格式。
   */
  function parseWebArchive(input, meta) {
    meta = meta || {};
    var fail = function (message) {
      return { ok: false, sourceType: 'webarchive', title: meta.title || '', courses: [], warnings: [message], stats: { courseCount: 0, sessionCount: 0 } };
    };
    try {
      var bytes = toUint8Array(input);
      if (!bytes.length) return fail('这个网页归档文件是空的。');
      var isBinary = bytes.length >= 8;
      for (var i = 0; i < 8 && isBinary; i++) if (bytes[i] !== 'bplist00'.charCodeAt(i)) isBinary = false;
      var root;
      if (isBinary) root = decodeBinaryPlist(bytes);
      else {
        var xml = decodeBytes(bytes, meta.title || '');
        if (xml.indexOf('<plist') < 0) return fail('这不是 Safari 的 .webarchive 网页归档，也不是 HTML 文件。');
        root = parseXmlPlist(xml);
      }
      var htmls = extractWebArchiveHtml(root);
      if (!htmls.length) return fail('网页归档里没有找到 HTML 内容，请确认保存的是完整网页。');
      var best = null;
      htmls.forEach(function (html) {
        var candidate = parseHtmlText(html, { title: meta.title || '' });
        if (!best || (candidate.ok && (!best.ok || candidate.stats.sessionCount > best.stats.sessionCount))) best = candidate;
      });
      best.sourceType = 'webarchive';
      if (!best.ok) best.warnings = (best.warnings || []).concat('网页归档里没有识别到课表。请确认归档时页面已显示完整周课表。');
      return best;
    } catch (err) {
      return fail('读取 Safari 网页归档失败：' + (err && err.message ? err.message : '文件格式无法识别'));
    }
  }

  function detectDelimiter(text) {
    var sample = String(text || '').split(/\r?\n/).filter(Boolean).slice(0, 8).join('\n');
    var candidates = [',', '\t', ';'];
    var best = ',', bestScore = -1;
    candidates.forEach(function (d) {
      var score = 0;
      sample.split(/\r?\n/).forEach(function (line) {
        var count = 0, quoted = false;
        for (var i = 0; i < line.length; i++) {
          if (line[i] === '"') quoted = !quoted;
          else if (!quoted && line[i] === d) count++;
        }
        if (count) score += count;
      });
      if (score > bestScore) { bestScore = score; best = d; }
    });
    return best;
  }

  function parseDelimited(text, delimiter) {
    delimiter = delimiter || detectDelimiter(text);
    var rows = [], row = [], field = '', quoted = false;
    var src = String(text || '').replace(/^\ufeff/, '');
    for (var i = 0; i < src.length; i++) {
      var ch = src[i];
      if (quoted) {
        if (ch === '"') {
          if (src[i + 1] === '"') { field += '"'; i++; }
          else quoted = false;
        } else field += ch;
      } else if (ch === '"') {
        quoted = true;
      } else if (ch === delimiter) {
        row.push(field); field = '';
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && src[i + 1] === '\n') i++;
        row.push(field); field = '';
        if (row.some(function (v) { return String(v).trim() !== ''; })) rows.push(row);
        row = [];
      } else field += ch;
    }
    if (field.length || row.length) {
      row.push(field);
      if (row.some(function (v) { return String(v).trim() !== ''; })) rows.push(row);
    }
    return rows;
  }

  function parseCsvText(text, meta) {
    var rows = parseDelimited(text).map(function (row) { return row.map(function (cell) { return normalizeText(cell); }); });
    var result = parseGrid(stringRowsToGrid(rows), Object.assign({ sourceType: 'csv', rawText: text.slice(0, 6000) }, meta || {}));
    if (result) return result;
    var pasted = parsePlainTextLines(text, meta);
    if (pasted.ok) return pasted;
    return { ok: false, sourceType: 'csv', title: (meta && meta.title) || '', courses: [], warnings: ['CSV 中没有识别到课程表。请确认文件包含星期、节次/时间和课程名称。'], stats: { courseCount: 0, sessionCount: 0 } };
  }

  function parsePlainTextLines(text, meta) {
    meta = meta || {};
    var lines = normalizeText(text).split('\n').map(function (l) { return l.trim(); }).filter(Boolean);
    var drafts = [];
    lines.forEach(function (line) {
      if (!/(?:星期|礼拜|周)[一二三四五六日天]/.test(line)) return;
      if (!/(?:第?\s*\d{1,2}\s*(?:-\s*\d{1,2}\s*)?(?:小)?节|第\s*[0-9一二三四五六七八九十]+\s*大节)/.test(line)) return;
      var parsed = parseCourseCell(line, { day: 1, start: 1, end: 1 });
      parsed.forEach(function (draft) {
        if (draft.explicitDay && draft.explicitPeriod) drafts.push(draft);
      });
    });
    var result = buildResult(drafts, { sourceType: 'text', title: meta.title || '', rawText: text.slice(0, 6000) });
    if (!result.ok) result.warnings = ['没有识别到带「星期 + 节次 + 课程名」的课表文本。'];
    return result;
  }

  function parseTextSmart(text, meta) {
    meta = meta || {};
    var trimmed = String(text || '').trim();
    if (/<table[\s>]/i.test(trimmed) || /<html[\s>]/i.test(trimmed) || /<tr[\s>]/i.test(trimmed) || /<body[\s>]/i.test(trimmed)) {
      return parseHtmlText(trimmed, meta);
    }
    if (/BEGIN:VCALENDAR/i.test(trimmed)) {
      if (meta.termStart) return parseICS(trimmed, { termStart: meta.termStart, totalWeeks: meta.totalWeeks, periods: meta.periods, title: meta.title });
      return { ok: false, sourceType: 'ics', title: meta.title || '', courses: [], warnings: ['ICS 日历需要指定第 1 周周一后才能换算周次。'], needsTermStart: true, stats: { courseCount: 0, sessionCount: 0 } };
    }
    if (/<[a-z][\s\S]*>/i.test(trimmed)) {
      var htmlResult = parseHtmlText(trimmed, meta);
      if (htmlResult.ok) return htmlResult;
    }
    if (/\t|,/.test(trimmed)) {
      var csvResult = parseCsvText(trimmed, meta);
      if (csvResult.ok) return csvResult;
    }
    return parsePlainTextLines(trimmed, meta);
  }

  // ---------------------------------------------------------------------------
  // Excel
  // ---------------------------------------------------------------------------

  function parseXlsx(arrayBuffer, meta) {
    meta = meta || {};
    var XLSX = root.XLSX || (typeof globalThis !== 'undefined' ? globalThis.XLSX : null);
    if (!XLSX) return { ok: false, sourceType: 'excel', title: meta.title || '', courses: [], warnings: ['Excel 解析组件未加载。'], stats: { courseCount: 0, sessionCount: 0 } };
    var workbook;
    try {
      workbook = XLSX.read(arrayBuffer, { type: 'array', cellDates: true });
    } catch (err) {
      return { ok: false, sourceType: 'excel', title: meta.title || '', courses: [], warnings: ['无法读取这个 Excel 文件，请确认文件未加密、扩展名为 .xlsx 或 .xls。'], stats: { courseCount: 0, sessionCount: 0 } };
    }
    var best = null;
    var warnings = [];
    workbook.SheetNames.forEach(function (sheetName) {
      var ws = workbook.Sheets[sheetName];
      if (!ws || !ws['!ref']) return;
      var raw;
      try {
        raw = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '', blankrows: true });
      } catch (err) { return; }
      if (!raw.length) return;
      var maxCols = 0;
      raw.forEach(function (row) { maxCols = Math.max(maxCols, row.length); });
      var rows = [];
      for (var r = 0; r < raw.length; r++) {
        rows[r] = [];
        for (var c = 0; c < maxCols; c++) {
          rows[r][c] = { text: normalizeText(raw[r] && raw[r][c] != null ? raw[r][c] : ''), row: r, col: c, rowSpan: 1, colSpan: 1, tag: 'XLSX' };
        }
      }
      (ws['!merges'] || []).forEach(function (merge) {
        var sr = merge.s.r, sc = merge.s.c, er = merge.e.r, ec = merge.e.c;
        if (sr >= rows.length || sc >= maxCols) return;
        var anchor = rows[sr][sc];
        anchor.rowSpan = Math.max(1, er - sr + 1);
        anchor.colSpan = Math.max(1, ec - sc + 1);
        for (var rr = sr; rr <= Math.min(er, rows.length - 1); rr++) {
          for (var cc = sc; cc <= Math.min(ec, maxCols - 1); cc++) rows[rr][cc] = anchor;
        }
      });
      var headerSample = raw.slice(0, 12).map(function (row) { return (row || []).join(' '); }).join(' ');
      var parsed = parseGrid(rows, { sourceType: 'excel', title: meta.title || sheetName, suggestedTermName: extractTermName(sheetName + ' ' + headerSample) });
      if (parsed) {
        parsed.title = sheetName || parsed.title;
        parsed._sheet = sheetName;
        if (!best || parsed._score > best._score) best = parsed;
        else delete parsed._score;
      }
    });
    if (!best) {
      return { ok: false, sourceType: 'excel', title: meta.title || '', courses: [], warnings: ['Excel 里没有找到可识别的课表。请确认选中了包含星期和节次的课表工作表。'], stats: { courseCount: 0, sessionCount: 0 } };
    }
    delete best._score;
    if (meta.title) best.title = meta.title;
    return best;
  }

  // ---------------------------------------------------------------------------
  // ICS
  // ---------------------------------------------------------------------------

  function unfoldIcs(text) {
    var source = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    var raw = source.split('\n');
    var lines = [];
    raw.forEach(function (line) {
      if (/^[ \t]/.test(line) && lines.length) lines[lines.length - 1] += line.slice(1);
      else lines.push(line);
    });
    return lines;
  }

  function unescapeIcs(value) {
    return String(value || '')
      .replace(/\\n/gi, '\n')
      .replace(/\\,/g, ',')
      .replace(/\\;/g, ';')
      .replace(/\\\\/g, '\\')
      .trim();
  }

  function parseIcsDate(value) {
    var m = String(value || '').trim().match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?)?(Z)?$/);
    if (!m) return null;
    var year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
    var hour = m[4] ? Number(m[4]) : 0, minute = m[5] ? Number(m[5]) : 0, second = m[6] ? Number(m[6]) : 0;
    var date;
    if (m[7]) {
      date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
    } else {
      date = new Date(year, month - 1, day, hour, minute, second, 0);
    }
    var local = new Date(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours(), date.getMinutes(), 0, 0);
    return { date: local, allDay: !m[4] };
  }

  function parseIcsDuration(value) {
    var m = String(value || '').match(/^(-)?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i);
    if (!m) return 0;
    var mins = Number(m[2] || 0) * 7 * 1440 + Number(m[3] || 0) * 1440 + Number(m[4] || 0) * 60 + Number(m[5] || 0) + Math.round(Number(m[6] || 0) / 60);
    return m[1] ? -mins : mins;
  }

  function icsTimestamp(date) {
    return date.getFullYear() + pad2(date.getMonth() + 1) + pad2(date.getDate()) + 'T' + pad2(date.getHours()) + pad2(date.getMinutes());
  }

  function expandIcsEvent(event, cap) {
    cap = cap || 366;
    var start = parseIcsDate(event.DTSTART);
    if (!start || start.allDay) return [];
    var endParsed = event.DTEND ? parseIcsDate(event.DTEND) : null;
    var durationMin = endParsed && !endParsed.allDay ? Math.round((endParsed.date - start.date) / MIN) : 0;
    if (!durationMin && event.DURATION) durationMin = parseIcsDuration(event.DURATION);
    if (!durationMin || durationMin <= 0) durationMin = 45;

    var rule = {};
    String(event.RRULE || '').split(';').forEach(function (piece) {
      var m = piece.match(/^([^=]+)=(.*)$/);
      if (m) rule[m[1].toUpperCase()] = m[2];
    });
    var untilParsed = rule.UNTIL ? parseIcsDate(rule.UNTIL.replace(/T235959Z?$/, 'T235959').replace(/T000000Z?$/, 'T235959')) : null;
    var untilDate = untilParsed ? untilParsed.date : null;
    var countLimit = rule.COUNT ? Math.max(1, Number(rule.COUNT) || 1) : (untilDate ? cap : 1);
    var interval = Math.max(1, Number(rule.INTERVAL) || 1);
    var occurrences = [];
    var seen = {};
    function push(date) {
      date = new Date(date.getFullYear(), date.getMonth(), date.getDate(), start.date.getHours(), start.date.getMinutes(), 0, 0);
      if (date < start.date) return false;
      if (untilDate && dateOnly(date) > dateOnly(untilDate)) return false;
      var key = icsTimestamp(date);
      if (!seen[key]) { seen[key] = true; occurrences.push(date); }
      return true;
    }

    if (!rule.FREQ) {
      push(start.date);
    } else if (rule.FREQ === 'DAILY') {
      for (var d = 0; occurrences.length < countLimit && d < cap * 2; d++) {
        var date = addDays(dateOnly(start.date), d * interval);
        date.setHours(start.date.getHours(), start.date.getMinutes(), 0, 0);
        if (untilDate && dateOnly(date) > dateOnly(untilDate)) break;
        push(date);
      }
    } else if (rule.FREQ === 'WEEKLY') {
      var dayMap = { MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6, SU: 0 };
      var byDays = String(rule.BYDAY || '').split(',').map(function (x) { return dayMap[x.trim().slice(-2).toUpperCase()]; }).filter(function (x) { return x != null; });
      if (!byDays.length) byDays = [start.date.getDay()];
      // 以周一为一周起点，按 BYDAY 在每周内依次产生。
      var firstMonday = mondayOf(start.date);
      for (var w = 0; occurrences.length < countLimit && w < cap; w++) {
        var weekStart = addDays(firstMonday, w * 7 * interval);
        var daysInWeek = byDays.slice().sort(function (a, b) { return ((a + 6) % 7) - ((b + 6) % 7); });
        for (var bi = 0; bi < daysInWeek.length; bi++) {
          var offset = (daysInWeek[bi] + 6) % 7;
          var occ = addDays(weekStart, offset);
          occ.setHours(start.date.getHours(), start.date.getMinutes(), 0, 0);
          if (occ < start.date) continue;
          if (untilDate && occ > untilDate) return;
          push(occ);
          if (occurrences.length >= countLimit) break;
        }
        if (untilDate && addDays(weekStart, 6) > untilDate && occurrences.length) break;
      }
    } else {
      // 不支持的重复频率：保留最初的单次事件，避免整份日历空白。
      push(start.date);
    }

    var exdates = {};
    if (event.EXDATE) {
      String(event.EXDATE).split(',').forEach(function (v) {
        var parsed = parseIcsDate(v.trim());
        if (parsed) exdates[icsTimestamp(parsed.date)] = true;
      });
    }
    return occurrences.filter(function (date) { return !exdates[icsTimestamp(date)]; }).map(function (date) {
      return { date: date, startMin: date.getHours() * 60 + date.getMinutes(), durationMin: durationMin };
    });
  }

  function periodsAt(periods, minute) {
    var list = (periods && periods.length ? periods : defaultPeriods()).map(function (p, i) {
      return { index: i + 1, startMin: minutesOf(p.start), endMin: minutesOf(p.end) };
    }).filter(function (p) { return p.startMin != null && p.endMin != null; });
    if (!list.length) return null;
    var bestStart = list[0];
    var bestEnd = list[list.length - 1];
    var minStartDiff = Infinity, minEndDiff = Infinity;
    list.forEach(function (p) {
      var ds = Math.abs(p.startMin - minute);
      if (ds < minStartDiff) { minStartDiff = ds; bestStart = p; }
    });
    var endMinute = minute + 0;
    list.forEach(function (p) {
      var de = Math.abs(p.endMin - endMinute);
      if (de < minEndDiff) { minEndDiff = de; bestEnd = p; }
    });
    return { start: bestStart.index, end: bestEnd.index, startDiff: minStartDiff, endDiff: minEndDiff, list: list };
  }

  function defaultPeriods() {
    return [
      { start: '08:00', end: '08:45' }, { start: '08:55', end: '09:40' },
      { start: '10:00', end: '10:45' }, { start: '10:55', end: '11:40' },
      { start: '14:00', end: '14:45' }, { start: '14:55', end: '15:40' },
      { start: '16:00', end: '16:45' }, { start: '16:55', end: '17:40' },
      { start: '19:00', end: '19:45' }, { start: '19:55', end: '20:40' },
      { start: '20:50', end: '21:35' }, { start: '21:45', end: '22:30' }
    ];
  }

  /**
   * ICS 会用真实日期表达课程。传入 termStart（第 1 周周一）和 periods（作息），
   * 解析器把每次发生换算为“周次 + 星期 + 节次”，与其余导入格式统一。
   */
  function parseICS(text, options) {
    options = options || {};
    var termStart = parseDateString(options.termStart) || mondayOf(new Date());
    var totalWeeks = Math.max(1, options.totalWeeks || 24);
    var periods = options.periods || defaultPeriods();
    var lines = unfoldIcs(text);
    var events = [];
    var current = null;
    var calendarName = '';
    lines.forEach(function (line) {
      if (/^BEGIN:VEVENT/i.test(line)) { current = { EXDATE: [] }; return; }
      if (/^END:VEVENT/i.test(line)) { if (current) events.push(current); current = null; return; }
      var colon = line.indexOf(':');
      if (colon < 0) return;
      var head = line.slice(0, colon), value = line.slice(colon + 1);
      var name = head.split(';')[0].toUpperCase();
      if (current) {
        if (name === 'EXDATE') current.EXDATE.push(value);
        else if (!current[name]) current[name] = value;
      } else if (name === 'X-WR-CALNAME') calendarName = unescapeIcs(value);
    });
    if (!events.length) {
      return { ok: false, sourceType: 'ics', title: options.title || '', courses: [], warnings: ['这个 ICS 文件里没有日历事件。'], stats: { courseCount: 0, sessionCount: 0 } };
    }

    var grouped = {};
    var outside = 0, mismatched = 0, allDay = 0;
    events.forEach(function (event) {
      var summary = unescapeIcs(event.SUMMARY || '') || '未命名课程';
      var start = parseIcsDate(event.DTSTART);
      if (!start || start.allDay) { allDay++; return; }
      var occurrences = expandIcsEvent(event, 366);
      var desc = unescapeIcs(event.DESCRIPTION || '');
      var teacherMatch = desc.match(/(?:任课教师|授课教师|教师|老师)\s*[:：]\s*([^\n]+)/);
      var teacher = teacherMatch ? cleanFieldValue(teacherMatch[1]) : '';
      var loc = unescapeIcs(event.LOCATION || '');
      if (!loc) {
        var locMatch = desc.match(/(?:上课地点|教学地点|地点|教室)\s*[:：]\s*([^\n]+)/);
        if (locMatch) loc = cleanFieldValue(locMatch[1]);
      }
      loc = cleanFieldValue(loc.replace(/\n/g, ' ')).slice(0, 100);
      var endParsed = event.DTEND ? parseIcsDate(event.DTEND) : null;
      var durationMin = endParsed && !endParsed.allDay ? Math.round((endParsed.date - start.date) / MIN) : 0;
      if (!durationMin && event.DURATION) durationMin = parseIcsDuration(event.DURATION);
      if (!durationMin || durationMin <= 0) durationMin = 45;

      occurrences.forEach(function (occ) {
        var week = Math.floor(diffDays(termStart, occ.date) / 7) + 1;
        if (week < 1 || week > totalWeeks) { outside++; return; }
        var day = ((occ.date.getDay() + 6) % 7) + 1;
        var startP = periodsAt(periods, occ.startMin);
        var endMinute = occ.startMin + durationMin;
        // 找离结束时间最近的节次结束时间；需要至少不早于开始节。
        var endIndex = startP.start;
        var minDiff = Infinity;
        startP.list.forEach(function (p) {
          if (p.index < startP.start) return;
          var diff = Math.abs(p.endMin - endMinute);
          if (diff < minDiff) { minDiff = diff; endIndex = p.index; }
        });
        if (startP.startDiff > 15 || minDiff > 20) mismatched++;
        var key = idSafe(summary) + '|' + idSafe(teacher);
        if (!grouped[key]) grouped[key] = { name: cleanFieldValue(summary).slice(0, 100), teacher: teacher, map: {} };
        var skey = day + '|' + startP.start + '|' + endIndex + '|' + idSafe(loc);
        if (!grouped[key].map[skey]) grouped[key].map[skey] = { day: day, start: startP.start, end: endIndex, weeksSet: {}, location: loc };
        grouped[key].map[skey].weeksSet[week] = true;
      });
    });

    var courses = Object.keys(grouped).map(function (key) {
      var g = grouped[key];
      return {
        name: g.name, teacher: g.teacher,
        sessions: Object.keys(g.map).map(function (sk) {
          var s = g.map[sk];
          return { day: s.day, start: s.start, end: s.end, weeks: Object.keys(s.weeksSet).map(Number).sort(function (a, b) { return a - b; }), location: s.location };
        }).sort(function (a, b) { return a.day - b.day || a.start - b.start; })
      };
    }).filter(function (c) { return c.sessions.length > 0; });
    var result = buildResult(courses.reduce(function (arr, c) {
      c.sessions.forEach(function (s) { arr.push({ name: c.name, teacher: c.teacher, day: s.day, start: s.start, end: s.end, weeks: s.weeks, location: s.location }); });
      return arr;
    }, []), { sourceType: 'ics', title: options.title || calendarName || 'ICS 日历' });
    result.suggestedTermName = extractTermName(calendarName || options.title || '');
    if (outside > 0 && result.ok) result.warnings.push('有 ' + outside + ' 次课程不在当前学期周次内，已忽略；可调整第 1 周周一后重新导入。');
    if (mismatched > 0) result.warnings.push('有 ' + mismatched + ' 次课程的上下课时间与当前作息表不完全一致，已匹配到最接近的节次。');
    if (allDay > 0) result.warnings.push('有 ' + allDay + ' 个全天事件没有具体上课时间，已忽略。');
    if (!result.ok) result.warnings.unshift('日历里没有落在所选学期（第 1 周周一起的 ' + totalWeeks + ' 周）的课程，请检查开学日期。');
    return result;
  }

  // ---------------------------------------------------------------------------
  // 对外 API
  // ---------------------------------------------------------------------------

  return {
    DAY_NAMES: DAY_NAMES,
    parseWeekday: parseWeekday,
    parseWeeks: parseWeeks,
    parsePeriodsFromText: parsePeriodsFromText,
    parseCourseCell: parseCourseCell,
    parseDelimited: parseDelimited,
    decodeBytes: decodeBytes,
    parseHtmlText: parseHtmlText,
    parseCsvText: parseCsvText,
    parseXlsx: parseXlsx,
    parseICS: parseICS,
    parseWebArchive: parseWebArchive,
    parseTextSmart: parseTextSmart,
    parsePlainTextLines: parsePlainTextLines,
    extractTermName: extractTermName,
    defaultPeriods: defaultPeriods,
    minutesOf: minutesOf,
    parseDateString: parseDateString,
    mondayOf: mondayOf,
    addDays: addDays,
    diffDays: diffDays,
    ymd: ymd,
    dateOnly: dateOnly,
    normalizeText: normalizeText,
    _internals: {
      htmlTableToGrid: htmlTableToGrid,
      stringRowsToGrid: stringRowsToGrid,
      analyzeWeekdayGrid: analyzeWeekdayGrid,
      analyzeRecordGrid: analyzeRecordGrid,
      parseGrid: parseGrid,
      expandIcsEvent: expandIcsEvent,
      parseIcsDate: parseIcsDate,
      decodeBinaryPlist: decodeBinaryPlist
    }
  };
});
