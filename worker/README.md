# 실시간 버스 중계 (Cloudflare Worker)

공공데이터포털의 경기도 버스정보 API를 대신 불러 주는 작은 서버입니다.
인증키는 Cloudflare 비밀 값에만 저장되고, GitHub이나 사이트에는 들어가지 않습니다.

## 필요한 공공데이터 (data.go.kr 활용신청)
- 경기도_버스도착정보 조회
- 경기도_정류소 조회
- 경기도_버스노선 조회 (도착 응답에 노선 번호가 없을 때만 씀)
- 경기도_버스위치정보 조회 (나중에 노선 전체 위치를 보여줄 때)

## 올리는 방법
1. https://dash.cloudflare.com 가입 → 왼쪽 **Compute (Workers)** → **Workers & Pages** → **Create** → **Create Worker**
2. 이름: `yongmun-bus` → **Deploy**
3. **Edit code** → 기존 코드를 모두 지우고 `worker/worker.js` 내용을 붙여 넣기 → **Deploy**
4. Worker 화면 **Settings → Variables and Secrets → Add**
   - Type **Secret**, Name `GBIS_KEY`, Value = 공공데이터포털 **일반 인증키(Decoding)**
   - Type **Text**, Name `ALLOWED_ORIGIN`, Value = `https://mentis00.github.io`
5. 주소 확인: `https://yongmun-bus.<계정>.workers.dev/arrivals?stops=45872`
6. 그 주소(`https://yongmun-bus.<계정>.workers.dev`)를 `data/live.js`의 `api`에 넣으면 사이트에 실시간 칸이 나타남

## 문제 확인
- `/raw?stop=45872` : 공공데이터 원본 응답 (키는 보이지 않음)
