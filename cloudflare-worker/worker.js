export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
        },
      });
    }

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
