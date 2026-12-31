// stock-market-proxy — 네이버 증권 실시간 지수 중계 + 조용한 방문자 집계(비공개 통계) + 한국투자증권 OpenAPI 중계.
//   GET  /        실시간 시세 JSON (홈페이지 지수 영역)
//   GET  /stocks?codes=034020,083650  국내주식 실시간 시세 JSON (정책일정주 카드 — 네이버 polling 중계)
//   POST /visit   방문 1회 기록 (하루 1명·IP+UA 해시 중복 방지, 방문자 수치 미반환) — 선택 본문 { ref, page }로 익명 유입 경로·페이지 분포 집계
//                 ?site=trend(또는 본문 site:'trend')면 'trend:' 접두사 네임스페이스에 따로 센다 — 미지정·stock 은 기존 키 그대로
//   GET  /stats   관리자 키(STATS_ADMIN_KEY)가 일치할 때만 오늘·누적·최근 14일 기록 + 유입 경로·페이지 분포 반환 (?site=trend 면 trend 네임스페이스)
//   GET·POST /kis/*  한국투자증권 OpenAPI(openapi.koreainvestment.com:9443) 중계 — X-Proxy-Key(STATS_ADMIN_KEY) 일치 시에만

const VISIT_ORIGINS = new Set(['https://moohan1225-arch.github.io']);
const SITE_HOST = 'moohan1225-arch.github.io';
const KST_OFFSET_MS = 9 * 3600 * 1000;
const KIS_ORIGIN = 'https://openapi.koreainvestment.com:9443';
// 유입 경로·페이지 분포: 일별 맵은 45일 보관, 누적 맵은 만료 없음.
const BREAKDOWN_TTL = 45 * 24 * 3600;
const MAX_OTHER_HOSTS = 40;

const jsonResponse = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...extra,
    },
  });

const kstDateStr = (ts = Date.now()) => new Date(ts + KST_OFFSET_MS).toISOString().slice(0, 10);

const lastNDates = (n, ts = Date.now()) => {
  const out = [];
  const base = ts + KST_OFFSET_MS;
  for (let i = 0; i < n; i++) out.push(new Date(base - i * 86400000).toISOString().slice(0, 10));
  return out;
};

const sha256Hex = async (s) => {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
};

const safeEqual = (a, b) => {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  if (ea.length !== eb.length) return false;
  let diff = 0;
  for (let i = 0; i < ea.length; i++) diff |= ea[i] ^ eb[i];
  return diff === 0;
};

const visitCors = (request) => {
  const origin = request.headers.get('Origin') || '';
  if (VISIT_ORIGINS.has(origin)) {
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      Vary: 'Origin',
    };
  }
  return { Vary: 'Origin' };
};

// /stats 는 Authorization 헤더(프리플라이트 유발)로 호출하므로 허용 Origin 에 한해 해당 헤더를 명시한다.
const statsCors = (request) => {
  const origin = request.headers.get('Origin') || '';
  if (VISIT_ORIGINS.has(origin)) {
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Max-Age': '600',
      Vary: 'Origin',
    };
  }
  return { Vary: 'Origin' };
};

