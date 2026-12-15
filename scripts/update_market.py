#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""같은폼다른공 · 마켓 보드 — 지수 자동 갱신

네이버 증권 공개 API에서 코스피·코스닥·코스피200·나스닥·다우·나스닥100선물·니케이225·원/달러·WTI를
받아 다음 두 곳을 맞춘다.

  1) market-data.json  — 프론트(index.html)가 fetch 해서 지수 카드와 티커 바를 그리는 값
  2) index.html        — fetch 가 실패했을 때 보이는 정적 폴백 값(지수 카드 + 티커 + 기준 시각)

값이 하나도 안 바뀌면 파일을 건드리지 않는다(커밋이 쌓이지 않도록).
깃허브 액션(.github/workflows/update-market.yml)이 평일 09:00~16:45 KST 사이 15분마다 실행한다.
표준 라이브러리만 쓴다.
"""

import json
import os
import re
import sys
import urllib.request
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

KST = ZoneInfo("Asia/Seoul")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
JSON_PATH = os.path.join(ROOT, "market-data.json")
HTML_PATH = os.path.join(ROOT, "index.html")
UA = "Mozilla/5.0 (compatible; sameform-board/1.0)"

# 화면에 나오는 순서 그대로. kind 는 어느 API 에서 받을지 구분한다.
ITEMS = [
    # key          표시 이름        kind        코드
    ("kospi",   "코스피",        "index",  "KOSPI"),
    ("kosdaq",  "코스닥",        "index",  "KOSDAQ"),
    ("kospi200", "코스피200",     "index",  "KPI200"),
    ("nasdaq",  "나스닥",        "world",  ".IXIC"),
    ("usdkrw",  "원/달러",       "fx",     "FX_USDKRW"),
    ("dow",     "다우존스",       "world",  ".DJI"),
    ("nq_fut",  "나스닥100 선물",  "world",  "NQcv1"),
    ("wti",     "WTI",         "energy", "CLcv1"),
    ("nikkei",  "니케이225",      "world",  ".N225"),
]

STATUS_KO = {"OPEN": "장중", "CLOSE": "마감", "PREOPEN": "개장 전", "CLOSED": "마감"}


def http_json(url, timeout=15):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return json.loads(res.read().decode("utf-8"))


def fetch_majors():
    """코스피·코스닥·해외지수·선물을 한 번에 준다."""
    data = http_json("https://m.stock.naver.com/api/home/majors")
    out = {}
    for it in data.get("homeMajors", []):
        for code in (it.get("itemCode"), it.get("reutersCode"), it.get("symbolCode")):
            if code:
                out[code] = it
    return out


def fetch_index(code):
    """코스피200처럼 majors 에 없는 국내 지수는 basic API 로 받는다."""
    return http_json("https://m.stock.naver.com/api/index/%s/basic" % code)


def fetch_product(category, code):
    """환율·원자재는 marketIndex 상세 API."""
    data = http_json(
        "https://m.stock.naver.com/front-api/marketIndex/productDetail?category=%s&reutersCode=%s"
        % (category, code)
    )
    if not data.get("isSuccess"):
        raise RuntimeError("marketIndex %s: %s" % (code, data.get("message")))
    return data["result"]


def to_kst(iso_text):
    if not iso_text:
        return None
    try:
        return datetime.fromisoformat(iso_text).astimezone(KST)
    except ValueError:
        return None


def normalize(raw, key, name):
    """API 응답을 화면용 한 덩어리로 정리한다."""
    price = str(raw.get("closePrice") or raw.get("price") or "").strip()
    ratio = str(raw.get("fluctuationsRatio") or raw.get("compareToPreviousClosePrice") or "").strip()
    if ratio.endswith("%"):
        ratio = ratio[:-1]
    try:
        r = float(ratio.replace(",", ""))
    except ValueError:
        r = 0.0

    today = to_kst(raw.get("localTradedAt"))
    status_raw = str(raw.get("marketStatus") or "").upper()
    status = STATUS_KO.get(status_raw, status_raw or "—")
    note = ("%s %s" % (today.strftime("%m/%d"), status)) if today else status

    return {
        "key": key,
        "name": name,
        "price": price,
        "ratio": "%.2f" % r,
        "dir": "up" if r > 0 else ("down" if r < 0 else "flat"),
        "status": status_raw,
        "note": note,
        "tradedAt": raw.get("localTradedAt"),
    }


def collect():
    majors = None
    quotes = []
    for key, name, kind, code in ITEMS:
        try:
            if kind == "index":
                raw = fetch_index(code)
            elif kind == "fx":
                raw = fetch_product("exchange", code)
            elif kind == "energy":
                raw = fetch_product("energy", code)
            else:
                if majors is None:
                    majors = fetch_majors()
                raw = majors.get(code)
                if not raw:
                    raise RuntimeError("majors 에 %s 없음" % code)
            q = normalize(raw, key, name)
            if not q["price"]:
                raise RuntimeError("가격 비어 있음")
            quotes.append(q)
            print("  OK   %-10s %10s  %6s%%  %s" % (key, q["price"], q["ratio"], q["note"]))
        except Exception as exc:  # 한 곳이 죽어도 나머지는 살린다
            print("  FAIL %-10s %s" % (key, exc), file=sys.stderr)
    return quotes


def load_old():
    try:
        with open(JSON_PATH, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def merge_stale(quotes, old):
    """이번에 못 받은 항목은 직전 값을 그대로 이어 쓴다(빈 칸보다 낫다)."""
    if not old:
        return quotes
    prev = {q.get("key"): q for q in old.get("quotes", [])}
    out = []
    for q in quotes:
        out.append(q)
        prev.pop(q["key"], None)
    # 못 받은 key 는 원래 순서 자리에 끼워 넣는다
    keys = [it[0] for it in ITEMS]
    merged = []
    have = {q["key"]: q for q in out}
    for k in keys:
        if k in have:
            merged.append(have[k])
        elif k in prev:
            stale = dict(prev[k])
            stale["stale"] = True
            merged.append(stale)
            print("  KEEP %-10s 이전 값 유지" % k, file=sys.stderr)
    return merged


def set_field(block, field, text, extra_class=None):
    pat = re.compile(r'<(span|div) class="([^"]*)" data-f="%s">(.*?)</\1>' % field, re.S)
    m = pat.search(block)
    if not m:
        return block
    tag, cls = m.group(1), m.group(2)
    base = " ".join(c for c in cls.split() if c not in ("up", "down"))
    new_cls = base + ((" " + extra_class) if extra_class else "")
    return block[: m.start()] + '<%s class="%s" data-f="%s">%s</%s>' % (tag, new_cls, field, text, tag) + block[m.end():]


def find_block(html, key):
    """data-quote="key" 를 감싸는 요소 하나의 범위를 찾는다."""
    at = html.find('data-quote="%s"' % key)
    if at == -1:
        return None
    start = html.rfind("<", 0, at)
    end = html.find('data-quote="', at + 1)
    section = html.find("</section>", at)
    end = min(x for x in (end, section) if x != -1)
    return start, end


def patch_html(html, quotes, stamp):
    for q in quotes:
        span = find_block(html, q["key"])
        if not span:
            print("  HTML: %s 위치 못 찾음" % q["key"], file=sys.stderr)
            continue
        start, end = span
        block = html[start:end]
        block = set_field(block, "price", q["price"])
        block = set_field(block, "chg", arrow_text(q), q["dir"] if q["dir"] != "flat" else None)
        block = set_field(block, "note", q["note"])
        html = html[:start] + block + html[end:]
    html = re.sub(
        r'(<span data-market-stamp>)(.*?)(</span>)',
        lambda m: m.group(1) + stamp + m.group(3),
        html,
        count=1,
        flags=re.S,
    )
    return html


def arrow_text(q):
    """국내 지수 카드는 ▲/▼, 티커는 부호로 보여 준다."""
    r = float(q["ratio"])
    if q["key"] in ("kospi", "kosdaq", "kospi200", "nasdaq"):
        mark = "▲ " if r > 0 else ("▼ " if r < 0 else "")
        return "%s%.2f%%" % (mark, abs(r))
    sign = "+" if r > 0 else ("-" if r < 0 else "")
    return "%s%.2f%%" % (sign, abs(r))


def build_stamp(quotes):
    now = datetime.now(KST)
    look = {q["key"]: q for q in quotes}
    bits = []
    if "kospi" in look:
        bits.append("코스피 " + ("장중" if look["kospi"]["status"] == "OPEN" else "마감"))
    if "nasdaq" in look:
        bits.append("나스닥 " + ("장중" if look["nasdaq"]["status"] == "OPEN" else "마감"))
    tail = " · ".join(bits)
    return "%s 기준 · %s" % (now.strftime("%m/%d %H:%M"), tail) if tail else now.strftime("%m/%d %H:%M 기준")


def main():
    print("지수 수집 시작")
    quotes = collect()
    if len(quotes) < 4:
        print("받은 지수가 %d개뿐이라 이번 실행은 건너뛴다" % len(quotes), file=sys.stderr)
        return 1

    old = load_old()
    quotes = merge_stale(quotes, old)
    stamp = build_stamp(quotes)
    new = {
        "stamp": stamp,
        "generatedAt": datetime.now(timezone.utc).astimezone(KST).isoformat(timespec="seconds"),
        "source": "네이버 증권(m.stock.naver.com) · 하나은행 고시",
        "quotes": quotes,
    }

    def without_stamp(d):
        if not d:
            return None
        d = dict(d)
        d.pop("stamp", None)
        d.pop("generatedAt", None)
        return d

    if without_stamp(old) == without_stamp(new):
        print("값 변화 없음 — 파일을 그대로 둔다(%s)" % stamp)
        return 0

    with open(JSON_PATH, "w", encoding="utf-8") as f:
        json.dump(new, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print("market-data.json 갱신 · %s" % stamp)

    with open(HTML_PATH, encoding="utf-8") as f:
        html = f.read()
    patched = patch_html(html, quotes, stamp)
    if patched != html:
        with open(HTML_PATH, "w", encoding="utf-8") as f:
            f.write(patched)
        print("index.html 폴백 값 갱신")
    else:
        print("index.html 변경 없음")
    return 0


if __name__ == "__main__":
    sys.exit(main())
