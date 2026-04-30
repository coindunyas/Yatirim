require("dotenv").config();

const express = require("express");
const cors = require("cors");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static("public"));

function safeNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 160)}`);
  }
  return res.json();
}

function scoreCrypto(t) {
  const last = safeNumber(t.lastPrice);
  const high = safeNumber(t.highPrice);
  const low = safeNumber(t.lowPrice);
  const change = safeNumber(t.priceChangePercent);
  const volume = safeNumber(t.quoteVolume);
  const pos = high - low > 0 ? (last - low) / (high - low) : 0.5;

  const volumeScore = Math.min(Math.log10(Math.max(volume, 1)) * 8, 70);
  const changeScore = Math.max(Math.min(change * 2.2, 55), -30);
  const posScore = pos * 35;
  const overheatPenalty = change > 18 && pos > 0.88 ? 22 : 0;

  return Math.round(volumeScore + changeScore + posScore - overheatPenalty);
}

function cryptoSignal(t, risk = "aggressive") {
  const last = safeNumber(t.lastPrice);
  const high = safeNumber(t.highPrice);
  const low = safeNumber(t.lowPrice);
  const change = safeNumber(t.priceChangePercent);
  const volume = safeNumber(t.quoteVolume);
  const pos = high - low > 0 ? (last - low) / (high - low) : 0.5;
  const score = scoreCrypto(t);

  const settings = {
    normal: { stop: 0.95, tp1: 1.05, tp2: 1.10, minChange: 4, minPos: 0.60 },
    aggressive: { stop: 0.93, tp1: 1.08, tp2: 1.15, minChange: 6, minPos: 0.65 },
    crazy: { stop: 0.94, tp1: 1.10, tp2: 1.20, minChange: 8, minPos: 0.68 }
  }[risk] || { stop: 0.93, tp1: 1.08, tp2: 1.15, minChange: 6, minPos: 0.65 };

  let action = "BEKLE";
  let reason = "Net kırılım yok. Limit emirle izlemek daha güvenli.";

  if (change < -5) {
    action = "UZAK DUR";
    reason = "Günlük momentum zayıf.";
  } else if (change > 18 && pos > 0.88) {
    action = "RİSKLİ";
    reason = "Çok yükselmiş, kovalamak riskli.";
  } else if (change >= settings.minChange && pos >= settings.minPos && volume > 5_000_000) {
    action = "GİRİŞ ADAYI";
    reason = "Momentum ve hacim uygun.";
  } else if (change >= 3 && volume > 3_000_000) {
    action = "İZLE";
    reason = "Hareket var, teyit beklenebilir.";
  }

  const buyLimit = change > 8 || pos > 0.75 ? Math.min(last * 0.985, high * 0.965) : last;

  return {
    action,
    reason,
    score,
    buyLimit,
    take1: buyLimit * settings.tp1,
    take2: buyLimit * settings.tp2,
    stop: buyLimit * settings.stop
  };
}

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    service: "yatirim-paneli-pro",
    time: new Date().toISOString()
  });
});

app.get("/api/crypto", async (req, res) => {
  try {
    const risk = String(req.query.risk || "aggressive");
    const symbol = String(req.query.symbol || "").trim().toUpperCase();
    const amount = safeNumber(req.query.amount, 1000);

    let rows;

    if (symbol) {
      const data = await fetchJson(`https://api.binance.com/api/v3/ticker/24hr?symbol=${encodeURIComponent(symbol)}`);
      rows = [data];
    } else {
      const all = await fetchJson("https://api.binance.com/api/v3/ticker/24hr");
      const count = risk === "crazy" ? 2 : 3;
      rows = all
        .filter((x) => String(x.symbol).endsWith("TRY") && safeNumber(x.quoteVolume) > 1_000_000)
        .sort((a, b) => scoreCrypto(b) - scoreCrypto(a))
        .slice(0, count);
    }

    const weights = rows.length === 2 ? [0.6, 0.4] : risk === "normal" ? [0.4, 0.35, 0.25] : [0.5, 0.3, 0.2];

    const result = rows.map((row, index) => ({
      symbol: row.symbol,
      lastPrice: safeNumber(row.lastPrice),
      changePercent: safeNumber(row.priceChangePercent),
      highPrice: safeNumber(row.highPrice),
      lowPrice: safeNumber(row.lowPrice),
      quoteVolume: safeNumber(row.quoteVolume),
      allocatedAmount: amount * (weights[index] || 1),
      signal: cryptoSignal(row, risk)
    }));

    res.json({ ok: true, source: "binance", data: result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/bist", async (req, res) => {
  // Canlı BIST verisi için lisanslı API gerekir.
  // BIST_API_URL ve BIST_API_KEY girilirse bu bölümü kendi sağlayıcına göre düzenleyebilirsin.
  const symbols = String(req.query.symbols || "THYAO,ASELS,KCHOL,SISE,TUPRS,BIMAS,EREGL")
    .split(",")
    .map((x) => x.trim().toUpperCase())
    .filter(Boolean);

  const amount = safeNumber(req.query.amount, 1000);

  if (process.env.BIST_API_URL && process.env.BIST_API_KEY) {
    return res.status(501).json({
      ok: false,
      error: "BIST_API_URL/BIST_API_KEY tanımlı, fakat sağlayıcı formatı bilinmediği için adaptör yazılmalı."
    });
  }

  const basePrices = {
    THYAO: 290,
    ASELS: 150,
    KCHOL: 180,
    SISE: 45,
    TUPRS: 160,
    BIMAS: 520,
    EREGL: 27
  };

  const data = symbols.slice(0, 7).map((symbol, index) => {
    const base = basePrices[symbol] || 100 + index * 10;
    const seed = (symbol.charCodeAt(0) + symbol.charCodeAt(symbol.length - 1)) % 11;
    const change = seed - 3.5;
    const last = base * (1 + change / 100);
    const limitBuy = last * 0.99;
    return {
      symbol,
      lastPrice: last,
      changePercent: change,
      allocatedAmount: amount * ([0.45, 0.35, 0.2][index] || 0.1),
      signal: {
        action: change > 3 ? "GİRİŞ ADAYI" : change > 0 ? "İZLE" : "BEKLE",
        reason: "Demo veri. Canlı kullanım için lisanslı BIST API bağlanmalı.",
        score: Math.round(55 + seed * 3),
        buyLimit: limitBuy,
        take1: limitBuy * 1.04,
        take2: limitBuy * 1.08,
        stop: limitBuy * 0.96
      }
    };
  }).sort((a, b) => b.signal.score - a.signal.score).slice(0, 3);

  res.json({ ok: true, source: "demo-bist", data });
});

