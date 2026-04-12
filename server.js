const express = require('express');
const cors    = require('cors');
const cron    = require('node-cron');
const axios   = require('axios');
const cheerio = require('cheerio');
const fs      = require('fs');
const path    = require('path');

const app  = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.set('trust proxy', 1);

// ─── Cache ─────────────────────────────────────
const CACHE_FILE  = path.join(__dirname, 'cache', 'bulls.json');
const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
let memCache = null;

function ensureCacheDir() {
  const dir = path.dirname(CACHE_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function saveToDisk(bulls) {
  try {
    ensureCacheDir();
    fs.writeFileSync(CACHE_FILE, JSON.stringify({
      bulls,
      savedAt: Date.now()
    }));
    console.log(`[cache] Saved ${bulls.length} bulls`);
  } catch (e) {
    console.warn('[cache error]', e.message);
  }
}

function loadFromDisk() {
  try {
    if (!fs.existsSync(CACHE_FILE)) return null;
    return JSON.parse(fs.readFileSync(CACHE_FILE));
  } catch {
    return null;
  }
}

// ─── Scraper ───────────────────────────────────
const HEADERS = {
  'User-Agent': 'Mozilla/5.0',
};

const URLS = {
  holstein: 'https://www.stgen.com/sire-directory/dairy-proof.aspx?proof=usa&code=holstein&language=english&title=dairy-cattle',
  jersey:   'https://www.stgen.com/sire-directory/dairy-proof.aspx?proof=usa&code=jersey&language=english&title=dairy-cattle',
};

function cleanNum(s) {
  const v = parseFloat((s || '').replace(/[^\d.-]/g, ''));
  return isNaN(v) ? null : v;
}

function parseRow($, row, breed) {
  const td = $(row).find('td');
  if (td.length < 5) return null;

  const text = (i) => $(td[i]).text().trim();
  const name = text(1);

  if (!name || name.toLowerCase() === 'name') return null;

  return {
    name,
    milk: cleanNum(text(4)),
    fat: cleanNum(text(5)),
    protein: cleanNum(text(7)),
    tpi: cleanNum(text(14)),
    breed,
    updated_at: new Date().toISOString(),
  };
}

async function scrapeBreed(breed) {
  try {
    const res = await axios.get(URLS[breed], { headers: HEADERS, timeout: 20000 });
    const $ = cheerio.load(res.data);
    const bulls = [];

    $('table tr').each((i, row) => {
      if (i === 0) return;
      const b = parseRow($, row, breed);
      if (b) bulls.push(b);
    });

    console.log(`${breed}: ${bulls.length}`);
    return bulls;

  } catch (e) {
    console.error(`scrape error (${breed})`, e.message);
    return [];
  }
}

async function scrapeAll() {
  const [h, j] = await Promise.all([
    scrapeBreed('holstein'),
    scrapeBreed('jersey')
  ]);
  return [...h, ...j];
}

// ─── Load or Fetch ─────────────────────────────
async function loadOrFetch() {
  const disk = loadFromDisk();

  if (disk && (Date.now() - disk.savedAt < ONE_WEEK_MS)) {
    memCache = disk;
    console.log('Loaded from cache');
    return;
  }

  try {
    const bulls = await scrapeAll();
    if (bulls.length > 0) {
      memCache = { bulls, savedAt: Date.now() };
      saveToDisk(bulls);
    }
  } catch (e) {
    console.error('startup error', e.message);
  }
}

// ─── Weekly Sync ───────────────────────────────
cron.schedule('0 2 * * 1', async () => {
  console.log('Weekly sync...');
  const bulls = await scrapeAll();
  if (bulls.length > 0) {
    memCache = { bulls, savedAt: Date.now() };
    saveToDisk(bulls);
  }
});

// ─── Routes ────────────────────────────────────

// STATUS
app.get('/api/status', (req, res) => {
  res.json({
    ok: true,
    count: memCache?.bulls?.length || 0,
    updated: memCache ? new Date(memCache.savedAt) : null
  });
});

// GET BULLS
app.get('/api/bulls', (req, res) => {
  if (!memCache) {
    return res.status(503).json({ error: 'Data loading' });
  }

  res.json(memCache);
});

// MANUAL SYNC
app.post('/api/sync', async (req, res) => {
  res.json({ message: 'Sync started' });

  try {
    const bulls = await scrapeAll();
    if (bulls.length > 0) {
      memCache = { bulls, savedAt: Date.now() };
      saveToDisk(bulls);
    }
  } catch (e) {
    console.error('manual sync error', e.message);
  }
});

// ─── Start Server ─────────────────────────────
loadOrFetch().then(() => {
  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });
});