const toInt = (v) => {
  const n = parseInt(v || '0', 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

const hostIs = (host, domain) => host === domain || host.endsWith('.' + domain);

// 사이트 네임스페이스 — 기본(stock·미지정)은 기존 키를 그대로 쓰고, trend 는 모든 키에 'trend:' 접두사를 붙여 완전히 분리한다.
const SITE_PREFIX = { stock: '', trend: 'trend:' };
const normalizeSite = (v) => (String(v || '').trim().toLowerCase() === 'trend' ? 'trend' : 'stock');

// 유입 경로 버킷 — 전체 리퍼러 URL·IP·UA 는 저장하지 않고 도메인 단위 이름만 남긴다.
function classifyReferrer(ref) {
  let host = '';
  if (typeof ref === 'string' && ref && ref.length <= 2048) {
    try {
      const u = new URL(ref);
      if (u.protocol === 'https:' || u.protocol === 'http:') host = u.hostname.toLowerCase().replace(/\.+$/, '');
    } catch (e) {
      host = '';
    }
  }
  if (!host) return 'direct';
  if (hostIs(host, SITE_HOST)) return 'direct';
  if (/^(?:[a-z0-9-]+\.)*google\.[a-z]{2,3}(?:\.[a-z]{2})?$/.test(host)) return 'google';
  if (hostIs(host, 'youtube.com') || hostIs(host, 'youtu.be')) return 'youtube';
  if (hostIs(host, 'naver.com')) return 'naver';
  if (hostIs(host, 'instagram.com')) return 'instagram';
  if (host === 't.co' || hostIs(host, 'x.com') || hostIs(host, 'twitter.com')) return 'x';
  if (host.includes('kakao') || hostIs(host, 'daum.net')) return 'kakao_daum';
  const clean = host.replace(/^www\./, '');
  if (/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,24}$/.test(clean)) {
    return ('other:' + clean).slice(0, 40);
  }
  return 'other';
}

// 페이지 버킷 — 경로·해시 원문은 저장하지 않고 구분 이름만 센다.
//   stock: 네 갈래(archive·us·coin·kr) / trend: main·other
function classifyPage(page, site) {
  const s = typeof page === 'string' ? page.slice(0, 512).toLowerCase() : '';
  const i = s.indexOf('#');
  const pathPart = i >= 0 ? s.slice(0, i) : s;
  const hash = i >= 0 ? s.slice(i) : '';
  if (site === 'trend') return pathPart.includes('/trend') ? 'main' : 'other';
  if (pathPart.includes('archive.html')) return 'archive';
  if (hash === '#us' || hash.startsWith('#us-')) return 'us';
  if (hash === '#coin' || hash.startsWith('#coin-')) return 'coin';
  return 'kr';
}

function parseBucketMap(raw) {
  const out = {};
  if (!raw) return out;
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
    for (const k of Object.keys(obj)) {
      const n = Number(obj[k]);
      if (k && k.length <= 60 && Number.isFinite(n) && n > 0) out[k] = Math.floor(n);
    }
  } catch (e) {}
  return out;
}

function bumpBucket(raw, bucket) {
  const map = parseBucketMap(raw);
  let key = bucket;
  if (key.startsWith('other:') && !Object.prototype.hasOwnProperty.call(map, key)) {
    if (Object.keys(map).filter((k) => k.startsWith('other:')).length >= MAX_OTHER_HOSTS) key = 'other';
  }
  map[key] = (map[key] || 0) + 1;
  return map;
}

// POST /visit — KST 날짜 기준 일일·누적 방문자 기록. 공개 응답에는 수치를 싣지 않는다.
async function handleVisit(request, env) {
  const cors = visitCors(request);
  if (request.method !== 'POST') {
    return jsonResponse({ ok: false, error: 'method_not_allowed' }, 405, { ...cors, Allow: 'POST, OPTIONS' });
  }
  const origin = request.headers.get('Origin');
  if (origin && !VISIT_ORIGINS.has(origin)) {
    return jsonResponse({ ok: false, error: 'forbidden_origin' }, 403, { ...cors, 'Cache-Control': 'no-store' });
  }
  if (!env.VISITOR_STATS) return jsonResponse({ ok: false, error: 'kv_unbound' }, 500, cors);

  // 선택 본문 { ref, page, site } — 없거나 오래된 클라이언트면(null) 분포는 건너뛴다.
  const url = new URL(request.url);
  let breakdown = null;
  let bodySite = '';
  try {
    const text = await request.text();
    if (text && text.length <= 2048) {
      const body = JSON.parse(text);
      if (body && typeof body === 'object') {
        if (typeof body.site === 'string') bodySite = body.site;
        if (typeof body.ref !== 'undefined' || typeof body.page !== 'undefined') {
          breakdown = { ref: body.ref, page: body.page };
        }
      }
    }
  } catch (e) {
    breakdown = null;
  }

  // 사이트 결정: 본문 site → 쿼리 ?site= → 기본(stock). trend 는 'trend:' 접두사로 키를 완전히 분리한다.
  const site = normalizeSite(bodySite || url.searchParams.get('site'));
  const prefix = SITE_PREFIX[site];
  if (breakdown) breakdown = { ref: classifyReferrer(breakdown.ref), page: classifyPage(breakdown.page, site) };

  const date = kstDateStr();
  const ip = request.headers.get('CF-Connecting-IP') || '';
  const ua = request.headers.get('User-Agent') || '';
  const dedupKey = prefix + 'dedup:' + (await sha256Hex(date + '|' + ip + '|' + ua));

  let counted = false;
  try {
    const seen = await env.VISITOR_STATS.get(dedupKey);
    if (!seen) {
      await env.VISITOR_STATS.put(dedupKey, '1', { expirationTtl: 48 * 3600 });
      const [dailyRaw, totalRaw] = await Promise.all([
        env.VISITOR_STATS.get(prefix + 'daily:' + date),
        env.VISITOR_STATS.get(prefix + 'total_visitors'),
      ]);
      await Promise.all([
        env.VISITOR_STATS.put(prefix + 'daily:' + date, String(toInt(dailyRaw) + 1)),
        env.VISITOR_STATS.put(prefix + 'total_visitors', String(toInt(totalRaw) + 1)),
      ]);
      counted = true;
    }
  } catch (e) {
    return jsonResponse({ ok: false, error: 'kv_error' }, 500, { ...cors, 'Cache-Control': 'no-store' });
  }

  // 새 방문자로 집계된 경우에만 익명 유입 경로·페이지 분포 카운터를 올린다. 실패해도 방문자 집계는 그대로 둔다.
  if (counted && breakdown) {
    try {
      const kv = env.VISITOR_STATS;
      const refDayKey = prefix + 'ref:' + date;
      const pageDayKey = prefix + 'page:' + date;
      const [refDayRaw, refTotalRaw, pageDayRaw, pageTotalRaw] = await Promise.all([
        kv.get(refDayKey),
        kv.get(prefix + 'ref:total'),
        kv.get(pageDayKey),
        kv.get(prefix + 'page:total'),
      ]);
      await Promise.all([
        kv.put(refDayKey, JSON.stringify(bumpBucket(refDayRaw, breakdown.ref)), { expirationTtl: BREAKDOWN_TTL }),
        kv.put(prefix + 'ref:total', JSON.stringify(bumpBucket(refTotalRaw, breakdown.ref))),
        kv.put(pageDayKey, JSON.stringify(bumpBucket(pageDayRaw, breakdown.page)), { expirationTtl: BREAKDOWN_TTL }),
        kv.put(prefix + 'page:total', JSON.stringify(bumpBucket(pageTotalRaw, breakdown.page))),
      ]);
    } catch (e) {}
  }

  return jsonResponse({ ok: true, counted }, 200, { ...cors, 'Cache-Control': 'no-store' });
}

