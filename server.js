const express = require('express');
const cors = require('cors');
const cron = require('node-cron');
const axios = require('axios');
const cheerio = require('cheerio');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_API_KEY = process.env.ADMIN_API_KEY || '';

// ─── Server configuration ──────────────────────
app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: '5mb' }));

// ─── Cache configuration ───────────────────────
const CACHE_DIR = path.join(__dirname, 'cache');
const CACHE_FILE = path.join(CACHE_DIR, 'bulls.json');
const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;

let memCache = null;
let isLoading = false;
let isSyncing = false;
let lastSyncError = null;
let lastSourceStatus = [];
let syncPromise = null;

function ensureCacheDir() {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
}

// ─── All Breeding Company Websites ─────────────
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Connection': 'close'
};

const SOURCES = [
  {
    id: 'stgen_holstein',
    company: 'STgenetics',
    breed: 'Holstein',
    url: 'https://www.stgen.com/sire-directory/dairy-proof.aspx?proof=usa&code=holstein&language=english&title=dairy-cattle',
    parser: 'stgen'
  },
  {
    id: 'stgen_jersey',
    company: 'STgenetics',
    breed: 'Jersey',
    url: 'https://www.stgen.com/sire-directory/dairy-proof.aspx?proof=usa&code=jersey&language=english&title=dairy-cattle',
    parser: 'stgen'
  },
  {
    id: 'wws',
    company: 'World Wide Sires',
    breed: 'Holstein',
    url: 'https://wwsires.com/',
    parser: 'generic_table'
  },
  {
    id: 'semex',
    company: 'Semex',
    breed: 'Holstein',
    url: 'https://www.semex.com/',
    parser: 'generic_table'
  },
  {
    id: 'genus_abs',
    company: 'Genus ABS',
    breed: 'Holstein',
    url: 'https://www.absglobal.com/in/',
    parser: 'generic_table'
  },
  {
    id: 'baif',
    company: 'BAIF',
    breed: 'Holstein',
    url: 'https://baif.org.in/',
    parser: 'generic_table'
  },
  {
    id: 'alamadhi',
    company: 'Alamadhi',
    breed: 'Holstein',
    url: 'https://alamadhisemenstation.com/',
    parser: 'generic_table'
  },
  {
    id: 'rahuri_nddb',
    company: 'Rahuri',
    breed: 'Holstein',
    url: 'https://www.nddb.coop/',
    parser: 'generic_table'
  },
  {
    id: 'sag_nddb',
    company: 'SAG / NDDB',
    breed: 'Holstein',
    url: 'https://www.sagbidaj.org/',
    parser: 'generic_table'
  },
  {
    id: 'select_sires',
    company: 'Select Sires',
    breed: 'Holstein',
    url: 'https://www.selectsires.com/',
    parser: 'generic_table'
  },
  {
    id: 'naab',
    company: 'NAAB',
    breed: 'Holstein',
    url: 'https://www.naab-css.org/',
    parser: 'generic_table'
  }
];

// ─── Strict bull quality validation ────────────
const UI_NOISE_PHRASES = [
  'calendar',
  'popup',
  'title and navigation',
  'smtwtfs',
  'cookie',
  'privacy policy',
  'terms of service',
  'sign in',
  'next page',
  'previous page',
  'select date',
  'open the ',
  'click here',
  'javascript'
];

function isPlausibleBullName(rawName) {
  if (typeof rawName !== 'string') return false;
  const trimmed = rawName.trim();
  if (trimmed.length < 2 || trimmed.length > 65) return false;
  if (/[\r\n\t<>]/.test(trimmed)) return false;
  const letters = (trimmed.match(/[A-Za-z]/g) || []).length;
  if (letters < 2) return false;
  const lower = trimmed.toLowerCase();
  if (UI_NOISE_PHRASES.some(phrase => lower.includes(phrase))) return false;
  if (['name', 'bull', 'sire', 'code', 'breed'].includes(lower)) return false;
  return true;
}

function isValidBull(bull) {
  if (!bull || typeof bull !== 'object') return false;
  if (!isPlausibleBullName(bull.name)) return false;

  const hasPedigreeOrCode = Boolean(
    bull.naabCode || bull.naab_code ||
    bull.inaphId || bull.inaph_id ||
    bull.tag ||
    bull.fatherName || bull.father_name ||
    bull.motherName || bull.mother_name ||
    bull.damYield || bull.dam_yield ||
    bull.sireDamYield || bull.sire_dam_yield
  );

  // Reject tiny calendar day numbers pretending to be TPI
  const tpi = Number(bull.tpi);
  if (Number.isFinite(tpi) && tpi > 0 && tpi < 50 && !hasPedigreeOrCode) {
    return false;
  }

  return true;
}

function cleanNum(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = parseFloat(String(value).replace(/[^\d.-]/g, ''));
  return Number.isFinite(number) ? number : null;
}

