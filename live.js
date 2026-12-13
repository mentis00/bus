// 실시간 버스 도착 정보 (data/live.js 의 api 가 설정되어 있을 때만 동작)
(function () {
  "use strict";
  var CFG = window.LIVE || {};
  if (!CFG.api) return;
  var API = CFG.api.replace(/\/+$/, "");
  var timer = null, lastData = null, loading = false, lastGood = {}, failCount = 0;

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
        out.push({ route: r.route, b: b, t: t, r: r });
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

  // ---------- 버스를 누르면 노선도 + 지금 위치 ----------
  function mapAttrs(route, routeId, plate, pos) {
    if (!routeId) return "";
    return ' class="tap" tabindex="0" role="button" data-route="' + esc(route) + '" data-rid="' + esc(routeId) +
      '" data-plate="' + esc(plate || "") + '" data-pos="' + (pos == null ? "" : pos) + '"';
  }
  // 별표 정류장 (값이 노선 목록이면 그 노선에서만 별표)
  var MY_STOPS = { "45872": 1, "45871": 1, "45213": 1, "45214": 1, "45928": 1, "45242": ["7-4"] };
  function isMine(no, route) { var v = MY_STOPS[no]; return Array.isArray(v) ? v.indexOf(route) >= 0 : !!v; }
  var sheet = document.createElement("div");
  sheet.className = "route-sheet";
  sheet.hidden = true;
  sheet.innerHTML = '<div class="route-box" role="dialog" aria-modal="true"><div class="route-head"><h2></h2>' +
    '<button type="button" class="route-close" aria-label="닫기">✕</button></div><div class="route-body"></div></div>';
  document.body.appendChild(sheet);
  var mapState = null, mapTimer = null;
  function closeMap() { sheet.hidden = true; mapState = null; clearInterval(mapTimer); }
  sheet.addEventListener("click", function (e) { if (e.target === sheet || e.target.closest(".route-close")) closeMap(); });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape" && !sheet.hidden) closeMap(); });
  function openMap(el) {
    mapState = { route: el.dataset.route, rid: el.dataset.rid, plate: el.dataset.plate, pos: el.dataset.pos === "" ? null : +el.dataset.pos, first: true };
    sheet.querySelector("h2").textContent = "🚌 " + mapState.route + "번 노선 · 지금 위치";
    sheet.querySelector(".route-body").innerHTML = '<p class="hint">노선도를 불러오는 중…</p>';
    sheet.hidden = false;
    loadMap();
    clearInterval(mapTimer);
    mapTimer = setInterval(loadMap, (CFG.refreshSec || 30) * 1000);
  }
  ["go", "back"].forEach(function (tab) {
    var box = document.getElementById("live-" + tab);
    box.addEventListener("click", function (e) { var li = e.target.closest("li.tap"); if (li) openMap(li); });
    box.addEventListener("keydown", function (e) {
      var li = e.target.closest("li.tap");
      if (li && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openMap(li); }
    });
  });
  // 위치 API를 못 쓸 때: 도착 정보(정류장 순번 - 남은 정거장)로 위치 짐작
  function guessBuses(route) {
    var seen = {}, out = [];
    Object.keys((lastData && lastData.stops) || {}).forEach(function (no) {
      ((lastData.stops[no] || {}).buses || []).forEach(function (r) {
        if (r.route !== route || r.sta == null) return;
        r.bus.forEach(function (b) {
          if (b.stops == null || (b.plate && seen[b.plate])) return;
          if (b.plate) seen[b.plate] = 1;
          out.push({ seq: r.sta - b.stops, plate: b.plate, crowded: b.crowded });
        });
      });
    });
    return out;
  }
  function loadMap() {
    var ms = mapState;
    if (!ms) return;
    fetch(API + "/route?id=" + encodeURIComponent(ms.rid))
      .then(function (r) { return r.json(); })
      .then(function (d) { if (mapState === ms) renderMap(d); })
      .catch(function () {
        if (mapState === ms) sheet.querySelector(".route-body").innerHTML = '<p class="hint">노선도를 불러오지 못했어요.</p>';
      });
  }
  function renderMap(d) {
    var ms = mapState, body = sheet.querySelector(".route-body");
    if (d.error || !d.stations || !d.stations.length) {
      body.innerHTML = '<p class="hint">노선도를 불러오지 못했어요.' + (d.error ? " (" + esc(d.error) + ")" : "") + "</p>";
      return;
    }
    var buses = d.buses && d.buses.length ? d.buses : guessBuses(ms.route);
    if (!d.buses || !d.buses.length) {
      if (ms.pos != null && !buses.some(function (b) { return b.plate === ms.plate; })) buses.push({ seq: ms.pos, plate: ms.plate });
    }
    // 경기도 정보의 도착·출발 상태(stateCd)가 있으면: 1 도착 → 정류장에, 0·2 → 정류장 사이에 표시 (짐작 없음)
    var bySeq = {}, gapSeq = {};
    buses.forEach(function (b) {
      if (b.seq == null) return;
      if (b.state === 0 || b.state === 2) (gapSeq[b.seq] = gapSeq[b.seq] || []).push(b);
      else (bySeq[b.seq] = bySeq[b.seq] || []).push(b);
    });
    function busLine(b) {
      return '<div class="bus-here">🚌 ' + (b.plate ? esc(b.plate.slice(-4)) + "호" : "버스") +
        (b.state === 1 ? ' <span class="phase near">정류장 도착</span>' : b.state === 2 ? ' <span class="phase">출발함</span>' :
          b.state === 0 ? ' <span class="phase">이동 중</span>' : "") +
        (b.crowded ? " · " + esc(b.crowded) : "") + (ms.plate && b.plate === ms.plate ? " <b>← 누른 버스</b>" : "") + "</div>";
    }
    var html = '<ol class="route-line">';
    d.stations.forEach(function (s) {
      var here = bySeq[s.seq] || [];
      var star = isMine(s.no, ms.route);
      var mine = here.some(function (b) { return ms.plate && b.plate === ms.plate; });
      html += '<li class="' + (star ? "my " : "") + (here.length ? "has-bus " : "") + (mine ? "mine" : "") + '">' +
        '<span class="dot"></span><div><span class="st-name">' + (star ? "★ " : "") + esc(s.name) + "</span>" +
        (s.no ? ' <small class="st-no">' + esc(s.no) + "</small>" : "") +
        (s.turn ? ' <span class="turn-tag">↩ 반환점</span>' : "") +
        here.map(busLine).join("") + "</div></li>";
      var gap = gapSeq[s.seq] || [];
      if (gap.length) {
        var gmine = gap.some(function (b) { return ms.plate && b.plate === ms.plate; });
        html += '<li class="gap has-bus' + (gmine ? " mine" : "") + '"><span class="dot"></span><div>' + gap.map(busLine).join("") + "</div></li>";
      }
    });
    html += "</ol>";
    var t = new Date();
    html += '<p class="live-time">' + ("0" + t.getHours()).slice(-2) + ":" + ("0" + t.getMinutes()).slice(-2) +
      " 기준 · ★ 우리 동네 정류장" + (d.buses && d.buses.length ? "" : " · 위치는 도착 정보로 짐작한 값") + "</p>";
    var keep = body.scrollTop;
    body.innerHTML = html;
    if (ms.first) {
      ms.first = false;
      var target = body.querySelector("li.mine") || body.querySelector("li.has-bus");
      if (target) body.scrollTop = target.offsetTop - body.clientHeight / 3;
    } else {
      body.scrollTop = keep;
    }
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
          var b0 = r.bus[0] || {};
          html += "<li" + mapAttrs(r.route, r.routeId, b0.plate, r.sta != null && b0.stops != null ? r.sta - b0.stops : null) +
            '><span class="bus-no">' + esc(r.route) + "</span><div>" +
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
          var stops0 = x.r.bus.filter(function (bb) { return bb.plate === x.b.plate; })[0];
          var pos = x.r.sta != null && stops0 && stops0.stops != null ? x.r.sta - stops0.stops : null;
          return "<li" + mapAttrs(x.route, x.r.routeId, x.b.plate, pos) + '><span class="bus-no">' + esc(x.route) + "</span><div><div>" +
            (x.b.min != null ? etaText(esc(x.t.toLabel), x.b) : esc(x.t.toLabel) + "으로 가는 중") + "</div>" +
            "<small>" + (x.b.at ? "지금 " + esc(x.b.at) : "") + (x.b.stops != null ? " · " + x.b.stops + "정거장 남음" : "") +
            (x.b.plate ? " · " + esc(x.b.plate.slice(-4)) + "호" : "") + "</small></div></li>";
        }).join("") + "</ul></div>";
      }

      var t = new Date(lastData.time || Date.now());
      html += '<p class="live-time">' + ("0" + t.getHours()).slice(-2) + ":" + ("0" + t.getMinutes()).slice(-2) +
        ":" + ("0" + t.getSeconds()).slice(-2) + " 기준 · " + (lastData.stale ? "연결이 잠깐 느려 직전 정보예요 · 다시 불러오는 중" : CFG.refreshSec + "초마다 새로 고침") + "</p>";
      body.innerHTML = html;
    });
  }

  // 운행을 마친 버스 빼기 (모든 노선 공통)
  //   종점에 들어온 차는 다음 운행의 앞부분(1번 용문터미널, 6번 용문축협 등)으로 잡혀서
  //   "곧 출발하는 버스"처럼 보임 (실제 기록: 7-8이 39번 축협 → 6번으로 바뀐 뒤 그대로 서 있음).
  //   출발 구간(앞쪽 PARK_SEQ 정류장 이내)에 있는데, 시간표상 그 노선의 터미널 출발이
  //   -15분~+25분 안에 없으면 운행 끝난 차로 봄.
  var PARK_SEQ = 7;
  function departsSoon(route) {
    var now = nowMin(), soon = false;
    ((window.BUS && window.BUS.fromStation) || []).forEach(function (g) {
      (g.times || []).forEach(function (t) {
        if (t[1] !== route) return;
        var d = hm(t[0]);
        if (d - now >= -15 && d - now <= 25) soon = true;
      });
    });
    return soon;
  }
  function dropParked(d) {
    Object.keys(d.stops || {}).forEach(function (no) {
      var st = d.stops[no];
      if (!st || !st.buses) return;
      st.buses = st.buses.map(function (r) {
        if (r.sta == null) return r;
        var soon = null;
        var bus = (r.bus || []).filter(function (b) {
          if (b.stops == null || r.sta - b.stops > PARK_SEQ) return true; // 출발 구간을 지나 달리는 중
          if (soon === null) soon = departsSoon(r.route);
          return soon;
        });
        return bus.length ? Object.assign({}, r, { bus: bus }) : null;
      }).filter(Boolean);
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
    var to = setTimeout(function () { ctl.abort(); }, 15000);
    fetch(API + "/arrivals?stops=" + nos.join(","), { signal: ctl.signal })
      .then(function (r) { return r.json(); })
      .then(function (d) { if (d.error) throw new Error(d.error); dropParked(d); lastData = d; lastGood[key] = d; failCount = 0; })
      .catch(function (e) {
        failCount++;
        var g = lastGood[key];
        // 연결이 잠깐 안 될 때는 5분 안의 직전 정보를 계속 보여 주고, 곧 다시 시도
        if (g && Date.now() - new Date(g.time).getTime() < 5 * 60000) lastData = Object.assign({}, g, { stale: true });
        else lastData = { error: String(e) };
        if (failCount <= 2) setTimeout(function () { load(true); }, 5000);
      })
      .then(function () { lastData.tab = tab === "back" ? "back" : "go"; })
      .then(function () {
        clearTimeout(to); loading = false; render();
        // 추천 카드(app.js)에서도 실시간 도착 시각을 쓰도록 알려 줌
        window.LIVE_STATE = { data: lastData, at: Date.now(), tab: lastData.tab };
        window.dispatchEvent(new CustomEvent("livedata"));
      });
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
