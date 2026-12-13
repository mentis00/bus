(function () {
  "use strict";

  var BUFFER = 5; // 열차 앞뒤 여유 시간(분)
  var B = window.BUS;
  var T = window.TRAINS || { weekday: [], saturday: [], holiday: [] };

  // ---------- 시간 도우미 ----------
  function toMin(hhmm) {
    var p = hhmm.split(":");
    return +p[0] * 60 + +p[1];
  }
  function fmt(min) {
    min = ((min % 1440) + 1440) % 1440;
    var h = Math.floor(min / 60), m = min % 60;
    return (h < 10 ? "0" : "") + h + ":" + (m < 10 ? "0" : "") + m;
  }
  function range(a, b) {
    return a === b ? fmt(a) : fmt(a) + "~" + fmt(b);
  }
  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
    });
  }
  function dur(min) {
    if (min < 60) return min + "분";
    var h = Math.floor(min / 60), m = min % 60;
    return h + "시간" + (m ? " " + m + "분" : "");
  }
  // 22~32분 / 1시간 5분~1시간 15분
  function durRange(a, b) {
    if (a === b) return dur(a);
    if (b < 60) return a + "~" + b + "분";
    if (Math.floor(a / 60) === Math.floor(b / 60)) {
      return Math.floor(a / 60) + "시간 " + (a % 60) + "~" + (b % 60) + "분";
    }
    return dur(a) + "~" + dur(b);
  }
  function nowMin() {
    var d = new Date();
    var m = d.getHours() * 60 + d.getMinutes();
    return m < 180 ? m + 1440 : m; // 새벽 3시 전은 전날 밤으로 계산 (열차 시간과 같은 기준)
  }

  // ---------- 오늘 요일 (공휴일은 data/holidays.js) ----------
  function todayKey() {
    var d = new Date();
    return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2);
  }
  var HOLI = (window.HOLIDAYS && window.HOLIDAYS.days) || {};
  var todayHoliday = HOLI[todayKey()] || "";
  function autoDay() {
    if (todayHoliday) return "holiday";
    var w = new Date().getDay();
    return w === 0 ? "holiday" : w === 6 ? "saturday" : "weekday";
  }

  // ---------- 용문 장날 (5·10일장: 날짜 끝자리 5, 0) ----------
  // 장날에는 용문역 정류장 대신 (구)용문터미널.용문역입구(정육점)에서 타고 내림
  var MARKET_STOP = "정육점";
  function isMarketDay(d) { return d.getDate() % 5 === 0; }

  // ---------- 상태 ----------
  var state = {
    tab: "go",
    sel: { go: null, back: null }, // 고른 열차 번호
    market: isMarketDay(new Date()),
    day: autoDay(),
    today: true, // 오늘 기준: 지금 시각 이후 버스만, 지난/다음 열차 표시
  };

  // ---------- 탭 ----------
  var tabs = document.querySelectorAll(".tabs [role=tab]");
  // 보이는 열차 목록을 지금 시각의 다음 열차로 스크롤 (숨겨진 탭은 위치를 잴 수 없어서 탭을 열 때 다시 함)
  function scrollToNow() {
    requestAnimationFrame(function () {
      document.querySelectorAll(".panel:not([hidden]) .chips").forEach(function (row) {
        var next = row.querySelector(".chip.next");
        var left = !state.today ? 0 : next ? next.offsetLeft - row.offsetLeft - 8 : row.scrollWidth;
        row.scrollTo({ left: left, behavior: "instant" });
      });
    });
  }

  function setTab(name) {
    state.tab = name;
    tabs.forEach(function (b) {
      b.setAttribute("aria-selected", b.dataset.tab === name ? "true" : "false");
    });
    document.querySelectorAll(".panel").forEach(function (p) {
      p.hidden = p.dataset.panel !== name;
    });
    if (location.hash !== "#" + name) history.replaceState(null, "", "#" + name);
    if (name !== "all") renderTrainPicks(); // 지금 시각 기준으로 지난 열차·다음 열차를 새로 표시
  }
  tabs.forEach(function (b) {
    b.addEventListener("click", function () { setTab(b.dataset.tab); });
  });

  // ---------- 요일 ----------
  var dayBtns = document.querySelectorAll("#day button");
  function setDay(d) {
    state.day = d;
    dayBtns.forEach(function (b) {
      b.classList.toggle("on", b.dataset.day === d);
    });
    renderTrainPicks();
    renderAll();
  }
  dayBtns.forEach(function (b) {
    b.addEventListener("click", function () {
      if (state.today && b.dataset.day !== state.day) setToday(false, true); // 다른 요일을 고르면 '오늘' 해제
      setDay(b.dataset.day);
    });
  });

  // ---------- 오늘 기준 켜기/끄기 ----------
  var todayBtn = document.getElementById("today");
  function setToday(on, keepDay) {
    state.today = on;
    todayBtn.setAttribute("aria-pressed", on ? "true" : "false");
    todayBtn.textContent = on ? "✔ 오늘" : "오늘 아님";
    document.getElementById("today-hint").textContent = on
      ? "지금 시각 이후 버스만 안내해요"
      : "시간표 전체로 보여 드려요 (요일을 골라 주세요)";
    if (on) {
      setMarket(isMarketDay(new Date()));
      setDay(autoDay());
    } else if (!keepDay) {
      renderTrainPicks();
    }
    ["go", "back"].forEach(function (m) { compute(m); });
  }
  todayBtn.addEventListener("click", function () { setToday(!state.today); });

  // ---------- 열차 선택 ----------
  // 새벽 3시 전 시각(자정 넘은 막차)은 그날 밤 24시 이후로 셈
  function sortKey(hhmm) {
    var m = toMin(hhmm);
    return m < 180 ? m + 1440 : m;
  }
  function trainsOf(kind, day) {
    var src = (T[kind] && T[kind][day]) || [];
    return src.slice().sort(function (a, b) {
      return sortKey(a.fromT || a.t) - sortKey(b.fromT || b.t);
    });
  }
  function isSubway(t) { return t.type === "경의중앙선"; }
  function trainLabel(t) {
    return isSubway(t) ? "🚇 전철 " + t.to + "행" : "🚆 기차 " + t.type + " " + t.no;
  }
  var GROUPS = {
    go: {
      kind: "depart",
      groups: [
        { name: "🚆 기차 (무궁화·ITX-마음) · 청량리 방면", kind: "train", test: function (t) { return !isSubway(t); } },
        { name: "🚇 전철 (경의중앙선) · 문산 방면", kind: "subway", test: isSubway },
      ],
    },
    back: {
      kind: "arrive",
      groups: [
        { name: "🚆 기차 (무궁화·ITX-마음) · 청량리역 출발", kind: "train", test: function (t) { return !isSubway(t); } },
        { name: "🚇 전철 (경의중앙선) · 양평역 출발", kind: "subway", test: isSubway },
      ],
    },
  };

  function renderTrainPicks() {
    document.querySelectorAll(".train-pick").forEach(function (box) {
      var mode = box.dataset.for;
      var cfg = GROUPS[mode];
      var list = trainsOf(cfg.kind, state.day);
      var input = document.getElementById(mode + "-time");
      if (!list.length) {
        box.innerHTML =
          '<p class="empty">열차 시간표가 아직 등록되지 않았어요. 아래에 시간을 직접 입력해 주세요.</p>';
        return;
      }
      var html = "";
      var now = nowMin();
      cfg.groups.forEach(function (g) {
        var items = list.filter(g.test);
        if (!items.length) return;
        html += '<div class="dir kind-' + g.kind + '"><span class="dir-name">' + esc(g.name) + '</span><div class="chips">';
        items.forEach(function (t) {
          var big = mode === "back" ? t.fromT : t.t;
          var past = state.today && sortKey(big) < now ? " past" : "";
          var sel = state.sel[mode] === t.no ? " on" : "";
          var small = mode === "back"
            ? "용문 " + t.t + " 도착"
            : (t.type === "경의중앙선" ? t.to + "행" : t.type);
          html += '<button class="chip' + past + sel + '" data-t="' + esc(t.t) + '" data-no="' + esc(t.no) + '">' +
            "<b>" + esc(big) + "</b><small>" + esc(small) + "</small></button>";
        });
        html += "</div></div>";
      });
      box.innerHTML = html;
      box.querySelectorAll(".chip").forEach(function (c) {
        c.addEventListener("click", function () {
          input.value = c.dataset.t;
          state.sel[mode] = c.dataset.no;
          box.querySelectorAll(".chip").forEach(function (x) { x.classList.toggle("on", x === c); });
          compute(mode);
        });
      });
      // 줄마다 지금 이후 첫 열차에 '다음' 표시
      box.querySelectorAll(".chips").forEach(function (row) {
        var next = state.today && row.querySelector(".chip:not(.past)");
        if (next) next.classList.add("next");
      });
    });
    scrollToNow();
  }

  // ---------- 1. 열차 타러 갈 때: 조현리 → 용문역 ----------
  // '오늘' 켜져 있으면 지금 시각(분), 꺼져 있으면 null (시간표대로 전부)
  function nowFor() {
    return state.today ? nowMin() : null;
  }
  function nowNote(now, cut) {
    return now !== null && cut
      ? '<p class="hint now-note">⏰ 지금 ' + fmt(now) + " 기준이라 이미 지나간 버스 " + cut + "대는 뺐어요.</p>"
      : "";
  }

  // ---------- 실시간 도착 (live.js 가 불러온 값) ----------
  // nos 정류장들에 route 버스가 언제 오는지: 시간표 예상(expect)과 25분 안쪽으로 가장 가까운 버스
  function liveArr(nos, route, expect) {
    var L = window.LIVE_STATE, CFG = window.LIVE || {};
    if (!state.today || !L || !L.data || !L.data.stops || Date.now() - L.at > 120000) return null;
    var now = nowMin(), best = null;
    var legOf = {};
    ["go", "back"].forEach(function (t) { ((CFG.stops || {})[t] || []).forEach(function (s) { legOf[s.no] = s.leg; }); });
    nos.forEach(function (no) {
      var st = L.data.stops[no];
      ((st && st.buses) || []).forEach(function (r) {
        if (r.route !== route) return;
        var leg = legOf[no];
        if (leg && r.sta != null && r.turn != null && (leg === "down") !== (r.sta > r.turn)) return; // 반대 방향
        var noRet = (CFG.noReturn || []).some(function (n) { return n.route === r.route && now >= toMin(n.after); });
        (r.bus || []).forEach(function (b) {
          if (b.min == null) return;
          if (leg === "down" && noRet && b.stops != null && r.sta - b.stops <= r.turn) return; // 안 돌아오는 버스
          var arr = now + b.min, d = Math.abs(arr - expect);
          if (d <= 25 && (!best || d < best.d)) best = { arr: arr, min: b.min, at: b.at, d: d, plate: b.plate || "", route: route };
        });
      });
    });
    return best;
  }
  // 같은 차량(번호판)이 목적지 정류장(no)에 언제 도착하는지 (실시간). plus: 번호 없는 정류장 보정(분)
  function liveDest(lv, no, plus) {
    var L = window.LIVE_STATE;
    if (!lv || !lv.plate || !L || !L.data || !L.data.stops) return null;
    var st = L.data.stops[no], best = null, now = nowMin();
    ((st && st.buses) || []).forEach(function (r) {
      if (r.route !== lv.route) return;
      (r.bus || []).forEach(function (b) {
        if (b.plate !== lv.plate || b.min == null || b.min < lv.min) return; // 마을회관보다 먼저 도착하는 기록은 반대편
        var arr = now + b.min + (plus || 0);
        if (!best || arr < best) best = arr;
      });
    });
    return best;
  }
  function liveLine(label, lv) {
    return '<div class="live-eta">📡 실시간: ' + esc(label) + " <b>" + fmt(lv.arr) + "</b> 도착 예정 (" +
      (lv.min <= 0 ? "곧 도착" : "약 " + lv.min + "분 뒤") + ")" + (lv.at ? '<small>지금 ' + esc(lv.at) + "</small>" : "") + "</div>";
  }
  window.addEventListener("livedata", function () {
    if (state.tab === "go" || state.tab === "back") compute(state.tab);
  });

  function goOptions(trainMin, now) {
    goOptions.cut = 0;
    var opts = [];
    B.fromHall.forEach(function (g) {
      // 정육점에서 내리는 노선(7-5·77-5·77-1·77-10, 장날엔 전부)은 용문역까지 걷는 시간 빼기
      var stop = g.stop || (state.market ? MARKET_STOP : "용문역");
      var walk = stop === MARKET_STOP ? B.walkButcher : 0;
      var latest = trainMin - BUFFER - walk;
      g.times.forEach(function (tm) {
        var dep = toMin(tm[0]);
        var ho = (g.hallOffsetByTime && g.hallOffsetByTime[tm[0]]) || g.hallOffset;
        var hall = [dep + ho[0], dep + ho[1]];
        var ts = g.toStop || [B.hallToStation, B.hallToStation];
        var st = [hall[0] + ts[0], hall[1] + ts[1]];
        if (st[1] <= latest) {
          // 이미 마을회관을 지나간 버스는 제외 (실시간으로 아직 오는 중이면 남김)
          var lv = liveArr(g.board ? ["45871"] : ["45872"], tm[1], (hall[0] + hall[1]) / 2);
          if (now !== null && hall[1] < now && !lv) { goOptions.cut++; return; }
          opts.push({ no: tm[1], origin: g.origin, dep: dep, hall: hall, st: st, stop: stop, walk: walk, board: g.board, live: lv });
        }
      });
    });
    opts.sort(function (a, b) { return (b.st[1] + b.walk) - (a.st[1] + a.walk); });
    return opts;
  }

  function renderGo(trainMin) {
    var now = nowFor();
    if (now !== null && trainMin < now) {
      return '<div class="card result none"><h3>🚉 이미 떠난 열차예요</h3>' +
        "<p>지금(" + fmt(now) + ")보다 앞선 열차라 탈 수 없어요. 다른 날 계획이라면 위의 <b>오늘</b>을 눌러 해제해 주세요.</p></div>";
    }
    var opts = goOptions(trainMin, now);
    if (!opts.length && goOptions.cut) {
      return '<div class="card result none"><h3>😢 지금 나가도 이 열차에 맞출 버스가 없어요</h3>' +
        "<p>지금(" + fmt(now) + ") 이후 마을회관에 오는 버스로는 " + fmt(trainMin) +
        " 열차 시간에 못 맞춰요. 택시나 다른 교통편을 알아봐 주세요.</p></div>";
    }
    if (!opts.length) {
      return '<div class="card result none"><h3>😢 이 열차 시간에 맞출 수 있는 버스가 없어요</h3>' +
        "<p>조현리마을회관에서 용문역 방면 첫 버스는 이것보다 늦게 도착해요. 택시나 다른 교통편을 알아봐 주세요.</p></div>";
    }
    var html = nowNote(now, goOptions.cut);
    opts.slice(0, 3).forEach(function (o, i) {
      var walk = o.walk;
      var spare = [trainMin - o.st[1] - walk, trainMin - o.st[0] - walk]; // 용문역에 걸어 도착한 뒤 열차까지
      var stR = o.st, stTag = "";
      if (o.live) { // 실시간이 있으면: 같은 버스의 용문역/정육점 실시간 도착, 없으면 마을회관 실제 도착 + 이동 시간
        var dl = o.stop === MARKET_STOP ? liveDest(o.live, "45213", 0) : liveDest(o.live, "45224", 2);
        if (dl) { stR = [dl, dl]; stTag = " · 실시간"; }
        else { stR = [o.live.arr + (o.st[0] - o.hall[0]), o.live.arr + (o.st[1] - o.hall[1])]; stTag = " · 실시간 기준"; }
        spare = [trainMin - stR[1] - walk, trainMin - stR[0] - walk];
      }
      html += '<div class="card result' + (i === 0 ? " best" : "") + '">' +
        (i === 0 ? '<span class="badge">추천</span>' : '<span class="badge alt">더 일찍</span>') +
        '<h3><span class="bus-no">' + esc(o.no) + "</span>번 버스 " +
        '<span class="wait">(버스 도착 후 열차 대기 ' + durRange(spare[0], spare[1]) + ")</span></h3>" +
        '<ol class="steps">' +
        "<li><b>" + fmt(o.live ? o.live.arr - 5 : o.hall[0] - 5) + "</b>까지 조현리마을회관 " +
          (o.board ? "<b>" + esc(o.board) + "</b>" : "정류장") + "에 나가세요" +
        (o.live ? liveLine("마을회관", o.live) +
          (stR[1] + walk > trainMin - 2
            ? '<small class="note">⚠️ 실시간으로 보면 열차 시간에 빠듯해요</small>' : "") : "") +
        (o.board ? '<small class="note">⚠️ 이 버스는 조현리 쪽을 한 바퀴 돌아서 정육점으로 가요</small>' : "") +
        "<small>" + (o.live ? "시간표상 도착 " : "버스 도착 예상 ") + range(o.hall[0], o.hall[1]) + " (" + esc(o.origin) + " " + fmt(o.dep) + " 출발)</small></li>" +
        (o.walk
          ? "<li>" + (state.market ? "🛒 장날: " : "") + "정육점 도착 예상 <b>" + range(stR[0], stR[1]) + "</b>" + stTag +
            "<small>용문역까지 걸어서 약 " + walk + "분 → 용문역 " + range(stR[0] + walk, stR[1] + walk) +
            " · 열차 출발 " + fmt(trainMin) + "까지 최소 " + dur(spare[0]) + " 여유</small></li>"
          : "<li>용문역 도착 예상 <b>" + range(stR[0], stR[1]) + "</b>" + stTag +
            "<small>열차 출발 " + fmt(trainMin) + "까지 최소 " + dur(spare[0]) + " 여유</small></li>") +
        "</ol></div>";
    });
    return html;
  }

  // 타는 정류장 이름 (장날에는 용문역 → 정육점)
  function stopName(r) { return r.stop || (state.market ? MARKET_STOP : "용문역"); }
  function routeName(r) { return !r.stop && state.market ? r.name.replace("용문역", MARKET_STOP) : r.name; }

  // 정류장 출발 후 목적지 도착까지(분)
  function destOff(r, no) {
    return (r.destOffsetByNo && r.destOffsetByNo[no]) || r.destOffset || null;
  }

  // ---------- 2. 열차에서 내린 뒤: 용문역 → 조현리 / 촌장골 ----------
  function renderBack(trainMin) {
    var now = nowFor();
    var cutAll = 0;
    var html = "";
    B.fromStation.forEach(function (r) {
      // 정육점에서 탈 때는 용문역에서 걸어가는 시간 더하기 (평소 정육점 노선, 장날 전체)
      var walk = stopName(r) === MARKET_STOP ? B.walkButcher : 0;
      var ready = trainMin + BUFFER + walk;
      var list = r.times.map(function (tm) {
        var dep = toMin(tm[0]);
        var o = { no: tm[1], dep: dep, st: [dep + r.stationOffset[0], dep + r.stationOffset[1]] };
        o.live = liveArr(stopName(r) === MARKET_STOP ? ["45214"] : ["45928"], o.no, (o.st[0] + o.st[1]) / 2);
        return o;
      }).filter(function (o) { return o.st[0] >= ready || (o.live && o.live.arr >= ready); });
      if (now !== null) {
        var before = list.length;
        list = list.filter(function (o) { return o.st[1] >= now || o.live; }); // 이미 지나간 버스 제외 (실시간으로 오는 중이면 남김)
        cutAll += before - list.length;
      }

      html += '<div class="card result' + (list.length ? " best" : " none") + '">' +
        "<h3>" + esc(routeName(r)) + (r.note ? ' <small class="note">' + esc(r.note) + "</small>" : "") +
        (state.market && !r.stop ? ' <small class="note">🛒 장날 · 용문역 대신 정육점</small>' : "") + "</h3>";
      if (!list.length) {
        html += "<p>이 시각 이후에는 남은 버스가 없어요.</p></div>";
        return;
      }
      html += '<ul class="opts">';
      list.slice(0, 3).forEach(function (o, i) {
        html += "<li" + (i === 0 ? ' class="first"' : "") + ">" +
          '<div class="bus-line"><span class="bus-no">' + esc(o.no) + "</span>번 버스 " +
          '<span class="wait">(열차 도착 후 약 ' + (o.live ? dur(Math.max(0, o.live.arr - trainMin - walk)) + " 대기 · 실시간"
            : durRange(o.st[0] - trainMin - walk, o.st[1] - trainMin - walk) + " 대기") + ")</span></div>" +
          (o.live ? liveLine(stopName(r), o.live) : "") +
          "<div><b>" + esc(stopName(r)) + " " + range(o.st[0], o.st[1]) + "</b> 도착 예상" + (o.live ? " (시간표)" : "") +
          "<small>" + (walk ? "용문역에서 걸어서 약 " + walk + "분 · " : "") + esc(r.origin) + " " + fmt(o.dep) + " 출발" +
          (destOff(r, o.no)
            ? " · " + (r.dest === "조현리마을회관" ? "마을회관" : r.dest) + " 도착 약 " +
              (o.live ? (function () {
                  var dn = r.dest === "조현리마을회관" ? (o.no === "77-10" ? "45872" : "45871") : /촌장골/.test(r.dest) ? "45242" : null;
                  var dl = dn && liveDest(o.live, dn, 0);
                  return dl ? "<b>" + fmt(dl) + "</b> (실시간)" : range(o.live.arr + destOff(r, o.no)[0], o.live.arr + destOff(r, o.no)[1]);
                })()
                : range(o.st[0] + destOff(r, o.no)[0], o.st[1] + destOff(r, o.no)[1]))
            : "") +
          "</small></div></li>";
      });
      html += "</ul></div>";
    });
    return nowNote(now, cutAll) + html;
  }

  function compute(mode) {
    var v = document.getElementById(mode + "-time").value;
    var out = document.getElementById(mode + "-result");
    if (!v) { out.innerHTML = ""; return; }
    var m = sortKey(v);
    var picked = "";
    if (state.sel[mode]) {
      var t = trainsOf(GROUPS[mode].kind, state.day).filter(function (x) { return x.no === state.sel[mode]; })[0];
      if (t) {
        picked = '<div class="picked kind-' + (isSubway(t) ? "subway" : "train") + '">' + esc(trainLabel(t)) + " · " +
          (mode === "go" ? "용문 " + t.t + " 출발" : t.from + " " + t.fromT + " 출발 → 용문 " + t.t + " 도착") + "</div>";
      }
    }
    out.innerHTML = picked + (mode === "go" ? renderGo(m) : renderBack(m));
  }

  ["go", "back"].forEach(function (mode) {
    var input = document.getElementById(mode + "-time");
    input.addEventListener("input", function () {
      state.sel[mode] = null;
      document.querySelectorAll('.train-pick[data-for="' + mode + '"] .chip').forEach(function (c) {
        c.classList.remove("on");
      });
      compute(mode);
    });
  });

  // ---------- 3. 전체 시간표 ----------
  function table(title, sub, rows, cls) {
    return '<div class="card tt ' + (cls || "") + '"><h3>' + esc(title) + "</h3>" +
      (sub ? '<p class="hint">' + esc(sub) + "</p>" : "") +
      '<div class="tt-grid">' + rows.map(function (r) {
        return "<span><b>" + esc(r[0]) + "</b> <small>" + esc(r[1]) + "</small></span>";
      }).join("") + "</div></div>";
  }

  function renderAll() {
    var h = '<h2 class="sec">🔵 용문역(정육점)에서 출발</h2>';
    B.fromStation.forEach(function (r) {
      h += table(r.name + (r.note ? " (" + r.note + ")" : ""),
        r.origin + " 출발 시각 · " + (r.stop || "용문역") + " 도착 약 " + r.stationOffset.join("~") + "분 후" +
        (r.destOffset ? " · " + r.dest + "까지 " + r.destOffset.join("~") + "분" : "") +
        (r.destOffsetByNo ? " (" + Object.keys(r.destOffsetByNo).map(function (k) {
          return k + "번 " + r.destOffsetByNo[k].join("~") + "분";
        }).join(", ") + ")" : ""), r.times);
    });
    h += '<h2 class="sec">🏡 조현리마을회관에서 용문역(정육점)으로</h2>';
    B.fromHall.forEach(function (g) {
      var ts = g.toStop ? g.toStop.join("~") : B.hallToStation;
      h += table(g.name + (g.stop ? " → " + g.stop : ""), g.origin + " 출발 시각 · 조현리마을회관" + (g.board ? " " + g.board : "") +
        " 도착 약 " + g.hallOffset.join("~") + "분 후" +
        (g.hallOffsetByTime ? " (" + Object.keys(g.hallOffsetByTime).map(function (k) {
          return k + " 출발은 " + g.hallOffsetByTime[k].join("~") + "분";
        }).join(", ") + ")" : "") + " · " + (g.stop ? g.stop + "까지 +" + ts + "분, 용문역까지 걸어서 " + B.walkButcher + "분"
          : "용문역까지 +" + B.hallToStation + "분"), g.times);
    });

    var names = { weekday: "평일", saturday: "토요일", holiday: "일·공휴일" };
    var dep = trainsOf("depart", state.day), arr = trainsOf("arrive", state.day);
    h += '<h2 class="sec">🚆 용문역 열차 (' + names[state.day] + ")</h2>";
    if (!dep.length && !arr.length) {
      h += '<div class="card"><p class="empty">열차 시간표가 아직 등록되지 않았어요.</p></div>';
    }
    [
      { title: "🚆 기차 용문역 출발 (청량리 방면)", kind: "train", list: dep.filter(function (t) { return !isSubway(t); }), sub: "용문역 출발 시각" },
      { title: "🚇 전철 용문역 출발 (문산 방면)", kind: "subway", list: dep.filter(isSubway), sub: "용문역 출발 시각" },
      { title: "🚆 기차 용문역 도착 (청량리역 출발)", kind: "train", list: arr.filter(function (t) { return !isSubway(t); }), sub: "청량리 출발 → 용문 도착" },
      { title: "🚇 전철 용문역 도착 (양평역 출발)", kind: "subway", list: arr.filter(isSubway), sub: "양평 출발 → 용문 도착" },
    ].forEach(function (g) {
      if (!g.list.length) return;
      h += table(g.title, g.sub, g.list.map(function (t) {
        var time = t.fromT ? t.fromT + "→" + t.t : t.t;
        return [time, isSubway(t) ? t.to + "행" : t.type + " " + t.no];
      }), "kind-" + g.kind);
    });
    document.getElementById("all-tables").innerHTML = h;
  }

  // ---------- 장날 버튼 ----------
  var marketBtn = document.getElementById("market");
  function setMarket(on) {
    state.market = on;
    marketBtn.setAttribute("aria-pressed", on ? "true" : "false");
    marketBtn.textContent = on ? "장날" : "아님";
    document.getElementById("market-hint").hidden = !on;
    compute("go");
    compute("back");
    window.dispatchEvent(new CustomEvent("marketchange", { detail: on }));
  }
  marketBtn.addEventListener("click", function () { setMarket(!state.market); });
  window.BUS_APP = { isMarket: function () { return state.market; } };

  // ---------- 시작 ----------
  if (todayHoliday) {
    document.getElementById("day-hint").innerHTML =
      "오늘은 공휴일(<b>" + esc(todayHoliday) + "</b>)이라 일·공휴일 열차 시간으로 보여 드려요. 버스 시간은 요일과 관계없이 같아요.";
  }
  setDay(state.day);
  // ---------- 오늘 날짜 · 요일 · 지금 시각 ----------
  var WEEK = ["일", "월", "화", "수", "목", "금", "토"];
  function tickClock() {
    var d = new Date();
    var hol = HOLI[todayKey()];
    document.getElementById("now-clock").innerHTML =
      "📅 " + (d.getMonth() + 1) + "월 " + d.getDate() + "일 (" + WEEK[d.getDay()] + ")" +
      (hol ? ' <span class="tag">' + esc(hol) + "</span>" : "") +
      (isMarketDay(d) ? ' <span class="tag">🛒 장날</span>' : "") +
      ' · <b>' + fmt(d.getHours() * 60 + d.getMinutes()) + "</b>";
  }
  tickClock();
  setInterval(tickClock, 10000);

  // ---------- 컴퓨터: 열차 목록을 마우스로 끌어서 가로 스크롤 ----------
  (function () {
    var drag = null, moved = false;
    document.addEventListener("pointerdown", function (e) {
      if (e.pointerType !== "mouse" || e.button !== 0) return;
      var row = e.target.closest(".chips");
      if (!row) return;
      drag = { row: row, x: e.clientX, left: row.scrollLeft };
      moved = false;
    });
    document.addEventListener("pointermove", function (e) {
      if (!drag) return;
      var dx = e.clientX - drag.x;
      if (!moved && Math.abs(dx) < 5) return; // 살짝 움직인 건 클릭으로
      if (!moved) { moved = true; drag.row.classList.add("dragging"); }
      drag.row.scrollLeft = drag.left - dx;
      e.preventDefault();
    });
    document.addEventListener("pointerup", function () {
      if (!drag) return;
      drag.row.classList.remove("dragging");
      drag = null;
    });
    // 끌고 난 뒤 손을 뗄 때 열차가 선택되지 않게
    document.addEventListener("click", function (e) {
      if (moved && e.target.closest(".chips")) { e.stopPropagation(); e.preventDefault(); moved = false; }
    }, true);
  })();

  setMarket(state.market);
  renderAll();
  var start = (location.hash || "").slice(1);
  setTab(["go", "back", "all"].indexOf(start) >= 0 ? start : "go");
})();
