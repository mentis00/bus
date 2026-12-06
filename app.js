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
  function nowMin() {
    var d = new Date();
    return d.getHours() * 60 + d.getMinutes();
  }

  // ---------- 상태 ----------
  var state = {
    tab: "go",
    day: (function () {
      var w = new Date().getDay();
      return w === 0 ? "holiday" : w === 6 ? "saturday" : "weekday";
    })(),
  };

  // ---------- 탭 ----------
  var tabs = document.querySelectorAll(".tabs [role=tab]");
  function setTab(name) {
    state.tab = name;
    tabs.forEach(function (b) {
      b.setAttribute("aria-selected", b.dataset.tab === name ? "true" : "false");
    });
    document.querySelectorAll(".panel").forEach(function (p) {
      p.hidden = p.dataset.panel !== name;
    });
    document.getElementById("controls").hidden = name === "all";
    if (location.hash !== "#" + name) history.replaceState(null, "", "#" + name);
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
  }
  dayBtns.forEach(function (b) {
    b.addEventListener("click", function () { setDay(b.dataset.day); });
  });

  // ---------- 열차 선택 ----------
  function trainsOf(day) {
    return (T[day] || []).slice().sort(function (a, b) { return toMin(a.t) - toMin(b.t); });
  }

  function renderTrainPicks() {
    var list = trainsOf(state.day);
    document.querySelectorAll(".train-pick").forEach(function (box) {
      var mode = box.dataset.for;
      var input = document.getElementById(mode + "-time");
      if (!list.length) {
        box.innerHTML =
          '<p class="empty">열차 시간표가 아직 등록되지 않았어요. 아래에 시간을 직접 입력해 주세요.</p>';
        return;
      }
      var dirs = ["상행", "하행"];
      var html = "";
      var now = nowMin();
      dirs.forEach(function (dir) {
        var items = list.filter(function (t) { return t.dir === dir; });
        if (!items.length) return;
        html += '<div class="dir"><span class="dir-name">' +
          (dir === "상행" ? "⬅ 청량리(서울) 방면" : "➡ 지평·원주 방면") + "</span><div class=\"chips\">";
        items.forEach(function (t) {
          var past = toMin(t.t) < now ? " past" : "";
          var sel = input.value === t.t ? " on" : "";
          html += '<button class="chip' + past + sel + '" data-t="' + esc(t.t) + '">' +
            "<b>" + esc(t.t) + "</b><small>" + esc(t.type || "") +
            (t.to ? " · " + esc(t.to) : "") + "</small></button>";
        });
        html += "</div></div>";
      });
      box.innerHTML = html;
      box.querySelectorAll(".chip").forEach(function (c) {
        c.addEventListener("click", function () {
          input.value = c.dataset.t;
          box.querySelectorAll(".chip").forEach(function (x) { x.classList.toggle("on", x === c); });
          compute(mode);
        });
      });
      // 다음 열차가 보이도록 스크롤
      box.querySelectorAll(".chips").forEach(function (row) {
        var next = row.querySelector(".chip:not(.past)");
        if (next) row.scrollLeft = next.offsetLeft - row.offsetLeft - 8;
      });
    });
  }

  // ---------- 1. 열차 타러 갈 때: 조현리 → 용문역 ----------
  function goOptions(trainMin) {
    var latest = trainMin - BUFFER; // 이 시각까지 역에 도착해야 함
    var opts = [];
    B.fromHall.forEach(function (g) {
      g.times.forEach(function (tm) {
        var dep = toMin(tm[0]);
        var hall = [dep + g.hallOffset[0], dep + g.hallOffset[1]];
        var st = [hall[0] + B.hallToStation, hall[1] + B.hallToStation];
        if (st[1] <= latest) {
          opts.push({ no: tm[1], origin: g.origin, dep: dep, hall: hall, st: st });
        }
      });
    });
    opts.sort(function (a, b) { return b.st[1] - a.st[1]; });
    return opts;
  }

  function renderGo(trainMin) {
    var opts = goOptions(trainMin);
    if (!opts.length) {
      return '<div class="card result none"><h3>😢 이 열차 시간에 맞출 수 있는 버스가 없어요</h3>' +
        "<p>조현리마을회관에서 용문역 방면 첫 버스는 이것보다 늦게 도착해요. 택시나 다른 교통편을 알아봐 주세요.</p></div>";
    }
    var html = "";
    opts.slice(0, 3).forEach(function (o, i) {
      var spare = [trainMin - o.st[1], trainMin - o.st[0]];
      html += '<div class="card result' + (i === 0 ? " best" : "") + '">' +
        (i === 0 ? '<span class="badge">추천</span>' : '<span class="badge alt">더 일찍</span>') +
        '<h3><span class="bus-no">' + esc(o.no) + "</span>번 버스</h3>" +
        '<ol class="steps">' +
        "<li><b>" + fmt(o.hall[0] - 5) + "</b>까지 조현리마을회관 정류장에 나가세요" +
        "<small>버스 도착 예상 " + range(o.hall[0], o.hall[1]) + " (" + esc(o.origin) + " " + fmt(o.dep) + " 출발)</small></li>" +
        "<li>용문역 도착 예상 <b>" + range(o.st[0], o.st[1]) + "</b>" +
        "<small>열차 출발 " + fmt(trainMin) + "까지 최소 " + dur(spare[0]) + " 여유</small></li>" +
        "</ol></div>";
    });
    return html;
  }

  // ---------- 2. 열차에서 내린 뒤: 용문역 → 조현리 / 촌장골 ----------
  function renderBack(trainMin) {
    var ready = trainMin + BUFFER;
    var html = "";
    B.fromStation.forEach(function (r) {
      var list = r.times.map(function (tm) {
        var dep = toMin(tm[0]);
        return { no: tm[1], dep: dep, st: [dep + r.stationOffset[0], dep + r.stationOffset[1]] };
      }).filter(function (o) { return o.st[0] >= ready; });

      html += '<div class="card result' + (list.length ? " best" : " none") + '">' +
        "<h3>" + esc(r.name) + (r.note ? ' <small class="note">' + esc(r.note) + "</small>" : "") + "</h3>";
      if (!list.length) {
        html += "<p>이 시각 이후에는 남은 버스가 없어요.</p></div>";
        return;
      }
      html += '<ul class="opts">';
      list.slice(0, 3).forEach(function (o, i) {
        var wait = o.st[0] - trainMin;
        html += "<li" + (i === 0 ? ' class="first"' : "") + ">" +
          '<span class="bus-no">' + esc(o.no) + "</span>" +
          "<div><b>" + esc(r.stop || "용문역") + " " + range(o.st[0], o.st[1]) + "</b> 도착 예상" +
          "<small>" + esc(r.origin) + " " + fmt(o.dep) + " 출발 · 열차 도착 후 약 " + dur(wait) + " 대기" +
          (r.dest === "조현리마을회관"
            ? " · 마을회관 도착 약 " + ((r.hallArrive && r.hallArrive[o.no])
                ? range(o.dep + r.hallArrive[o.no][0], o.dep + r.hallArrive[o.no][1])
                : range(o.st[0] + B.hallToStation, o.st[1] + B.hallToStation))
            : "") +
          "</small></div></li>";
      });
      html += "</ul></div>";
    });
    return html;
  }

  function compute(mode) {
    var v = document.getElementById(mode + "-time").value;
    var out = document.getElementById(mode + "-result");
    if (!v) { out.innerHTML = ""; return; }
    var m = toMin(v);
    out.innerHTML = mode === "go" ? renderGo(m) : renderBack(m);
  }

  ["go", "back"].forEach(function (mode) {
    var input = document.getElementById(mode + "-time");
    input.addEventListener("input", function () {
      document.querySelectorAll('.train-pick[data-for="' + mode + '"] .chip').forEach(function (c) {
        c.classList.toggle("on", c.dataset.t === input.value);
      });
      compute(mode);
    });
  });

  // ---------- 3. 전체 시간표 ----------
  function table(title, sub, rows) {
    return '<div class="card tt"><h3>' + esc(title) + "</h3>" +
      (sub ? '<p class="hint">' + esc(sub) + "</p>" : "") +
      '<div class="tt-grid">' + rows.map(function (r) {
        return "<span><b>" + esc(r[0]) + "</b> <small>" + esc(r[1]) + "</small></span>";
      }).join("") + "</div></div>";
  }

  function renderAll() {
    var h = '<h2 class="sec">🔵 용문역(정육점)에서 출발</h2>';
    B.fromStation.forEach(function (r) {
      h += table(r.name + (r.note ? " (" + r.note + ")" : ""),
        r.origin + " 출발 시각 · " + (r.stop || "용문역") + " 도착 약 " + r.stationOffset.join("~") + "분 후", r.times);
    });
    h += '<h2 class="sec">🏡 조현리마을회관에서 용문역으로</h2>';
    B.fromHall.forEach(function (g) {
      h += table(g.name, g.origin + " 출발 시각 · 조현리마을회관 도착 약 " + g.hallOffset.join("~") +
        "분 후 · 용문역까지 +" + B.hallToStation + "분", g.times);
    });

    var names = { weekday: "평일", saturday: "토요일", holiday: "일·공휴일" };
    h += '<h2 class="sec">🚆 용문역 열차</h2>';
    var any = false;
    Object.keys(names).forEach(function (d) {
      var list = trainsOf(d);
      if (!list.length) return;
      any = true;
      h += table(names[d], T.updated || "", list.map(function (t) {
        return [t.t, [t.dir, t.type + (t.no ? " " + t.no : ""), t.to].filter(Boolean).join(" · ")];
      }));
    });
    if (!any) h += '<div class="card"><p class="empty">열차 시간표가 아직 등록되지 않았어요.</p></div>';
    document.getElementById("all-tables").innerHTML = h;
  }

  // ---------- 시작 ----------
  setDay(state.day);
  renderAll();
  var start = (location.hash || "").slice(1);
  setTab(["go", "back", "all"].indexOf(start) >= 0 ? start : "go");
})();
