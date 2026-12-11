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
//   시간표상 버스가 다니는 시간에만 COLLECT_EVERY 분마다 버스 위치를 저장한다.
//   GET /collect/status                     오늘·전체 저장 개수 (잘 모이는지 확인)
//   GET /collect/export?from=2026-12-11&to=2027-01-10   저장한 기록 CSV (정류장 이름 포함)

const API = "https://apis.data.go.kr/6410000";
// 도착 정보 캐시(초). 공공데이터 하루 한도(기능별 1000회)를 아끼려고 여러 사람이 같은 결과를 나눠 씀
const ARRIVAL_TTL = 30;
// 혼잡도 코드 (경기도 버스도착정보 crowded1/2)
const CROWDED = { 1: "여유", 2: "보통", 3: "혼잡", 4: "매우혼잡" };
// 이 사이트에서 보여줄 노선만 남김
const ROUTES = ["7", "7-4", "7-5", "7-8", "77-1", "77-5", "77-8", "77-10"];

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
        await Promise.all(stops.map(async (no) => { out[no] = await arrivalsFor(no, env, ctx); }));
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
// 노선별 용문터미널 출발 시각 (사이트 시간표와 같게). 이 시각 -5분 ~ +80분 동안만 위치를 저장
const SCHEDULE = {
  "7": ["07:15"],
  "7-8": ["10:30", "15:00", "16:30", "20:00", "21:00"],
  "77-8": ["08:30", "12:00", "14:00"],
  "7-5": ["07:00", "07:15", "09:40", "11:00", "12:30", "14:00", "18:30"],
  "77-5": ["16:00"],
  "77-1": ["07:35"],
  "77-10": ["17:20"],
  "7-4": ["07:50", "09:20", "11:00", "13:00", "16:00", "17:00", "18:00", "19:00"],
};
const WINDOW = [-5, 80];
// 몇 분마다 저장할지 (3분이면 위치 조회 하루 약 700회 → 개발계정 한도 1000회 안)
const COLLECT_EVERY = 3;

function kst(d = new Date()) {
  const k = new Date(d.getTime() + 9 * 3600 * 1000);
  return { day: k.toISOString().slice(0, 10), min: k.getUTCHours() * 60 + k.getUTCMinutes(), hm: k.toISOString().slice(11, 16) };
}
function hmToMin(t) { const [h, m] = t.split(":").map(Number); return h * 60 + m; }

async function ensureTable(env) {
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS samples (day TEXT, hm TEXT, ts INTEGER, route TEXT, plate TEXT, seq INTEGER, station TEXT)"
  ).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS samples_day ON samples(day)").run();
}

// 노선 번호 → 노선 ID (양평 노선, 하루 캐시)
async function routeIdOf(name, env, ctx) {
  const body = await gbis("busrouteservice/v2/getBusRouteListv2", { keyword: name }, env, ctx, 86400);
  const r = list(body, "busRouteList").find((x) => String(x.routeName) === name && String(x.regionName || "").includes("양평"))
    || list(body, "busRouteList").find((x) => String(x.routeName) === name);
  return r ? String(r.routeId) : "";
}

async function collect(env, ctx) {
  if (!env.DB) return;
  const now = kst();
  if (now.min % COLLECT_EVERY !== 0) return;
  const routes = Object.keys(SCHEDULE).filter((r) => SCHEDULE[r].some((t) => {
    const d = now.min - hmToMin(t);
    return d >= WINDOW[0] && d <= WINDOW[1];
  }));
  if (!routes.length) return;
  await ensureTable(env);
  const ts = Date.now();
  const rows = [];
  for (const name of routes) {
    const routeId = await routeIdOf(name, env, ctx);
    if (!routeId) continue;
    const body = await gbis("buslocationservice/v2/getBusLocationListv2", { routeId }, env, ctx, 60);
    for (const b of list(body, "busLocationList")) {
      rows.push(env.DB.prepare("INSERT INTO samples VALUES (?, ?, ?, ?, ?, ?, ?)")
        .bind(now.day, now.hm, ts, name, b.plateNo || "", num(b.stationSeq), String(b.stationId || "")));
    }
  }
  if (rows.length) await env.DB.batch(rows);
}

async function collectStatus(env) {
  if (!env.DB) return { ok: false, error: "D1 데이터베이스(DB)가 연결되지 않았어요." };
  await ensureTable(env);
  const today = kst().day;
  const t = await env.DB.prepare("SELECT COUNT(*) n, COUNT(DISTINCT route||plate) buses FROM samples WHERE day = ?").bind(today).first();
  const all = await env.DB.prepare("SELECT COUNT(*) n, COUNT(DISTINCT day) days, MIN(day) first, MAX(day) last FROM samples").first();
  const last = await env.DB.prepare("SELECT day, hm, route, plate, seq FROM samples ORDER BY ts DESC LIMIT 5").all();
  return { ok: true, today: { day: today, samples: t.n, buses: t.buses }, all, recent: last.results, every: COLLECT_EVERY + "분" };
}

async function collectExport(url, env, ctx, cors) {
  if (!env.DB) return json({ error: "D1 데이터베이스(DB)가 연결되지 않았어요." }, 400, cors);
  const from = url.searchParams.get("from") || "2000-01-01";
  const to = url.searchParams.get("to") || "2999-12-31";
  const res = await env.DB.prepare(
    "SELECT day, hm, route, plate, seq FROM samples WHERE day BETWEEN ? AND ? ORDER BY route, day, plate, ts"
  ).bind(from, to).all();
  // 노선별 정류장 순번 → 번호·이름
  const names = {};
  for (const r of new Set(res.results.map((x) => x.route))) {
    const id = await routeIdOf(r, env, ctx);
    const body = id ? await gbis("busrouteservice/v2/getBusRouteStationListv2", { routeId: id }, env, ctx, 86400) : null;
    names[r] = {};
    for (const s of list(body, "busRouteStationList")) names[r][num(s.stationSeq)] = [String(s.mobileNo || "").trim(), s.stationName || ""];
  }
  const lines = ["day,time,route,plate,seq,stop_no,stop_name"];
  for (const x of res.results) {
    const n = (names[x.route] || {})[x.seq] || ["", ""];
    lines.push([x.day, x.hm, x.route, x.plate, x.seq, n[0], '"' + String(n[1]).replace(/"/g, "'") + '"'].join(","));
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

  qs.set("serviceKey", env.GBIS_KEY);
  const res = await fetch(API + "/" + path + "?" + qs.toString(), { headers: { Accept: "application/json" } });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { throw new Error("공공데이터 응답이 JSON이 아니에요: " + text.slice(0, 200)); }
  const head = (body.response && body.response.msgHeader) || {};
  // 0: 정상, 4: 결과 없음(운행 버스 없음)
  if (head.resultCode !== undefined && ![0, 4, "0", "4"].includes(head.resultCode)) {
    throw new Error("공공데이터 오류 " + head.resultCode + ": " + (head.resultMessage || ""));
  }
  ctx.waitUntil(cache.put(cacheKey, new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json", "Cache-Control": "max-age=" + ttl },
  })));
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
      state: num(b.stateCd), // 있으면: 0 교차로 통과, 1 정류소 도착, 2 정류소 출발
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
