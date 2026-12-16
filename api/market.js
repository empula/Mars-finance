export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=120');

  try {
    return await buildResponse(res);
  } catch(e) {
    // Beklenmeyen bir hata tüm endpoint'i 500'e düşürmesin diye ok:false
    // ile döneriz - frontend bunu görünce kendi simülasyonuna geçer (en
    // azından ekran donuk kalmaz), gerçek veri geldiğinde onu kullanır.
    return res.status(200).json({
      ok:false, ts:new Date().toISOString(), error: String(e && e.message || e),
      forex:{}, crypto:{},
      metals:{},
      fearIndex:{value:null,label:null,timestamp:null,history:[]}, vix:null,
      cryptoRank:[], stocks:[], news:[],
    });
  }
}

async function buildResponse(res) {
  // Tek bir dış çağrının patlaması ya da asılı kalması tüm endpoint'i
  // 500'e düşürmesin diye safe() ASLA reject etmez, hep null döner.
  const safe = async (url, timeoutMs) => {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(()=>ctrl.abort(), timeoutMs || 8000);
      try {
        // Bazı ücretsiz API'ler User-Agent'sız/generic sunucu isteklerini
        // bot sanıp 403 ile reddediyor - tarayıcı benzeri bir UA gönderiyoruz.
        const r = await fetch(url, {
          signal: ctrl.signal,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            'Accept': 'application/json',
          },
        });
        return await r.json();
      } finally { clearTimeout(t); }
    } catch(e) { return null; }
  };
  // RSS gibi JSON olmayan yanıtlar için: metni döndürür, hata olursa null.
  const safeText = async (url, timeoutMs) => {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(()=>ctrl.abort(), timeoutMs || 6000);
      try {
        const r = await fetch(url, { signal: ctrl.signal, headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          'Accept': 'application/rss+xml, application/xml, text/xml, */*',
        }});
        return r.ok ? await r.text() : null;
      } finally { clearTimeout(t); }
    } catch(e) { return null; }
  };
  // Bir kaynak sırayla dener, ilk geçerli (rates alanı dolu) yanıtı döner.
  const safeChain = async (urls) => {
    for (const url of urls) {
      const d = await safe(url);
      if (d?.rates) return d;
    }
    return null;
  };

  // Yahoo Finance: döviz ve madenler için 7 günlük saatlik seri ve günlük
  // değişim. Resmi olmayan bir uç nokta; yanıt vermezse kartlar eski
  // davranışa döner (fiyat diğer kaynaktan, grafik oturumda oluşur).
  const YAHOO = {
    usd:'USDTRY=X', eur:'EURTRY=X', gbp:'GBPTRY=X', jpy:'JPYTRY=X', chf:'CHFTRY=X',
    cad:'CADTRY=X', aud:'AUDTRY=X', gold:'GC=F', silver:'SI=F', platinum:'PL=F', copper:'HG=F',
  };
  const yahooP = Promise.all(Object.entries(YAHOO).map(async ([k, sym]) => {
    const d = await safe('https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(sym) + '?range=7d&interval=1h');
    return [k, parseYahoo(d)];
  })).then(Object.fromEntries);

  // VIX (hisse piyasası "korku endeksi"), son 1 yılın günlük kapanışları.
  // Haberler: anahtarsız RSS akışları (CryptoCompare artık boş dönüyor).
  const rssP = Promise.all(RSS_FEEDS.map(async f => parseRss(await safeText(f.url), f)));

  const vixP = safe('https://query1.finance.yahoo.com/v8/finance/chart/%5EVIX?range=1y&interval=1d').then(parseVix);

  // Dünyanın en değerli şirketleri: canlı fiyat × dolaşımdaki hisse sayısı.
  // Yahoo'nun piyasa değeri veren uç noktası oturum istiyor, bu yüzden hisse
  // sayısı burada tutulur (SHARES_AS_OF tarihindeki yaklaşık değer) ve o
  // tarihten sonraki bölünmeler Yahoo'nun split olaylarıyla düzeltilir.
  const stocksP = Promise.all(STOCKS.map(async ([sym, name, shares]) => {
    const d = await safe('https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(sym)
      + '?period1=' + SHARES_AS_OF + '&period2=' + Math.floor(Date.now() / 1000) + '&interval=1d&events=split');
    return parseStock(d, sym, name, shares);
  })).then(a => a.filter(Boolean).sort((x, y) => y.mcap - x.mcap));

  const [fx, cg, cgTop, fear, goldR, silverR, platR, copperR, newsR] = await Promise.all([
    // api.exchangerate-api.com/v4 (anahtarsız) ücretsiz kullanıcılar için
    // durağan/bayat veri döndürmeye başladı; open.er-api.com resmi halefi.
    safeChain(['https://open.er-api.com/v6/latest/USD','https://api.exchangerate-api.com/v4/latest/USD']),
    safe('https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum,solana,avalanche-2,ripple,chainlink&vs_currencies=usd&include_24hr_change=true&include_market_cap=true'),
    safe('https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=50&page=1&sparkline=true&price_change_percentage=24h'),
    safe('https://api.alternative.me/fng/?limit=366'),
    safe('https://api.gold-api.com/price/XAU'),
    safe('https://api.gold-api.com/price/XAG'),
    safe('https://api.gold-api.com/price/XPT'),
    safe('https://api.gold-api.com/price/HG'), // bakır: gold-api'de kodu HG (XCU yok)
    safe('https://min-api.cryptocompare.com/data/v2/news/?lang=EN&limit=30&sortOrder=latest'),
  ]);

  const yahoo = await yahooP;
  const vix = await vixP;
  const stocks = await stocksP;

  let forex = {};
  try {
    const r = fx?.rates;
    const u = r?.TRY;
    if(typeof u === 'number') {
      forex = {
        usd: {price: parseFloat(u.toFixed(2))},
        eur: {price: parseFloat((u/r.EUR).toFixed(2))},
        gbp: {price: parseFloat((u/r.GBP).toFixed(2))},
        jpy: {price: parseFloat((u/r.JPY).toFixed(2))},
        chf: {price: parseFloat((u/r.CHF).toFixed(2))},
        cad: {price: parseFloat((u/r.CAD).toFixed(2))},
        aud: {price: parseFloat((u/r.AUD).toFixed(2))},
        sar: {price: parseFloat((u/r.SAR).toFixed(2))},
      };
    }
  } catch(e) { /* forex boş kalır, frontend son bilinen değeri korur */ }
  // Yahoo verisi varsa: daha güncel fiyat, günlük değişim ve 7 günlük seri.
  for (const k of ['usd','eur','gbp','jpy','chf','cad','aud']) {
    const y = yahoo[k];
    if (!y) continue;
    forex[k] = { price: Number(y.price.toFixed(k === 'jpy' ? 4 : 2)), chg: y.chg, spark: y.spark };
  }
  // Suudi riyali dolara 3,75 ile sabitlidir; Yahoo'da SAR/TRY yok, dolardan türetilir.
  if (yahoo.usd) {
    forex.sar = {
      price: Number((yahoo.usd.price / 3.75).toFixed(2)), chg: yahoo.usd.chg,
      spark: yahoo.usd.spark.map(v => Number((v / 3.75).toPrecision(6))),
    };
  }

  // Her bölüm kendi try/catch'i içinde - biri (ör. rate-limit'e takılıp
  // dizi yerine hata nesnesi dönen bir kaynak) patlarsa diğerlerinin
  // topladığı veri çöpe gitmesin.
  // Kartlardaki mini grafik için 7 günlük saatlik seri (CoinGecko sparkline),
  // 4 saatte bir noktaya inceltilir. Yalnızca kartlardaki coin'ler için gönderilir.
  const sparkOf = (id) => {
    if(!Array.isArray(cgTop)) return undefined;
    const c = cgTop.find(x => x.id === id);
    const arr = c?.sparkline_in_7d?.price;
    if(!Array.isArray(arr) || arr.length < 2) return undefined;
    return arr.filter((v,i) => i % 4 === 0 && typeof v === 'number' && isFinite(v))
              .map(v => Number(v.toPrecision(6)));
  };
  let crypto = {};
  try {
    if(cg && typeof cg === 'object') {
      crypto = {
        btc:{price:cg.bitcoin?.usd, chg:cg.bitcoin?.usd_24h_change, mcap:cg.bitcoin?.usd_market_cap, spark:sparkOf('bitcoin')},
        eth:{price:cg.ethereum?.usd, chg:cg.ethereum?.usd_24h_change, mcap:cg.ethereum?.usd_market_cap, spark:sparkOf('ethereum')},
        sol:{price:cg.solana?.usd, chg:cg.solana?.usd_24h_change, mcap:cg.solana?.usd_market_cap, spark:sparkOf('solana')},
        xrp:{price:cg.ripple?.usd, chg:cg.ripple?.usd_24h_change, mcap:cg.ripple?.usd_market_cap, spark:sparkOf('ripple')},
        avax:{price:cg['avalanche-2']?.usd, chg:cg['avalanche-2']?.usd_24h_change, mcap:cg['avalanche-2']?.usd_market_cap, spark:sparkOf('avalanche-2')},
        link:{price:cg.chainlink?.usd, chg:cg.chainlink?.usd_24h_change, mcap:cg.chainlink?.usd_market_cap, spark:sparkOf('chainlink')},
      };
    }
  } catch(e) { /* crypto boş kalır */ }

  // gold-api.com anahtar gerektirmez ama garantili SLA sunmaz. Servis yanıt
  // vermezse o maden gönderilmez; arayüz uydurma fiyat yerine '—' gösterir.
  const parsePrice = (obj) => {
    if(!obj) return null;
    const v = obj.price ?? obj.rate ?? obj.value ?? obj.ask ?? obj.bid;
    return typeof v === 'number' && isFinite(v) && v > 0 ? v : null;
  };
  // Fiyat gold-api'nin spot fiyatı; değişim ve grafik Yahoo'daki vadeli
  // kontrattan (GC/SI/PL/HG=F). Spot yoksa vadeli fiyat kullanılır.
  const metals = {};
  [['gold',goldR],['silver',silverR],['platinum',platR],['copper',copperR]].forEach(([k,r])=>{
    const v = parsePrice(r);
    const y = yahoo[k];
    const price = v ?? y?.price;
    if(price == null) return;
    metals[k] = { price, chg: y?.chg ?? null, spark: y?.spark };
  });

  // Haberler: RSS akışları + (yanıt verirse) CryptoCompare; başlığa göre
  // kategori, aynı başlık tekrar edilmez, en yeni 40 haber.
  let news = [];
  try {
    const items = (await rssP).flat();
    if (Array.isArray(newsR?.Data)) {
      for (const a of newsR.Data.slice(0, 30)) {
        if (a.title && a.url) items.push({ title: a.title, url: a.url, ts: a.published_on,
          source: a.source_info?.name || a.source || 'CryptoCompare', cat: 'crypto', tags: a.tags || '' });
      }
    }
    const seen = new Set();
    news = items
      .filter(a => a.title && /^https?:\/\//.test(a.url) && a.ts)
      .sort((x, y) => y.ts - x.ts)
      .filter(a => { const k = a.title.toLowerCase().slice(0, 80); if (seen.has(k)) return false; seen.add(k); return true; })
      .slice(0, 40)
      .map(a => {
        const cat = a.cat === 'crypto' ? 'crypto' : newsCat(a.title + ' ' + (a.tags || ''), a.cat);
        return { cat, ico: NEWS_ICO[cat], title: a.title, source: a.source, url: a.url, ts: a.ts };
      });
  } catch(e) { /* news boş kalır */ }

  // API başarısız olursa value:null döner - sahte "50 Nötr" göstermeyiz,
  // frontend bunu "veri yok" sayıp mevcut/simüle değeri korur.
  const fngData = fear?.data || [];
  const yearAgo = fngData[365];
  const fearIndex = fngData.length ? {
    value: parseInt(fngData[0].value),
    label: fngData[0].value_classification || null,
    timestamp: fngData[0].timestamp,
    // history[0] bugün, [1] dün, [7] bir hafta, [29] yaklaşık bir ay önce.
    yearAgo: yearAgo ? {value:parseInt(yearAgo.value), label:yearAgo.value_classification, timestamp:yearAgo.timestamp} : null,
    history: fngData.slice(0,30).map(d=>({
      value:parseInt(d.value),
      label:d.value_classification,
      timestamp:d.timestamp
    })),
  } : { value: null, label: null, timestamp: null, history: [] };

  // CoinGecko rate-limit'e takılırsa dizi yerine hata nesnesi dönebilir.
  let cryptoRank = [];
  try {
    if(Array.isArray(cgTop)) {
      cryptoRank = cgTop.map((coin,i)=>({
        rank:coin.market_cap_rank||i+1,
        id:coin.id,
        symbol:coin.symbol?.toUpperCase(),
        name:coin.name,
        price:coin.current_price,
        mcap:coin.market_cap,
        chg24:coin.price_change_percentage_24h,
      }));
    }
  } catch(e) { /* cryptoRank boş kalır */ }

  return res.status(200).json({
    ok:true,
    ts:new Date().toISOString(),
    forex, crypto, metals, fearIndex, vix, cryptoRank, stocks, news,
    // Hangi dış kaynağın yanıt verdiğini gösterir - tanı amaçlı, arayüzde kullanılmaz.
    _sources: {
      forex: Object.keys(forex).length>0, crypto: Object.keys(crypto).length>0,
      cryptoRank: cryptoRank.length>0, fear: fngData.length>0,
      gold: parsePrice(goldR)!=null, silver: parsePrice(silverR)!=null,
      platinum: parsePrice(platR)!=null, copper: parsePrice(copperR)!=null,
      news: news.length>0,
      yahoo: Object.keys(yahoo).filter(k => yahoo[k]),
      vix: vix != null,
      stocks: stocks.length,
    },
  });
}

// [Yahoo sembolü, ad, SHARES_AS_OF tarihindeki yaklaşık hisse sayısı].
// GOOGL: A+B+C sınıflarının toplamı. BRK-B: B hissesi eşdeğeri (1 A = 1500 B).
// TSM: ADR eşdeğeri (1 ADR = 5 adi hisse). 2222.SR: fiyat SAR, USD'ye çevrilir.
const SHARES_AS_OF = 1780272000; // 2026-06-01
const STOCKS = [
  ['AAPL', 'Apple', 14.7e9],
  ['MSFT', 'Microsoft', 7.43e9],
  ['NVDA', 'NVIDIA', 24.3e9],
  ['GOOGL', 'Alphabet', 12.1e9],
  ['AMZN', 'Amazon', 10.7e9],
  ['META', 'Meta', 2.51e9],
  ['AVGO', 'Broadcom', 4.72e9],
  ['TSLA', 'Tesla', 3.22e9],
  ['2222.SR', 'Saudi Aramco', 242e9],
  ['BRK-B', 'Berkshire Hathaway', 2.157e9],
  ['TSM', 'TSMC', 5.186e9],
  ['LLY', 'Eli Lilly', 0.897e9],
  ['JPM', 'JPMorgan', 2.75e9],
  ['WMT', 'Walmart', 7.98e9],
];
const SAR_PER_USD = 3.75; // sabit kur

function parseStock(d, sym, name, shares) {
  try {
    const r = d?.chart?.result?.[0];
    const m = r?.meta;
    const price = m?.regularMarketPrice;
    if (typeof price !== 'number' || !(price > 0)) return null;
    const closes = (r?.indicators?.quote?.[0]?.close || []).filter(v => typeof v === 'number' && isFinite(v));
    const prev = closes.length >= 2 ? closes[closes.length - 2] : null;
    const chg = prev > 0 ? (price / prev - 1) * 100 : null;
    let factor = 1;
    for (const sp of Object.values(r?.events?.splits || {})) {
      if (sp.numerator > 0 && sp.denominator > 0) factor *= sp.numerator / sp.denominator;
    }
    const usd = m.currency === 'SAR' ? price / SAR_PER_USD : price;
    if (m.currency !== 'USD' && m.currency !== 'SAR') return null;
    return { sym, name, price: usd, chg, mcap: usd * shares * factor };
  } catch (e) { return null; }
}

// Yahoo v8 chart yanıtından fiyat, günlük % değişim ve inceltilmiş seri çıkarır.
function parseYahoo(d) {
  try {
    const r = d?.chart?.result?.[0];
    const m = r?.meta;
    const closes = (r?.indicators?.quote?.[0]?.close || []).filter(v => typeof v === 'number' && isFinite(v));
    const price = m?.regularMarketPrice;
    if (typeof price !== 'number' || !(price > 0) || closes.length < 2) return null;
    const prev = m.previousClose ?? m.chartPreviousClose;
    const chg = typeof prev === 'number' && prev > 0 ? (price / prev - 1) * 100 : null;
    const step = Math.max(1, Math.floor(closes.length / 42));
    const spark = closes.filter((_, i) => i % step === 0).map(v => Number(v.toPrecision(6)));
    if (spark[spark.length - 1] !== closes[closes.length - 1]) spark.push(Number(closes[closes.length - 1].toPrecision(6)));
    return { price, chg, spark };
  } catch (e) { return null; }
}

// VIX: güncel değer, önceki kapanış / 1 hafta / 1 ay / 1 yıl önceki kapanışlar
// (işlem günü sayısıyla: 1, 5, 21 gün geri ve serinin başı) ve son 30 kapanış.
function parseVix(d) {
  try {
    const r = d?.chart?.result?.[0];
    const ts = r?.timestamp || [];
    const cl = r?.indicators?.quote?.[0]?.close || [];
    const pts = ts.map((t, i) => ({ ts: t, value: cl[i] }))
                  .filter(p => typeof p.value === 'number' && isFinite(p.value) && p.value > 0)
                  .map(p => ({ ts: p.ts, value: Math.round(p.value * 100) / 100 }));
    const live = r?.meta?.regularMarketPrice;
    if (pts.length < 23 || typeof live !== 'number') return null;
    const n = pts.length, at = (k) => pts[n - 1 - k] || null;
    return {
      value: Math.round(live * 100) / 100,
      ts: r.meta.regularMarketTime,
      ago: { d1: at(1), w1: at(5), m1: at(21), y1: pts[0] },
      history: pts.slice(-30).reverse(), // en yeniden eskiye
    };
  } catch (e) { return null; }
}

// Anahtarsız RSS akışları; cat: başlıktan kategori çıkmazsa kullanılacak varsayılan.
// Kripto akışlarının haberleri hep 'crypto' sayılır.
const RSS_FEEDS = [
  { url: 'https://www.coindesk.com/arc/outboundfeeds/rss/', source: 'CoinDesk', cat: 'crypto' },
  { url: 'https://cointelegraph.com/rss', source: 'Cointelegraph', cat: 'crypto' },
  { url: 'https://www.cnbc.com/id/100003114/device/rss/rss.html', source: 'CNBC', cat: 'markets' },
  { url: 'https://www.cnbc.com/id/20910258/device/rss/rss.html', source: 'CNBC', cat: 'eco' },
  { url: 'https://www.cnbc.com/id/19836768/device/rss/rss.html', source: 'CNBC', cat: 'energy' },
  { url: 'https://feeds.bbci.co.uk/news/world/rss.xml', source: 'BBC', cat: 'geo' },
];
const NEWS_ICO = { crypto:'₿', markets:'📊', eco:'🏦', geo:'🌍', energy:'⚡' };

function newsCat(t, fallback) {
  t = (t || '').toLowerCase();
  if (/bitcoin|crypto|ethereum|blockchain|stablecoin|\bbtc\b|\beth\b/.test(t)) return 'crypto';
  if (/oil|energy|opec|brent|wti|natural gas|fuel|crude/.test(t)) return 'energy';
  if (/\bwars?\b|iran|ukraine|russia|china|conflict|sanction|military|nato|israel|gaza/.test(t)) return 'geo';
  if (/\bfed\b|inflation|gdp|economy|interest rate|recession|employment|jobs report|cpi|tariff/.test(t)) return 'eco';
  if (/stock|nasdaq|s&p|dow|equit|bond|yield|earnings|shares/.test(t)) return 'markets';
  return fallback;
}

// Basit RSS 2.0 ayrıştırıcı (bağımlılıksız): <item> içinden başlık, bağlantı, tarih.
function parseRss(xml, feed) {
  if (typeof xml !== 'string' || !xml.includes('<item')) return [];
  const tag = (block, name) => {
    const m = block.match(new RegExp('<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + name + '>', 'i'));
    if (!m) return '';
    return m[1].replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, '$1').trim();
  };
  const decode = s => s
    .replace(/<[^>]+>/g, '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ').trim();
  const out = [];
  for (const block of xml.split(/<item[\s>]/i).slice(1, 26)) {
    const title = decode(tag(block, 'title'));
    let url = decode(tag(block, 'link'));
    if (!/^https?:\/\//.test(url)) url = decode(tag(block, 'guid'));
    const ts = Math.floor(Date.parse(tag(block, 'pubDate')) / 1000);
    if (title && /^https?:\/\//.test(url) && ts > 0) out.push({ title, url, ts, source: feed.source, cat: feed.cat });
  }
  return out;
}