// ─── Safe disk cache ───────────────────────────
function loadFromDisk() {
  try {
    if (!fs.existsSync(CACHE_FILE)) return null;
    const raw = fs.readFileSync(CACHE_FILE, 'utf8');
    const data = JSON.parse(raw);
    if (!Array.isArray(data.bulls)) return null;

    const validBulls = data.bulls.filter(isValidBull);
    const dropped = data.bulls.length - validBulls.length;
    if (dropped > 0) {
      console.warn(`[CACHE] Dropped ${dropped} invalid/garbage record(s)`);
    }
    if (validBulls.length === 0) return null;

    return {
      bulls: validBulls,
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
      JSON.stringify({ bulls, savedAt: Date.now() }),
      'utf8'
    );
    fs.renameSync(tempFile, CACHE_FILE);
    console.log(`[CACHE] Saved ${bulls.length} valid records`);
    return true;
  } catch (error) {
    console.error('[CACHE SAVE ERROR]', error.message);
    return false;
  }
}

memCache = loadFromDisk();
if (memCache) {
  console.log(`[CACHE] Restored ${memCache.bulls.length} valid records`);
} else {
  console.log('[CACHE] No valid existing cache found');
}

// ─── Parsers ───────────────────────────────────
function parseStgenRow($, row, source) {
  if ($(row).closest('[class*="calendar" i], [id*="calendar" i], .RadCalendar, .ui-datepicker').length > 0) {
    return null;
  }
  const td = $(row).children('td');
  if (td.length < 15) return null;

  const cell = (index) => $(td[index]).text().replace(/\s+/g, ' ').trim();
  const bull = {
    name: cell(1),
    company: source.company,
    milk: cleanNum(cell(4)),
    fat: cleanNum(cell(5)),
    protein: cleanNum(cell(7)),
    tpi: cleanNum(cell(14)),
    breed: source.breed,
    sourceUrl: source.url,
    updated_at: new Date().toISOString()
  };

  return isValidBull(bull) ? bull : null;
}

function parseGenericTableRow($, row, source) {
  if ($(row).closest('[class*="calendar" i], [id*="calendar" i], .RadCalendar, .ui-datepicker').length > 0) {
    return null;
  }
  const td = $(row).children('td');
  if (td.length < 4) return null;

  const cells = td.map((_, el) => $(el).text().replace(/\s+/g, ' ').trim()).get();
  const naabRegex = /\b0?\d{1,3}(HO|JE|BS|GU|AY|MS|SW|GR)\d{3,6}\b/i;
  const naabMatch = cells.join(' ').match(naabRegex);

  // Only accept generic table rows that actually contain a real NAAB/sire code
  if (!naabMatch) return null;

  const candidateName = cells.find(c => isPlausibleBullName(c) && !naabRegex.test(c));
  if (!candidateName) return null;

  const bull = {
    name: candidateName,
    naabCode: naabMatch[0].toUpperCase(),
    company: source.company,
    breed: /\bJE\b/i.test(naabMatch[0]) ? 'Jersey' : source.breed,
    sourceUrl: source.url,
    updated_at: new Date().toISOString()
  };

  return isValidBull(bull) ? bull : null;
}

// ─── Scrape one source ─────────────────────────
async function scrapeSource(source) {
  const response = await axios.get(source.url, {
    headers: HEADERS,
    timeout: 20000,
    maxRedirects: 5,
    validateStatus: () => true
  });

  if (response.status !== 200) {
    throw new Error(`${source.company}: HTTP ${response.status}`);
  }

  const $ = cheerio.load(response.data);
  const bulls = [];

  $('table tr').each((_, row) => {
    const bull = source.parser === 'stgen'
      ? parseStgenRow($, row, source)
      : parseGenericTableRow($, row, source);
    if (bull) bulls.push(bull);
  });

  if (bulls.length === 0) {
    throw new Error(`${source.company}: No structured sire table found (page may be JS-rendered or need API/JSON feed)`);
  }

  console.log(`[SCRAPER] ${source.id}: ${bulls.length} valid records`);
  return bulls;
}