// GET /stats — Authorization: Bearer <STATS_ADMIN_KEY> 또는 ?key=<STATS_ADMIN_KEY> 일 때만.
async function handleStats(request, env) {
  const cors = statsCors(request);
  if (request.method !== 'GET') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { ...cors, Allow: 'GET' });
  }
  const url = new URL(request.url);
  const auth = request.headers.get('Authorization') || '';
  let given = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  if (!given) given = (url.searchParams.get('key') || '').trim();
  const expected = (env.STATS_ADMIN_KEY || '').trim();
  if (!expected || !given || !safeEqual(given, expected)) {
    return jsonResponse({ error: 'unauthorized' }, 401, { ...cors, 'Cache-Control': 'no-store' });
  }
  if (!env.VISITOR_STATS) return jsonResponse({ error: 'kv_unbound' }, 500, { ...cors, 'Cache-Control': 'no-store' });

  const site = normalizeSite(url.searchParams.get('site'));
  const prefix = SITE_PREFIX[site];
  const dates = lastNDates(14);
  const kv = env.VISITOR_STATS;
  const [totalRaw, refTotalRaw, pageTotalRaw, ...rest] = await Promise.all([
    kv.get(prefix + 'total_visitors'),
    kv.get(prefix + 'ref:total'),
    kv.get(prefix + 'page:total'),
    ...dates.map((d) => kv.get(prefix + 'daily:' + d)),
    ...dates.map((d) => kv.get(prefix + 'ref:' + d)),
    ...dates.map((d) => kv.get(prefix + 'page:' + d)),
  ]);
  const n = dates.length;
  const dailies = rest.slice(0, n);
  const refDailies = rest.slice(n, n * 2);
  const pageDailies = rest.slice(n * 2, n * 3);
  const daily_history = dates.map((d, i) => ({ date: d, visitors: toInt(dailies[i]) }));
  const referrer_history = dates.map((d, i) => ({ date: d, referrers: parseBucketMap(refDailies[i]) }));
  const page_history = dates.map((d, i) => ({ date: d, pages: parseBucketMap(pageDailies[i]) }));
  const now = new Date(Date.now() + KST_OFFSET_MS);
  const pad = (n2) => String(n2).padStart(2, '0');
  return jsonResponse(
    {
      today_date: dates[0],
      today_visitors: daily_history[0].visitors,
      total_visitors: toInt(totalRaw),
      daily_history,
      today_referrers: referrer_history[0].referrers,
      total_referrers: parseBucketMap(refTotalRaw),
      today_pages: page_history[0].pages,
      total_pages: parseBucketMap(pageTotalRaw),
      referrer_history,
      page_history,
      site,
      generated_at: dateTimeKst(now, pad),
    },
    200,
    { ...cors, 'Cache-Control': 'no-store' }
  );
}

function dateTimeKst(d, pad) {
  return (
    d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) + ' ' +
    pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds()) + ' KST'
  );
}

