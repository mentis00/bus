// 용문 ↔ 조현리 버스 도우미 — 실시간 버스 중계 (Cloudflare Worker)
//
// 하는 일: 경기도 버스정보(GBIS) 공공데이터 API를 대신 불러서, 필요한 정류장의
//          도착 정보만 골라 사이트에 돌려준다. 인증키는 Worker 비밀 값(GBIS_KEY)에만 둔다.
//
// 설정 (Cloudflare → Worker → Settings → Variables and Secrets)
//   GBIS_KEY        (Secret) 공공데이터포털 '일반 인증키(Decoding)'
//   ALLOWED_ORIGIN  (Text, 선택) 예: https://mentis00.github.io   — 비우면 모든 사이트 허용
//
// 주소
//   GET /arrivals?stops=45872,45928,45214   정류장 번호(5자리)별 도착 정보
//   GET /raw?stop=45872                     공공데이터 원본 응답 (문제 확인용, 키는 안 보임)
//   GET /route?id=241234567                 노선 정류장 목록 + 지금 버스 위치 (버스 눌렀을 때 노선도)
//
// 운행 기록 모으기 (선택 — 시간대별 도착 예상을 정확히 하려고 한 달 정도 모음)
//   D1 데이터베이스를 DB 라는 이름으로 연결하고, Cron Trigger "* * * * *" 를 추가하면
//   버스가 다니는 동안 위치를 저장한다 (목표 정류장 근처는 1분, 나머지 3분, 다 지나면 멈춤).
//   GET /collect/status                     오늘·전체 저장 개수 (잘 모이는지 확인)
//   GET /collect/export?from=2026-12-11&to=2027-01-10   저장한 기록 CSV (정류장 이름 포함)
//       &route=7-8 (한 노선만)  &names=0 (이름 생략, 빠름)

const API = "https://apis.data.go.kr/6410000";
// 도착 정보 캐시(초). 공공데이터 하루 한도(기능별 1000회)를 아끼려고 여러 사람이 같은 결과를 나눠 씀
const ARRIVAL_TTL = 30;
// 혼잡도 코드 (경기도 버스도착정보 crowded1/2)
const CROWDED = { 1: "여유", 2: "보통", 3: "혼잡", 4: "매우혼잡" };
// 이 사이트에서 보여줄 노선만 남김
const ROUTES = ["7-4", "7-5", "7-8", "77-1", "77-5", "77-8", "77-10"];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { headers: cors });
    if (!env.GBIS_KEY) return json({ error: "GBIS_KEY 비밀 값이 설정되지 않았어요." }, 500, cors);

    try {
      if (url.pathname === "/arrivals") {
        const stops = (url.searchParams.get("stops") || "")
          .split(",").map((s) => s.trim()).filter((s) => /^\d{5}$/.test(s)).slice(0, 5);
        if (!stops.length) return json({ error: "stops=45872 처럼 정류장 번호를 넣어 주세요." }, 400, cors);
        const out = {};
        // 정류장 하나가 실패해도 나머지는 보여 줌
        await Promise.all(stops.map(async (no) => {
          try { out[no] = await arrivalsFor(no, env, ctx); } catch (e) { out[no] = { error: String(e && e.message || e) }; }
        }));
        return json({ time: new Date().toISOString(), stops: out }, 200, cors, ARRIVAL_TTL);
      }
      if (url.pathname === "/raw") {
        const no = url.searchParams.get("stop") || "";
        const st = await stationByNo(no, env, ctx);
        const raw = st ? await gbis("busarrivalservice/v2/getBusArrivalListv2", { stationId: st.stationId }, env, ctx, ARRIVAL_TTL) : null;
        return json({ station: st, arrivals: raw }, 200, cors);
      }
      if (url.pathname === "/route") {
        const id = url.searchParams.get("id") || "";
        if (!/^\d{6,12}$/.test(id)) return json({ error: "id=노선ID 를 넣어 주세요." }, 400, cors);
        return json(await routeMap(id, env, ctx), 200, cors, ARRIVAL_TTL);
      }
      if (url.pathname === "/collect/status") return json(await collectStatus(env), 200, cors);
      if (url.pathname === "/collect/export") return await collectExport(url, env, ctx, cors);
      return json({ ok: true, usage: "/arrivals?stops=45872,45928,45214" }, 200, cors);
    } catch (e) {
      return json({ error: String(e && e.message || e) }, 502, cors);
    }
  },

  // Cron Trigger (매분) → 운행 기록 모으기
  async scheduled(event, env, ctx) {
    ctx.waitUntil(collect(env, ctx).catch((e) => console.log("collect error", e)));
  },
};

