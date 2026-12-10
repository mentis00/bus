// 실시간 버스 도착 정보 (data/live.js 의 api 가 설정되어 있을 때만 동작)
(function () {
  "use strict";
  var CFG = window.LIVE || {};
  if (!CFG.api) return;
  var API = CFG.api.replace(/\/+$/, "");
  var timer = null, lastData = null, loading = false;

  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
    });
  }
  function currentTab() {
    var p = document.querySelector(".panel:not([hidden])");
    return p ? p.dataset.panel : "";
  }

  // 각 탭 결과 위에 실시간 카드 자리 만들기
  ["go", "back"].forEach(function (tab) {
    var panel = document.querySelector('.panel[data-panel="' + tab + '"]');
    var box = document.createElement("div");
    box.className = "card live";
    box.id = "live-" + tab;
    box.innerHTML = '<div class="live-head"><h2>📡 실시간 버스</h2>' +
      '<button class="live-refresh" type="button" aria-label="새로 고침">↻</button></div>' +
      '<div class="live-body"><p class="hint">불러오는 중…</p></div>';
    panel.insertBefore(box, panel.firstChild);
    box.querySelector(".live-refresh").addEventListener("click", function () { load(true); });
  });

  function nowMin() { var d = new Date(); return d.getHours() * 60 + d.getMinutes(); }
  function hm(s) { var p = s.split(":"); return +p[0] * 60 + +p[1]; }

  // 정류장 방향(leg)에 맞는 버스만 남김
  //   sta(이 정류장 순번)와 turn(반환점 순번)이 없으면(예전 Worker) 거르지 않음
  function filterLeg(routes, leg) {
    return routes.map(function (r) {
      var bus = r.bus || [];
      if (leg && r.sta != null && r.turn != null) {
        var onDown = r.sta > r.turn;
        if ((leg === "up") !== !onDown) return null; // 이 정류장을 반대 방향으로 지나는 기록
        if (leg === "down") {
          var noRet = (CFG.noReturn || []).some(function (n) { return n.route === r.route && nowMin() >= hm(n.after); });
          bus = bus.map(function (b) {
            var pos = b.stops != null ? r.sta - b.stops : null; // 버스가 지금 있는 순번
            var goingUp = pos != null && pos <= r.turn;          // 아직 반환점 전 (올라가는 중)
            if (goingUp && noRet) return null;                   // 반환점이 종점 → 안 내려옴
            return goingUp ? Object.assign({}, b, { viaTurn: true }) : b;
          }).filter(Boolean);
        }
      }
      return bus.length ? Object.assign({}, r, { bus: bus }) : null;
    }).filter(Boolean);
  }

  // 목적지 기준 버스 목록 만들기: plate → {route, min, stops, at}
  function tripsFor(tab, market) {
    return (CFG.trips && CFG.trips[tab] || []).map(function (t) {
      return market && t.market ? Object.assign({}, t, t.market) : t;
    }).filter(function (t) { return t.to; });
  }
  function platesAt(nos) {
    var set = {};
    nos.forEach(function (no) {
      var st = lastData.stops && lastData.stops[no];
      ((st && st.buses) || []).forEach(function (r) {
        (r.bus || []).forEach(function (b) { if (b.plate) set[b.plate] = true; });
      });
    });
    return set;
  }
  // 목적지에 다가오는 버스 중 이 여정에 맞는 것 (회차 중인 버스 제외)
  function destBuses(t) {
    var st = lastData.stops && lastData.stops[t.to];
    var out = [];
    ((st && st.buses) || []).forEach(function (r) {
      if (t.routes.indexOf(r.route) < 0) return;
      var loop = (t.loop || []).indexOf(r.route) >= 0;
      if (!loop && t.leg && r.sta != null && r.turn != null) {
        if ((t.leg === "down") !== (r.sta > r.turn)) return;            // 목적지를 반대 방향으로 지나는 기록
      }
      (r.bus || []).forEach(function (b) {
        if (!loop && t.leg === "down" && b.stops != null && r.turn != null && r.sta - b.stops <= r.turn) return; // 아직 올라가는 중(회차)
        if (t.plus && b.min != null) b = Object.assign({}, b, { min: b.min + t.plus, stops: null });
        out.push({ route: r.route, b: b, t: t });
      });
    });
    return out;
  }
  function clock(min) {
    var d = new Date(Date.now() + min * 60000);
    return ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2);
  }
  function etaText(label, b) {
    return label + " 도착 <b>약 " + b.min + "분</b> (" + clock(b.min) + ")";
  }

  function busText(b) {
    var parts = [];
    if (b.min !== null && b.min !== undefined) parts.push("<b>약 " + b.min + "분</b>");
    if (b.stops !== null && b.stops !== undefined) parts.push(b.stops + "정거장 전");
    if (b.plate) parts.push(esc(b.plate.slice(-4)) + "호");
    if (b.crowded) parts.push(esc(b.crowded));
    var s = parts.join(" · ");
    if (b.at) s += "<small>지금 " + esc(b.at) + (b.viaTurn ? " · 위로 올라갔다가 돌아오는 중" : "") + "</small>";
    return s;
  }

  function render() {
    ["go", "back"].forEach(function (tab) {
      var body = document.querySelector("#live-" + tab + " .live-body");
      if (!lastData || lastData.tab !== tab) return;
      if (lastData.error) {
        body.innerHTML = '<p class="hint">실시간 정보를 불러오지 못했어요. 시간표 기준 예상을 참고해 주세요.</p>';
        return;
      }
      var html = "";
      var market = window.BUS_APP && window.BUS_APP.isMarket();
      if (market && tab === "back") html += '<p class="market-hint">🛒 장날이라 용문역에는 버스가 서지 않아요. 정육점에서 타세요.</p>';
      // 목적지 도착 예상 (번호판으로 같은 버스 찾기)
      var trips = tripsFor(tab, market);
      var destByPlate = {};
      trips.forEach(function (t) {
        destBuses(t).forEach(function (x) { if (x.b.plate && x.b.min != null) destByPlate[x.b.plate] = x; });
      });
      (CFG.stops[tab] || []).forEach(function (s) {
        if (market && (CFG.marketHide || []).indexOf(s.no) >= 0) return;
        var st = lastData.stops && lastData.stops[s.no];
        var buses = st && !st.error ? filterLeg(st.buses || [], s.leg) : [];
        if (s.only) buses = buses.filter(function (r) { return s.only.indexOf(r.route) >= 0; });
        if (s.hideEmpty && !buses.length) return;
        html += '<div class="live-stop"><div class="live-stop-name">' + esc(s.label) + "</div>";
        if (!st || st.error) {
          html += '<p class="hint">정류장 정보를 찾지 못했어요.</p></div>';
          return;
        }
        st = Object.assign({}, st, { buses: buses });
        if (!st.buses.length) {
          html += '<p class="hint">지금 다가오는 버스가 없어요.</p></div>';
          return;
        }
        html += '<ul class="live-list">';
        st.buses.forEach(function (r) {
          html += '<li><span class="bus-no">' + esc(r.route) + "</span><div>" +
            r.bus.map(function (b, i) {
              var d = b.plate && destByPlate[b.plate];
              var eta = d ? '<small class="eta">→ ' + etaText(esc(d.t.toLabel), d.b) + "</small>" : "";
              return (i ? '<small>다음 차: ' : "<div>") + busText(b) + (i ? "</small>" : "</div>") + (i ? "" : eta);
            }).join("") +
            (r.dest ? "<small>" + esc(r.dest) + " 방면</small>" : "") + "</div></li>";
        });
        html += "</ul></div>";
      });
      // 지금 운행 중: 타는 곳을 이미 지나 목적지로 가는 버스
      var running = [];
      trips.forEach(function (t) {
        var before = platesAt(t.from);
        destBuses(t).forEach(function (x) {
          if (x.b.plate && before[x.b.plate]) return; // 아직 타는 곳 전 → 위 칸에 나옴
          running.push(x);
        });
      });
      running.sort(function (a, b) { return (a.b.min || 0) - (b.b.min || 0); });
      html += '<div class="live-stop running"><div class="live-stop-name">🚌 지금 운행 중 · ' +
        (tab === "go" ? "용문역(정육점)으로 가는 버스" : "조현리·촌장골로 가는 버스") + "</div>";
      if (!running.length) {
        html += '<p class="hint">지금 가는 중인 버스가 없어요.</p></div>';
      } else {
        html += '<ul class="live-list">' + running.map(function (x) {
          return '<li><span class="bus-no">' + esc(x.route) + "</span><div><div>" +
            (x.b.min != null ? etaText(esc(x.t.toLabel), x.b) : esc(x.t.toLabel) + "으로 가는 중") + "</div>" +
            "<small>" + (x.b.at ? "지금 " + esc(x.b.at) : "") + (x.b.stops != null ? " · " + x.b.stops + "정거장 남음" : "") +
            (x.b.plate ? " · " + esc(x.b.plate.slice(-4)) + "호" : "") + "</small></div></li>";
        }).join("") + "</ul></div>";
      }

      var t = new Date(lastData.time || Date.now());
      html += '<p class="live-time">' + ("0" + t.getHours()).slice(-2) + ":" + ("0" + t.getMinutes()).slice(-2) +
        ":" + ("0" + t.getSeconds()).slice(-2) + " 기준 · " + CFG.refreshSec + "초마다 새로 고침</p>";
      body.innerHTML = html;
    });
  }

  function load(force) {
    var tab = currentTab();
    if (tab !== "go" && tab !== "back") return;
    if (!force && document.hidden) return;
    if (loading) return;
    loading = true;
    // 보고 있는 탭의 정류장만 요청 (공공데이터 하루 한도 아끼기)
    var market = window.BUS_APP && window.BUS_APP.isMarket();
    var key = tab === "back" ? "back" : "go";
    var nos = (CFG.stops[key] || []).map(function (s) { return s.no; })
      .filter(function (no) { return !(market && (CFG.marketHide || []).indexOf(no) >= 0); });
    tripsFor(key, market).forEach(function (t) {
      [t.to].concat(t.from).forEach(function (no) {
        if (nos.indexOf(no) < 0 && !(market && (CFG.marketHide || []).indexOf(no) >= 0)) nos.push(no);
      });
    });
    nos = nos.slice(0, 5); // Worker 한 번에 5곳까지
    var ctl = new AbortController();
    var to = setTimeout(function () { ctl.abort(); }, 10000);
    fetch(API + "/arrivals?stops=" + nos.join(","), { signal: ctl.signal })
      .then(function (r) { return r.json(); })
      .then(function (d) { lastData = d; })
      .catch(function (e) { lastData = { error: String(e) }; })
      .then(function () { lastData.tab = tab === "back" ? "back" : "go"; })
      .then(function () { clearTimeout(to); loading = false; render(); });
  }

  function start() {
    load(true);
    clearInterval(timer);
    timer = setInterval(load, (CFG.refreshSec || 30) * 1000);
  }
  window.addEventListener("marketchange", function () { load(true); });
  document.addEventListener("visibilitychange", function () { if (!document.hidden) load(); });
  document.querySelectorAll(".tabs [role=tab]").forEach(function (b) {
    b.addEventListener("click", function () { load(true); });
  });
  start();
})();