// GET /stocks?codes=034020,083650 — 네이버 실시간 국내주식 시세 중계(공개 CORS).
//   종목코드는 숫자/영문 6자리만 허용하고, 응답은 { stocks: [{ code, name, price, ratio, dir, status, tradedAt }] }.
async function handleStocks(request) {
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
  };
  if (request.method !== 'GET') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { ...cors, Allow: 'GET, OPTIONS' });
  }

  const url = new URL(request.url);
  const codes = [];
  for (const raw of (url.searchParams.get('codes') || '').split(',')) {
    const c = raw.trim();
    if (/^[0-9A-Za-z]{6}$/.test(c) && !codes.includes(c)) codes.push(c);
  }
  if (!codes.length) {
    return jsonResponse({ error: 'invalid_codes' }, 400, { ...cors, 'Cache-Control': 'no-store' });
  }
  if (codes.length > 40) {
    return jsonResponse({ error: 'too_many_codes' }, 400, { ...cors, 'Cache-Control': 'no-store' });
  }

  try {
    const upstream = await fetch(
      'https://polling.finance.naver.com/api/realtime/domestic/stock/' + codes.join(','),
      {
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; sameform-board/1.0)',
          'Accept': 'application/json',
          'Referer': 'https://m.stock.naver.com/',
        },
      }
    );
    if (!upstream.ok) throw new Error('naver HTTP ' + upstream.status);
    const data = await upstream.json();

    const byCode = new Map();
    for (const d of (data && data.datas) || []) {
      const code = String(d.itemCode || d.symbolCode || '').trim();
      if (!code) continue;
      const ratioRaw = parseFloat(
        String(d.fluctuationsRatio == null ? '0' : d.fluctuationsRatio).replace(/[%,]/g, '')
      ) || 0;
      byCode.set(code, {
        code,
        name: String(d.stockName || '').trim(),
        price: String(d.closePrice || '').trim(),
        ratio: ratioRaw.toFixed(2),
        dir: ratioRaw > 0 ? 'up' : ratioRaw < 0 ? 'down' : 'flat',
        status: String(d.marketStatus || '').toUpperCase() || '—',
        tradedAt: d.localTradedAt || null,
      });
    }

    const now = new Date(Date.now() + KST_OFFSET_MS);
    const pad = (n) => String(n).padStart(2, '0');
    const stamp =
      pad(now.getUTCMonth() + 1) + '/' + pad(now.getUTCDate()) + ' ' +
      pad(now.getUTCHours()) + ':' + pad(now.getUTCMinutes()) + ':' + pad(now.getUTCSeconds()) +
      ' 실시간';

    return jsonResponse(
      {
        stamp,
        generatedAt: new Date().toISOString(),
        source: '네이버 증권 실시간 (Cloudflare Worker)',
        stocks: codes.map((c) => byCode.get(c)).filter(Boolean),
      },
      200,
      { ...cors, 'Cache-Control': 'public, max-age=10' }
    );
  } catch (e) {
    return jsonResponse({ error: String(e) }, 502, { ...cors, 'Cache-Control': 'no-store' });
  }
}