// ---------- 운행 기록 모으기 ----------
// 방식: 매분 깨어나서, 노선마다 "지금 조회할 때인지" 정한다
//   - 출발 구간(터미널 → 첫 목표 정류장 전): 1분 간격
//   - 목표 정류장까지 NEAR 정거장 이내: 1분 간격, 그보다 멀면 3분 간격
//   - 버스가 목표 정류장을 모두 지나면 다음 출발 시각까지 멈춤
//   - 조회 시작 시각은 최근 7일 동안 버스가 처음 나타난 시각(중간값)으로 자동 조정
// 노선별 용문터미널 출발 시각 (사이트 시간표와 같게)
const SCHEDULE = {
  "7-8": ["10:30", "15:00", "16:30", "20:00", "21:00"],
  "77-8": ["08:30", "12:00", "14:00"],
  "7-5": ["07:00", "07:15", "09:40", "11:00", "12:30", "14:00", "18:30"],
  "77-5": ["16:00"],
  "77-1": ["07:35"],
  "77-10": ["17:20"],
  "7-4": ["07:50", "09:20", "11:00", "13:00", "16:00", "17:00", "18:00", "19:00"],
};
// 목표 정류장: 용문역(올라가는 쪽)·정육점 두 곳·마을회관 두 곳·용문축협(내려오는 용문역 대신)·덕촌1리
const TARGETS = ["45928", "45214", "45213", "45871", "45872", "45224", "45242"];
const NEAR = 3;            // 목표 정류장까지 이 정거장 이내면 촘촘하게
const FAST = 1, SLOW = 4;  // 조회 간격(분)
const PRE = 5;             // 출발 예정보다 몇 분 먼저 지켜보기 시작
const MAX_RUN = 90;        // 출발 후 최대 몇 분까지 지켜볼지
const ADJ_LIMIT = 10;      // 시작 시각 자동 조정 최대 ±분

function kst(d = new Date()) {
  const k = new Date(d.getTime() + 9 * 3600 * 1000);
  return { day: k.toISOString().slice(0, 10), min: k.getUTCHours() * 60 + k.getUTCMinutes(), hm: k.toISOString().slice(11, 16) };
}
function hmToMin(t) { const [h, m] = t.split(":").map(Number); return h * 60 + m; }

async function ensureTable(env) {
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS samples (day TEXT, hm TEXT, ts INTEGER, route TEXT, plate TEXT, seq INTEGER, station TEXT)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS samples_day ON samples(day)"),
    // 출발 회차별로 버스가 처음 보인 시각 (출발 예정과의 차이, 분)
    env.DB.prepare("CREATE TABLE IF NOT EXISTS starts (day TEXT, route TEXT, dep TEXT, off INTEGER, PRIMARY KEY (day, route, dep))"),
    // 노선별 다음 조회 시각·멈춤 시각 (ms)
    env.DB.prepare("CREATE TABLE IF NOT EXISTS poll_state (route TEXT PRIMARY KEY, next_ts INTEGER, done_until INTEGER)"),
  ]);
  // 예전 표에 도착·출발 상태 칸 추가 (이미 있으면 그냥 넘어감)
  if (!stateColReady) {
    try { await env.DB.prepare("ALTER TABLE samples ADD COLUMN state INTEGER").run(); } catch (e) { /* 이미 있음 */ }
    stateColReady = true;
  }
}
let stateColReady = false;

