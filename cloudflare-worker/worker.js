// stock-market-proxy — 네이버 증권 실시간 지수 중계 + 조용한 방문자 집계(비공개 통계).
//   GET  /        실시간 시세 JSON (홈페이지 지수 영역)
//   POST /visit   방문 1회 기록 (하루 1명·IP+UA 해시 중복 방지, 방문자 수치 미반환)
//   GET  /stats   관리자 키(STATS_ADMIN_KEY)가 일치할 때만 오늘·누적·최근 14일 기록 반환

const VISIT_ORIGINS = new Set(['https://moohan1225-arch.github.io']);
const KST_OFFSET_MS = 9 * 3600 * 1000;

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

  const date = kstDateStr();
  const ip = request.headers.get('CF-Connecting-IP') || '';
  const ua = request.headers.get('User-Agent') || '';
  const dedupKey = 'dedup:' + (await sha256Hex(date + '|' + ip + '|' + ua));

  let counted = false;
  try {
    const seen = await env.VISITOR_STATS.get(dedupKey);
    if (!seen) {
      await env.VISITOR_STATS.put(dedupKey, '1', { expirationTtl: 48 * 3600 });
      const [dailyRaw, totalRaw] = await Promise.all([
        env.VISITOR_STATS.get('daily:' + date),
        env.VISITOR_STATS.get('total_visitors'),
      ]);
      await Promise.all([
        env.VISITOR_STATS.put('daily:' + date, String(toInt(dailyRaw) + 1)),
        env.VISITOR_STATS.put('total_visitors', String(toInt(totalRaw) + 1)),
      ]);
      counted = true;
    }
  } catch (e) {
    return jsonResponse({ ok: false, error: 'kv_error' }, 500, { ...cors, 'Cache-Control': 'no-store' });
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

  const dates = lastNDates(14);
  const [totalRaw, ...dailies] = await Promise.all([
    env.VISITOR_STATS.get('total_visitors'),
    ...dates.map((d) => env.VISITOR_STATS.get('daily:' + d)),
  ]);
  const daily_history = dates.map((d, i) => ({ date: d, visitors: toInt(dailies[i]) }));
  const now = new Date(Date.now() + KST_OFFSET_MS);
  const pad = (n) => String(n).padStart(2, '0');
  return jsonResponse(
    {
      today_date: dates[0],
      today_visitors: daily_history[0].visitors,
      total_visitors: toInt(totalRaw),
      daily_history,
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
