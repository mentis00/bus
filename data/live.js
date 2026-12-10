// 실시간 버스 설정
// api: Cloudflare Worker 주소 (예: "https://yongmun-bus.xxxx.workers.dev"). 비어 있으면 실시간 칸을 숨김.
window.LIVE = {
  api: "",
  refreshSec: 30,
  // 탭별로 보여줄 정류장 (정류장 번호 5자리)
  stops: {
    go: [{ no: "45872", label: "조현리.마을회관 (용문역 방면)" }],
    back: [
      { no: "45928", label: "용문역" },
      { no: "45214", label: "(구)용문터미널.용문역입구 (정육점)" },
    ],
  },
};
