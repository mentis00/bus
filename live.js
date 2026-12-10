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
      (CFG.stops[tab] || []).forEach(function (s) {
        if (market && (CFG.marketHide || []).indexOf(s.no) >= 0) return;
        var st = lastData.stops && lastData.stops[s.no];
        html += '<div class="live-stop"><div class="live-stop-name">' + esc(s.label) + "</div>";
        if (!st || st.error) {
          html += '<p class="hint">정류장 정보를 찾지 못했어요.</p></div>';
          return;
        }
        st.buses = filterLeg(st.buses || [], s.leg);
        if (!st.buses.length) {
          html += '<p class="hint">지금 다가오는 버스가 없어요.</p></div>';
          return;
        }
        html += '<ul class="live-list">';
        st.buses.forEach(function (r) {
          html += '<li><span class="bus-no">' + esc(r.route) + "</span><div>" +
            r.bus.map(function (b, i) {
              return (i ? '<small>다음 차: ' : "<div>") + busText(b) + (i ? "</small>" : "</div>");
            }).join("") +
            (r.dest ? "<small>" + esc(r.dest) + " 방면</small>" : "") + "</div></li>";
        });
        html += "</ul></div>";
      });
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
    var nos = (CFG.stops[tab === "back" ? "back" : "go"] || []).map(function (s) { return s.no; })
      .filter(function (no) { return !(market && (CFG.marketHide || []).indexOf(no) >= 0); });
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
