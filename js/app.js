/* global Capacitor */
(function () {
  'use strict';

  var P = window.KJ && window.KJ.parsers;
  if (!P) return;

  var STORE_KEY = 'kejian.timetable.v1';
  var BACKUP_KEY = 'kejian.timetable.autobak.v1';
  var SNAPSHOT_KEY = 'kejian.timetable.snapshots.v1';
  var PALETTE = [
    { id: 'jade', name: '松绿' },
    { id: 'sky', name: '晴蓝' },
    { id: 'lilac', name: '雾紫' },
    { id: 'peach', name: '蜜桃' },
    { id: 'lemon', name: '柠檬' },
    { id: 'rose', name: '豆沙' },
    { id: 'sea', name: '海盐' },
    { id: 'clay', name: '陶土' }
  ];
  var PALETTE_IDS = PALETTE.map(function (x) { return x.id; });
  var DAY_SHORT = ['', '一', '二', '三', '四', '五', '六', '日'];
  var SOURCE_LABELS = { html: '教务网页', webarchive: 'Safari 网页归档', excel: 'Excel', csv: 'CSV', ics: 'ICS 日历', text: '粘贴文本', json: '备份' };
  // 长春财经学院 · 2026–2027 学年第一学期（学校教务处官网校历与作息）
  // 第 1 周周一 2026-08-31；教务处“当前教学周”页面 2026-12-14 为第 16 周。
  // 5 月 1 日–9 月 30 日执行夏季作息，其余时间执行冬季作息。
  var CCUFE_PRESET = {
    school: '长春财经学院',
    termName: '2026–2027 学年第一学期',
    termStart: '2026-08-31',
    totalWeeks: 16,
    sourceUrl: 'https://jw.ccufe.edu.cn/admin/login',
    winterPeriods: [
      { start: '08:00', end: '08:45' }, { start: '08:55', end: '09:40' },
      { start: '10:00', end: '10:45' }, { start: '10:55', end: '11:40' },
      { start: '13:00', end: '13:45' }, { start: '13:50', end: '14:35' },
      { start: '14:50', end: '15:35' }, { start: '15:40', end: '16:25' },
      { start: '18:10', end: '18:55' }, { start: '19:05', end: '19:50' }
    ],
    summerPeriods: [
      { start: '08:00', end: '08:45' }, { start: '08:55', end: '09:40' },
      { start: '10:00', end: '10:45' }, { start: '10:55', end: '11:40' },
      { start: '13:30', end: '14:15' }, { start: '14:20', end: '15:05' },
      { start: '15:20', end: '16:05' }, { start: '16:10', end: '16:55' },
      { start: '18:10', end: '18:55' }, { start: '19:05', end: '19:50' }
    ]
  };
  var SHEET_FOOTER_TYPES = { 'course-detail': 1, 'import-preview': 1, 'confirm': 1, 'url': 1, 'paste': 1, 'course-form': 1, 'periods': 1, 'parse-error': 1, 'web-fallback': 1 };
  var MAX_COURSE_WEEKS = 40;
  var TOAST_ICON = { ok: 'check', error: 'close' };

  var state = null;
  var ui = {
    tab: 'schedule',
    viewWeek: 1,
    sheet: null,
    pendingImport: null,
    pendingBackup: null,
    courseDraft: null,
    busy: false,
    lastTab: null,
    suppressClickUntil: 0
  };
  var sheetReturnFocus = null;
  var toastTimer = null;
  var touchState = null;

  // ---------------------------------------------------------------------------
  // DOM + text helpers
  // ---------------------------------------------------------------------------

  function $(selector, root) { return (root || document).querySelector(selector); }
  function $all(selector, root) { return Array.from((root || document).querySelectorAll(selector)); }
  function icon(name, extra) {
    return '<svg class="icon' + (extra ? ' ' + extra : '') + '" aria-hidden="true"><use href="#i-' + name + '"></use></svg>';
  }
  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function attr(value) { return esc(value); }
  function clone(value) { return JSON.parse(JSON.stringify(value)); }
  function clamp(value, min, max) {
    value = Number(value);
    if (!isFinite(value)) return min;
    return Math.max(min, Math.min(max, value));
  }
  function clampInt(value, min, max, fallback) {
    var n = parseInt(value, 10);
    if (!isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  }
  function uniqueSorted(numbers) {
    return Array.from(new Set((numbers || []).map(Number).filter(function (n) { return isFinite(n); }))).sort(function (a, b) { return a - b; });
  }
  function makeId(prefix) {
    return prefix + '_' + Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-4);
  }
  function nextPaint() {
    return new Promise(function (resolve) {
      requestAnimationFrame(function () { requestAnimationFrame(resolve); });
    });
  }

  // ---------------------------------------------------------------------------
  // Date + week helpers
  // ---------------------------------------------------------------------------

  function todayDate() { return P.dateOnly(new Date()); }
  function dateFrom(value) { return P.parseDateString(value) || todayDate(); }
  function guessTermStart(now) {
    now = now || new Date();
    var year = now.getFullYear();
    var month = now.getMonth() + 1;
    var base;
    if (month >= 8) base = new Date(year, 8, 1, 12);
    else if (month === 1) base = new Date(year - 1, 8, 1, 12);
    else base = new Date(year, 1, 20, 12);
    // 取该日期当天或之后的第一个周一，更接近多数高校“九月第一周”的校历。
    var monday = P.mondayOf(base);
    if (P.ymd(monday) !== P.ymd(base)) monday = P.addDays(monday, 7);
    return P.ymd(monday);
  }
  function termStartDate() { return dateFrom(state.profile.termStart); }
  function currentWeek(now) {
    var today = now ? P.dateOnly(now) : todayDate();
    return Math.floor(P.diffDays(termStartDate(), today) / 7) + 1;
  }
  function isInTerm(week) { return week >= 1 && week <= state.profile.totalWeeks; }
  function clampViewWeek(week) { return clamp(week, 1, state.profile.totalWeeks); }
  function initialViewWeek() {
    var w = currentWeek();
    if (w < 1) return 1;
    if (w > state.profile.totalWeeks) return state.profile.totalWeeks;
    return w;
  }
  function resetViewToTerm() { ui.viewWeek = initialViewWeek(); }
  function weekStartDate(week) { return P.addDays(termStartDate(), (week - 1) * 7); }
  function dateForLesson(week, day) { return P.addDays(termStartDate(), (week - 1) * 7 + (day - 1)); }
  function weekdayOf(date) { return ((date.getDay() + 6) % 7) + 1; }
  function weekRangeLabel(week) {
    var a = weekStartDate(week), b = P.addDays(a, 6);
    return (a.getMonth() + 1) + '月' + a.getDate() + '日 – ' + (b.getMonth() + 1) + '月' + b.getDate() + '日';
  }
  function monthDayLabel(date) { return (date.getMonth() + 1) + '月' + date.getDate() + '日'; }
  function fullDateLabel(date) { return date.getFullYear() + '年' + (date.getMonth() + 1) + '月' + date.getDate() + '日'; }
  function shortTimeLabel(date) {
    if (!date || isNaN(date.getTime())) return '';
    var now = new Date();
    var hm = String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
    if (date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()) return '今天 ' + hm;
    return (date.getMonth() + 1) + '月' + date.getDate() + '日 ' + hm;
  }
  function fromIso(value) { var d = new Date(value); return isNaN(d.getTime()) ? null : d; }

  // ---------------------------------------------------------------------------
  // State model
  // ---------------------------------------------------------------------------

  function ccuPeriodsForSeason(season) {
    var source = season === 'summer' ? CCUFE_PRESET.summerPeriods : CCUFE_PRESET.winterPeriods;
    return source.map(function (p) { return { start: p.start, end: p.end }; });
  }
  function ccuSeasonFor(now) {
    var month = (now || new Date()).getMonth() + 1;
    return month >= 5 && month <= 9 ? 'summer' : 'winter';
  }
  function isCcuSchool() {
    return !!(state && state.profile && state.profile.school === CCUFE_PRESET.school);
  }
  function usesCcuFlavor() {
    return !state || !state.profile || !state.profile.school || state.profile.school === CCUFE_PRESET.school;
  }

  function emptyState() {
    return {
      version: 1,
      profile: {
        school: CCUFE_PRESET.school,
        termName: CCUFE_PRESET.termName,
        termStart: CCUFE_PRESET.termStart,
        totalWeeks: CCUFE_PRESET.totalWeeks
      },
      courses: [],
      periods: ccuPeriodsForSeason(ccuSeasonFor(new Date())),
      settings: { lastSchoolUrl: CCUFE_PRESET.sourceUrl },
      meta: { lastImport: null }
    };
  }

  function validTime(value) { return typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value); }
  function sanitizePeriods(raw) {
    var defaults = P.defaultPeriods();
    if (!Array.isArray(raw) || raw.length < 8 || raw.length > 16) return defaults;
    var out = [];
    for (var i = 0; i < raw.length; i++) {
      var item = raw[i] || {};
      var start = validTime(item.start) ? item.start : (defaults[i] ? defaults[i].start : null);
      var end = validTime(item.end) ? item.end : (defaults[i] ? defaults[i].end : null);
      if (!start || !end) return defaults;
      var sm = P.minutesOf(start), em = P.minutesOf(end);
      if (sm == null || em == null || em <= sm) return defaults;
      if (i > 0 && sm < P.minutesOf(out[i - 1].end)) return defaults;
      out.push({ start: start, end: end });
    }
    return out;
  }

  function hashText(value) {
    var s = String(value || ''), h = 0;
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return h;
  }
  function colorForName(name) { return PALETTE_IDS[hashText(name) % PALETTE_IDS.length]; }
  function validColor(color, name) { return PALETTE_IDS.indexOf(color) >= 0 ? color : colorForName(name); }

  function normalizeLastImport(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var at = fromIso(raw.at);
    if (!at) return null;
    return {
      sourceType: typeof raw.sourceType === 'string' ? raw.sourceType : 'file',
      sourceName: typeof raw.sourceName === 'string' ? raw.sourceName.slice(0, 160) : '课表导入',
      at: at.toISOString(),
      courseCount: clampInt(raw.courseCount, 0, 999, 0),
      sessionCount: clampInt(raw.sessionCount, 0, 9999, 0),
      mode: raw.mode === 'merge' ? 'merge' : 'replace'
    };
  }

  function sanitizeState(raw) {
    var src = raw && typeof raw === 'object' ? raw : {};
    var profile = src.profile && typeof src.profile === 'object' ? src.profile : {};
    var fallback = emptyState();
    var termStartDateObj = P.parseDateString(profile.termStart);
    if (termStartDateObj) termStartDateObj = P.mondayOf(termStartDateObj);
    var termStart = termStartDateObj ? P.ymd(termStartDateObj) : fallback.profile.termStart;
    var totalWeeks = clampInt(profile.totalWeeks, 1, 30, 20);
    var periods = sanitizePeriods(src.periods);
    var courseIds = {}, sessionIds = {}, courses = [];

    (Array.isArray(src.courses) ? src.courses : []).slice(0, 120).forEach(function (rawCourse) {
      if (!rawCourse || typeof rawCourse !== 'object') return;
      var name = String(rawCourse.name == null ? '' : rawCourse.name).trim().slice(0, 100);
      if (!name) return;
      var teacher = String(rawCourse.teacher == null ? '' : rawCourse.teacher).trim().slice(0, 50);
      var id = (typeof rawCourse.id === 'string' && rawCourse.id) ? rawCourse.id.slice(0, 80) : makeId('c');
      if (courseIds[id]) id = makeId('c');
      courseIds[id] = true;
      var sessions = [];
      (Array.isArray(rawCourse.sessions) ? rawCourse.sessions : []).slice(0, 40).forEach(function (rawSession) {
        if (!rawSession || typeof rawSession !== 'object') return;
        var day = Number(rawSession.day), start = Number(rawSession.start), end = Number(rawSession.end);
        if (!(day >= 1 && day <= 7) || !(start >= 1 && start <= periods.length) || !(end >= start && end <= periods.length)) return;
        var weeks = uniqueSorted((Array.isArray(rawSession.weeks) ? rawSession.weeks : []).filter(function (w) { return Number(w) >= 1 && Number(w) <= MAX_COURSE_WEEKS; }));
        var sid = (typeof rawSession.id === 'string' && rawSession.id) ? rawSession.id.slice(0, 80) : makeId('s');
        if (sessionIds[sid]) sid = makeId('s');
        sessionIds[sid] = true;
        sessions.push({
          id: sid, day: day, start: start, end: end, weeks: weeks,
          location: String(rawSession.location == null ? '' : rawSession.location).trim().slice(0, 100)
        });
      });
      if (!sessions.length) return;
      sessions.sort(function (a, b) { return a.day - b.day || a.start - b.start || a.end - b.end; });
      courses.push({ id: id, name: name, teacher: teacher, color: validColor(rawCourse.color, name), sessions: sessions });
    });

    var settings = src.settings && typeof src.settings === 'object' ? src.settings : {};
    var meta = src.meta && typeof src.meta === 'object' ? src.meta : {};
    return {
      version: 1,
      profile: {
        school: String(profile.school == null ? '' : profile.school).trim().slice(0, 40),
        termName: String(profile.termName == null ? '' : profile.termName).trim().slice(0, 60),
        termStart: termStart,
        totalWeeks: totalWeeks
      },
      courses: courses,
      periods: periods,
      settings: { lastSchoolUrl: typeof settings.lastSchoolUrl === 'string' ? settings.lastSchoolUrl.slice(0, 500) : '' },
      meta: { lastImport: normalizeLastImport(meta.lastImport) }
    };
  }

  function loadState() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (raw) return sanitizeState(JSON.parse(raw));
    } catch (err) { /* try backup below */ }
    try {
      var backup = localStorage.getItem(BACKUP_KEY);
      if (backup) return sanitizeState(JSON.parse(backup));
    } catch (err2) { /* ignore */ }
    return emptyState();
  }

  function saveState() {
    try {
      var next = JSON.stringify(state);
      var old = localStorage.getItem(STORE_KEY);
      if (old && old !== next) localStorage.setItem(BACKUP_KEY, old);
      localStorage.setItem(STORE_KEY, next);
      return true;
    } catch (err) {
      showToast('无法写入本机存储，请检查浏览器设置', { error: true, duration: 3600 });
      return false;
    }
  }

  function readSnapshots() {
    try {
      var raw = JSON.parse(localStorage.getItem(SNAPSHOT_KEY) || '[]');
      return Array.isArray(raw) ? raw : [];
    } catch (err) { return []; }
  }
  function writeSnapshots(list) {
    try { localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(list.slice(-5))); } catch (err) { /* ignore */ }
  }
  function pushSnapshot(reason) {
    var list = readSnapshots();
    list.push({ at: new Date().toISOString(), reason: reason, data: clone(state) });
    writeSnapshots(list);
  }
  function popSnapshot() {
    var list = readSnapshots();
    var snap = list.pop();
    if (snap) writeSnapshots(list);
    return snap || null;
  }
  function latestSnapshot() {
    var list = readSnapshots();
    return list.length ? list[list.length - 1] : null;
  }

  function weeksForRange(start, end, parity) {
    var out = [];
    for (var w = start; w <= end; w++) {
      if (parity === 'odd' && w % 2 === 0) continue;
      if (parity === 'even' && w % 2 === 1) continue;
      out.push(w);
    }
    return out;
  }
  function allWeeks() {
    var out = [];
    for (var w = 1; w <= state.profile.totalWeeks; w++) out.push(w);
    return out;
  }
  function weeksForMode(mode, customWeeks) {
    if (mode === 'all') return [];
    if (mode === 'odd') return allWeeks().filter(function (w) { return w % 2 === 1; });
    if (mode === 'even') return allWeeks().filter(function (w) { return w % 2 === 0; });
    return uniqueSorted(customWeeks).filter(function (w) { return w >= 1 && w <= MAX_COURSE_WEEKS; });
  }
  function arraysEqual(a, b) {
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  function modeForWeeks(weeks) {
    var w = uniqueSorted(weeks);
    if (!w.length || arraysEqual(w, allWeeks())) return 'all';
    if (arraysEqual(w, allWeeks().filter(function (x) { return x % 2 === 1; }))) return 'odd';
    if (arraysEqual(w, allWeeks().filter(function (x) { return x % 2 === 0; }))) return 'even';
    return 'custom';
  }
  function sessionAppliesToWeek(session, week) {
    if (!session || session.day == null || week < 1 || week > state.profile.totalWeeks) return false;
    return !session.weeks || !session.weeks.length || session.weeks.indexOf(week) >= 0;
  }
  function weeksLabel(weeks, totalWeeks) {
    totalWeeks = totalWeeks == null ? state.profile.totalWeeks : totalWeeks;
    var w = uniqueSorted(weeks);
    if (!w.length) return '全学期';
    var all = []; for (var i = 1; i <= totalWeeks; i++) all.push(i);
    if (arraysEqual(w, all)) return '全学期';
    if (arraysEqual(w, all.filter(function (x) { return x % 2 === 1; }))) return '单周';
    if (arraysEqual(w, all.filter(function (x) { return x % 2 === 0; }))) return '双周';
    var parts = [], start = w[0], prev = w[0];
    function finish() { parts.push(start === prev ? String(start) : start + '–' + prev); }
    for (var j = 1; j < w.length; j++) {
      if (w[j] === prev + 1) { prev = w[j]; }
      else { finish(); start = prev = w[j]; }
    }
    finish();
    return parts.join('、') + '周';
  }
  function weeksChipLabel(weeks, totalWeeks) {
    var label = weeksLabel(weeks, totalWeeks);
    return label === '全学期' || label === '单周' || label === '双周' ? label : label.replace(/周$/, '');
  }
  function overlapWeeks(a, b) {
    var aa = a && a.length ? a : allWeeks();
    var bb = b && b.length ? b : allWeeks();
    var set = {};
    aa.forEach(function (w) { set[w] = true; });
    return uniqueSorted(bb.filter(function (w) { return set[w]; }));
  }
  function periodTimes(session) {
    var pStart = state.periods[session.start - 1] || { start: '--:--', end: '--:--' };
    var pEnd = state.periods[session.end - 1] || pStart;
    return { start: pStart.start, end: pEnd.end, startMin: P.minutesOf(pStart.start), endMin: P.minutesOf(pEnd.end) };
  }
  function formatClock12(time) { return time; }

  function sessionsForWeek(week) {
    var out = [];
    state.courses.forEach(function (course) {
      course.sessions.forEach(function (session) {
        if (sessionAppliesToWeek(session, week)) out.push({ course: course, session: session });
      });
    });
    return out;
  }
  function sessionsForDay(day, week) {
    return sessionsForWeek(week).filter(function (item) { return item.session.day === day; }).sort(function (a, b) {
      return a.session.start - b.session.start || a.session.end - b.session.end || a.course.name.localeCompare(b.course.name, 'zh-CN');
    });
  }
  function sessionsForDate(date) {
    var week = Math.floor(P.diffDays(termStartDate(), date) / 7) + 1;
    if (!isInTerm(week)) return { week: week, inTerm: false, items: [] };
    return { week: week, inTerm: true, items: sessionsForDay(weekdayOf(date), week) };
  }

  function layoutDayItems(items) {
    var sorted = items.slice().sort(function (a, b) { return a.session.start - b.session.start || b.session.end - a.session.end; });
    var clusters = [], current = null;
    sorted.forEach(function (item) {
      if (!current || item.session.start > current.maxEnd) {
        current = { items: [], maxEnd: 0 };
        clusters.push(current);
      }
      current.items.push(item);
      current.maxEnd = Math.max(current.maxEnd, item.session.end);
    });
    clusters.forEach(function (cluster) {
      var lanes = [];
      cluster.items.forEach(function (item) {
        var placed = false;
        for (var i = 0; i < lanes.length; i++) {
          if (lanes[i] < item.session.start) { lanes[i] = item.session.end; item.lane = i; placed = true; break; }
        }
        if (!placed) { item.lane = lanes.length; lanes.push(item.session.end); }
      });
      cluster.items.forEach(function (item) { item.lanes = lanes.length; });
    });
    return sorted;
  }

  function mergeCourses(existing, incoming) {
    var out = existing.map(function (c) { return clone(c); });
    incoming.forEach(function (inc) {
      var match = out.find(function (c) {
        return compactKey(c.name) === compactKey(inc.name) && compactKey(c.teacher) === compactKey(inc.teacher || '');
      });
      if (!match) {
        out.push({
          id: makeId('c'), name: inc.name, teacher: inc.teacher || '', color: validColor(inc.color, inc.name),
          sessions: (inc.sessions || []).map(function (s) { return { id: makeId('s'), day: s.day, start: s.start, end: s.end, weeks: uniqueSorted(s.weeks), location: s.location || '' }; })
        });
        return;
      }
      var existingKeys = {};
      match.sessions.forEach(function (s) {
        existingKeys[s.day + '|' + s.start + '|' + s.end + '|' + uniqueSorted(s.weeks).join(',') + '|' + compactKey(s.location)] = true;
      });
      (inc.sessions || []).forEach(function (s) {
        var key = s.day + '|' + s.start + '|' + s.end + '|' + uniqueSorted(s.weeks).join(',') + '|' + compactKey(s.location);
        if (!existingKeys[key]) {
          existingKeys[key] = true;
          match.sessions.push({ id: makeId('s'), day: s.day, start: s.start, end: s.end, weeks: uniqueSorted(s.weeks), location: s.location || '' });
        }
      });
    });
    return out;
  }
  function compactKey(value) { return String(value || '').replace(/\s+/g, '').toLowerCase(); }

  // ---------------------------------------------------------------------------
  // Demo timetable (fictional, fully editable)
  // ---------------------------------------------------------------------------

  function sampleCourse(name, teacher, color, sessions) {
    return {
      id: makeId('c'), name: name, teacher: teacher, color: color,
      sessions: sessions.map(function (s) {
        return { id: makeId('s'), day: s[0], start: s[1], end: s[2], weeks: s[3], location: s[4] };
      })
    };
  }
  function sampleState() {
    var start = P.ymd(P.addDays(P.mondayOf(todayDate()), -8 * 7));
    return {
      version: 1,
      profile: { school: '课间示例大学', termName: '演示学期', termStart: start, totalWeeks: 18 },
      periods: P.defaultPeriods(),
      courses: [
        sampleCourse('高等数学（上）', '林知远', 'jade', [[1, 1, 2, weeksForRange(1, 16), '博学楼 A201']]),
        sampleCourse('大学英语（三）', '周岚', 'sky', [[1, 3, 4, weeksForRange(1, 16), '外语楼 305'], [3, 1, 2, weeksForRange(1, 15, 'odd'), '外语楼 语音室']]),
        sampleCourse('数据结构', '陈屿', 'sea', [[2, 1, 2, weeksForRange(1, 16), '信息楼 B302']]),
        sampleCourse('线性代数', '林知远', 'lemon', [[2, 5, 6, weeksForRange(1, 16), '博学楼 A201']]),
        sampleCourse('中国近现代史纲要', '苏禾', 'rose', [[3, 3, 4, weeksForRange(1, 16), '明德楼 101']]),
        sampleCourse('大学物理', '贺川', 'lilac', [[3, 7, 8, weeksForRange(1, 16), '理科楼 101']]),
        sampleCourse('操作系统', '陈屿', 'peach', [[4, 1, 2, weeksForRange(1, 16), '信息楼 B302']]),
        sampleCourse('体育（羽毛球）', '周驰', 'clay', [[4, 5, 6, weeksForRange(1, 16), '东区体育馆']]),
        sampleCourse('形势与政策', '沈清', 'clay', [[5, 3, 4, weeksForRange(5, 12), '明德楼 201']]),
        sampleCourse('数据结构实验', '陈屿', 'rose', [[5, 5, 6, weeksForRange(1, 16, 'odd'), '信息楼 机房 4']]),
        sampleCourse('人工智能导论', '顾言', 'sky', [[5, 7, 8, weeksForRange(1, 8), '信息楼 B101']]),
        sampleCourse('影视鉴赏', '江月', 'lilac', [[3, 9, 10, weeksForRange(5, 12), '艺术学院 小剧场']]),
        sampleCourse('大学物理实验', '贺川', 'sea', [[2, 7, 8, weeksForRange(1, 16, 'even'), '理科楼 实验中心 203']])
      ],
      settings: { lastSchoolUrl: '' },
      meta: { lastImport: null }
    };
  }

  function loadDemo() {
    if (state.courses.length) {
      openSheet({ type: 'confirm', config: {
        title: '载入示例课表？',
        copy: '<strong>当前课表会被示例内容替换。</strong>原课表会先保留为可撤销备份，之后可在设置里恢复。',
        icon: 'spark', confirmLabel: '载入示例', confirmAction: 'confirm-load-demo', confirmClass: 'btn-primary'
      } });
      return;
    }
    applyDemo();
  }
  function applyDemo() {
    state = sampleState();
    saveState();
    resetViewToTerm();
    ui.tab = 'schedule';
    closeSheet();
    render({ scroll: true });
    showToast('已载入示例课表，点按课程块试试看');
  }

  // ---------------------------------------------------------------------------
  // Main page rendering
  // ---------------------------------------------------------------------------

  function brandMark() {
    return '<span class="brand-mark" aria-hidden="true"><i></i><i></i><i></i><i></i></span>';
  }
  function brandLockup() {
    return '<span class="brand-lockup">' + brandMark() + '<span class="brand-name">课间</span></span>';
  }
  function heroCalendarSvg() {
    return [
      '<svg viewBox="0 0 136 100" aria-hidden="true">',
      '<g fill="none" stroke="#E7DFD0" stroke-width="1"><path d="M5 24H131M5 47H131M5 70H131M5 93H131M23 5V97M41 5V97M59 5V97M77 5V97M95 5V97M113 5V97"/></g>',
      '<rect x="6" y="5" width="16" height="40" rx="4" fill="#6DA389"/>',
      '<rect x="24" y="28" width="16" height="18" rx="4" fill="#F0C778"/>',
      '<rect x="43" y="5" width="15" height="40" rx="4" fill="#EF9A7B"/>',
      '<rect x="61" y="28" width="15" height="40" rx="4" fill="#9A86C3"/>',
      '<rect x="79" y="49" width="15" height="18" rx="4" fill="#7FB4C3"/>',
      '<rect x="98" y="5" width="15" height="18" rx="4" fill="#E9C270"/>',
      '<rect x="116" y="28" width="15" height="40" rx="4" fill="#83AE98"/>',
      '<rect x="98" y="49" width="15" height="40" rx="4" fill="#E7B0BC"/>',
      '<rect x="6" y="73" width="16" height="18" rx="4" fill="#B7CEE0"/>',
      '</svg>'
    ].join('');
  }

  function renderOnboarding() {
    return [
      '<div class="page-inner page-onboarding">',
      '<div class="onboarding-top">', brandLockup(), '<span class="brand-tag">' + esc(isCcuSchool() ? '长春财经学院' : '大学课表') + ' · 离线可用</span></div>',
      showIosInstallTip() ? installTipHtml() : '',
      isCcuSchool() ? '<div class="ccufe-mini">' + icon('spark') + '<span><b>长春财经学院</b> · 2026–2027 学年第一学期校历与作息已预置</span></div>' : '',
      '<section class="welcome-card" aria-labelledby="welcome-title">',
      '<div class="welcome-copy">',
      '<span class="welcome-eyebrow">', icon('spark'), '你好，新学期</span>',
      '<h1 class="welcome-title" id="welcome-title">把课表，<br><em>放进口袋。</em></h1>',
      '<p class="welcome-desc">从学校教务网站导入一次，以后打开就能看。</p>',
      '</div>',
      '<div class="hero-float"><i></i>周五 · 两节课</div>',
      '<div class="hero-cal" aria-hidden="true"><div class="hero-cal-top"><b>第 9 周</b><span><i></i><i></i><i></i></span></div>', heroCalendarSvg(), '</div>',
      '</section>',
      '<div class="welcome-actions">',
      '<button class="btn btn-primary btn-xl btn-block" type="button" data-action="open-url-sheet"><span class="btn-label">', icon('link'), '<span>从教务网站导入</span></span>', icon('arrow'), '</button>',
      '<div class="button-row">',
      '<button class="btn btn-soft" type="button" data-action="pick-file">', icon('folder'), '导入 Excel / ICS</button>',
      '<button class="btn btn-soft" type="button" data-action="load-demo">', icon('spark'), '先看示例</button>',
      '</div>',
      '<button class="quick-manual" type="button" data-action="open-course-form">或，手动添加第一门课</button>',
      '</div>',
      '<div class="feature-grid">',
      '<div class="feature-item"><strong>导入一次</strong><span>以后离线打开</span></div>',
      '<div class="feature-item"><strong>一眼看清</strong><span>周课表与今日</span></div>',
      '<div class="feature-item"><strong>只在本机</strong><span>无账号无广告</span></div>',
      '</div>',
      '<p class="privacy-line">', icon('shield'), '无账号 · 无广告 · 课表只在本机</p>',
      '</div>'
    ].join('');
  }

  function weekBadgeState(viewWeek, cw) {
    if (cw < 1) return viewWeek === 1 ? { text: '未开学', off: true } : null;
    if (cw > state.profile.totalWeeks) return viewWeek === state.profile.totalWeeks ? { text: '假期中', off: true } : null;
    if (viewWeek === cw) return { text: '本周', off: false };
    return { text: '非本周', off: true };
  }

  function renderScheduleBlock(item, viewWeek, periods) {
    var course = item.course, s = item.session;
    var top = ((s.start - 1) / periods * 100).toFixed(4);
    var height = ((s.end - s.start + 1) / periods * 100).toFixed(4);
    var left = (item.lane / item.lanes * 100).toFixed(4);
    var width = (100 / item.lanes).toFixed(4);
    var isShort = s.end === s.start;
    var time = periodTimes(s);
    var aria = course.name + '，周' + DAY_SHORT[s.day] + '第' + s.start + '到' + s.end + '节，' + weeksLabel(s.weeks) + '，' + (s.location || '未填写地点');
    return '<button type="button" class="course-block tone-' + esc(course.color) + (isShort ? ' is-short' : '') + '" data-action="open-course" data-course-id="' + attr(course.id) + '" ' +
      'style="top:calc(' + top + '% + 2px);height:calc(' + height + '% - 4px);left:calc(' + left + '% + 1.5px);width:calc(' + width + '% - 3px)" ' +
      'aria-label="' + attr(aria) + '" title="' + attr(course.name + ' · ' + (s.location || '未填写地点') + ' · ' + time.start + '–' + time.end) + '">' +
      '<span class="course-block-name">' + esc(course.name) + '</span>' +
      (isShort ? '' : '<span class="course-block-room">' + esc(s.location || '地点待定') + '</span>') +
      '</button>';
  }

  function renderTimetable(viewWeek) {
    var total = state.profile.totalWeeks;
    viewWeek = clamp(viewWeek, 1, total);
    var weekItems = sessionsForWeek(viewWeek);
    var maxEnd = 0;
    weekItems.forEach(function (item) { maxEnd = Math.max(maxEnd, item.session.end); });
    var periods = Math.max(8, Math.min(state.periods.length, maxEnd || 8));
    var today = todayDate();
    var todayKey = P.ymd(today);
    var cw = currentWeek();
    var badge = weekBadgeState(viewWeek, cw);
    var inTerm = isInTerm(cw);
    var termBits = [];
    if (state.profile.school) termBits.push('<span>' + esc(state.profile.school) + '</span>');
    termBits.push('<span>' + esc(state.profile.termName || '我的课表') + '</span>');
    termBits.push('<span>共 ' + total + ' 周</span>');
    var kicker = termBits.join('<i class="dot"></i>');
    var range = weekRangeLabel(viewWeek);
    var showBack = inTerm && viewWeek !== cw;
    var dayByIndex = {};
    weekItems.forEach(function (item) { (dayByIndex[item.session.day] = dayByIndex[item.session.day] || []).push(item); });

    var headCells = '';
    for (var d = 1; d <= 7; d++) {
      var date = dateForLesson(viewWeek, d);
      var isToday = P.ymd(date) === todayKey;
      headCells += '<div class="day-head-cell' + (isToday ? ' is-today' : '') + (d >= 6 ? ' is-weekend' : '') + '">' +
        '<span class="weekday">' + DAY_SHORT[d] + '</span><span class="daynum">' + date.getDate() + '</span></div>';
    }

    var timeSlots = '';
    for (var p = 0; p < periods; p++) timeSlots += '<div class="time-slot" title="第' + (p + 1) + '节 · ' + esc(state.periods[p].start) + '–' + esc(state.periods[p].end) + '">' + esc(state.periods[p].start) + '</div>';

    var dayCols = '';
    for (var day = 1; day <= 7; day++) {
      var cols = '';
      for (var row = 0; row < periods; row++) cols += '<span class="slot-line"></span>';
      var blocks = '';
      var dayDate = dateForLesson(viewWeek, day);
      var todayClass = P.ymd(dayDate) === todayKey ? ' is-today' : '';
      var weekendClass = day >= 6 ? ' is-weekend' : '';
      var laid = layoutDayItems(dayByIndex[day] || []);
      laid.forEach(function (item) { if (item.session.start <= periods) blocks += renderScheduleBlock(item, viewWeek, periods); });
      dayCols += '<div class="day-col' + todayClass + weekendClass + '" data-day="' + day + '" style="grid-column:' + (day + 1) + '">' + cols + blocks + '</div>';
    }

    var footRight = showBack
      ? '<button type="button" class="return-week" data-action="go-current-week">' + icon('undo') + '回到第 ' + cw + ' 周</button>'
      : '<span class="swipe-hint">左右滑动切换周次</span>';

    return [
      '<div class="page-inner page-schedule">',
      '<header class="schedule-head">',
      '<div class="topline">', brandLockup(), '<div class="top-actions">',
      '<button type="button" class="icon-btn" data-action="open-course-form" aria-label="手动添加课程">', icon('plus'), '</button>',
      '</div></div>',
      '<p class="term-kicker">', kicker, '</p>',
      '<div class="week-heading"><div>',
      '<h1 class="week-title">第 ' + viewWeek + ' 周' + (badge ? '<span class="week-badge' + (badge.off ? ' is-off' : '') + '">' + badge.text + '</span>' : '') + '</h1>',
      '<p class="week-range">' + esc(range) + '</p>',
      '</div><div class="week-switcher">',
      '<button type="button" class="week-control" data-action="prev-week" aria-label="上一周"' + (viewWeek <= 1 ? ' disabled' : '') + '>' + icon('left') + '</button>',
      '<button type="button" class="week-control" data-action="next-week" aria-label="下一周"' + (viewWeek >= total ? ' disabled' : '') + '>' + icon('right') + '</button>',
      '</div></div>',
      '<div class="week-foot-row"><button type="button" class="week-picker-link" data-action="open-week-picker">选择周次' + icon('chevron-down') + '</button>' + footRight + '</div>',
      '</header>',
      '<section class="timetable-card" aria-label="第' + viewWeek + '周课表">',
      '<div class="day-head"><div class="day-rail">节</div>' + headCells + '</div>',
      '<div class="grid" style="--periods:' + periods + '"><div class="time-col">' + timeSlots + '</div>' + dayCols + '</div>',
      '</section>',
      weekItems.length === 0 ? '<div class="empty-week-note">这一周没有安排课程。可以切换周次看看，或点右上角的 ＋ 添加课程。</div>' : '',
      '<div class="schedule-foot">' + icon('shield') + '<span>数据只保存在此设备 · 没网也能看</span></div>',
      '</div>'
    ].join('');
  }

  function renderGoodDate(date) { return monthDayLabel(date) + ' · 星期' + DAY_SHORT[weekdayOf(date)]; }

  function heroMeta(session) {
    var bits = [];
    if (session.location) bits.push('<span>' + icon('pin') + esc(session.location) + '</span>');
    if (state.courses.length) {
      var course = null;
      // teacher is attached by caller when available
    }
    return bits.join('');
  }
  function metaHtml(item) {
    var bits = [];
    if (item.session.location) bits.push('<span>' + icon('pin') + esc(item.session.location) + '</span>');
    if (item.course.teacher) bits.push('<span>' + icon('user') + esc(item.course.teacher) + '</span>');
    return bits.join('');
  }
  function countdownLabel(diff) {
    if (diff <= 0) return '马上开始';
    if (diff < 60) return diff + ' 分钟';
    var h = Math.floor(diff / 60), m = diff % 60;
    return m === 0 ? h + ' 小时' : h + ' 小时 ' + m + ' 分';
  }

  function renderTodayHero(now, todayItems) {
    var cw = currentWeek(now);
    var nowMin = now.getHours() * 60 + now.getMinutes();
    if (!state.courses.length) {
      return '<section class="now-card is-rest">' +
        '<div class="now-top"><span class="now-label">' + icon('spark') + '还没有课表</span><span class="now-pill">从导入开始</span></div>' +
        '<h2 class="now-title">把第一张课表<br>装进口袋</h2>' +
        '<p class="now-desc">从教务网站导入，或者选择学校导出的课表文件。导入完成后，这里会提醒你下一节课。</p>' +
        '<button class="btn btn-primary now-cta" type="button" data-action="switch-tab" data-tab="import">去导入课表' + icon('arrow') + '</button>' +
        '</section>';
    }
    if (cw < 1) {
      var daysLeft = P.diffDays(todayDate(), weekStartDate(1));
      return '<section class="now-card is-rest">' +
        '<div class="now-top"><span class="now-label">' + icon('sun') + '未开学</span><span class="now-pill">新学期见</span></div>' +
        '<h2 class="now-title">新学期，<br>慢慢来。</h2>' +
        '<p class="now-desc">距离第 1 周还有 <strong>' + Math.max(0, daysLeft) + '</strong> 天。可以先去课表看看这学期的安排。</p>' +
        '<button class="btn btn-soft now-cta" type="button" data-action="switch-tab" data-tab="schedule">翻阅课表' + icon('arrow') + '</button>' +
        '</section>';
    }
    if (cw > state.profile.totalWeeks) {
      return '<section class="now-card is-rest">' +
        '<div class="now-top"><span class="now-label">' + icon('spark') + '假期中</span><span class="now-pill">这学期已结束</span></div>' +
        '<h2 class="now-title">假期愉快，<br>好好休息。</h2>' +
        '<p class="now-desc">这学期的课程已经结束。新学期开始前，可以在设置里更新第 1 周周一和周数。</p>' +
        '<button class="btn btn-soft now-cta" type="button" data-action="switch-tab" data-tab="settings">更新校历' + icon('arrow') + '</button>' +
        '</section>';
    }

    var items = todayItems.map(function (item) {
      var time = periodTimes(item.session);
      return { course: item.course, session: item.session, startMin: time.startMin, endMin: time.endMin, start: time.start, end: time.end };
    });
    var active = null, next = null;
    items.forEach(function (item) {
      if (nowMin >= item.startMin && nowMin < item.endMin) { if (!active) active = item; }
    });
    if (!active) {
      for (var i = 0; i < items.length; i++) if (items[i].startMin > nowMin) { next = items[i]; break; }
    }
    if (active) {
      var totalMin = Math.max(1, active.endMin - active.startMin);
      var pct = Math.round(clamp((nowMin - active.startMin) / totalMin, 0, 1) * 100);
      var remain = Math.max(0, active.endMin - nowMin);
      return '<section class="now-card">' +
        '<div class="now-top"><span class="now-label">' + icon('clock') + '正在上课</span><span class="now-pill">第 ' + active.session.start + '–' + active.session.end + ' 节</span></div>' +
        '<h2 class="now-title">' + esc(active.course.name) + '</h2>' +
        '<p class="now-meta">' + metaHtml(active) + '</p>' +
        '<div class="now-progress" aria-label="课堂进度 ' + pct + '%"><i style="width:' + pct + '%"></i></div>' +
        '<div class="now-bottom"><div class="now-countdown"><strong>还有 ' + remain + ' 分钟</strong><small>' + active.start + '–' + active.end + ' · 已上 ' + pct + '%</small></div>' +
        '<div class="now-time-badge"><strong>' + active.end + '</strong><small>下课时间</small></div></div>' +
        '</section>';
    }
    if (next) {
      var diff = Math.max(1, next.startMin - nowMin);
      return '<section class="now-card">' +
        '<div class="now-top"><span class="now-label">' + icon('clock') + '下一节</span><span class="now-pill">第 ' + next.session.start + '–' + next.session.end + ' 节</span></div>' +
        '<h2 class="now-title">' + esc(next.course.name) + '</h2>' +
        '<p class="now-meta">' + metaHtml(next) + '</p>' +
        '<div class="now-bottom"><div class="now-countdown"><strong>' + countdownLabel(diff) + '后</strong><small>距离上课 · 记得提前几分钟出发</small></div>' +
        '<div class="now-time-badge"><strong>' + next.start + '</strong><small>开始上课</small></div></div>' +
        '</section>';
    }
    return '<section class="now-card is-rest">' +
      '<div class="now-top"><span class="now-label">' + icon('sun') + (items.length ? '今日已完成' : '今天') + '</span><span class="now-pill">' + (items.length ? '共 ' + items.length + ' 节' : '空出一天') + '</span></div>' +
      '<h2 class="now-title">' + (items.length ? '今天的课都上完啦' : '今天没有课') + '</h2>' +
      '<p class="now-desc">' + (items.length ? '辛苦了，剩下的时间留给自己。' : '没有安排的一天，留一点时间给自己。') + '</p>' +
      '</section>';
  }

  function renderAgendaItem(item, nowMin, nextUpcoming) {
    var time = periodTimes(item.session);
    var status = nowMin >= time.endMin ? 'done' : (nowMin >= time.startMin ? 'active' : (nextUpcoming === item ? 'next' : 'later'));
    var isActive = status === 'active';
    var isDone = status === 'done';
    var chip = isActive ? '<span class="agenda-chip">上课中</span>' : (isDone ? '<span class="agenda-chip is-done">已结束</span>' : (status === 'next' ? '<span class="agenda-chip">下一节</span>' : ''));
    return '<button type="button" class="agenda-item tone-' + esc(item.course.color) + (isActive ? ' is-active' : '') + (isDone ? ' is-done' : '') + '" data-action="open-course" data-course-id="' + attr(item.course.id) + '">' +
      '<span class="agenda-time"><strong>' + esc(time.start) + '</strong><span>' + esc(time.end) + '</span><small>第' + item.session.start + '–' + item.session.end + '节</small></span>' +
      '<span class="agenda-body"><span class="agenda-head"><span class="agenda-title">' + esc(item.course.name) + '</span>' + chip + '</span>' +
      '<span class="agenda-meta">' + (item.session.location ? '<span>' + icon('pin') + esc(item.session.location) + '</span>' : '') + (item.course.teacher ? '<span class="agenda-teacher">' + icon('user') + esc(item.course.teacher) + '</span>' : '') + '</span></span>' +
      '</button>';
  }

  function renderToday() {
    var now = new Date();
    var today = todayDate();
    var cw = currentWeek(now);
    var inTerm = isInTerm(cw);
    var todayItems = inTerm ? sessionsForDay(weekdayOf(today), cw) : [];
    var hour = now.getHours();
    var greeting = hour < 5 ? '夜深了' : (hour < 11 ? '早上好' : (hour < 14 ? '中午好' : (hour < 18 ? '下午好' : '晚上好')));
    var dateLine = monthDayLabel(today) + ' · 星期' + DAY_SHORT[weekdayOf(today)] + (inTerm ? ' · 第 ' + cw + ' 周' : '');
    var headline = '';
    var subline = '';
    if (!state.courses.length) {
      headline = greeting + '，从第一张课表开始';
      subline = '导入后，这里会告诉你今天有什么课、下一节什么时候上。';
    } else if (cw < 1) {
      headline = greeting + '，还没开学';
      subline = '新学期还没开始，先熟悉一下课表吧。';
    } else if (cw > state.profile.totalWeeks) {
      headline = greeting + '，这学期结束啦';
      subline = '祝你假期愉快。新学期可以在设置里更新校历。';
    } else if (!todayItems.length) {
      headline = greeting + '，今天没有课';
      subline = '没有安排的一天，留一点时间给自己。';
    } else {
      var firstTime = periodTimes(todayItems[0].session).start;
      var lastTime = periodTimes(todayItems[todayItems.length - 1].session).end;
      headline = greeting + '，今天有 ' + todayItems.length + ' 节课';
      subline = '今天 ' + firstTime + ' 开始上课，' + lastTime + ' 结束最后一节。';
    }
    var nowMin = now.getHours() * 60 + now.getMinutes();
    var enriched = todayItems.map(function (item) {
      var t = periodTimes(item.session);
      return { course: item.course, session: item.session, startMin: t.startMin, endMin: t.endMin, start: t.start, end: t.end };
    });
    var nextUpcoming = null;
    if (inTerm) {
      for (var i = 0; i < enriched.length; i++) if (enriched[i].startMin > nowMin) { nextUpcoming = enriched[i]; break; }
    }
    var agenda = '';
    if (inTerm && enriched.length) {
      agenda = '<section class="today-agenda"><div class="section-heading"><h2>今日课程</h2><span>' + enriched.length + ' 节</span></div><div class="agenda-list">' +
        enriched.map(function (item) {
          var matched = todayItems.find(function (x) { return x.course.id === item.course.id && x.session.id === item.session.id; });
          return renderAgendaItem(matched || { course: item.course, session: item.session }, nowMin, nextUpcoming ? todayItems.find(function (x) { return x.session.id === nextUpcoming.session.id; }) : null);
        }).join('') +
        '</div></section>';
    } else if (inTerm && state.courses.length) {
      agenda = '<section class="today-agenda"><div class="section-heading"><h2>今日课程</h2><span>0 节</span></div><div class="empty-day-card"><span class="empty-day-icon">' + icon('sun') + '</span><span class="empty-day-copy"><strong>空白的一天</strong><span>没有课程安排，做点喜欢的事吧。</span></span></div></section>';
    }

    var tomorrow = P.addDays(today, 1);
    var tmr = sessionsForDate(tomorrow);
    var tomorrowHtml = '';
    if (state.courses.length && inTerm) {
      var rows = '';
      if (tmr.inTerm && tmr.items.length) {
        tmr.items.slice(0, 4).forEach(function (item) {
          var t = periodTimes(item.session);
          rows += '<div class="tomorrow-row tone-' + esc(item.course.color) + '"><i></i><strong>' + esc(item.course.name) + '</strong><span>' + esc(t.start) + '</span></div>';
        });
        if (tmr.items.length > 4) rows += '<p class="tomorrow-empty">还有 ' + (tmr.items.length - 4) + ' 节…</p>';
      } else {
        rows = '<p class="tomorrow-empty">明天没有安排课程，继续好好休息。</p>';
      }
      tomorrowHtml = '<section class="tomorrow-card"><div class="tomorrow-head"><h2>' + icon('calendar') + '明天 · 周' + DAY_SHORT[weekdayOf(tomorrow)] + '</h2><span>' + (tmr.inTerm && tmr.items.length ? tmr.items.length + ' 节课' : '无课') + '</span></div>' + rows + '</section>';
    }

    return [
      '<div class="page-inner page-today">',
      '<header class="today-head"><span class="eyebrow">' + esc(dateLine) + '</span><h1>' + esc(headline) + '</h1><p>' + esc(subline) + '</p></header>',
      renderTodayHero(now, todayItems),
      agenda,
      tomorrowHtml,
      '</div>'
    ].join('');
  }

  function sourceLabel(type) { return SOURCE_LABELS[type] || '课表文件'; }

  function renderImport() {
    var last = state.meta.lastImport;
    var native = isNativePlatform();
    var ccu = !native && usesCcuFlavor();
    var headingDesc = native
      ? '从学校教务网站直接导入，或选择教务系统导出的文件。只导入一次，之后离线看。'
      : (ccu ? '长春财经学院的超星教务系统支持导出 Excel 课表：登录后打开「我的课表」，导出文件，再回课间选择导入。' : '从学校教务网站保存网页归档，或选择教务系统导出的文件。只导入一次，之后离线看。');
    var siteEyebrow = native ? '推荐方式 · App 内完成' : (ccu ? '长春财经学院 · 超星教务适配' : '网页版 · 从官网到课表');
    var siteDesc = native
      ? '在课间里打开学校官网，自己登录并进入周课表，再轻点「识别当前课表」。'
      : (ccu ? '在 Safari 登录超星教务（jw.ccufe.edu.cn），进入「信息查询 → 我的课表」，选当前学期并导出 Excel。' : '在 Safari 登录学校官网并打开周课表，点「分享 → 选项 → 网页归档 → 存储到文件」，再回来选择文件。');
    var siteSteps = native
      ? '<li><b>1</b> 打开教务网</li><li><b>2</b> 登录并进入课表</li><li><b>3</b> 识别当前页</li>'
      : (ccu ? '<li><b>1</b> 登录超星教务</li><li><b>2</b> 我的课表 · 导出</li><li><b>3</b> 选择文件</li>' : '<li><b>1</b> 打开周课表</li><li><b>2</b> 存为网页归档</li><li><b>3</b> 选择文件</li>');
    var siteCta = native ? '打开教务网站' : (ccu ? '查看长春财经学院导入方法' : '查看网页归档导入方法');
    var siteCtaIcon = native ? 'link' : (ccu ? 'download' : 'share');
    var tipOne = ccu ? '长春财经学院：在浏览器打开 jw.ccufe.edu.cn/admin/login，登录后进入「信息查询 → 我的课表」。' : '先在浏览器里找到学校的「我的课表 / 学期课表」页面。周课表里有星期和节次，最适合导入。';
    var tipThree = ccu ? '课表页没有「导出」按钮时，可以用 Safari 保存为网页归档，或从学习通 App 的课表导出 Excel（如果该版本提供），再回来选择文件。' : '不同学校的页面样式不一样。如果没有识别出来，可以用电脑把课表另存为 Excel 或 HTML，再回来选择文件。';
    var lastHtml = '';
    if (last) {
      var at = fromIso(last.at);
      lastHtml = '<div class="last-import"><span class="last-import-icon">' + icon('file') + '</span><div class="last-import-copy"><strong>' + esc(last.sourceName) + '</strong><span>上次导入 · ' + esc(shortTimeLabel(at)) + ' · ' + last.courseCount + ' 门课</span></div><button class="btn btn-soft btn-sm" type="button" data-action="switch-tab" data-tab="schedule">看课表</button></div>';
    }
    return [
      '<div class="page-inner page-import">',
      '<header class="page-heading"><span class="eyebrow">导入课表</span><h1>把课表带进来</h1><p>' + headingDesc + '</p></header>',
      lastHtml,
      '<section class="site-import-card" aria-labelledby="site-import-title">',
      '<div class="browser-bar"><span class="browser-dots"><i></i><i></i><i></i></span><span class="browser-url">' + icon('lock') + '学校教务网站</span></div>',
      '<span class="eyebrow">' + siteEyebrow + '</span>',
      '<h2 id="site-import-title">从教务网站导入</h2>',
      '<p>' + siteDesc + '</p>',
      '<ol class="site-steps">' + siteSteps + '</ol>',
      '<button class="btn btn-cream btn-lg" type="button" data-action="open-url-sheet"><span class="btn-label">' + icon(siteCtaIcon) + '<span>' + siteCta + '</span></span><span class="btn-arrow">' + icon('arrow') + '</span></button>',
      '</section>',
      '<div class="supported-line"><span>支持</span><i></i><span>教务网页</span><i></i><span>网页归档</span><i></i><span>Excel</span><i></i><span>CSV</span><i></i><span>ICS</span><i></i><span>HTML</span></div>',
      '<section class="import-block"><div class="section-heading"><h2>已有课表文件？</h2><span>本地识别</span></div>',
      '<button class="file-drop" type="button" data-action="pick-file">',
      '<span class="file-drop-icon">' + icon('folder') + '</span>',
      '<span class="file-drop-copy"><strong>选择文件导入</strong><small>Excel、CSV、ICS、HTML、Safari 网页归档或课间备份</small></span>',
      icon('right'),
      '</button>',
      '<button class="text-row" type="button" data-action="open-paste-sheet">' + icon('edit') + '<span>粘贴网页源码或课表文本</span>' + icon('right') + '</button>',
      '</section>',
      '<section class="tips-card"><h3>' + icon('spark') + '顺利导入的小提示</h3><ol class="tips-list">',
      '<li><span class="num">1</span><span>' + tipOne + '</span></li>',
      '<li><span class="num">2</span><span>登录在学校的官网页面里完成，课间不保存你的教务账号和密码。</span></li>',
      '<li><span class="num">3</span><span>' + tipThree + '</span></li>',
      '</ol></section>',
      '<div class="privacy-banner">' + icon('shield') + '<span>识别和换算都在本机完成，课表不上传到任何服务器。网页导入只使用你主动确认的当前课表页面。</span></div>',
      '</div>'
    ].join('');
  }

  function settingsSelectOptions(selected, min, max) {
    var values = [];
    for (var n = min; n <= max; n++) values.push(n);
    if (values.indexOf(Number(selected)) < 0) values.push(Number(selected));
    values.sort(function (a, b) { return a - b; });
    var opts = '';
    values.forEach(function (n) { opts += '<option value="' + n + '"' + (n === Number(selected) ? ' selected' : '') + '>' + n + ' 周</option>'; });
    return opts;
  }
  function ccuPresetCardHtml() {
    var season = ccuSeasonFor(new Date());
    return '<section class="ccufe-card" aria-labelledby="ccufe-card-title">' +
      '<div class="ccufe-card-head"><div><span class="eyebrow">长春财经学院 · 校历预设</span>' +
      '<strong id="ccufe-card-title">2026–2027 学年第一学期</strong>' +
      '<span>第 1 周周一 8 月 31 日 · 共 16 周 · 当前推荐' + (season === 'summer' ? '夏季' : '冬季') + '作息</span></div>' +
      '<a class="ccufe-link" href="' + attr(CCUFE_PRESET.sourceUrl) + '" target="_blank" rel="noopener">教务系统 ↗</a></div>' +
      '<div class="ccufe-card-actions">' +
      '<button class="btn btn-soft btn-sm" type="button" data-action="apply-ccufe-term">套用校历</button>' +
      '<button class="btn btn-soft btn-sm" type="button" data-action="apply-ccufe-winter">冬季作息</button>' +
      '<button class="btn btn-soft btn-sm" type="button" data-action="apply-ccufe-summer">夏季作息</button>' +
      '</div>' +
      '<p class="help-text">5 月 1 日–9 月 30 日执行夏季作息，其余时间执行冬季作息；校历和作息都可在下方继续微调。</p>' +
      '</section>';
  }
  function renderSettings() {
    var snap = latestSnapshot();
    var snapHtml = '';
    if (snap) {
      snapHtml = '<button class="settings-row" type="button" data-action="restore-snapshot">' +
        '<span class="row-icon">' + icon('undo') + '</span><span class="row-main"><strong>撤销上一次覆盖</strong><small>' + esc(snap.reason || '数据变更') + '之前 · ' + esc(shortTimeLabel(fromIso(snap.at))) + ' · 可恢复</small></span><span class="row-trailing">恢复' + icon('right') + '</span></button>';
    }
    var school = state.profile.school, term = state.profile.termName;
    return [
      '<div class="page-inner page-settings">',
      '<header class="simple-heading"><h1>设置</h1><p>调整校历和作息，课表和今日提醒会跟着更新。</p></header>',
      showIosInstallTip() ? installTipHtml() : '',
      ccuPresetCardHtml(),
      '<section class="settings-section">',
      '<div class="section-heading"><h2>学期</h2><span class="autosave">' + icon('check') + '自动保存</span></div>',
      '<div class="settings-card">',
      '<label class="field-row"><span class="field-label">学校</span><input class="field-control" type="text" data-setting="school" maxlength="40" value="' + attr(school) + '" placeholder="例如：东湖大学" autocomplete="off"></label>',
      '<label class="field-row"><span class="field-label">学期名称</span><input class="field-control" type="text" data-setting="termName" maxlength="60" value="' + attr(term) + '" placeholder="例如：2026 秋季学期" autocomplete="off"></label>',
      '<label class="field-row"><span class="field-label">第 1 周周一<small>用于计算本周和日期</small></span><input class="field-control" type="date" data-setting="termStart" value="' + attr(state.profile.termStart) + '"></label>',
      '<label class="field-row"><span class="field-label">学期周数<small>超出的周次不会显示</small></span><select class="field-control" data-setting="totalWeeks">' + settingsSelectOptions(state.profile.totalWeeks, 10, 30) + '</select></label>',
      '</div></section>',
      '<section class="settings-section">',
      '<div class="section-heading"><h2>作息时间</h2></div>',
      '<div class="settings-card">',
      '<button class="settings-row" type="button" data-action="edit-periods"><span class="row-icon">' + icon('clock') + '</span><span class="row-main"><strong>每节课的上下课时间</strong><small>共 ' + state.periods.length + ' 节 · 第 1 节 ' + esc(state.periods[0].start) + ' 开始 · 点按调整</small></span><span class="row-trailing">编辑' + icon('right') + '</span></button>',
      '</div>',
      '<p class="settings-note">今日页的倒计时和 ICS 日历导入会使用这里的上下课时间。</p>',
      '</section>',
      '<section class="settings-section">',
      '<div class="section-heading"><h2>数据与备份</h2></div>',
      '<div class="settings-card">',
      '<button class="settings-row" type="button" data-action="export-backup"><span class="row-icon">' + icon('download') + '</span><span class="row-main"><strong>导出备份</strong><small>把课程、校历和作息保存为一个 JSON 文件</small></span><span class="row-trailing">' + icon('right') + '</span></button>',
      '<button class="settings-row" type="button" data-action="pick-backup"><span class="row-icon">' + icon('folder') + '</span><span class="row-main"><strong>从备份恢复</strong><small>换手机或重装 App 后使用，会先确认再覆盖</small></span><span class="row-trailing">' + icon('right') + '</span></button>',
      snapHtml,
      '<button class="settings-row is-danger" type="button" data-action="open-clear-sheet"><span class="row-icon">' + icon('trash') + '</span><span class="row-main"><strong>清空全部数据</strong><small>课程、学期设置和作息时间都会被清除</small></span><span class="row-trailing">' + icon('right') + '</span></button>',
      '</div></section>',
      '<section class="about-card">', brandMark(),
      '<div class="about-copy"><strong>课间 · 大学课表</strong><p>课间本身没有账号、广告或统计，课表只保存在这台设备上，打开就能看。<br>从教务网页导入时，登录在你的学校官网页面里完成。</p><span class="about-version">版本 1.2.0 · 长春财经学院适配 · PWA + iOS</span></div>',
      '</section>',
      '</div>'
    ].join('');
  }

  function updateTabbar() {
    $all('.tab-item').forEach(function (tab) {
      var active = tab.dataset.tab === ui.tab;
      tab.classList.toggle('is-active', active);
      if (active) tab.setAttribute('aria-current', 'page'); else tab.removeAttribute('aria-current');
    });
  }

  function pageHtml() {
    if (ui.tab === 'today') return renderToday();
    if (ui.tab === 'import') return renderImport();
    if (ui.tab === 'settings') return renderSettings();
    if (!state.courses.length) return renderOnboarding();
    ui.viewWeek = clampViewWeek(ui.viewWeek);
    return renderTimetable(ui.viewWeek);
  }

  function render(options) {
    options = options || {};
    var page = $('#page');
    var prevTab = ui.lastTab;
    page.innerHTML = pageHtml();
    updateTabbar();
    if (options.scroll === true) {
      window.scrollTo(0, 0);
    } else if (ui.tab !== prevTab && options.scroll !== false) {
      window.scrollTo(0, 0);
    }
    ui.lastTab = ui.tab;
  }

  function setTab(tab) {
    if (['schedule', 'today', 'import', 'settings'].indexOf(tab) < 0) return;
    ui.tab = tab;
    render({ scroll: true });
  }

  // ---------------------------------------------------------------------------
  // Sheets
  // ---------------------------------------------------------------------------

  function openSheet(sheet) {
    if (!ui.sheet) {
      var active = document.activeElement;
      sheetReturnFocus = active && typeof active.focus === 'function' ? active : null;
    }
    ui.sheet = sheet;
    renderSheet();
    document.body.classList.add('sheet-open');
  }

  function closeSheet(options) {
    if (!ui.sheet) return;
    ui.sheet = null;
    $('#sheet-root').innerHTML = '';
    document.body.classList.remove('sheet-open');
    if (!options || !options.keepDraft) ui.courseDraft = null;
    if (!options || !options.keepPending) { ui.pendingImport = null; ui.pendingBackup = null; }
    if (sheetReturnFocus && document.contains(sheetReturnFocus)) {
      try { sheetReturnFocus.focus({ preventScroll: true }); } catch (err) { /* ignore */ }
    }
    sheetReturnFocus = null;
  }

  function sheetHeader(title, sub) {
    return '<div class="sheet-head"><div class="sheet-head-copy"><h2 class="sheet-title" id="sheet-title">' + title + '</h2>' +
      (sub ? '<p class="sheet-sub">' + sub + '</p>' : '') +
      '</div><button class="sheet-close" type="button" data-action="sheet-close" aria-label="关闭">' + icon('close') + '</button></div>';
  }

  function refreshSheet(keepScroll) {
    var body = $('.sheet-body');
    var top = body ? body.scrollTop : 0;
    renderSheet();
    if (keepScroll) {
      var nextBody = $('.sheet-body');
      if (nextBody) nextBody.scrollTop = top;
    }
  }

  function renderSheet() {
    var s = ui.sheet;
    if (!s) { $('#sheet-root').innerHTML = ''; return; }
    var html = '';
    if (s.type === 'week-picker') html = renderWeekPickerSheet();
    else if (s.type === 'course-detail') html = renderCourseDetailSheet();
    else if (s.type === 'import-preview') html = renderImportPreviewSheet();
    else if (s.type === 'course-form') html = renderCourseFormSheet();
    else if (s.type === 'periods') html = renderPeriodsSheet();
    else if (s.type === 'confirm') html = renderConfirmSheet(s.config);
    else if (s.type === 'url') html = renderUrlSheet();
    else if (s.type === 'paste') html = renderPasteSheet();
    else if (s.type === 'web-fallback') html = renderWebFallbackSheet();
    else if (s.type === 'parse-error') html = renderParseErrorSheet(s);
    if (!html) { closeSheet(); return; }
    var footer = SHEET_FOOTER_TYPES[s.type] ? ' has-footer' : '';
    $('#sheet-root').innerHTML = '<div class="sheet-layer"><div class="sheet-backdrop" data-action="sheet-close"></div>' +
      '<section class="sheet' + footer + '" role="dialog" aria-modal="true" aria-labelledby="sheet-title" tabindex="-1">' +
      '<div class="sheet-grab" aria-hidden="true"></div>' + html + '</section></div>';
    requestAnimationFrame(function () {
      var sheetEl = $('.sheet');
      if (sheetEl && !(document.activeElement && sheetEl.contains(document.activeElement))) {
        try { sheetEl.focus({ preventScroll: true }); } catch (err) { /* ignore */ }
      }
    });
  }

  function renderWeekPickerSheet() {
    var cw = currentWeek();
    var html = '<div class="sheet-body"><div class="week-pick-grid">';
    for (var w = 1; w <= state.profile.totalWeeks; w++) {
      var cls = 'week-pick' + (w === ui.viewWeek ? ' is-active' : '') + (isInTerm(cw) && w === cw ? ' is-current' : '');
      html += '<button type="button" class="' + cls + '" data-action="pick-week" data-week="' + w + '"' + (w === ui.viewWeek ? ' aria-pressed="true"' : ' aria-pressed="false"') + '>第 ' + w + ' 周</button>';
    }
    html += '</div>';
    if (isInTerm(cw)) html += '<div class="week-legend"><span><i></i>当前是第 ' + cw + ' 周</span><span>' + esc(monthDayLabel(weekStartDate(1))) + ' 开学</span></div>';
    html += '</div>';
    return sheetHeader('选择周次', '共 ' + state.profile.totalWeeks + ' 周 · 点按切换') + html;
  }

  function findCourse(courseId) {
    return state.courses.find(function (c) { return c.id === courseId; }) || null;
  }

  function renderCourseDetailSheet() {
    var course = findCourse(ui.sheet.courseId);
    if (!course) return sheetHeader('课程详情', '这门课程已经不在课表中') + '<div class="sheet-body"><p class="help-text">可能已被删除，请关闭后重试。</p></div>';
    var sessions = course.sessions.map(function (s) {
      var t = periodTimes(s);
      return '<div class="detail-session"><div class="detail-day">周' + DAY_SHORT[s.day] + '<small>第' + s.start + '–' + s.end + '节</small></div>' +
        '<div class="detail-session-main"><strong>' + esc(s.location || '未填写上课地点') + '</strong>' +
        '<p>' + esc(weeksLabel(s.weeks)) + ' · ' + esc(t.start) + '–' + esc(t.end) + '</p></div></div>';
    }).join('');
    var body = '<div class="sheet-body">' +
      '<div class="detail-hero"><span class="detail-mark tone-' + esc(course.color) + '">' + esc(course.name.slice(0, 1) || '课') + '</span>' +
      '<div><h2 class="detail-name">' + esc(course.name) + '</h2><p class="detail-teacher">' + (course.teacher ? esc(course.teacher) + ' · ' : '') + course.sessions.length + ' 个上课时段</p></div></div>' +
      '<div class="detail-sessions">' + sessions + '</div>' +
      '<p class="detail-note">' + icon('shield') + '<span>课程信息只保存在这台设备上，可以随时编辑或删除。</span></p></div>';
    var footer = '<div class="sheet-footer"><button class="btn btn-danger is-compact" type="button" data-action="ask-delete-course" data-course-id="' + attr(course.id) + '">' + icon('trash') + '删除</button>' +
      '<button class="btn btn-primary" type="button" data-action="edit-course" data-course-id="' + attr(course.id) + '">' + icon('edit') + '编辑课程</button></div>';
    return sheetHeader('课程详情', '查看这门课的全部上课安排') + body + footer;
  }

  function weekCountOptions(selected) {
    var list = [];
    for (var n = 10; n <= 30; n++) list.push(n);
    if (list.indexOf(Number(selected)) < 0) list.push(Number(selected));
    list.sort(function (a, b) { return a - b; });
    return list.map(function (n) { return '<option value="' + n + '"' + (n === Number(selected) ? ' selected' : '') + '>' + n + ' 周</option>'; }).join('');
  }

  function renderImportPreviewSheet() {
    var pending = ui.pendingImport;
    if (!pending) return '';
    var courses = pending.previewCourses || [];
    var mode = pending.mode === 'merge' ? 'merge' : 'replace';
    var hasExisting = state.courses.length > 0;
    var warningsHtml = (pending.result.warnings || []).map(function (w) { return '<div class="notice-warning"><b>!</b><span>' + esc(w) + '</span></div>'; }).join('');
    var previewList = courses.slice(0, 40).map(function (c) {
      var sessions = c.sessions.map(function (s) {
        return '周' + DAY_SHORT[s.day] + ' 第' + s.start + '–' + s.end + '节 · ' + esc(weeksLabel(s.weeks, pending.totalWeeks)) + (s.location ? ' · ' + esc(s.location) : '');
      }).join('<br>');
      return '<div class="preview-course"><i class="course-dot tone-' + esc(c.color) + '"></i><div class="preview-course-copy"><div class="preview-course-name">' + esc(c.name) + '</div>' +
        '<div class="preview-course-meta">' + (c.teacher ? esc(c.teacher) + ' · ' : '') + c.sessions.length + ' 个时段</div>' +
        '<div class="preview-course-sessions">' + sessions + '</div></div></div>';
    }).join('');
    if (courses.length > 40) previewList += '<div class="preview-more">还有 ' + (courses.length - 40) + ' 门课程未在列表中展开，也会一起导入。</div>';

    var modeHtml = hasExisting ? '<div class="preview-label">导入方式<span>随时可撤销</span></div>' +
      '<div class="segmented" role="group" aria-label="导入方式">' +
      '<button type="button" class="' + (mode === 'replace' ? 'is-active' : '') + '" data-action="set-import-mode" data-mode="replace">替换当前课表</button>' +
      '<button type="button" class="' + (mode === 'merge' ? 'is-active' : '') + '" data-action="set-import-mode" data-mode="merge">追加合并</button>' +
      '</div><p class="help-text import-mode-help" style="margin-top:7px">' + esc(importModeHelp(mode)) + '</p>' : '';

    var body = '<div class="sheet-body">' +
      '<form id="preview-form" data-form="preview" novalidate>' +
      '<div class="preview-stats">' +
      '<div class="stat-card"><strong>' + courses.length + '</strong><span>门课程</span></div>' +
      '<div class="stat-card"><strong>' + (pending.result.stats ? pending.result.stats.sessionCount : courses.reduce(function (sum, c) { return sum + c.sessions.length; }, 0)) + '</strong><span>个上课时段</span></div>' +
      '<div class="stat-card"><strong>' + esc(previewWeekStats(pending)) + '</strong><span>周次</span></div>' +
      '</div>' +
      warningsHtml +
      '<div class="preview-label">校历设置<span>请按学校校历确认</span></div>' +
      '<div class="preview-box"><div class="form-grid-2">' +
      '<div class="form-field"><label for="import-term-start">第 1 周周一</label><input class="input" id="import-term-start" type="date" value="' + attr(pending.termStart) + '"></div>' +
      '<div class="form-field"><label for="import-total-weeks">学期周数</label><select class="input" id="import-total-weeks">' + weekCountOptions(pending.totalWeeks) + '</select></div>' +
      '</div><p class="help-text" style="margin-top:8px">' + (pending.isICS ? '日历课程会按这个日期换算成周次；更改日期会重新换算。' : '开学日期决定左右滑动的周次与日期；导入后仍可在设置里修改。') + '</p></div>' +
      modeHtml +
      '<div class="preview-label">将导入的课程<span>点按关闭后可重新选择</span></div>' +
      '<div class="preview-courses">' + previewList + '</div>' +
      '</form></div>';

    var count = courses.length;
    var disabled = !pending.result.ok || !count;
    var footer = '<div class="sheet-footer"><button class="btn btn-primary btn-block" type="submit" form="preview-form"' + (disabled ? ' disabled' : '') + '>' +
      icon('check') + (disabled ? '没有可导入的课程' : '导入 ' + count + ' 门课程') + '</button></div>';
    var sub = sourceLabel(pending.sourceType) + ' · ' + esc(pending.sourceName || '课表导入');
    return sheetHeader('导入预览', sub) + body + footer;
  }

  function selectOptions(items, selected) {
    return items.map(function (item) { return '<option value="' + attr(item[0]) + '"' + (String(item[0]) === String(selected) ? ' selected' : '') + '>' + esc(item[1]) + '</option>'; }).join('');
  }
  function dayOptions(selected) {
    return selectOptions([[1, '周一'], [2, '周二'], [3, '周三'], [4, '周四'], [5, '周五'], [6, '周六'], [7, '周日']], selected);
  }
  function periodOptions(selected) {
    var items = [];
    for (var i = 1; i <= state.periods.length; i++) items.push([i, '第 ' + i + ' 节']);
    return selectOptions(items, selected);
  }

  function renderSessionEditor(s, index, count) {
    var modes = [['all', '全学期'], ['odd', '单周'], ['even', '双周'], ['custom', '自定义']];
    var chips = '';
    for (var w = 1; w <= state.profile.totalWeeks; w++) {
      chips += '<button type="button" class="week-chip' + (s.mode === 'custom' && s.weeks.indexOf(w) >= 0 ? ' is-selected' : '') + '" data-action="toggle-week" data-index="' + index + '" data-week="' + w + '" aria-pressed="' + (s.mode === 'custom' && s.weeks.indexOf(w) >= 0 ? 'true' : 'false') + '">' + w + '</button>';
    }
    return '<div class="session-editor" data-index="' + index + '">' +
      '<div class="session-editor-head"><span class="session-number">时段 ' + (index + 1) + '</span>' +
      (count > 1 ? '<button type="button" class="icon-text-btn" data-action="remove-session" data-index="' + index + '">' + icon('trash') + '移除时段</button>' : '') +
      '</div>' +
      '<div class="session-grid">' +
      '<select class="input" name="day" aria-label="星期">' + dayOptions(s.day) + '</select>' +
      '<select class="input" name="start" aria-label="开始节次">' + periodOptions(s.start) + '</select>' +
      '<select class="input" name="end" aria-label="结束节次">' + periodOptions(s.end) + '</select>' +
      '</div>' +
      '<div class="session-location"><input class="input" type="text" name="location" maxlength="100" placeholder="上课地点（选填），如：博学楼 A201" value="' + attr(s.location || '') + '"></div>' +
      '<div class="week-mode-row" role="group" aria-label="上课周次">' +
      modes.map(function (m) { return '<button type="button" class="week-mode-btn' + (s.mode === m[0] ? ' is-active' : '') + '" data-action="set-week-mode" data-index="' + index + '" data-mode="' + m[0] + '">' + m[1] + '</button>'; }).join('') +
      '</div>' +
      '<div class="week-multi"' + (s.mode === 'custom' ? '' : ' hidden') + '>' + chips + '</div>' +
      '</div>';
  }

  function renderCourseFormSheet() {
    var d = ui.courseDraft;
    if (!d) return '';
    var isEdit = !!ui.sheet.editId;
    var conflict = (ui.sheet.conflictLines || []).length
      ? '<div class="conflict-note" id="course-conflict"><b>!</b><span>这些时段与已有课程重叠：<br>' + ui.sheet.conflictLines.map(esc).join('<br>') + '<br>仍然可以保存，重叠课程会并排显示。</span></div>' : '';
    var error = ui.sheet.formError ? '<div class="form-error" id="course-form-error"><span>' + esc(ui.sheet.formError) + '</span></div>' : '';
    var swatches = PALETTE.map(function (p) {
      return '<button type="button" class="color-swatch tone-' + p.id + (d.color === p.id ? ' is-selected' : '') + '" data-action="choose-color" data-color="' + p.id + '" aria-label="' + p.name + '" aria-pressed="' + (d.color === p.id ? 'true' : 'false') + '"></button>';
    }).join('');
    var sessions = d.sessions.map(function (s, i) { return renderSessionEditor(s, i, d.sessions.length); }).join('');
    var label = d.conflictAck ? '仍然保存' : (isEdit ? '保存修改' : '添加课程');
    var body = '<div class="sheet-body"><form id="course-form" data-form="course" class="form-stack" novalidate>' +
      error + conflict +
      '<input type="hidden" name="color" value="' + attr(d.color) + '">' +
      '<div class="form-field"><label for="course-name">课程名称</label><input class="input" id="course-name" name="name" type="text" maxlength="100" placeholder="例如：高等数学（上）" value="' + attr(d.name) + '" autocomplete="off"></div>' +
      '<div class="form-field"><label for="course-teacher">任课教师 <span class="optional">选填</span></label><input class="input" id="course-teacher" name="teacher" type="text" maxlength="50" placeholder="例如：林知远" value="' + attr(d.teacher) + '" autocomplete="off"></div>' +
      '<div class="form-field"><span class="form-label">课程颜色</span><div class="color-row" role="group" aria-label="课程颜色">' + swatches + '</div></div>' +
      '<div class="form-field"><span class="form-label">上课时段</span><div>' + sessions + '</div>' +
      '<button type="button" class="add-session-btn" data-action="add-session">' + icon('plus') + '再添加一个上课时段</button></div>' +
      '<p class="help-text">同一门课在一周里上多次，可以添加多个时段；单双周和自定义周次也在每个时段里设置。</p>' +
      '</form></div>';
    var footer = '<div class="sheet-footer"><button class="btn btn-ghost is-compact" type="button" data-action="sheet-close">取消</button>' +
      '<button class="btn btn-primary" type="submit" form="course-form">' + esc(label) + '</button></div>';
    return sheetHeader(isEdit ? '编辑课程' : '添加课程', isEdit ? '修改后会同步到周课表和今日页' : '手动记下第一门课，之后也可以随时改') + body + footer;
  }

  function renderPeriodsSheet() {
    var rows = state.periods.map(function (p, i) {
      return '<div class="period-edit-row"><div class="period-edit-number">第 ' + (i + 1) + ' 节<small>' + (i < 4 ? '上午' : (i < 8 ? '下午' : '晚上')) + '</small></div>' +
        '<input class="input" type="time" name="start-' + i + '" aria-label="第' + (i + 1) + '节开始时间" value="' + attr(p.start) + '">' +
        '<span class="period-edit-dash">–</span>' +
        '<input class="input" type="time" name="end-' + i + '" aria-label="第' + (i + 1) + '节结束时间" value="' + attr(p.end) + '"></div>';
    }).join('');
    var body = '<div class="sheet-body"><form id="periods-form" data-form="periods" novalidate>' +
      '<div class="form-error" id="periods-error" hidden><span></span></div>' +
      '<div style="margin-top:4px">' + rows + '</div>' +
      '<p class="help-text" style="margin-top:10px">' + (isCcuSchool() ? '长春财经学院：5 月 1 日–9 月 30 日执行夏季作息，其余时间执行冬季作息。' : '时间按先后顺序排列，相邻节次之间可以留出课间休息。') + '</p></form></div>';
    var footer = '<div class="sheet-footer"><button class="btn btn-primary btn-block" type="submit" form="periods-form">' + icon('check') + '保存作息时间</button></div>';
    return sheetHeader('调整作息时间', '共 ' + state.periods.length + ' 节 · 修改后今日页会立即生效') + body + footer;
  }

  function renderConfirmSheet(config) {
    var attrs = '';
    Object.keys(config.data || {}).forEach(function (key) {
      var dataKey = key.replace(/[A-Z]/g, function (m) { return '-' + m.toLowerCase(); });
      attrs += ' data-' + dataKey + '="' + attr(config.data[key]) + '"';
    });
    var body = '<div class="sheet-body is-plain"><div class="confirm-body"><div class="confirm-icon">' + icon(config.icon || 'trash') + '</div><div class="confirm-copy">' + config.copy + '</div></div></div>';
    var footer = '<div class="sheet-footer"><button class="btn btn-soft" type="button" data-action="sheet-close">取消</button>' +
      '<button class="btn ' + (config.confirmClass || 'btn-danger-solid') + '" type="button" data-action="' + attr(config.confirmAction) + '"' + attrs + '>' + esc(config.confirmLabel || '确认') + '</button></div>';
    return sheetHeader(esc(config.title || '确认操作'), '') + body + footer;
  }

  function renderUrlSheet() {
    var last = state.settings.lastSchoolUrl || '';
    var error = ui.sheet.formError ? '<div class="form-error" id="url-error"><span>' + esc(ui.sheet.formError) + '</span></div>' : '<div class="form-error" id="url-error" hidden><span></span></div>';
    var body = '<div class="sheet-body"><form id="url-form" data-form="url" class="form-stack" novalidate>' + error +
      '<div class="form-field"><label for="school-url">学校教务网址</label><input class="input" id="school-url" name="url" type="url" inputmode="url" autocomplete="url" autocapitalize="none" spellcheck="false" placeholder="https://jwxt.example.edu.cn" value="' + attr(last) + '"></div>' +
      '<p class="help-text">从手机浏览器地址栏复制学校教务系统的网址即可。没有 https:// 时会自动补上。</p>' +
      '<ol class="guide-list">' +
      '<li class="guide-step"><span class="num">1</span><div><strong>在官网页面登录</strong><p>账号、密码和验证码只填在学校官网里，课间不保存这些信息。</p></div></li>' +
      '<li class="guide-step"><span class="num">2</span><div><strong>打开完整周课表</strong><p>进入「我的课表 / 学期课表」，确认页面上能看到星期和节次。</p></div></li>' +
      '<li class="guide-step"><span class="num">3</span><div><strong>轻点「识别当前课表」</strong><p>回到 App 后先预览识别结果，确认课程、周次和开学日期，再导入。</p></div></li>' +
      '</ol></form></div>';
    var footer = '<div class="sheet-footer"><button class="btn btn-primary btn-block" type="submit" form="url-form">' + icon('link') + '打开教务网站' + icon('arrow') + '</button></div>';
    return sheetHeader('打开教务网站', '使用 App 内的教务浏览器') + body + footer;
  }

  function renderPasteSheet() {
    var error = ui.sheet.formError ? '<div class="form-error" id="paste-error"><span>' + esc(ui.sheet.formError) + '</span></div>' : '<div class="form-error" id="paste-error" hidden><span></span></div>';
    var body = '<div class="sheet-body"><form id="paste-form" data-form="paste" class="form-stack" novalidate>' + error +
      '<div class="form-field"><label for="paste-input">网页源码或课表文本</label><textarea class="textarea" id="paste-input" name="text" spellcheck="false" placeholder="在电脑上打开教务课表，复制网页源码，或把带星期、节次、周次的课表文字粘贴到这里。&#10;&#10;例如：&#10;高等数学  周一 1-2节  1-16周  博学楼A201  张老师"></textarea></div>' +
      '<p class="help-text">可以直接粘贴整页 HTML，也可以粘贴从 Excel / Word 复制出来的课表表格。若粘贴的是 ICS 日历内容，也会自动识别。</p>' +
      '<div class="paste-footnote">' + icon('shield') + '<span>内容只在这台设备上解析，不会上传到任何服务器。</span></div>' +
      '</form></div>';
    var footer = '<div class="sheet-footer"><button class="btn btn-primary btn-block" type="submit" form="paste-form">' + icon('spark') + '识别课表内容</button></div>';
    return sheetHeader('粘贴网页源码或课表文本', '把你已经看到的课表交给课间识别') + body + footer;
  }

  function renderWebFallbackSheet() {
    if (usesCcuFlavor()) {
      var ccuBody = '<div class="sheet-body">' +
        '<div class="web-note"><strong>长春财经学院使用的是超星教务系统。</strong><br>网页版（PWA）不能读取登录后的学校页面，但「我的课表」可以导出 Excel：在 Safari 登录、导出，再回课间选择文件即可。</div>' +
        '<div class="school-link-row"><a class="school-link" href="' + attr(CCUFE_PRESET.sourceUrl) + '" target="_blank" rel="noopener">打开长春财经学院教务系统 <span aria-hidden="true">↗</span></a><span>校外入口 · 用学号登录</span></div>' +
        '<ol class="guide-list">' +
        '<li class="guide-step"><span class="num">1</span><div><strong>登录超星教务</strong><p>用 Safari 打开 jw.ccufe.edu.cn/admin/login。校内也可以使用 http://10.0.16.2/admin/login。</p></div></li>' +
        '<li class="guide-step"><span class="num">2</span><div><strong>我的课表 → 导出 Excel</strong><p>进入「信息查询 → 我的课表」，学年学期选「2026-2027 学年第一学期」（或 2026-2027-1）后查询。课表显示后点「导出」/「导出Excel」，保存到「文件」。若没有导出按钮：点 Safari「分享 → 选项 → 网页归档 → 存储到文件」。</p></div></li>' +
        '<li class="guide-step"><span class="num">3</span><div><strong>回到课间，选择文件</strong><p>点下方「选择文件」，选择刚保存的 Excel 或 .webarchive。核对第 1 周周一（已预置 2026-08-31）和课程后导入。</p></div></li>' +
        '</ol>' +
        '<p class="help-text" style="margin-top:10px">支持教务导出的 Excel / 网页归档，也支持学习通 App 导出的课表 Excel、ICS 和粘贴文本。校历与作息按长春财经学院教务处公开信息预置，可在设置里调整。</p>' +
        '</div>';
      var ccuFooter = '<div class="sheet-footer"><button class="btn btn-soft is-compact" type="button" data-action="open-paste-sheet">' + icon('edit') + '粘贴文本</button>' +
        '<button class="btn btn-primary" type="button" data-action="pick-file">' + icon('folder') + '选择文件</button></div>';
      return sheetHeader('长春财经学院 · 导入课表', '超星教务系统 · Excel 导出') + ccuBody + ccuFooter;
    }
    var body = '<div class="sheet-body">' +
      '<div class="web-note"><strong>网页版（PWA）不能直接读取需要登录的学校官网页面。</strong><br>不需要 Mac 或 Xcode：用 iPhone 的 Safari 打开学校官网的周课表，保存为「网页归档」，课间就能在本地识别它。</div>' +
      '<ol class="guide-list">' +
      '<li class="guide-step"><span class="num">1</span><div><strong>在 Safari 登录并打开周课表</strong><p>进入「我的课表 / 学期课表」，等星期、节次和课程都显示完整。</p></div></li>' +
      '<li class="guide-step"><span class="num">2</span><div><strong>存为网页归档</strong><p>点 Safari 的「分享」→ 顶部「选项」→ 选「网页归档」→「存储到文件」，保存到「我的 iPhone」或 iCloud 云盘。</p></div></li>' +
      '<li class="guide-step"><span class="num">3</span><div><strong>回到课间，选择文件</strong><p>点下方「选择文件」，在「文件」里选刚才的 .webarchive。也可以直接导入教务系统导出的 Excel / ICS。</p></div></li>' +
      '</ol>' +
      '<p class="help-text" style="margin-top:10px">没有「网页归档」选项？可在电脑上打开课表，另存为 HTML，再用「粘贴网页源码」或选择文件导入。</p>' +
      '</div>';
    var footer = '<div class="sheet-footer"><button class="btn btn-soft" type="button" data-action="pick-file">' + icon('folder') + '选择文件</button>' +
      '<button class="btn btn-primary" type="button" data-action="open-paste-sheet">' + icon('edit') + '粘贴网页源码</button></div>';
    return sheetHeader('网页版导入学校官网课表', '用 Safari 网页归档，不需要 Mac') + body + footer;
  }

  function renderParseErrorSheet(s) {
    var warnings = (s.parsed && s.parsed.warnings) || ['没有识别到课程。'];
    var primary, secondary;
    if (s.retry === 'url') {
      primary = { action: 'open-url-sheet', label: '重新打开教务网站', icon: 'link' };
      secondary = { action: 'pick-file', label: '改用文件导入', icon: 'folder' };
    } else if (s.retry === 'paste') {
      primary = { action: 'open-paste-sheet', label: '重新粘贴内容', icon: 'edit' };
      secondary = { action: 'pick-file', label: '选择文件导入', icon: 'folder' };
    } else {
      primary = { action: 'pick-file', label: '重新选择文件', icon: 'folder' };
      secondary = { action: 'open-paste-sheet', label: '粘贴课表文本', icon: 'edit' };
    }
    var body = '<div class="sheet-body">' +
      '<div class="notice-warning"><b>!</b><span>' + warnings.map(esc).join('<br>') + '</span></div>' +
      '<ol class="guide-list">' +
      '<li class="guide-step"><span class="num">1</span><div><strong>确认页面是完整周课表</strong><p>需要能看到星期和节次，首页、成绩页、选课列表里通常没有周课表。</p></div></li>' +
      '<li class="guide-step"><span class="num">2</span><div><strong>等待课表加载完再识别</strong><p>如果页面需要登录，请先完成登录，直到课程方块和时间都显示出来。</p></div></li>' +
      '<li class="guide-step"><span class="num">3</span><div><strong>换一种方式试试</strong><p>可以在电脑端把课表另存为 Excel 或 HTML 文件，再回来选择文件导入；也可以直接粘贴课表文字。</p></div></li>' +
      '</ol></div>';
    var footer = '<div class="sheet-footer"><button class="btn btn-soft is-compact" type="button" data-action="' + secondary.action + '">' + icon(secondary.icon) + secondary.label + '</button>' +
      '<button class="btn btn-primary" type="button" data-action="' + primary.action + '">' + icon(primary.icon) + primary.label + '</button></div>';
    return sheetHeader('没有识别到课表', '来自 ' + esc(s.sourceName || '所选内容')) + body + footer;
  }

  // ---------------------------------------------------------------------------
  // Toast, busy state, and small UI feedback
  // ---------------------------------------------------------------------------

  function showToast(message, options) {
    options = options || {};
    var root = $('#toast-root');
    if (!root) return;
    var bad = !!options.error;
    root.innerHTML = '<div class="toast' + (bad ? ' is-error' : '') + '">' + icon(bad ? 'close' : 'check') + '<span>' + esc(message) + '</span></div>';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      root.innerHTML = '';
      toastTimer = null;
    }, options.duration || 2700);
  }

  function showBusy(message) {
    var root = $('#busy-root');
    if (!root) return;
    ui.busy = true;
    root.innerHTML = '<div class="busy-layer"><div class="busy-card"><span class="spinner"></span><span>' + esc(message || '正在处理…') + '</span></div></div>';
  }
  function hideBusy() {
    var root = $('#busy-root');
    if (root) root.innerHTML = '';
    ui.busy = false;
  }

  function showFieldError(id, message) {
    var el = document.getElementById(id);
    if (!el) return;
    var span = el.querySelector('span');
    if (span) span.textContent = message; else el.textContent = message;
    el.hidden = false;
  }
  function hideFieldError(id) {
    var el = document.getElementById(id);
    if (el) el.hidden = true;
  }
  function shortError(err) {
    var text = err && err.message ? err.message : String(err || '未知错误');
    return text.length > 110 ? text.slice(0, 110) + '…' : text;
  }

  // ---------------------------------------------------------------------------
  // Import flow
  // ---------------------------------------------------------------------------

  function isNativePlatform() {
    try {
      return !!(window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform());
    } catch (err) { return false; }
  }
  function isIosDevice() {
    try {
      var ua = navigator.userAgent || '';
      return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    } catch (err) { return false; }
  }
  function isStandaloneMode() {
    try {
      return !!(window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true;
    } catch (err) { return false; }
  }
  function showIosInstallTip() { return !isNativePlatform() && isIosDevice() && !isStandaloneMode(); }
  function markHostClass() {
    try { if (/(^|\.)deed\.page$/i.test(location.hostname)) document.documentElement.classList.add('host-deed'); }
    catch (err) { /* ignore */ }
  }
  function installTipHtml() {
    return '<div class="install-tip"><span class="install-tip-icon">' + icon('share') + '</span><div><strong>装到 iPhone 主屏幕</strong><span>点浏览器底部的「分享」→「添加到主屏幕」，以后像 App 一样打开。</span></div></div>';
  }
  function getCapPlugin(name) {
    try { return window.Capacitor && window.Capacitor.Plugins ? window.Capacitor.Plugins[name] : null; }
    catch (err) { return null; }
  }
  function hostOf(url) {
    try { return new URL(url).hostname.replace(/^www\./i, ''); } catch (err) { return ''; }
  }
  function preparePreviewCourses(courses) {
    return (courses || []).map(function (c) {
      return {
        name: String(c.name || '').slice(0, 100), teacher: String(c.teacher || '').slice(0, 50),
        color: validColor(c.color, c.name),
        sessions: (c.sessions || []).filter(function (s) {
          return s && s.day >= 1 && s.day <= 7 && s.start >= 1 && s.end >= s.start && s.end <= 16;
        }).map(function (s) {
          return { day: Number(s.day), start: Number(s.start), end: Number(s.end), weeks: uniqueSorted((s.weeks || []).filter(function (w) { return w >= 1 && w <= MAX_COURSE_WEEKS; })), location: String(s.location || '').slice(0, 100) };
        })
      };
    }).filter(function (c) { return c.name && c.sessions.length; });
  }
  function maxWeekInCourses(courses) {
    var max = 0;
    (courses || []).forEach(function (c) { (c.sessions || []).forEach(function (s) { if (s.weeks && s.weeks.length) max = Math.max(max, Math.max.apply(null, s.weeks)); }); });
    return max;
  }
  function previewWeekStats(pending) {
    var min = Infinity, max = 0;
    (pending.previewCourses || []).forEach(function (c) {
      c.sessions.forEach(function (s) {
        if (!s.weeks || !s.weeks.length) { min = Math.min(min, 1); max = Math.max(max, pending.totalWeeks); }
        else { min = Math.min(min, Math.min.apply(null, s.weeks)); max = Math.max(max, Math.max.apply(null, s.weeks)); }
      });
    });
    if (!isFinite(min)) return '—';
    return min === max ? String(min) : min + '–' + max;
  }
  function importModeHelp(mode) {
    var n = state.courses.length;
    if (mode === 'merge') return '保留当前 ' + n + ' 门课程，并把新课程中不同的时段合并进来。';
    return '将替换当前 ' + n + ' 门课程，导入前的课表会自动备份。';
  }
  function setImportMode(mode) {
    var p = ui.pendingImport;
    if (!p) return;
    if (!state.courses.length) mode = 'replace';
    p.mode = mode === 'merge' ? 'merge' : 'replace';
    var buttons = $all('.segmented [data-action="set-import-mode"]');
    buttons.forEach(function (b) { b.classList.toggle('is-active', b.dataset.mode === p.mode); });
    var help = $('.import-mode-help');
    if (help) help.textContent = importModeHelp(p.mode);
  }

  function prepareImport(parsed, options) {
    options = options || {};
    if (!parsed || !parsed.ok || !Array.isArray(parsed.courses) || !parsed.courses.length) {
      openParseFailure(parsed || {}, { sourceName: options.sourceName || '所选内容', retry: options.retry || 'file' });
      return;
    }
    var preview = preparePreviewCourses(parsed.courses);
    if (!preview.length) {
      openParseFailure(parsed, { sourceName: options.sourceName || '所选内容', retry: options.retry || 'file' });
      return;
    }
    var maxW = maxWeekInCourses(preview);
    if (maxW > 30) parsed.warnings = (parsed.warnings || []).concat('部分课程周次超过 30 周，超出的周次当前版本不会显示。');
    var totalWeeks = clampInt(Math.max(state.profile.totalWeeks || 20, Math.min(maxW, 30)), 1, 30, 20);
    ui.pendingImport = {
      result: parsed,
      sourceType: parsed.sourceType || 'file',
      sourceName: options.sourceName || parsed.title || '课表导入',
      rawText: options.rawText || '',
      isICS: parsed.sourceType === 'ics',
      termStart: state.profile.termStart,
      totalWeeks: totalWeeks,
      mode: 'replace',
      previewCourses: preview
    };
    openSheet({ type: 'import-preview' });
  }

  function openParseFailure(parsed, options) {
    options = options || {};
    ui.pendingImport = null;
    openSheet({
      type: 'parse-error',
      parsed: { warnings: (parsed && parsed.warnings && parsed.warnings.length) ? parsed.warnings : ['没有识别到课程信息。'] },
      sourceName: options.sourceName || '所选内容',
      retry: options.retry || 'file'
    });
  }

  function reparsePendingIcs() {
    var p = ui.pendingImport;
    if (!p || !p.isICS || !p.rawText) return;
    var result = P.parseICS(p.rawText, {
      termStart: p.termStart, totalWeeks: p.totalWeeks, periods: state.periods, title: p.sourceName
    });
    p.result = result;
    p.previewCourses = result.ok ? preparePreviewCourses(result.courses) : [];
  }
  function handleImportFieldChange(el) {
    var p = ui.pendingImport;
    if (!p) return;
    if (el.id === 'import-term-start') {
      var d = P.parseDateString(el.value);
      if (!d) return;
      var monday = P.ymd(P.mondayOf(d));
      el.value = monday;
      if (monday === p.termStart) return;
      p.termStart = monday;
      if (p.isICS) { reparsePendingIcs(); refreshSheet(true); }
    } else if (el.id === 'import-total-weeks') {
      var n = clampInt(el.value, 1, 30, p.totalWeeks);
      var minWeeks = Math.max(1, maxWeekInCourses(p.previewCourses));
      if (n < minWeeks) n = minWeeks;
      n = clampInt(n, 1, 30, p.totalWeeks);
      el.value = String(n);
      if (n === p.totalWeeks) return;
      p.totalWeeks = n;
      if (p.isICS) reparsePendingIcs();
      refreshSheet(true);
    }
  }

  function ensurePeriodCapacityForCourses(courses) {
    var maxEnd = 0;
    (courses || []).forEach(function (c) { c.sessions.forEach(function (s) { maxEnd = Math.max(maxEnd, Number(s.end) || 0); }); });
    if (maxEnd <= state.periods.length) return;
    var next = clone(state.periods);
    while (next.length < Math.min(maxEnd, 16)) {
      var prev = next[next.length - 1];
      var sm = P.minutesOf(prev.end) + 10;
      var em = sm + 45;
      if (em >= 24 * 60) break;
      next.push({ start: String(Math.floor(sm / 60)).padStart(2, '0') + ':' + String(sm % 60).padStart(2, '0'), end: String(Math.floor(em / 60)).padStart(2, '0') + ':' + String(em % 60).padStart(2, '0') });
    }
    if (next.length > state.periods.length) state.periods = next;
  }

  function commitImport() {
    var p = ui.pendingImport;
    if (!p || !p.result || !p.result.ok || !p.previewCourses || !p.previewCourses.length) return;
    var maxW = maxWeekInCourses(p.previewCourses);
    p.totalWeeks = clampInt(Math.max(p.totalWeeks, Math.min(maxW, 30)), 1, 30, p.totalWeeks);
    ensurePeriodCapacityForCourses(p.previewCourses);
    var mode = state.courses.length && p.mode === 'merge' ? 'merge' : 'replace';
    pushSnapshot(mode === 'merge' ? '追加课表' : '替换课表');
    var incoming = p.previewCourses.map(function (c) {
      return {
        id: makeId('c'), name: c.name, teacher: c.teacher || '', color: validColor(c.color, c.name),
        sessions: c.sessions.map(function (s) { return { id: makeId('s'), day: s.day, start: s.start, end: s.end, weeks: uniqueSorted(s.weeks), location: s.location || '' }; })
      };
    });
    state.courses = mode === 'merge' ? mergeCourses(state.courses, incoming) : incoming;
    state.profile.termStart = p.termStart;
    state.profile.totalWeeks = p.totalWeeks;
    if (!state.profile.termName && p.result.suggestedTermName) state.profile.termName = String(p.result.suggestedTermName).slice(0, 60);
    var sessionsCount = incoming.reduce(function (sum, c) { return sum + c.sessions.length; }, 0);
    state.meta.lastImport = {
      sourceType: p.sourceType, sourceName: p.sourceName || '课表导入', at: new Date().toISOString(),
      courseCount: incoming.length, sessionCount: sessionsCount, mode: mode
    };
    saveState();
    var courseCount = incoming.length;
    ui.pendingImport = null;
    ui.tab = 'schedule';
    resetViewToTerm();
    closeSheet();
    render({ scroll: true });
    showToast('已导入 ' + courseCount + ' 门课程，打开就能看');
  }

  function readFileBuffer(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(reader.result); };
      reader.onerror = function () { reject(reader.error || new Error('文件读取失败')); };
      reader.readAsArrayBuffer(file);
    });
  }

  async function handleImportFile(file) {
    if (!file) return;
    if (file.size > 30 * 1024 * 1024) {
      showToast('文件超过 30 MB，无法导入', { error: true, duration: 3600 });
      return;
    }
    var ext = String(file.name.split('.').pop() || '').toLowerCase();
    if (ext === 'json') { await handleBackupFile(file); return; }
    showBusy('正在识别课表…');
    await nextPaint();
    var parsed = null, rawText = '';
    try {
      if (ext === 'xlsx' || ext === 'xls') {
        var buf = await readFileBuffer(file);
        parsed = P.parseXlsx(buf, { title: file.name });
      } else if (ext === 'webarchive') {
        var archiveBuf = await readFileBuffer(file);
        parsed = P.parseWebArchive(archiveBuf, { title: file.name });
      } else {
        var bytes = await readFileBuffer(file);
        rawText = P.decodeBytes(bytes, file.name);
        var ics = ext === 'ics' || /BEGIN:VCALENDAR/i.test(rawText);
        if (ics) parsed = P.parseICS(rawText, { termStart: state.profile.termStart, totalWeeks: state.profile.totalWeeks, periods: state.periods, title: file.name });
        else if (ext === 'html' || ext === 'htm') parsed = P.parseHtmlText(rawText, { title: file.name });
        else if (ext === 'csv') parsed = P.parseCsvText(rawText, { title: file.name });
        else parsed = P.parseTextSmart(rawText, { title: file.name, termStart: state.profile.termStart, totalWeeks: state.profile.totalWeeks, periods: state.periods });
      }
    } catch (err) {
      parsed = { ok: false, sourceType: ext === 'xlsx' || ext === 'xls' ? 'excel' : 'file', title: file.name, courses: [], warnings: ['读取文件时出错：' + shortError(err)], stats: { courseCount: 0, sessionCount: 0 } };
    }
    hideBusy();
    if (!parsed || !parsed.ok || !parsed.courses.length) {
      openParseFailure(parsed || {}, { sourceName: file.name, retry: 'file' });
      return;
    }
    var keepRaw = (ext === 'ics' || /BEGIN:VCALENDAR/i.test(rawText || ''));
    prepareImport(parsed, { sourceName: file.name, rawText: keepRaw ? rawText : '' });
  }

  async function handleBackupFile(file) {
    showBusy('正在读取备份…');
    await nextPaint();
    try {
      var bytes = await readFileBuffer(file);
      var text = P.decodeBytes(bytes, file.name);
      hideBusy();
      handleBackupText(text, file.name);
    } catch (err) {
      hideBusy();
      showToast('读取备份失败：' + shortError(err), { error: true, duration: 3600 });
    }
  }

  function handleBackupText(text, sourceName) {
    var raw;
    try { raw = JSON.parse(text); }
    catch (err) { showToast('这个 JSON 文件不是有效的备份', { error: true, duration: 3600 }); return; }
    var data = raw && raw.app === 'kejian' ? raw.data : raw;
    if (!data || typeof data !== 'object' || !Array.isArray(data.courses) || !data.profile || !Array.isArray(data.periods)) {
      showToast('这不是课间的课表备份文件', { error: true, duration: 3600 });
      return;
    }
    var normalized = sanitizeState(data);
    ui.pendingBackup = { data: normalized, sourceName: sourceName || '备份文件' };
    var term = normalized.profile.termName ? '，学期「' + esc(normalized.profile.termName) + '」' : '';
    openSheet({ type: 'confirm', config: {
      title: '恢复这份备份？',
      copy: '这份备份包含 <strong>' + normalized.courses.length + ' 门课程</strong>、' + normalized.periods.length + ' 节作息时间' + term + '。<small>恢复后会替换当前设备上的全部课表和设置。当前数据会先保留为可撤销备份。</small>',
      icon: 'undo', confirmLabel: '恢复备份', confirmAction: 'confirm-restore-backup', confirmClass: 'btn-primary'
    } });
  }

  function confirmRestoreBackup() {
    if (!ui.pendingBackup) { closeSheet(); return; }
    var incoming = ui.pendingBackup.data;
    pushSnapshot('恢复备份');
    state = sanitizeState(incoming);
    ui.pendingBackup = null;
    ui.pendingImport = null;
    saveState();
    resetViewToTerm();
    ui.tab = 'schedule';
    closeSheet();
    render({ scroll: true });
    showToast('备份已恢复');
  }

  function backupFilename() {
    var d = new Date();
    return 'kejian-backup-' + d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') + '-' + String(d.getHours()).padStart(2, '0') + String(d.getMinutes()).padStart(2, '0') + '.json';
  }
  function backupJsonText() {
    return JSON.stringify({ app: 'kejian', schema: 1, exportedAt: new Date().toISOString(), data: state }, null, 2);
  }
  async function exportBackup() {
    var name = backupFilename();
    var text = backupJsonText();
    if (isNativePlatform()) {
      var Filesystem = getCapPlugin('Filesystem');
      var Share = getCapPlugin('Share');
      if (Filesystem && Share) {
        try {
          var written = await Filesystem.writeFile({ path: name, data: text, directory: 'CACHE', encoding: 'utf8' });
          await Share.share({ title: '课间课表备份', text: '课间课表备份，请妥善保存。', files: [written.uri] });
          showToast('备份文件已生成');
        } catch (err) {
          showToast('导出备份失败：' + shortError(err), { error: true, duration: 3600 });
        }
        return;
      }
    }
    try {
      var blob = new Blob([text], { type: 'application/json;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url; a.download = name; a.style.display = 'none';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
      showToast('备份已导出');
    } catch (err2) {
      showToast('导出备份失败：' + shortError(err2), { error: true, duration: 3600 });
    }
  }

  async function handleUrlSubmit(form) {
    hideFieldError('url-error');
    var input = form.querySelector('#school-url');
    var raw = input ? input.value.trim() : '';
    if (!raw) { showFieldError('url-error', '请先填写学校教务网址'); if (input) input.focus(); return; }
    var normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : 'https://' + raw;
    var parsedUrl;
    try { parsedUrl = new URL(normalized); } catch (err) { showFieldError('url-error', '网址格式不正确，请从浏览器地址栏复制完整网址'); return; }
    if ((parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') || !parsedUrl.hostname) {
      showFieldError('url-error', '只支持以 https:// 或 http:// 开头的学校官网网址'); return;
    }
    var url = parsedUrl.href;
    if (!isNativePlatform()) {
      openSheet({ type: 'web-fallback' });
      return;
    }
    var plugin = getCapPlugin('CampusImporter');
    if (!plugin || typeof plugin.open !== 'function') {
      showFieldError('url-error', '内嵌教务浏览器没有加载。请确认正在使用 iPhone App；浏览器预览可使用文件或粘贴导入。');
      return;
    }
    state.settings.lastSchoolUrl = url;
    saveState();
    closeSheet();
    try {
      var result = await plugin.open({ url: url });
      if (!result || result.cancelled) return;
      if (result.url) { state.settings.lastSchoolUrl = String(result.url).slice(0, 500); saveState(); }
      if (typeof result.html !== 'string' || !result.html) {
        showToast('没有读取到网页内容，请回到课表页重试', { error: true, duration: 3600 });
        return;
      }
      showBusy('正在识别课表…');
      await nextPaint();
      var parsed = P.parseHtmlText(result.html, { title: result.title || '' });
      hideBusy();
      var sourceName = (result.title && String(result.title).trim()) || hostOf(result.url || url) || '教务网站';
      if (!parsed.ok || !parsed.courses.length) {
        openParseFailure(parsed, { sourceName: sourceName, retry: 'url' });
        return;
      }
      prepareImport(parsed, { sourceName: sourceName });
    } catch (err) {
      hideBusy();
      showToast('无法打开或识别教务网站：' + shortError(err), { error: true, duration: 4200 });
    }
  }

  function handlePasteSubmit(form) {
    hideFieldError('paste-error');
    var ta = form.querySelector('#paste-input');
    var text = ta ? ta.value.trim() : '';
    if (!text) { showFieldError('paste-error', '请粘贴网页源码或课表文字'); if (ta) ta.focus(); return; }
    if (text.length > 2500000) { showFieldError('paste-error', '内容太长了（超过 250 万字符），请只复制课表所在的部分'); return; }
    var parsed;
    try {
      parsed = P.parseTextSmart(text, {
        title: '粘贴的课表', termStart: state.profile.termStart, totalWeeks: state.profile.totalWeeks, periods: state.periods
      });
    } catch (err) {
      parsed = { ok: false, sourceType: 'text', title: '', courses: [], warnings: ['识别时出错：' + shortError(err)], stats: { courseCount: 0, sessionCount: 0 } };
    }
    if (!parsed.ok || !parsed.courses.length) {
      openParseFailure(parsed, { sourceName: '粘贴的内容', retry: 'paste' });
      return;
    }
    var isIcsText = /BEGIN:VCALENDAR/i.test(text);
    prepareImport(parsed, { sourceName: '粘贴的课表', rawText: isIcsText ? text : '' });
  }

  function openUrlFlow() {
    if (!isNativePlatform()) openSheet({ type: 'web-fallback' });
    else openSheet({ type: 'url', formError: '' });
  }

  // ---------------------------------------------------------------------------
  // Course editing
  // ---------------------------------------------------------------------------

  function defaultSessionDraft(day, start, end) {
    return {
      id: makeId('s'), day: clampInt(day, 1, 7, 1), start: clampInt(start, 1, state.periods.length, 1),
      end: clampInt(end, 1, state.periods.length, Math.min(2, state.periods.length)), weeks: [], mode: 'all', location: ''
    };
  }

  function initCourseDraft(courseId) {
    var draft;
    if (courseId) {
      var course = findCourse(courseId);
      if (!course) { showToast('没有找到这门课程', { error: true }); return; }
      draft = {
        id: course.id, name: course.name, teacher: course.teacher || '', color: course.color,
        sessions: course.sessions.map(function (s) {
          return { id: s.id, day: s.day, start: s.start, end: Math.min(s.end, state.periods.length), weeks: s.weeks.slice(), mode: modeForWeeks(s.weeks), location: s.location || '' };
        }),
        conflictAck: false
      };
    } else {
      var cw = currentWeek();
      var day = isInTerm(cw) ? weekdayOf(todayDate()) : 1;
      var end = Math.min(2, state.periods.length);
      draft = {
        id: null, name: '', teacher: '', color: PALETTE_IDS[state.courses.length % PALETTE_IDS.length],
        sessions: [defaultSessionDraft(day, 1, end)], conflictAck: false
      };
    }
    ui.courseDraft = draft;
    openSheet({ type: 'course-form', editId: courseId || null, formError: '', conflictLines: [] });
  }

  function syncCourseDraftFromDom() {
    var form = $('#course-form');
    var d = ui.courseDraft;
    if (!form || !d) return d;
    var name = form.querySelector('[name="name"]');
    var teacher = form.querySelector('[name="teacher"]');
    var color = form.querySelector('[name="color"]');
    if (name) d.name = name.value;
    if (teacher) d.teacher = teacher.value;
    if (color) d.color = color.value;
    $all('.session-editor', form).forEach(function (row, index) {
      var s = d.sessions[index];
      if (!s) return;
      var daySelect = row.querySelector('[name="day"]');
      var startSelect = row.querySelector('[name="start"]');
      var endSelect = row.querySelector('[name="end"]');
      var loc = row.querySelector('[name="location"]');
      var modeBtn = row.querySelector('.week-mode-btn.is-active');
      if (daySelect) s.day = Number(daySelect.value);
      if (startSelect) s.start = Number(startSelect.value);
      if (endSelect) s.end = Number(endSelect.value);
      if (loc) s.location = loc.value;
      if (modeBtn) s.mode = modeBtn.dataset.mode;
      if (s.mode === 'custom') s.weeks = $all('.week-chip.is-selected', row).map(function (el) { return Number(el.dataset.week); }).sort(function (a, b) { return a - b; });
    });
    return d;
  }

  function invalidateCourseConflictUI() {
    if (!ui.courseDraft) return;
    ui.courseDraft.conflictAck = false;
    if (ui.sheet && ui.sheet.type === 'course-form') {
      ui.sheet.formError = '';
      ui.sheet.conflictLines = [];
    }
    var conflict = $('#course-conflict');
    if (conflict) conflict.remove();
    var error = $('#course-form-error');
    if (error) error.remove();
    var btn = $('.sheet-footer button[type="submit"][form="course-form"]');
    if (btn && ui.sheet && ui.sheet.type === 'course-form') btn.textContent = ui.sheet.editId ? '保存修改' : '添加课程';
  }

  function chooseColor(color) {
    syncCourseDraftFromDom();
    if (!ui.courseDraft || PALETTE_IDS.indexOf(color) < 0) return;
    ui.courseDraft.color = color;
    var hidden = $('#course-form [name="color"]');
    if (hidden) hidden.value = color;
    $all('.color-swatch').forEach(function (sw) {
      var on = sw.dataset.color === color;
      sw.classList.toggle('is-selected', on);
      sw.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    invalidateCourseConflictUI();
  }

  function setWeekMode(index, mode) {
    syncCourseDraftFromDom();
    var d = ui.courseDraft;
    var s = d && d.sessions[index];
    if (!s || ['all', 'odd', 'even', 'custom'].indexOf(mode) < 0) return;
    if (mode === 'custom' && s.mode !== 'custom') {
      var effective = weeksForMode(s.mode, s.weeks);
      if (!effective.length) effective = allWeeks();
      s.weeks = effective;
    }
    s.mode = mode;
    invalidateCourseConflictUI();
    refreshSheet(true);
  }

  function toggleWeekChip(index, week) {
    syncCourseDraftFromDom();
    var d = ui.courseDraft;
    var s = d && d.sessions[index];
    if (!s || s.mode !== 'custom') return;
    var set = {};
    s.weeks.forEach(function (w) { set[w] = true; });
    if (set[week]) delete set[week]; else set[week] = true;
    s.weeks = Object.keys(set).map(Number).sort(function (a, b) { return a - b; });
    var chip = $('.week-chip[data-index="' + index + '"][data-week="' + week + '"]');
    if (chip) {
      var on = s.weeks.indexOf(week) >= 0;
      chip.classList.toggle('is-selected', on);
      chip.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    invalidateCourseConflictUI();
  }

  function addSessionDraft() {
    syncCourseDraftFromDom();
    if (!ui.courseDraft) return;
    var d = ui.courseDraft;
    var last = d.sessions[d.sessions.length - 1];
    var cw = currentWeek();
    var day = last ? last.day : (isInTerm(cw) ? weekdayOf(todayDate()) : 1);
    d.sessions.push(defaultSessionDraft(day, 1, Math.min(2, state.periods.length)));
    invalidateCourseConflictUI();
    refreshSheet(true);
  }

  function removeSessionDraft(index) {
    syncCourseDraftFromDom();
    if (!ui.courseDraft) return;
    if (ui.courseDraft.sessions.length <= 1) { showToast('至少保留一个上课时段'); return; }
    ui.courseDraft.sessions.splice(index, 1);
    invalidateCourseConflictUI();
    refreshSheet(true);
  }

  function computeCourseConflicts(candidate) {
    var lines = [], seen = {};
    state.courses.forEach(function (other) {
      if (other.id === candidate.id) return;
      other.sessions.forEach(function (os) {
        candidate.sessions.forEach(function (cs) {
          if (cs.day !== os.day || cs.end < os.start || os.end < cs.start) return;
          var overlap = overlapWeeks(cs.weeks, os.weeks);
          if (!overlap.length) return;
          var key = other.id + '|' + cs.day + '|' + overlap.join(',') + '|' + Math.min(cs.start, os.start) + '|' + Math.max(cs.end, os.end);
          if (seen[key]) return;
          seen[key] = true;
          lines.push('周' + DAY_SHORT[cs.day] + ' 第' + cs.start + '–' + cs.end + '节 与「' + other.name + '」重叠（' + weeksLabel(overlap) + '）');
        });
      });
    });
    return lines.slice(0, 8);
  }

  function saveCourseForm() {
    syncCourseDraftFromDom();
    var d = ui.courseDraft;
    if (!d || !ui.sheet || ui.sheet.type !== 'course-form') return;
    var name = String(d.name || '').trim().replace(/\s+/g, ' ').slice(0, 100);
    var teacher = String(d.teacher || '').trim().slice(0, 50);
    var formError = '';
    if (!name) formError = '请填写课程名称';
    var sessions = [];
    if (!formError) {
      for (var i = 0; i < d.sessions.length; i++) {
        var s = d.sessions[i];
        if (s.end < s.start) { formError = '第 ' + (i + 1) + ' 个时段的结束节次不能早于开始节次'; break; }
        var weeks = weeksForMode(s.mode, s.weeks);
        if (s.mode === 'custom' && !weeks.length) { formError = '第 ' + (i + 1) + ' 个时段至少选择一个周次'; break; }
        sessions.push({ id: s.id || makeId('s'), day: Number(s.day), start: Number(s.start), end: Number(s.end), weeks: weeks, location: String(s.location || '').trim().slice(0, 100) });
      }
    }
    if (!formError && !sessions.length) formError = '至少添加一个上课时段';
    if (formError) {
      d.name = d.name.slice(0, 100); d.teacher = d.teacher.slice(0, 50);
      ui.sheet.formError = formError;
      ui.sheet.conflictLines = [];
      refreshSheet(true);
      return;
    }
    var candidate = { id: d.id || makeId('c'), name: name, teacher: teacher, color: validColor(d.color, name), sessions: sessions };
    var conflicts = computeCourseConflicts(candidate);
    if (conflicts.length && !d.conflictAck) {
      d.name = name; d.teacher = teacher; d.conflictAck = true;
      ui.sheet.formError = '';
      ui.sheet.conflictLines = conflicts;
      refreshSheet(false);
      var body = $('.sheet-body');
      if (body) body.scrollTop = 0;
      return;
    }
    d.name = name; d.teacher = teacher;
    var edited = !!d.id;
    var wasEmpty = state.courses.length === 0;
    if (d.id) {
      var idx = state.courses.findIndex(function (c) { return c.id === d.id; });
      if (idx >= 0) state.courses[idx] = candidate; else state.courses.push(candidate);
    } else {
      state.courses.push(candidate);
    }
    if (wasEmpty) resetViewToTerm();
    saveState();
    ui.courseDraft = null;
    closeSheet();
    render({ scroll: false });
    showToast(edited ? '课程已更新' : '已添加「' + name + '」');
  }

  function openDeleteConfirm(courseId) {
    var course = findCourse(courseId);
    if (!course) { showToast('没有找到这门课程', { error: true }); return; }
    openSheet({ type: 'confirm', config: {
      title: '删除这门课程？',
      copy: '<strong>' + esc(course.name) + '</strong> 的全部 ' + course.sessions.length + ' 个上课时段都会被移除。<small>删除前会自动保留一份可撤销备份。</small>',
      icon: 'trash', confirmLabel: '删除课程', confirmAction: 'confirm-delete-course', confirmClass: 'btn-danger-solid', data: { courseId: courseId }
    } });
  }

  function deleteCourse(courseId) {
    var course = findCourse(courseId);
    if (!course) { closeSheet(); return; }
    pushSnapshot('删除课程');
    state.courses = state.courses.filter(function (c) { return c.id !== courseId; });
    if (!state.courses.length) resetViewToTerm();
    saveState();
    closeSheet();
    render({ scroll: false });
    showToast('已删除「' + course.name + '」· 可在设置里撤销');
  }

  function openClearConfirm() {
    openSheet({ type: 'confirm', config: {
      title: '清空全部数据？',
      copy: '<strong>所有课程、学期设置和作息时间都会被清除。</strong><small>清空前会自动保留一份可撤销备份，可在设置中恢复。</small>',
      icon: 'trash', confirmLabel: '清空全部数据', confirmAction: 'confirm-clear-all', confirmClass: 'btn-danger-solid'
    } });
  }
  function clearAllData() {
    pushSnapshot('清空全部数据');
    state = emptyState();
    ui.pendingImport = null;
    saveState();
    resetViewToTerm();
    ui.tab = 'schedule';
    closeSheet();
    render({ scroll: true });
    showToast('已清空，可在设置里撤销');
  }

  // ---------------------------------------------------------------------------
  // Settings actions
  // ---------------------------------------------------------------------------

  function handleSettingChange(el) {
    var key = el.dataset.setting;
    if (!key) return;
    if (key === 'school') {
      state.profile.school = el.value.trim().slice(0, 40);
      saveState();
    } else if (key === 'termName') {
      state.profile.termName = el.value.trim().slice(0, 60);
      saveState();
    } else if (key === 'termStart') {
      var date = P.parseDateString(el.value);
      if (!date) { el.value = state.profile.termStart; return; }
      var monday = P.ymd(P.mondayOf(date));
      el.value = monday;
      if (monday === state.profile.termStart) return;
      state.profile.termStart = monday;
      resetViewToTerm();
      saveState();
      showToast('第 1 周周一已更新为 ' + monthDayLabel(dateFrom(monday)));
    } else if (key === 'totalWeeks') {
      var n = clampInt(el.value, 1, 30, state.profile.totalWeeks);
      state.profile.totalWeeks = n;
      if (ui.viewWeek > n) ui.viewWeek = n;
      if (ui.viewWeek < 1) ui.viewWeek = 1;
      saveState();
      showToast('学期周数已更新为 ' + n + ' 周');
    }
  }

  function applyCcuTermPreset() {
    pushSnapshot('套用长春财经学院校历');
    state.profile.school = CCUFE_PRESET.school;
    state.profile.termName = CCUFE_PRESET.termName;
    state.profile.termStart = CCUFE_PRESET.termStart;
    state.profile.totalWeeks = CCUFE_PRESET.totalWeeks;
    if (!state.settings.lastSchoolUrl) state.settings.lastSchoolUrl = CCUFE_PRESET.sourceUrl;
    saveState();
    resetViewToTerm();
    render({ scroll: false });
    showToast('已套用长春财经学院 2026–2027 学年第一学期校历');
  }

  function applyCcuPeriods(season) {
    pushSnapshot('套用长春财经学院作息');
    state.periods = ccuPeriodsForSeason(season);
    ensurePeriodCapacityForCourses(state.courses);
    saveState();
    render({ scroll: false });
    showToast('已套用长春财经学院' + (season === 'summer' ? '夏季' : '冬季') + '作息 · 可撤销');
  }

  function showPeriodsError(message) {
    var el = $('#periods-error');
    if (!el) return;
    var span = el.querySelector('span');
    if (span) span.textContent = message; else el.textContent = message;
    el.hidden = false;
    try { el.scrollIntoView({ block: 'nearest' }); } catch (err) { /* ignore */ }
  }

  function handlePeriodsSubmit(form) {
    var rows = [];
    for (var i = 0; i < state.periods.length; i++) {
      var startEl = form.querySelector('[name="start-' + i + '"]');
      var endEl = form.querySelector('[name="end-' + i + '"]');
      var start = startEl ? startEl.value : '';
      var end = endEl ? endEl.value : '';
      if (!validTime(start) || !validTime(end)) { showPeriodsError('请填写第 ' + (i + 1) + ' 节完整的上课和下课时间'); return; }
      var sm = P.minutesOf(start), em = P.minutesOf(end);
      if (em <= sm) { showPeriodsError('第 ' + (i + 1) + ' 节的下课时间要晚于上课时间'); return; }
      if (i > 0 && sm < P.minutesOf(rows[i - 1].end)) { showPeriodsError('第 ' + i + ' 节和第 ' + (i + 1) + ' 节时间重叠了，请留出课间或调整顺序'); return; }
      rows.push({ start: start, end: end });
    }
    state.periods = rows;
    saveState();
    closeSheet();
    render({ scroll: false });
    showToast('作息时间已更新');
  }

  function restoreSnapshot() {
    var snap = popSnapshot();
    if (!snap) { showToast('没有可以撤销的备份了'); return; }
    state = sanitizeState(snap.data);
    ui.pendingImport = null;
    ui.pendingBackup = null;
    saveState();
    resetViewToTerm();
    ui.tab = 'settings';
    closeSheet();
    render({ scroll: false });
    showToast('已恢复到' + (snap.reason || '操作前') + '之前');
  }

  // ---------------------------------------------------------------------------
  // Event delegation and keyboard/touch helpers
  // ---------------------------------------------------------------------------

  function handleClick(event) {
    if (Date.now() < ui.suppressClickUntil) return;
    var target = event.target && event.target.closest ? event.target.closest('[data-action]') : null;
    if (!target) return;
    var action = target.dataset.action;
    if (action === 'switch-tab') { setTab(target.dataset.tab); return; }
    if (action === 'sheet-close') { closeSheet(); return; }
    if (action === 'prev-week') { if (ui.viewWeek > 1) { ui.viewWeek -= 1; render({ scroll: false }); } return; }
    if (action === 'next-week') { if (ui.viewWeek < state.profile.totalWeeks) { ui.viewWeek += 1; render({ scroll: false }); } return; }
    if (action === 'go-current-week') { if (isInTerm(currentWeek())) { ui.viewWeek = currentWeek(); render({ scroll: false }); } return; }
    if (action === 'open-week-picker') { openSheet({ type: 'week-picker' }); return; }
    if (action === 'pick-week') {
      ui.viewWeek = clampViewWeek(Number(target.dataset.week)); closeSheet(); render({ scroll: false }); return;
    }
    if (action === 'open-course') { openSheet({ type: 'course-detail', courseId: target.dataset.courseId }); return; }
    if (action === 'open-course-form') { initCourseDraft(null); return; }
    if (action === 'edit-course') { initCourseDraft(target.dataset.courseId); return; }
    if (action === 'ask-delete-course') { openDeleteConfirm(target.dataset.courseId); return; }
    if (action === 'confirm-delete-course') { deleteCourse(target.dataset.courseId); return; }
    if (action === 'open-url-sheet') { openUrlFlow(); return; }
    if (action === 'open-paste-sheet') { openSheet({ type: 'paste', formError: '' }); return; }
    if (action === 'pick-file') {
      if (ui.sheet) closeSheet();
      var fi = $('#import-file'); if (fi) { fi.value = ''; fi.click(); }
      return;
    }
    if (action === 'pick-backup') {
      if (ui.sheet) closeSheet();
      var bi = $('#backup-file'); if (bi) { bi.value = ''; bi.click(); }
      return;
    }
    if (action === 'load-demo') { loadDemo(); return; }
    if (action === 'confirm-load-demo') { pushSnapshot('载入示例'); applyDemo(); return; }
    if (action === 'set-import-mode') { setImportMode(target.dataset.mode); return; }
    if (action === 'choose-color') { chooseColor(target.dataset.color); return; }
    if (action === 'add-session') { addSessionDraft(); return; }
    if (action === 'remove-session') { removeSessionDraft(Number(target.dataset.index)); return; }
    if (action === 'set-week-mode') { setWeekMode(Number(target.dataset.index), target.dataset.mode); return; }
    if (action === 'toggle-week') { toggleWeekChip(Number(target.dataset.index), Number(target.dataset.week)); return; }
    if (action === 'export-backup') { exportBackup(); return; }
    if (action === 'restore-snapshot') { restoreSnapshot(); return; }
    if (action === 'open-clear-sheet') { openClearConfirm(); return; }
    if (action === 'confirm-clear-all') { clearAllData(); return; }
    if (action === 'confirm-restore-backup') { confirmRestoreBackup(); return; }
    if (action === 'edit-periods') { openSheet({ type: 'periods' }); return; }
    if (action === 'apply-ccufe-term') { applyCcuTermPreset(); return; }
    if (action === 'apply-ccufe-winter') { applyCcuPeriods('winter'); return; }
    if (action === 'apply-ccufe-summer') { applyCcuPeriods('summer'); return; }
  }

  function handleSubmit(event) {
    var form = event.target && event.target.closest ? event.target.closest('form[data-form]') : null;
    if (!form) return;
    event.preventDefault();
    var kind = form.dataset.form;
    if (kind === 'url') handleUrlSubmit(form);
    else if (kind === 'paste') handlePasteSubmit(form);
    else if (kind === 'preview') commitImport();
    else if (kind === 'course') saveCourseForm();
    else if (kind === 'periods') handlePeriodsSubmit(form);
  }

  function handleChange(event) {
    var el = event.target;
    if (!el || !el.matches) return;
    if (el.matches('[data-setting]')) { handleSettingChange(el); return; }
    if (el.id === 'import-term-start' || el.id === 'import-total-weeks') { handleImportFieldChange(el); return; }
    if (el.closest && el.closest('#course-form')) invalidateCourseConflictUI();
  }

  function handleInput(event) {
    var el = event.target;
    if (!el || !el.closest) return;
    if (el.closest('#course-form')) invalidateCourseConflictUI();
    if (el.id === 'school-url') hideFieldError('url-error');
    if (el.id === 'paste-input') hideFieldError('paste-error');
  }

  function handleKeydown(event) {
    if (event.key === 'Escape' && ui.sheet) {
      event.preventDefault();
      closeSheet();
      return;
    }
    if (event.key === 'Tab' && ui.sheet) {
      var sheet = $('.sheet');
      if (!sheet) return;
      var focusables = $all('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]', sheet).filter(function (el) {
        return el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0;
      });
      if (!focusables.length) { event.preventDefault(); sheet.focus(); return; }
      var first = focusables[0], last = focusables[focusables.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === sheet)) {
        event.preventDefault(); last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault(); first.focus();
      }
      return;
    }
    if (ui.sheet || ui.tab !== 'schedule') return;
    var tag = event.target && event.target.tagName ? event.target.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || event.altKey || event.metaKey || event.ctrlKey) return;
    if (event.key === 'ArrowLeft' && ui.viewWeek > 1) { ui.viewWeek -= 1; render({ scroll: false }); }
    else if (event.key === 'ArrowRight' && ui.viewWeek < state.profile.totalWeeks) { ui.viewWeek += 1; render({ scroll: false }); }
  }

  function bindEvents() {
    document.addEventListener('click', handleClick);
    document.addEventListener('submit', handleSubmit);
    document.addEventListener('change', handleChange);
    document.addEventListener('input', handleInput);
    document.addEventListener('keydown', handleKeydown);

    var importInput = $('#import-file');
    if (importInput) importInput.addEventListener('change', function () {
      var file = importInput.files && importInput.files[0];
      importInput.value = '';
      if (file) handleImportFile(file);
    });
    var backupInput = $('#backup-file');
    if (backupInput) backupInput.addEventListener('change', function () {
      var file = backupInput.files && backupInput.files[0];
      backupInput.value = '';
      if (file) handleBackupFile(file);
    });

    var page = $('#page');
    page.addEventListener('touchstart', function (event) {
      if (ui.sheet || ui.tab !== 'schedule' || event.touches.length !== 1) return;
      if (!event.target.closest || !event.target.closest('.timetable-card')) return;
      touchState = { x: event.touches[0].clientX, y: event.touches[0].clientY };
    }, { passive: true });
    page.addEventListener('touchend', function (event) {
      if (!touchState || ui.tab !== 'schedule') { touchState = null; return; }
      var t = event.changedTouches[0];
      var dx = t.clientX - touchState.x, dy = t.clientY - touchState.y;
      touchState = null;
      if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.5) {
        ui.suppressClickUntil = Date.now() + 360;
        var next = clampViewWeek(ui.viewWeek + (dx < 0 ? 1 : -1));
        if (next !== ui.viewWeek) { ui.viewWeek = next; render({ scroll: false }); }
      }
    }, { passive: true });
    page.addEventListener('touchcancel', function () { touchState = null; }, { passive: true });

    document.addEventListener('visibilitychange', function () {
      if (document.hidden || ui.sheet || ui.busy) return;
      if (ui.tab === 'today') render({ scroll: false });
      else if (ui.tab === 'schedule') updateTabbar();
    });
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator) || isNativePlatform()) return;
    try {
      var params = new URLSearchParams(location.search);
      if (params.has('nosw') || params.has('test')) return;
      if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') return;
      window.addEventListener('load', function () {
        navigator.serviceWorker.register('./sw.js').catch(function () { /* PWA 仍可离线启动，只是不缓存 */ });
      });
    } catch (err) { /* ignore */ }
  }

  function init() {
    state = loadState();
    markHostClass();
    var hash = location.hash.replace('#', '');
    if (['schedule', 'today', 'import', 'settings'].indexOf(hash) >= 0) ui.tab = hash;
    resetViewToTerm();
    bindEvents();
    render({ scroll: false });
    registerServiceWorker();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

})();
