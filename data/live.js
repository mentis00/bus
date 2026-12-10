// 실시간 버스 설정
// api: Cloudflare Worker 주소 (예: "https://yongmun-bus.xxxx.workers.dev"). 비어 있으면 실시간 칸을 숨김.
window.LIVE = {
  api: "https://yongmun-bus.mentis00.workers.dev",
  refreshSec: 30,
  // 탭별로 보여줄 정류장 (정류장 번호 5자리)
  stops: {
    go: [{ no: "45872", label: "조현리.마을회관 (용문역 방면)" }],
    back: [
      { no: "45928", label: "용문역" },
      { no: "45214", label: "(구)용문터미널.용문역입구 (정육점)" },
      { no: "45871", label: "조현리.마을회관 (조현리 방면 · 내리는 곳)" },
    ],
  },
  // 장날(5·10일장)에는 용문역(45928)에 버스가 서지 않음 → 실시간 칸에서 용문역은 숨김
  marketHide: ["45928"],
};
