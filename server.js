
const express = require('express');
const cors = require('cors');
const cron = require('node-cron');
const axios = require('axios');
const cheerio = require('cheerio');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

// ─── Server configuration ──────────────────────
app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: '1mb' }));

// ─── Cache configuration ───────────────────────
const CACHE_DIR = path.join(__dirname, 'cache');
const CACHE_FILE = path.join(CACHE_DIR, 'bulls.json');
const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;

let memCache = null;
let isLoading = false;
let isSyncing = false;
let lastSyncError = null;
let syncPromise = null;

function ensureCacheDir() {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
}

// ─── Safe disk cache ───────────────────────────
function loadFromDisk() {
  try {
    if (!fs.existsSync(CACHE_FILE)) return null;

    const raw = fs.readFileSync(CACHE_FILE, 'utf8');
    const data = JSON.parse(raw);

    if (!Array.isArray(data.bulls)) return null;

    return {
      bulls: data.bulls,
      savedAt: Number(data.savedAt) || Date.now()
    };
  } catch (error) {
    console.error('[CACHE LOAD ERROR]', error.message);
    return null;
  }
}

function saveToDisk(bulls) {
  try {
    ensureCacheDir();

    const tempFile = CACHE_FILE + '.tmp';

    fs.writeFileSync(
      tempFile,
      JSON.stringify({
        bulls,
        savedAt: Date.now()
      }),
      'utf8'
    );

    fs.renameSync(tempFile, CACHE_FILE);

    console.log(`[CACHE] Saved ${bulls.length} records`);
    return true;
  } catch (error) {
    console.error('[CACHE SAVE ERROR]', error.message);
    return false;
  }
}

// Load existing cache BEFORE accepting requests.
memCache = loadFromDisk();

if (memCache) {
  console.log(
    `[CACHE] Restored ${memCache.bulls.length} records`
  );
} else {
  console.log('[CACHE] No existing cache found');
}

// ─── Scraper configuration ─────────────────────
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (compatible; HerdMateBot/1.0)',
  'Accept': 'text/html,application/xhtml+xml'
};

const URLS = {
  holstein:
    'https://www.stgen.com/sire-directory/dairy-proof.aspx?proof=usa&code=holstein&language=english&title=dairy-cattle',

  jersey:
    'https://www.stgen.com/sire-directory/dairy-proof.aspx?proof=usa&code=jersey&language=english&title=dairy-cattle'
};

function cleanNum(value) {
  if (!value) return null;

  const number = parseFloat(
    String(value).replace(/[^\d.-]/g, '')
  );

  return Number.isFinite(number) ? number : null;
}

function parseRow($, row, breed) {
  const td = $(row).find('td');

  // Existing column mapping requires at least 15 cells.
  if (td.length < 15) return null;

  const cell = (index) => {
    return $(td[index]).text().trim();
  };

  const name = cell(1);

  if (
    !name ||
    name.toLowerCase() === 'name'
  ) {
    return null;
  }

  return {
    name,
    milk: cleanNum(cell(4)),
    fat: cleanNum(cell(5)),
    protein: cleanNum(cell(7)),
    tpi: cleanNum(cell(14)),
    breed,
    updated_at: new Date().toISOString()
  };
}

// ─── Scrape one breed ──────────────────────────
async function scrapeBreed(breed) {
  const response = await axios.get(URLS[breed], {
    headers: HEADERS,
    timeout: 25000,
    maxRedirects: 5
  });

  if (response.status !== 200) {
    throw new Error(
      `${breed}: HTTP ${response.status}`
    );
  }

  const $ = cheerio.load(response.data);
  const bulls = [];

  $('table tr').each((index, row) => {
    const bull = parseRow($, row, breed);

    if (bull) bulls.push(bull);
  });

  if (bulls.length === 0) {
    throw new Error(
      `${breed}: No records found. Website layout may have changed.`
    );
  }

  console.log(`[SCRAPER] ${breed}: ${bulls.length} records`);

  return bulls;
}

// ─── Scrape all breeds ─────────────────────────
async function scrapeAll() {
  const results = await Promise.allSettled([
    scrapeBreed('holstein'),
    scrapeBreed('jersey')
  ]);

  const failed = results.filter(
    result => result.status === 'rejected'
  );

  if (failed.length > 0) {
    throw new Error(
      failed.map(result => result.reason.message).join(' | ')
    );
  }

  return results.flatMap(result => result.value);
}

