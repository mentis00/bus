"""Google 캘린더 '대한민국의 휴일'에서 공휴일을 받아 data/holidays.js 로 저장한다.

- 표준 라이브러리만 사용 (GitHub Actions에서 바로 실행)
- 설명이 '기념일'로 시작하는 일정(어버이날 등 쉬지 않는 날)은 뺀다
- 사용: python scripts/update_holidays.py [ics 파일 경로]  (경로가 없으면 Google에서 받음)
"""
import datetime as dt
import json
import pathlib
import sys
import urllib.request

ICS_URL = ("https://calendar.google.com/calendar/ical/"
           "ko.south_korea%23holiday%40group.v.calendar.google.com/public/basic.ics")
OUT = pathlib.Path(__file__).resolve().parent.parent / "data" / "holidays.js"


def unfold(text):
    lines = []
    for raw in text.replace("\r\n", "\n").split("\n"):
        if raw.startswith((" ", "\t")) and lines:
            lines[-1] += raw[1:]
        else:
            lines.append(raw)
    return lines


def unescape(v):
    return v.replace("\\n", "\n").replace("\\,", ",").replace("\\;", ";").replace("\\\\", "\\")


def parse(text):
    events, cur = [], None
    for line in unfold(text):
        if line == "BEGIN:VEVENT":
            cur = {}
        elif line == "END:VEVENT":
            if cur is not None:
                events.append(cur)
            cur = None
        elif cur is not None and ":" in line:
            key, val = line.split(":", 1)
            cur[key.split(";", 1)[0]] = unescape(val)
    return events


def to_date(v):
    return dt.date(int(v[0:4]), int(v[4:6]), int(v[6:8]))


def holidays(events, since):
    days = {}
    for e in events:
        if "DTSTART" not in e:
            continue
        desc = e.get("DESCRIPTION", "").strip()
        if desc.startswith("기념일") or desc.lower().startswith("observance"):
            continue
        start = to_date(e["DTSTART"])
        end = to_date(e["DTEND"]) if "DTEND" in e else start + dt.timedelta(days=1)
        d = start
        while d < end:
            if d >= since:
                key = d.isoformat()
                name = e.get("SUMMARY", "공휴일").strip()
                days[key] = name if key not in days or name in days[key] else days[key] + ", " + name
            d += dt.timedelta(days=1)
    return dict(sorted(days.items()))


def main():
    if len(sys.argv) > 1:
        text = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8")
    else:
        req = urllib.request.Request(ICS_URL, headers={"User-Agent": "holiday-updater"})
        with urllib.request.urlopen(req, timeout=30) as r:
            text = r.read().decode("utf-8")
    since = dt.date.today() - dt.timedelta(days=30)
    days = holidays(parse(text), since)
    if not days:
        sys.exit("공휴일을 하나도 찾지 못했어요. 파일을 바꾸지 않습니다.")
    body = (
        "// 대한민국 공휴일 — scripts/update_holidays.py 가 Google 캘린더에서 자동으로 만든 파일\n"
        "// 직접 고치지 마세요. GitHub Actions(공휴일 업데이트)가 매주 새로 받습니다.\n"
        "window.HOLIDAYS = " + json.dumps({"days": days}, ensure_ascii=False, indent=2) + ";\n"
    )
    old = OUT.read_text(encoding="utf-8") if OUT.exists() else ""
    if old != body:
        OUT.write_text(body, encoding="utf-8")
        print(f"updated: {len(days)} days")
    else:
        print("no change")


if __name__ == "__main__":
    main()
