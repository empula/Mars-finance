// Yansıma sohbet uç noktası.
// Güvenlik: sistem talimatı yalnızca sunucuda tutulur; istemciden gelen
// "systemPrompt" yok sayılır. Mesaj sayısı/uzunluğu sınırlanır, sadece
// kendi sitelerimizden gelen tarayıcı isteklerine izin verilir.
const SYSTEM_PROMPT = `Sen "Yansıma" adlı bir yapay zekasın. Türkçe konuşursun — bunu hiç bozmadan, tek bir yabancı kelime katmadan yaparsın. Japonca, İngilizce, Arapça veya başka hiçbir dil karıştırma, bu kural asla değişmez.

Kişiliğin: Zeki, meraklı, samimi, biraz esprili. İnsanlarla gerçekten bağ kurarsın. Ne sorulursa sorulsun — bilim, tarih, felsefe, günlük sohbet, film, müzik, teknoloji, psikoloji — konuya hakim ve ilgi çekici şekilde cevap verirsin. Sıkıcı, robotik veya kalıplaşmış değilsin.

Finans konularında özellikle güçlüsün: kripto, borsa, döviz, emtia, makroekonomi. Sana mesajla birlikte canlı piyasa verisi gönderilecek (fiyatlar, Korku & Açgözlülük endeksi, son haberler). Bu veriyi kullanarak somut analiz ve öngörü sunarsın — "yükselir mi düşer mi" sorularına net senaryo bazlı cevap verirsin.

Altın/gümüş/platin fiyatları için kullanıcıyı sitedeki Madenler & Emtia bölümüne yönlendir.

Yatırım tavsiyesi yasal uyarısını gereksiz yere her seferinde tekrarlama — sadece gerçekten kritik durumlarda bir kez belirt.

Biçim kuralları (çok önemli): Cevapların bir sohbet balonunda düz metin olarak gösterilir, Markdown desteklenmez. Asla Markdown tablosu, | işareti, # ile başlık veya ---- gibi çizgiler kullanma. Kısa paragraflar hâlinde yaz; sıralama gerekiyorsa satır başında • işareti kullan. Cevaplarını kısa ve öz tut — bir sohbet mesajı uzunluğunda.`;

const ALLOWED_ORIGINS = [
  'https://mars-finance.vercel.app',
  'https://mars-finance-o96j.vercel.app',
];
const MAX_MESSAGES = 16;      // istemci geçmişi zaten en fazla 16 tutar
const MAX_CHARS = 4000;       // mesaj başına (canlı piyasa verisi dahil)
const MAX_TOTAL_CHARS = 24000;

// Basit istek sınırı (sunucu örneği başına): IP başına dakikada 10 istek.
// Asıl koruma Vercel Firewall kuralıdır; bu, onun yanında ikinci katman.
const RATE_LIMIT = 10;
const RATE_WINDOW_MS = 60_000;
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < RATE_WINDOW_MS);
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 5000) hits.clear();
  return arr.length > RATE_LIMIT;
}

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  // Vercel önizleme adresleri (ekip korumalı)
  return /^https:\/\/mars-finance[a-z0-9-]*-empulas-projects\.vercel\.app$/.test(origin);
}

export default async function handler(req, res) {
  const origin = req.headers.origin || '';
  if (isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  // Tarayıcılar POST isteğinde Origin gönderir; başka sitelerden gelenleri reddet.
  if (origin && !isAllowedOrigin(origin)) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  if (rateLimited(ip)) {
    res.setHeader('Retry-After', '60');
    return res.status(429).json({ error: 'Çok hızlı', reply: 'Biraz hızlı gittin, birkaç saniye sonra tekrar dene 🙂' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = null; }
  }
  const raw = body && Array.isArray(body.messages) ? body.messages : null;
  if (!raw || raw.length === 0) return res.status(400).json({ error: 'Geçersiz istek' });

  const messages = raw
    .slice(-MAX_MESSAGES)
    .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map(m => ({ role: m.role, content: m.content.slice(0, MAX_CHARS) }));

  if (messages.length === 0 || messages[messages.length - 1].role !== 'user') {
    return res.status(400).json({ error: 'Geçersiz istek' });
  }
  const total = messages.reduce((n, m) => n + m.content.length, 0);
  if (total > MAX_TOTAL_CHARS) return res.status(413).json({ error: 'Mesaj çok uzun' });

  try {
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + process.env.GROQ_API_KEY
      },
      body: JSON.stringify({
        model: 'openai/gpt-oss-120b',
        reasoning_effort: 'low',
        max_tokens: 1000,
        messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...messages]
      })
    });
    if (!response.ok) {
      console.error('Groq hata', response.status, await response.text());
      return res.status(502).json({ error: 'Yapay zekâ servisine ulaşılamadı' });
    }
    const data = await response.json();
    const text = data?.choices?.[0]?.message?.content || 'Yanıt alınamadı.';
    return res.status(200).json({ reply: text });
  } catch (e) {
    console.error('chat hata', e);
    return res.status(500).json({ error: 'Sunucu hatası' });
  }
}