// ─── Synchronization engine ────────────────────
async function runSync() {
  if (syncPromise) {
    return syncPromise;
  }

  syncPromise = (async () => {
    isSyncing = true;
    isLoading = !memCache;
    lastSyncError = null;

    console.log('[SYNC] Started');

    try {
      const bulls = await scrapeAll();

      if (!bulls.length) {
        throw new Error('Scraper returned no records');
      }

      const newCache = {
        bulls,
        savedAt: Date.now()
      };

      // Update memory only after a complete successful scrape.
      memCache = newCache;
      saveToDisk(bulls);

      console.log(`[SYNC] Success: ${bulls.length} records`);

      return {
        success: true,
        count: bulls.length
      };

    } catch (error) {
      lastSyncError = error.message;

      console.error('[SYNC ERROR]', error.message);

      // Never destroy the last valid catalog.
      return {
        success: false,
        error: error.message,
        usingPreviousCache: !!memCache
      };

    } finally {
      isSyncing = false;
      isLoading = false;
      syncPromise = null;
    }
  })();

  return syncPromise;
}

// ─── Initial background loading ────────────────
async function loadOrFetch() {
  if (
    memCache &&
    Date.now() - memCache.savedAt < ONE_WEEK_MS
  ) {
    console.log('[STARTUP] Valid cache available');
    return;
  }

  console.log('[STARTUP] Cache missing or expired');

  await runSync();
}

// ─── Weekly automatic synchronization ─────────
cron.schedule('0 2 * * 1', async () => {
  console.log('[CRON] Weekly synchronization');
  await runSync();
});

// ─── API: Status ───────────────────────────────
app.get('/api/status', (req, res) => {
  res.set('Cache-Control', 'no-store');

  res.json({
    ok: true,
    count: memCache?.bulls?.length || 0,
    updated: memCache
      ? new Date(memCache.savedAt).toISOString()
      : null,
    loading: isLoading,
    syncing: isSyncing,
    lastSyncError
  });
});

// ─── API: Get catalog ──────────────────────────
app.get('/api/bulls', (req, res) => {
  res.set('Cache-Control', 'no-store');

  // Always serve previously saved data, even if stale.
  if (memCache) {
    return res.json({
      ...memCache,
      loading: false,
      syncing: isSyncing,
      stale: Date.now() - memCache.savedAt >= ONE_WEEK_MS,
      lastSyncError
    });
  }

  // Return a valid loading response rather than HTTP 503.
  return res.status(200).json({
    bulls: [],
    savedAt: null,
    loading: true,
    syncing: isSyncing,
    lastSyncError
  });
});

// ─── API: Manual synchronization ───────────────
app.post('/api/sync', (req, res) => {
  res.status(202).json({
    success: true,
    message: 'Catalog synchronization accepted',
    syncing: true
  });

  // Continue in background.
  runSync().catch(error => {
    console.error('[BACKGROUND SYNC]', error.message);
  });
});

// ─── API: Health check ─────────────────────────
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'healthy',
    service: 'herdmate-backend',
    timestamp: new Date().toISOString()
  });
});

// ─── Error handler ─────────────────────────────
app.use((err, req, res, next) => {
  console.error('[API ERROR]', err.message);

  if (res.headersSent) return next(err);

  res.status(500).json({
    error: 'Internal server error'
  });
});

// ─── Start server immediately ──────────────────
const server = app.listen(PORT, '0.0.0.0', () => {
  console.log('================================');
  console.log('HerdMate Backend Started');
  console.log(`Port: ${PORT}`);
  console.log(`Cache records: ${memCache?.bulls?.length || 0}`);
  console.log('================================');

  // Fetch data AFTER the server is listening.
  loadOrFetch().catch(error => {
    console.error('[STARTUP FETCH ERROR]', error.message);
  });
});

// ─── Graceful shutdown ─────────────────────────
function shutdown() {
  console.log('[SERVER] Shutting down');

  server.close(() => {
    console.log('[SERVER] Closed');
    process.exit(0);
  });

  setTimeout(() => process.exit(1), 10000).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