// 노선 번호 → 노선 ID (양평 노선, 하루 캐시)
async function routeIdOf(name, env, ctx) {
  const body = await gbis("busrouteservice/v2/getBusRouteListv2", { keyword: name }, env, ctx, 86400);
  const r = list(body, "busRouteList").find((x) => String(x.routeName) === name && String(x.regionName || "").includes("양평"))
    || list(body, "busRouteList").find((x) => String(x.routeName) === name);
  return r ? String(r.routeId) : "";
}

// 노선의 목표 정류장 순번들 (하루 캐시)
async function targetSeqs(routeId, env, ctx) {
  const body = await gbis("busrouteservice/v2/getBusRouteStationListv2", { routeId }, env, ctx, 86400);
  return list(body, "busRouteStationList")
    .filter((s) => TARGETS.includes(String(s.mobileNo || "").trim()))
    .map((s) => num(s.stationSeq)).filter((n) => n !== null).sort((a, b) => a - b);
}

// 최근 7일, 이 출발 회차에서 버스가 처음 보인 시각 차이의 중간값
async function startAdj(env, route, dep, day) {
  const r = await env.DB.prepare("SELECT off FROM starts WHERE route = ? AND dep = ? AND day < ? ORDER BY day DESC LIMIT 7")
    .bind(route, dep, day).all();
  const v = r.results.map((x) => x.off).sort((a, b) => a - b);
  if (!v.length) return 0;
  const m = v[Math.floor(v.length / 2)];
  return Math.max(-ADJ_LIMIT, Math.min(ADJ_LIMIT, m));
}

// 지금 지켜볼 출발 회차 {dep, nextStartMin} 또는 null
async function activeRun(env, route, now) {
  const deps = SCHEDULE[route];
  const runs = [];
  for (const dep of deps) {
    const adj = await startAdj(env, route, dep, now.day);
    runs.push({ dep, adj, start: hmToMin(dep) + adj - PRE, end: hmToMin(dep) + MAX_RUN });
  }
  runs.sort((a, b) => a.start - b.start);
  const i = runs.findIndex((r) => now.min >= r.start && now.min <= r.end);
  if (i < 0) return null;
  const next = runs.slice(i + 1).find((r) => r.start > now.min);
  return { dep: runs[i].dep, adj: runs[i].adj, nextStartMin: next ? next.start : 24 * 60 };
}

function minToday(now, min) { return Date.now() + (min - now.min) * 60000 - new Date().getUTCSeconds() * 1000; }