// ─── Scrape all companies in parallel ──────────
async function scrapeAll() {
  const settled = await Promise.allSettled(
    SOURCES.map(source => scrapeSource(source))
  );

  const validBulls = [];
  const warnings = [];
  const statuses = [];

  settled.forEach((result, i) => {
    const src = SOURCES[i];
    if (result.status === 'fulfilled') {
      validBulls.push(...result.value);
      statuses.push({
        id: src.id,
        company: src.company,
        url: src.url,
        status: 'ok',
        count: result.value.length,
        error: null
      });
    } else {
      const msg = result.reason?.message || 'Unknown error';
      warnings.push(msg);
      statuses.push({
        id: src.id,
        company: src.company,
        url: src.url,
        status: 'failed',
        count: 0,
        error: msg
      });
    }
  });

  lastSourceStatus = statuses;

  // Deduplicate by company + naabCode or name
  const seen = new Set();
  const deduped = validBulls.filter(b => {
    const key = `${(b.company || '').toLowerCase()}|${(b.naabCode || b.name || '').toLowerCase().replace(/[^a-z0-9]/g, '')}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  if (deduped.length === 0) {
    throw new Error(warnings.join(' | ') || 'No valid bull records found across all company sources');
  }

  return { bulls: deduped, warnings, statuses };
}

// ─── Synchronization engine ────────────────────
async function runSync() {
  if (syncPromise) return syncPromise;

  syncPromise = (async () => {
    isSyncing = true;
    isLoading = !memCache;
    lastSyncError = null;
    console.log(`[SYNC] Started across ${SOURCES.length} company sources`);

    try {
      const { bulls, warnings } = await scrapeAll();
      memCache = { bulls, savedAt: Date.now() };
      saveToDisk(bulls);
      lastSyncError = warnings.length > 0 ? warnings.join(' | ') : null;
      console.log(`[SYNC] Success: ${bulls.length} valid records`);
      return { success: true, count: bulls.length, warnings };
    } catch (error) {
      lastSyncError = error.message;
      console.error('[SYNC ERROR]', error.message);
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

async function loadOrFetch() {
  if (memCache && Date.now() - memCache.savedAt < ONE_WEEK_MS) {
    console.log('[STARTUP] Valid cache available');
    return;
  }
  console.log('[STARTUP] Cache missing or expired');
  await runSync();
}

cron.schedule('0 2 * * 1', async () => {
  console.log('[CRON] Weekly synchronization');
  await runSync();
});

// ─── Constant-time admin auth ──────────────────
function isAuthorizedAdmin(req) {
  if (!ADMIN_API_KEY) return false;
  const authHeader = req.get('authorization') || '';
  const token = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : (req.get('x-api-key') || '').trim();
  if (!token || token.length !== ADMIN_API_KEY.length) return false;
  return crypto.timingSafeEqual(Buffer.from(token), Buffer.from(ADMIN_API_KEY));
}

// ─── Endpoints ─────────────────────────────────
app.get('/api/sources', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    totalSources: SOURCES.length,
    sources: lastSourceStatus.length > 0
      ? lastSourceStatus
      : SOURCES.map(s => ({ id: s.id, company: s.company, url: s.url, status: 'pending', count: 0, error: null }))
  });
});

app.get('/api/status', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    ok: true,
    count: memCache?.bulls?.length || 0,
    updated: memCache ? new Date(memCache.savedAt).toISOString() : null,
    loading: isLoading,
    syncing: isSyncing,
    lastSyncError,
    sourcesChecked: lastSourceStatus.length
  });
});

app.get('/api/bulls', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (memCache) {
    return res.json({
      ...memCache,
      loading: false,
      syncing: isSyncing,
      stale: Date.now() - memCache.savedAt >= ONE_WEEK_MS,
      lastSyncError
    });
  }
  return res.status(200).json({
    bulls: [],
    savedAt: null,
    loading: isLoading || isSyncing,
    syncing: isSyncing,
    lastSyncError
  });
});

app.post('/api/bulls', (req, res) => {
  if (!isAuthorizedAdmin(req)) {
    return res.status(401).json({ error: 'Unauthorized: set ADMIN_API_KEY in Render and send x-api-key header.' });
  }
  const incoming = Array.isArray(req.body) ? req.body : req.body?.bulls;
  if (!Array.isArray(incoming)) {
    return res.status(400).json({ error: 'Expected JSON array or { "bulls": [...] }.' });
  }
  const validBulls = incoming.filter(isValidBull).map(b => ({
    ...b,
    updated_at: b.updated_at || new Date().toISOString()
  }));
  if (validBulls.length === 0) {
    return res.status(400).json({ error: 'No valid bull records found in payload.' });
  }
  memCache = { bulls: validBulls, savedAt: Date.now() };
  saveToDisk(validBulls);
  lastSyncError = null;
  return res.status(200).json({
    success: true,
    count: validBulls.length,
    rejected: incoming.length - validBulls.length
  });
});

app.post('/api/sync', (req, res) => {
  res.status(202).json({
    success: true,
    message: 'Catalog synchronization accepted',
    syncing: true
  });
  runSync().catch(error => {
    console.error('[BACKGROUND SYNC]', error.message);
  });
});

app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'healthy',
    service: 'herdmate-backend',
    timestamp: new Date().toISOString()
  });
});

app.use((err, req, res, next) => {
  console.error('[API ERROR]', err.message);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Internal server error' });
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log('================================');
  console.log('HerdMate Backend Started');
  console.log(`Port: ${PORT}`);
  console.log(`Configured sources: ${SOURCES.length}`);
  console.log(`Cache records: ${memCache?.bulls?.length || 0}`);
  console.log('================================');
  loadOrFetch().catch(error => {
    console.error('[STARTUP FETCH ERROR]', error.message);
  });
});

function shutdown() {
  console.log('[SERVER] Shutting down');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
