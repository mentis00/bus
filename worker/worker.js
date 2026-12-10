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
      return json({ ok: true, usage: "/arrivals?stops=45872,45928,45214" }, 200, cors);
    } catch (e) {
      return json({ error: String(e && e.message || e) }, 502, cors);
    }
  },
};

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