async function collect(env, ctx) {
  if (!env.DB) return;
  await ensureTable(env);
  const now = kst();
  const ts = Date.now();
  const rows = [];
  for (const name of Object.keys(SCHEDULE)) {
    const run = await activeRun(env, name, now);
    if (!run) continue;
    const st = (await env.DB.prepare("SELECT next_ts, done_until FROM poll_state WHERE route = ?").bind(name).first()) || {};
    if ((st.done_until || 0) > ts) continue;          // 목표 정류장을 다 지나 쉬는 중
    if ((st.next_ts || 0) > ts + 10000) continue;       // 아직 다음 조회 시각 전
    const routeId = await routeIdOf(name, env, ctx);
    if (!routeId) continue;
    const body = await gbis("buslocationservice/v2/getBusLocationListv2", { routeId }, env, ctx, 30);
    const buses = list(body, "busLocationList").map((b) => ({ plate: b.plateNo || "", seq: num(b.stationSeq), station: String(b.stationId || ""), state: num(b.stateCd) }));
    for (const b of buses) {
      rows.push(env.DB.prepare("INSERT INTO samples (day, hm, ts, route, plate, seq, station, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(now.day, now.hm, ts, name, b.plate, b.seq, b.station, b.state));
    }
    // 다음 조회 간격 정하기 (버스가 여러 대면 가장 촘촘한 쪽)
    const targets = await targetSeqs(routeId, env, ctx);
    // 출발 구간(첫 목표 정류장 전)에 버스가 처음 보인 시각 기록 → 다음 날부터 시작 시각 조정에 씀
    //   (앞 회차 버스가 아직 달리는 경우는 빼려고 출발 구간에 있는 버스만 봄)
    //   회차 구간에서 순번이 처음부터 다시 매겨지는 노선(7-4 등)이 있어서,
    //   최근 25분 안에 이미 보였던 차량은 "새 출발"로 치지 않음
    const off = now.min - hmToMin(run.dep);
    const starters = buses.filter((b) => targets.length && b.seq !== null && b.seq < targets[0]);
    if (off >= -10 && off <= 20 && starters.length) {
      const seen = await env.DB.prepare("SELECT DISTINCT plate FROM samples WHERE route = ? AND ts > ? AND ts < ?")
        .bind(name, ts - 25 * 60000, ts).all();
      const old = new Set(seen.results.map((x) => x.plate));
      if (starters.some((b) => !old.has(b.plate))) {
        rows.push(env.DB.prepare("INSERT OR IGNORE INTO starts VALUES (?, ?, ?, ?)").bind(now.day, name, run.dep, off));
      }
    }
    let every = SLOW, done = false;
    // 아직 버스가 안 보이면: 예상 출발 시각 -2분 ~ +6분 사이는 1분 간격으로 기다림 (출발 시각을 정확히 잡으려고)
    const fromDep = now.min - (hmToMin(run.dep) + run.adj);
    if (!buses.length && fromDep >= -2 && fromDep <= 6) every = FAST;
    if (buses.length && targets.length) {
      const last = targets[targets.length - 1];
      done = buses.every((b) => b.seq !== null && b.seq > last);
      for (const b of buses) {
        if (b.seq === null) continue;
        if (b.seq < targets[0]) every = FAST;                                   // 출발 구간
        if (targets.some((t) => t - b.seq >= 0 && t - b.seq <= NEAR)) every = FAST; // 목표 정류장 근처
      }
    }
    const next = ts + every * 60000;
    const doneUntil = done ? minToday(now, run.nextStartMin) : 0;
    rows.push(env.DB.prepare("INSERT OR REPLACE INTO poll_state VALUES (?, ?, ?)").bind(name, next, doneUntil));
  }
  if (rows.length) await env.DB.batch(rows);
}

async function collectStatus(env) {
  if (!env.DB) return { ok: false, error: "D1 데이터베이스(DB)가 연결되지 않았어요." };
  await ensureTable(env);
  const today = kst().day;
  const t = await env.DB.prepare("SELECT COUNT(*) n, COUNT(DISTINCT ts) polls, COUNT(DISTINCT route||plate) buses FROM samples WHERE day = ?").bind(today).first();
  const all = await env.DB.prepare("SELECT COUNT(*) n, COUNT(DISTINCT day) days, MIN(day) first, MAX(day) last FROM samples").first();
  const last = await env.DB.prepare("SELECT day, hm, route, plate, seq FROM samples ORDER BY ts DESC LIMIT 5").all();
  const starts = await env.DB.prepare("SELECT route, dep, off FROM starts WHERE day = ? ORDER BY route, dep").bind(today).all();
  return { ok: true, today: { day: today, samples: t.n, polls: t.polls, buses: t.buses }, all, recent: last.results,
    started_today: starts.results, rule: "출발 구간·목표 근처 " + FAST + "분, 그 외 " + SLOW + "분, 목표 다 지나면 멈춤" };
}

async function collectExport(url, env, ctx, cors) {
  if (!env.DB) return json({ error: "D1 데이터베이스(DB)가 연결되지 않았어요." }, 400, cors);
  const from = url.searchParams.get("from") || "2000-01-01";
  const to = url.searchParams.get("to") || "2999-12-31";
  const res = await env.DB.prepare(
    "SELECT day, hm, route, plate, seq, station, state FROM samples WHERE day BETWEEN ? AND ? AND (? = '' OR route = ?) ORDER BY route, day, plate, ts"
  ).bind(from, to, url.searchParams.get("route") || "", url.searchParams.get("route") || "").all();
  // 노선별 정류장 순번 → 번호·이름
  //   ?names=0 이면 이름 붙이기 생략 (공공데이터 호출 없이 빠르게, 분석용)
  //   노선이 많으면 한 번에 부를 수 있는 요청 수(무료 50개)를 넘어서, 노선당 1번만 부르고 실패하면 이름 없이 둠
  const names = {};
  const routes = url.searchParams.get("names") === "0" ? [] : [...new Set(res.results.map((x) => x.route))];
  for (const r of routes) {
    try {
    const id = await routeIdOf(r, env, ctx);
    const body = id ? await gbis("busrouteservice/v2/getBusRouteStationListv2", { routeId: id }, env, ctx, 86400) : null;
    names[r] = { seq: {}, id: {} };
    for (const s of list(body, "busRouteStationList")) {
      const v = [String(s.mobileNo || "").trim(), s.stationName || "", num(s.stationSeq)];
      names[r].seq[v[2]] = v;
      // 정류장 ID로도 찾기 (회차 후 순번이 다시 매겨져도 실제 정류장을 정확히 알 수 있음)
      // 같은 정류장을 두 번 지나는 노선이면 첫 번째 것만 남김 → 분석 때 시간 순서로 구분
      if (s.stationId != null && !names[r].id[String(s.stationId)]) names[r].id[String(s.stationId)] = v;
    }
    } catch (e) { /* 이름 없이 진행 */ }
  }
  const lines = ["day,time,route,plate,seq,state,station_id,stop_no,stop_name"];
  const STATE = { 0: "사이", 1: "도착", 2: "출발" };
  for (const x of res.results) {
    const nm = names[x.route] || { seq: {}, id: {} };
    const n = (x.station && nm.id[x.station]) || nm.seq[x.seq] || ["", ""];
    lines.push([x.day, x.hm, x.route, x.plate, x.seq, STATE[x.state] || "", x.station || "", n[0], '"' + String(n[1]).replace(/"/g, "'") + '"'].join(","));
  }
  return new Response("\ufeff" + lines.join("\n"), {
    headers: { ...cors, "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="bus-' + from + "_" + to + '.csv"' },
  });
}

// ---------- GBIS 호출 (Cloudflare 캐시 사용) ----------
async function gbis(path, params, env, ctx, ttl) {
  const qs = new URLSearchParams({ ...params, format: "json" });
  const cacheKey = new Request("https://cache.local/" + path + "?" + qs.toString());
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return hit.json();

  // 공공데이터 서버가 가끔 느리거나 실패함 → 6초 안에 답이 없으면 직전 결과(최대 10분)를 대신 씀
  const staleKey = new Request("https://cache.local/stale/" + path + "?" + qs.toString().replace(/&?serviceKey=[^&]*/, ""));
  qs.set("serviceKey", env.GBIS_KEY);
  let body;
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 6000);
    const res = await fetch(API + "/" + path + "?" + qs.toString(), { headers: { Accept: "application/json" }, signal: ctl.signal });
    const text = await res.text();
    clearTimeout(timer);
    try { body = JSON.parse(text); } catch { throw new Error("공공데이터 응답이 JSON이 아니에요: " + text.slice(0, 200)); }
    const head = (body.response && body.response.msgHeader) || {};
    // 0: 정상, 4: 결과 없음(운행 버스 없음)
    if (head.resultCode !== undefined && ![0, 4, "0", "4"].includes(head.resultCode)) {
      throw new Error("공공데이터 오류 " + head.resultCode + ": " + (head.resultMessage || ""));
    }
  } catch (e) {
    const old = await cache.match(staleKey);
    if (old) return old.json();
    throw e;
  }
  const save = (key, age) => cache.put(key, new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json", "Cache-Control": "max-age=" + age },
  }));
  ctx.waitUntil(Promise.all([save(cacheKey, ttl), save(staleKey, Math.max(ttl, 600))]));
  return body;
}

function list(body, key) {
  const v = body && body.response && body.response.msgBody && body.response.msgBody[key];
  return v ? (Array.isArray(v) ? v : [v]) : [];
}

// 정류장 번호(5자리) → stationId (하루 캐시)
async function stationByNo(no, env, ctx) {
  const body = await gbis("busstationservice/v2/getBusStationListv2", { keyword: no }, env, ctx, 86400);
  const st = list(body, "busStationList").find((s) => String(s.mobileNo).trim() === no);
  return st ? { stationId: String(st.stationId), name: st.stationName, no } : null;
}

// 노선 ID → 노선 번호 (도착 응답에 노선 번호가 없을 때만, 하루 캐시)
async function routeName(routeId, env, ctx) {
  const body = await gbis("busrouteservice/v2/getBusRouteInfoItemv2", { routeId }, env, ctx, 86400);
  const r = list(body, "busRouteInfoItem")[0];
  return r ? String(r.routeName) : "";
}

async function arrivalsFor(no, env, ctx) {
  const st = await stationByNo(no, env, ctx);
  if (!st) return { error: "정류장 " + no + "을(를) 찾지 못했어요." };
  const body = await gbis("busarrivalservice/v2/getBusArrivalListv2", { stationId: st.stationId }, env, ctx, ARRIVAL_TTL);
  const buses = [];
  for (const a of list(body, "busArrivalList")) {
    const name = a.routeName != null ? String(a.routeName) : await routeName(a.routeId, env, ctx);
    if (!ROUTES.includes(name)) continue;
    const bus = [1, 2].map((i) => ({
      min: num(a["predictTime" + i]),
      stops: num(a["locationNo" + i]),
      at: a["stationNm" + i] || "",          // 지금 버스가 있는 정류장
      plate: a["plateNo" + i] || "",
      crowded: CROWDED[num(a["crowded" + i])] || "", // 혼잡도
    })).filter((b) => b.min !== null || b.stops !== null);
    if (!bus.length) continue; // 다가오는 버스가 없는 노선은 뺌
    // sta: 이 정류장의 노선 내 순번, turn: 반환점 순번 → 사이트에서 올라가는/내려가는 길 구분에 씀
    buses.push({ route: name, routeId: String(a.routeId || ""), dest: a.routeDestName || "", sta: num(a.staOrder), turn: num(a.turnSeq), bus });
  }
  buses.sort((x, y) => ((x.bus[0] && x.bus[0].min) ?? 999) - ((y.bus[0] && y.bus[0].min) ?? 999));
  return { name: st.name, stationId: st.stationId, buses };
}

// 노선도: 정류장 목록(하루 캐시) + 버스 위치(30초 캐시)
async function routeMap(routeId, env, ctx) {
  const sBody = await gbis("busrouteservice/v2/getBusRouteStationListv2", { routeId }, env, ctx, 86400);
  const stations = list(sBody, "busRouteStationList").map((s) => ({
    seq: num(s.stationSeq),
    name: s.stationName || "",
    no: s.mobileNo != null ? String(s.mobileNo).trim() : "",
    turn: s.turnYn === "Y" || s.turnYn === true,
  })).sort((a, b) => a.seq - b.seq);
  let buses = [], locError = "";
  try {
    const lBody = await gbis("buslocationservice/v2/getBusLocationListv2", { routeId }, env, ctx, ARRIVAL_TTL);
    buses = list(lBody, "busLocationList").map((b) => ({
      seq: num(b.stationSeq),
      plate: b.plateNo || "",
      crowded: CROWDED[num(b.crowded)] || "",
      state: num(b.stateCd), // 0 교차로 통과(정류장 사이), 1 정류소 도착, 2 정류소 출발
    }));
  } catch (e) {
    locError = String(e && e.message || e); // 위치 API를 못 쓰면 사이트가 도착 정보로 위치를 짐작
  }
  return { routeId, stations, buses, locError };
}

function num(v) {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

// ---------- 응답 ----------
function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGIN || "").trim();
  return {
    "Access-Control-Allow-Origin": !allowed ? "*" : origin === allowed ? origin : allowed,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Vary": "Origin",
  };
}

function json(data, status, headers, maxAge) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...headers,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": maxAge ? "public, max-age=" + maxAge : "no-store",
    },
  });
}