app.get("/api/fon", async (req, res) => {
  const symbols = String(req.query.symbols || "AFT,YAY,MAC,IIH,TI2,NNF")
    .split(",")
    .map((x) => x.trim().toUpperCase())
    .filter(Boolean);

  const risk = String(req.query.risk || "mid");
  const amount = safeNumber(req.query.amount, 1000);

  if (process.env.FON_API_URL && process.env.FON_API_KEY) {
    return res.status(501).json({
      ok: false,
      error: "FON_API_URL/FON_API_KEY tanımlı, fakat sağlayıcı formatı bilinmediği için adaptör yazılmalı."
    });
  }

  const weights = risk === "low" ? [0.45, 0.30, 0.15, 0.10] : risk === "high" ? [0.50, 0.25, 0.15, 0.10] : [0.35, 0.30, 0.20, 0.15];

  const data = symbols.slice(0, 4).map((symbol, index) => ({
    symbol,
    allocatedAmount: amount * (weights[index] || 0.1),
    weight: weights[index] || 0.1,
    horizon: "30+ gün",
    risk,
    action: "FON ADAYI",
    reason: "Demo veri. Canlı kullanım için TEFAS/API adaptörü bağlanmalı."
  }));

  res.json({ ok: true, source: "demo-fund", data });
});

app.post("/api/ipo", (req, res) => {
  const { name = "Yeni Halka Arz", sector = "Belirtilmedi", distribution = "equal", size = "mid" } = req.body || {};

  let score = 50;
  if (distribution === "equal") score += 20;
  else score += 5;

  if (size === "small") score += 15;
  else if (size === "mid") score += 8;

  if (String(sector).toLowerCase().includes("teknoloji")) score += 10;
  if (String(sector).toLowerCase().includes("enerji")) score += 7;

  const decision = score >= 75 ? "KATIL" : score >= 60 ? "AZ TUTARLA KATIL" : "RİSKLİ / PAS GEÇ";

  res.json({
    ok: true,
    data: {
      name,
      sector,
      distribution,
      size,
      score,
      decision,
      holdPlan: "1-3 tavan sonrası takip",
      note: "İzahname, borçluluk, fiyat/kazanç ve piyasa koşulları ayrıca incelenmelidir."
    }
  });
});

app.listen(PORT, () => {
  console.log(`Yatirim Paneli PRO running on port ${PORT}`);
});