// /kis/* — 한국투자증권 OpenAPI(9443) 중계. X-Proxy-Key 헤더가 STATS_ADMIN_KEY 와 일치할 때만 통과한다.
async function handleKisProxy(request, env) {
  if (request.method !== 'GET' && request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, {
      Allow: 'GET, POST, OPTIONS',
      'Cache-Control': 'no-store',
    });
  }

  const given = (request.headers.get('X-Proxy-Key') || '').trim();
  const expected = (env.STATS_ADMIN_KEY || '').trim();
  if (!expected || !given || !safeEqual(given, expected)) {
    return jsonResponse({ error: 'unauthorized' }, 401, { 'Cache-Control': 'no-store' });
  }

  const url = new URL(request.url);
  const targetUrl = KIS_ORIGIN + url.pathname.slice(4) + url.search;

  // 요청에서 온 KIS 헤더(Content-Type, Authorization, appkey, appsecret, tr_id, custtype 등)를 그대로 전달.
  const headers = new Headers();
  for (const [k, v] of request.headers) {
    const lk = k.toLowerCase();
    if (lk === 'x-proxy-key' || lk === 'host' || lk === 'content-length') continue;
    headers.set(k, v);
  }

  try {
    const init = { method: request.method, headers };
    if (request.method !== 'GET') init.body = await request.text();
    const upstream = await fetch(targetUrl, init);
    const body = await upstream.text();
    return new Response(body, {
      status: upstream.status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  } catch (e) {
    return jsonResponse({ error: String(e) }, 502, { 'Cache-Control': 'no-store' });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      if (url.pathname === '/visit') {
        return new Response(null, { status: 204, headers: visitCors(request) });
      }
      if (url.pathname === '/stats') {
        return new Response(null, { status: 204, headers: statsCors(request) });
      }
      if (url.pathname.startsWith('/kis/')) {
        return new Response(null, {
          status: 204,
          headers: {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization, appkey, appsecret, tr_id, custtype, X-Proxy-Key',
            'Access-Control-Max-Age': '600',
          },
        });
      }
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
        },
      });
    }

    if (url.pathname === '/visit') return handleVisit(request, env);
    if (url.pathname === '/stats') return handleStats(request, env);
    if (url.pathname === '/stocks') return handleStocks(request);
    if (url.pathname.startsWith('/kis/')) return handleKisProxy(request, env);

    const h = {
      'User-Agent': 'Mozilla/5.0 (compatible; sameform-board/1.0)',
      'Accept': 'application/json',
    };
    const getJson = (u) => fetch(u, { headers: h }).then((r) => {
      if (!r.ok) throw new Error(u + ' HTTP ' + r.status);
      return r.json();
    });

    try {
      const [majorsData, kpiData, fxData, wtiData] = await Promise.all([
        getJson('https://m.stock.naver.com/api/home/majors'),
        getJson('https://m.stock.naver.com/api/index/KPI200/basic'),
        getJson('https://m.stock.naver.com/front-api/marketIndex/productDetail?category=exchange&reutersCode=FX_USDKRW'),
        getJson('https://m.stock.naver.com/front-api/marketIndex/productDetail?category=energy&reutersCode=CLcv1'),
      ]);

      const m = {};
      for (const it of majorsData.homeMajors || []) {
        for (const c of [it.itemCode, it.reutersCode, it.symbolCode]) {
          if (c) m[c] = it;
        }
      }

      const items = [
        ['kospi', '코스피', m['KOSPI']],
        ['kosdaq', '코스닥', m['KOSDAQ']],
        ['kospi200', '코스피200', kpiData],
        ['nasdaq', '나스닥', m['.IXIC']],
        ['usdkrw', '원/달러', fxData && fxData.result],
        ['dow', '다우존스', m['.DJI']],
        ['nq_fut', '나스닥100 선물', m['NQcv1']],
        ['wti', 'WTI', wtiData && wtiData.result],
        ['nikkei', '니케이225', m['.N225']],
      ];

      const stMap = { OPEN: '장중', CLOSE: '마감', PREOPEN: '개장 전', CLOSED: '마감' };
      const fmtKst = (iso) => {
        if (!iso) return null;
        const d = new Date(new Date(iso).getTime() + 9 * 3600 * 1000);
        if (isNaN(d)) return null;
        return String(d.getUTCMonth() + 1).padStart(2, '0') + '/' + String(d.getUTCDate()).padStart(2, '0');
      };

      const quotes = items.filter((x) => x[2]).map(([key, name, raw]) => {
        const price = String(raw.closePrice || raw.price || '').trim();
        const ratioStr = String(raw.fluctuationsRatio || raw.compareToPreviousClosePrice || '0')
          .trim()
          .replace('%', '')
          .replace(/,/g, '');
        const r = parseFloat(ratioStr) || 0;
        const stRaw = String(raw.marketStatus || '').toUpperCase();
        const stKo = stMap[stRaw] || stRaw || '—';
        const md = fmtKst(raw.localTradedAt);
        return {
          key,
          name,
          price,
          ratio: r.toFixed(2),
          dir: r > 0 ? 'up' : r < 0 ? 'down' : 'flat',
          status: stRaw,
          note: md ? md + ' ' + stKo : stKo,
          tradedAt: raw.localTradedAt || null,
        };
      });

      const now = new Date(Date.now() + 9 * 3600 * 1000);
      const pad = (n) => String(n).padStart(2, '0');
      const stamp =
        pad(now.getUTCMonth() + 1) + '/' + pad(now.getUTCDate()) + ' ' +
        pad(now.getUTCHours()) + ':' + pad(now.getUTCMinutes()) + ':' + pad(now.getUTCSeconds()) +
        ' 실시간';

      const body = JSON.stringify({
        stamp,
        generatedAt: now.toISOString(),
        source: '네이버 증권 실시간 (Cloudflare Worker)',
        quotes,
      });

      return new Response(body, {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'public, max-age=15',
        },
      });
    } catch (e) {
      return new Response(JSON.stringify({ error: String(e) }), {
        status: 500,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
      });
    }
  },
};
