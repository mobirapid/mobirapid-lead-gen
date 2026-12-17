require('dotenv').config();
const express = require('express');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const nodemailer = require('nodemailer');
const db = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;

// Behind LiteSpeed/Passenger (cPanel), Node sits behind a reverse proxy.
// Trust it so Express reads the real client IP and protocol from X-Forwarded-* headers.
app.set('trust proxy', 1);
app.disable('x-powered-by');

// Force HTTPS — only when actually proxied over http (skips local dev, which has no proxy header).
// Also send www.<domain> to the bare domain, so only one version of each URL gets indexed.
app.use((req, res, next) => {
  const xfp = req.headers['x-forwarded-proto'];
  const host = String(req.headers.host || '');
  const bare = host.replace(/^www\./i, '');
  const insecure = xfp && xfp !== 'https' && !req.secure;
  if (insecure || bare !== host) {
    return res.redirect(301, (xfp || insecure ? 'https' : req.protocol) + '://' + bare + req.originalUrl);
  }
  next();
});

// Security headers
app.use((req, res, next) => {
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(self)');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// ---- Gzip compression (built-in zlib — no extra dependency) ----
// 1) Generated responses (HTML pages, JSON APIs): wrap res.send.
const zlib = require('zlib');
app.use((req, res, next) => {
  if (!/\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))) return next();
  const orig = res.send.bind(res);
  res.send = (body) => {
    try {
      if ((typeof body === 'string' || Buffer.isBuffer(body)) && !res.getHeader('Content-Encoding') && Buffer.byteLength(body) > 1024) {
        const type = String(res.getHeader('Content-Type') || '');
        if (typeof body === 'string' && !type) res.type('html');
        if (!type || /text|json|javascript|svg|xml/i.test(type) || typeof body === 'string') {
          const gz = zlib.gzipSync(body, { level: 6 });
          res.setHeader('Content-Encoding', 'gzip');
          res.setHeader('Vary', 'Accept-Encoding');
          res.removeHeader('Content-Length');
          return orig(gz);
        }
      }
    } catch { /* fall through to uncompressed */ }
    return orig(body);
  };
  next();
});
// 2) Static CSS/JS/SVG: serve from an in-memory gzip cache (keyed by mtime).
const gzCache = new Map();
app.use((req, res, next) => {
  if (req.method !== 'GET' || !/\.(?:css|js|svg)$/i.test(req.path)) return next();
  if (!/\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))) return next();
  const pub = path.join(__dirname, 'public');
  const fp = path.join(pub, path.normalize(req.path).replace(/^[\\/]+/, ''));
  if (!fp.startsWith(pub)) return next();
  try {
    const st = fs.statSync(fp);
    const key = req.path + '|' + st.mtimeMs;
    let buf = gzCache.get(key);
    if (!buf) {
      buf = zlib.gzipSync(fs.readFileSync(fp), { level: 9 });
      if (gzCache.size > 200) gzCache.clear();
      gzCache.set(key, buf);
    }
    res.type(path.extname(fp));
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return res.end(buf);
  } catch { return next(); }
});
// Long-lived caching for static assets. Uploaded images have unique filenames and
// CSS/JS are cache-busted with ?v=ASSET_VER, so everything is safe to cache for a year.
app.use(express.static(path.join(__dirname, 'public'), {
  index: false,
  setHeaders(res, filePath) {
    if (/\.(?:jpg|jpeg|png|webp|gif|svg|ico|woff2?|ttf)$/i.test(filePath) || /[\\/]uploads[\\/]/.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else if (/\.(?:css|js)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
  },
}));
// Cache-busting version for CSS/JS (changes whenever those files change on deploy).
const ASSET_VER = (() => {
  try {
    const parts = ['styles.css', 'app.js', 'icons.js', 'admin.js', 'partner.js', 'shop.js'].map((f) => {
      try { return fs.statSync(path.join(__dirname, 'public', f)).mtimeMs; } catch { return 0; }
    });
    return crypto.createHash('md5').update(parts.join('|')).digest('hex').slice(0, 8);
  } catch { return String(Date.now()); }
})();
function ver(p) { return p + (p.includes('?') ? '&' : '?') + 'v=' + ASSET_VER; }

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'change-me-now';
const SESSION_SECRET = process.env.SESSION_SECRET || 'dev-secret-change-me';

// Integration settings that must NEVER be exposed in the public /api/site response.
const PRIVATE_KEYS = new Set([
  'otp_provider', 'otp_ttl_minutes',
  'twilio_account_sid', 'twilio_auth_token', 'twilio_messaging_service_sid', 'twilio_from_number',
  'twofactor_api_key', 'twofactor_template_name',
  'smtp_host', 'smtp_port', 'smtp_secure', 'smtp_user', 'smtp_pass', 'mail_from', 'lead_notify_to',
  'ga_measurement_id', 'head_code', 'body_code',
  'google_place_id', 'google_places_api_key',
  'fb_capi_enabled', 'fb_pixel_id', 'fb_capi_token',
  'payu_merchant_key', 'payu_salt', 'payu_mode',
]);

// ---------------------------------------------------------------------------
// Uploads (logo, banner, model images)
// ---------------------------------------------------------------------------
const UPLOAD_DIR = path.join(__dirname, 'public', 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = (path.extname(file.originalname) || '').toLowerCase().slice(0, 10);
    cb(null, Date.now() + '-' + crypto.randomBytes(4).toString('hex') + ext);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/^image\/(png|jpe?g|gif|webp|svg\+xml)$/.test(file.mimetype)) cb(null, true);
    else cb(new Error('Only image files are allowed.'));
  },
});

// ---------------------------------------------------------------------------
// Settings helpers
// ---------------------------------------------------------------------------
function getSetting(key, fallback = '') {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}
function setSetting(key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, value == null ? '' : String(value));
}
function getAllSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const out = {};
  for (const r of rows) out[r.key] = r.value;
  return out;
}
function parseJsonSetting(key, fallback) {
  try { return JSON.parse(getSetting(key)); } catch { return fallback; }
}

// ---------------------------------------------------------------------------
// Dynamic config: read from DB settings first, fall back to env, then default.
// This lets the admin manage SMS/email credentials from the panel.
// ---------------------------------------------------------------------------
function cfg(key, envName, def = '') {
  const v = getSetting(key, '');
  if (v !== '' && v != null) return v;
  if (envName && process.env[envName]) return process.env[envName];
  return def;
}
const otpProvider = () => String(cfg('otp_provider', 'OTP_PROVIDER', 'mock')).toLowerCase();
const otpTtlMinutes = () => parseInt(cfg('otp_ttl_minutes', 'OTP_TTL_MINUTES', '10'), 10) || 10;
const leadNotifyTo = () => cfg('lead_notify_to', 'LEAD_NOTIFY_TO', 'sachin@mobirapid.com');

// ---------------------------------------------------------------------------
// Mailer (built fresh from current config)
// ---------------------------------------------------------------------------
function buildTransporter() {
  const host = cfg('smtp_host', 'SMTP_HOST');
  const user = cfg('smtp_user', 'SMTP_USER');
  if (!host || !user) return null;
  return nodemailer.createTransport({
    host,
    port: parseInt(cfg('smtp_port', 'SMTP_PORT', '587'), 10),
    secure: String(cfg('smtp_secure', 'SMTP_SECURE', 'false')) === 'true',
    auth: { user, pass: cfg('smtp_pass', 'SMTP_PASS') },
  });
}
async function sendLeadEmail(lead) {
  const t = buildTransporter();
  const to = leadNotifyTo();
  const legalName = getSetting('legal_name', '') || getSetting('brand_name', 'Mobirapid');
  const gstin = getSetting('gstin', '');
  const subject = `New Mobirapid lead: ${lead.name} (${lead.requirement || 'N/A'})`;
  const body = `A new lead was submitted on the Mobirapid landing page.

Name:          ${lead.name}
Phone:         ${lead.phone} (verified: ${lead.phone_verified ? 'yes' : 'no'})
Type:          ${lead.client_type || '-'}
Company:       ${lead.company_name || '-'}
Company email: ${lead.company_email || '-'}
Requirement:   ${lead.requirement || '-'}
Interested in: ${lead.interested_model || '-'}
Budget:        ${lead.budget || '-'}
Call type:     ${lead.call_type || '-'}
Best time:     ${lead.best_time || '-'}
Message:       ${lead.message || '-'}
Submitted at:  ${lead.created_at} UTC

—
${legalName}${gstin ? '\nGSTIN: ' + gstin : ''}
`;
  if (!t) {
    console.log('\n[EMAIL MOCK] (SMTP not configured) Would send to', to);
    console.log(body);
    return;
  }
  await t.sendMail({
    from: cfg('mail_from', 'MAIL_FROM') || 'Mobirapid Leads <no-reply@mobirapid.com>',
    to,
    subject,
    text: body,
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function normalizePhone(p) {
  if (!p) return '';
  const trimmed = String(p).trim().replace(/[\s\-()]/g, '');
  if (/^\+?\d{8,15}$/.test(trimmed)) return trimmed.startsWith('+') ? trimmed : '+' + trimmed;
  return '';
}
function isEmail(s) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || '').trim()); }
function genOtp() { return ('' + crypto.randomInt(0, 1000000)).padStart(6, '0'); }
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
async function sendSms(phone, code) {
  const provider = otpProvider();
  const text = `Your Mobirapid verification code is ${code}. It expires in ${otpTtlMinutes()} minutes.`;

  // --- 2Factor.in (India) ---
  if (provider === '2factor') {
    const apiKey = cfg('twofactor_api_key', 'TWOFACTOR_API_KEY');
    if (!apiKey) throw new Error('2Factor API key is not set.');
    const tpl = cfg('twofactor_template_name', 'TWOFACTOR_TEMPLATE');
    const num = phone.replace(/\D/g, ''); // 2Factor accepts digits (with country code)
    let url = `https://2factor.in/API/V1/${encodeURIComponent(apiKey)}/SMS/${num}/${code}`;
    if (tpl) url += `/${encodeURIComponent(tpl)}`;
    const resp = await fetch(url);
    let data = {};
    try { data = await resp.json(); } catch (e) {}
    if (!resp.ok || (data.Status && data.Status !== 'Success')) {
      throw new Error('2Factor: ' + (data.Details || ('HTTP ' + resp.status)));
    }
    return;
  }

  // --- Twilio ---
  if (provider === 'twilio') {
    const sid = cfg('twilio_account_sid', 'TWILIO_ACCOUNT_SID');
    const token = cfg('twilio_auth_token', 'TWILIO_AUTH_TOKEN');
    if (!sid || !token) throw new Error('Twilio credentials are not set.');
    const client = require('twilio')(sid, token);
    const opts = { to: phone, body: text };
    const msgSid = cfg('twilio_messaging_service_sid', 'TWILIO_MESSAGING_SERVICE_SID');
    if (msgSid) opts.messagingServiceSid = msgSid;
    else opts.from = cfg('twilio_from_number', 'TWILIO_FROM_NUMBER');
    await client.messages.create(opts);
    return;
  }

  // --- Mock (default) ---
  console.log(`\n[OTP MOCK] Code for ${phone}: ${code}\n`);
}

// ---------------------------------------------------------------------------
// Live Google rating (Google Places API), cached to limit API calls.
// ---------------------------------------------------------------------------
let gCache = { rating: null, count: null, reviews: [], at: 0, error: '' };
const G_TTL = 6 * 60 * 60 * 1000; // 6 hours
async function refreshGoogleRating() {
  const key = getSetting('google_places_api_key', '');
  const pid = getSetting('google_place_id', '');
  if (!key || !pid) { gCache = { rating: null, count: null, reviews: [], at: Date.now(), error: 'API key or Place ID missing' }; return gCache; }
  try {
    const url = `https://maps.googleapis.com/maps/api/place/details/json?place_id=${encodeURIComponent(pid)}&fields=rating,user_ratings_total,reviews&reviews_sort=newest&key=${encodeURIComponent(key)}`;
    const r = await fetch(url);
    const d = await r.json();
    if (d.status === 'OK' && d.result) {
      const reviews = (d.result.reviews || []).map((rv) => ({
        author: rv.author_name || 'Google user', rating: rv.rating || 5,
        text: rv.text || '', date_label: rv.relative_time_description || '',
      }));
      gCache = { rating: d.result.rating ?? null, count: d.result.user_ratings_total ?? null, reviews, at: Date.now(), error: '' };
    } else {
      gCache = { rating: gCache.rating, count: gCache.count, reviews: gCache.reviews, at: Date.now(), error: (d.status || 'ERROR') + (d.error_message ? ': ' + d.error_message : '') };
    }
  } catch (e) {
    gCache = { rating: gCache.rating, count: gCache.count, reviews: gCache.reviews, at: Date.now(), error: e.message };
  }
  return gCache;
}
function googleLiveEnabled() { return getSetting('google_reviews_live', '0') === '1' && getSetting('google_places_api_key', '') && getSetting('google_place_id', ''); }

// ---------------------------------------------------------------------------
// Meta (Facebook) Conversions API — server-side "Lead" event.
// ---------------------------------------------------------------------------
function sha256(v) { return crypto.createHash('sha256').update(String(v)).digest('hex'); }
async function sendMetaCapiLead(lead, req, meta) {
  if (getSetting('fb_capi_enabled', '0') !== '1') return;
  const pixel = getSetting('fb_pixel_id', '').trim();
  const token = getSetting('fb_capi_token', '').trim();
  if (!pixel || !token) return;
  try {
    const phoneDigits = String(lead.phone || '').replace(/[^\d]/g, '');
    const email = String(lead.company_email || '').trim().toLowerCase();
    const user_data = {
      client_ip_address: req.ip,
      client_user_agent: req.headers['user-agent'] || '',
    };
    if (phoneDigits) user_data.ph = [sha256(phoneDigits)];
    if (email) user_data.em = [sha256(email)];
    if (lead.name) user_data.fn = [sha256(String(lead.name).trim().toLowerCase())];
    if (meta.fbp) user_data.fbp = meta.fbp;
    if (meta.fbc) user_data.fbc = meta.fbc;
    const event = {
      event_name: 'Lead',
      event_time: Math.floor(Date.now() / 1000),
      action_source: 'website',
      event_source_url: meta.sourceUrl || (baseUrl(req) + '/'),
      event_id: meta.eventId || undefined,
      user_data,
      custom_data: { content_name: 'Consultation request' },
    };
    const r = await fetch(`https://graph.facebook.com/v19.0/${encodeURIComponent(pixel)}/events`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: [event], access_token: token }),
    });
    if (!r.ok) { const d = await r.json().catch(() => ({})); console.error('Meta CAPI error:', (d.error && d.error.message) || r.status); }
  } catch (e) {
    console.error('Meta CAPI failed:', e.message);
  }
}

// ---------------------------------------------------------------------------
// Rate limiters
// ---------------------------------------------------------------------------
// Requirement value used to tag partner applications in the leads inbox.
const PARTNER_TAG = 'Partner application';
const otpLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 5, standardHeaders: true, legacyHeaders: false });
const submitLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false });

// ===========================================================================
// Parameter / utility pages: keep them out of the index but let crawlers follow their links.
const NOINDEX = '<meta name="robots" content="noindex,follow">';
// PUBLIC PAGES (SEO meta + analytics injected server-side)
// ===========================================================================
const INDEX_PATH = path.join(__dirname, 'public', 'index.html');
let indexTemplate = null;
function baseUrl(req) {
  // Prefer the configured canonical site URL so canonical/OG/sitemap are consistent
  // across domains (e.g. .in and .com) — avoids duplicate-content issues.
  const configured = getSetting('site_url', '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  const proto = req.headers['x-forwarded-proto'] === 'https' || req.secure ? 'https' : 'http';
  return `${proto}://${req.headers.host || 'mobirapid.in'}`;
}
// E-commerce pairing (ui-ux-pro-max): Rubik for headings/prices, Nunito Sans for body text.
const FONT_HREF = 'https://fonts.googleapis.com/css2?family=Nunito+Sans:wght@400;600;700&family=Rubik:wght@500;600;700;800&display=swap';
const HEAD_COMMON =
  '<link rel="preconnect" href="https://fonts.googleapis.com">' +
  '<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>' +
  // Load fonts without blocking render (was a render-blocking @import in the CSS).
  `<link rel="preload" as="style" href="${FONT_HREF}" onload="this.onload=null;this.rel='stylesheet'">` +
  `<noscript><link rel="stylesheet" href="${FONT_HREF}"></noscript>` +
  '<link rel="icon" href="/favicon.svg" type="image/svg+xml">' +
  '<link rel="icon" href="/favicon.ico" sizes="any">' +
  '<link rel="apple-touch-icon" href="/apple-touch-icon.png">';
// Read an uploaded image's pixel size from its header (PNG / JPEG / WebP / GIF), cached per file
// version. Lets <img> tags carry width/height so the page does not jump while images load.
const _imgDimCache = new Map();
function imgDims(src) {
  try {
    if (!src || !src.startsWith('/') || src.startsWith('//')) return null;
    const file = path.join(__dirname, 'public', decodeURIComponent(src.split('?')[0]));
    if (!file.startsWith(path.join(__dirname, 'public'))) return null;
    const st = fs.statSync(file);
    const key = file + ':' + st.mtimeMs + ':' + st.size;
    if (_imgDimCache.has(key)) return _imgDimCache.get(key);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(Math.min(st.size, 512 * 1024));
    fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    let d = null;
    if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) d = { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    else if (buf.length > 10 && buf.toString('ascii', 0, 3) === 'GIF') d = { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
    else if (buf.length > 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
      const t = buf.toString('ascii', 12, 16);
      if (t === 'VP8X') d = { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3) };
      else if (t === 'VP8 ') d = { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
      else if (t === 'VP8L') { const b = buf.readUInt32LE(21); d = { w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1 }; }
    } else if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) { i++; continue; }
        const m = buf[i + 1];
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) { d = { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) }; break; }
        if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01 || m === 0xff) { i += (m === 0xff ? 1 : 2); continue; }
        i += 2 + buf.readUInt16BE(i + 2);
      }
    }
    if (d && !(d.w > 0 && d.h > 0 && d.w < 20000 && d.h < 20000)) d = null;
    _imgDimCache.set(key, d);
    return d;
  } catch { return null; }
}
const imgSize = (src) => { const d = imgDims(src); return d ? ` width="${d.w}" height="${d.h}"` : ''; };

// Put the homepage's main content into the HTML the server sends (categories, products,
// how-it-works, FAQ, about), so search engines and slow phones see it before any JavaScript
// runs. app.js then redraws the same sections with the interactive versions.
function ssrHome(html) {
  const fill = (h, marker, content) => (h.includes(marker) ? h.replace(marker, () => marker.replace('></div>', '>' + content + '</div>')) : h);
  const show = (h, open) => h.replace(open, () => open.replace(' hidden>', '>'));
  const setText = (h, id, tag, text) => (text ? h.replace(new RegExp(`(<${tag}[^>]*id="${id}"[^>]*>)[\\s\\S]*?(</${tag}>)`), (_, a, b) => a + esc(text) + b) : h);
  const safe = (fn) => { try { html = fn(html) || html; } catch (e) { console.error('ssrHome section failed:', e.message); } };
  const cats = db.prepare('SELECT * FROM categories WHERE active = 1 ORDER BY sort_order ASC, id ASC').all();
  const catBy = {}; for (const c of cats) catBy[c.slug] = c;
  const models = db.prepare(`SELECT m.* FROM macbook_models m LEFT JOIN categories c ON c.slug = m.category
                             WHERE m.active = 1 AND (c.active = 1 OR c.slug IS NULL) ORDER BY m.sort_order ASC, m.id ASC`).all();
  safe((h) => {
    if (cats.length < 2) return h;
    const chips = cats.map((c) => {
      const short = String(c.name).replace(/^Refurbished\s+/i, '');
      const img = c.icon_image || (models.find((m) => m.category === c.slug && m.image) || {}).image || '';
      return `<a class="cat-chip" href="/c/${esc(c.slug)}"><span class="cat-chip-ring">${img ? `<img src="${esc(img)}" alt="${esc(short)}" width="68" height="68" decoding="async">` : `<span class="cat-chip-letter">${esc(short.charAt(0))}</span>`}</span><span class="cat-chip-name">${esc(short)}</span></a>`;
    }).join('');
    return show(fill(h, '<div class="cat-strip" id="catStrip"></div>', chips), '<section class="cat-strip-section" id="catStripSection" hidden>');
  });
  safe((h) => {
    let items = parseJsonSetting('how_steps', []);
    items = (Array.isArray(items) ? items : []).filter((x) => x && String(x.title || '').trim());
    if (getSetting('how_enabled', '1') === '0' || !items.length) return h;
    const steps = items.map((x, i) => {
      const inner = `<span class="step-head"><span class="step-num">Step ${i + 1}</span></span><h3>${esc(x.title)}</h3>${x.note ? `<p>${esc(x.note)}</p>` : ''}${x.link ? `<span class="step-link">${esc(x.link_text || 'Learn more')} →</span>` : ''}`;
      return x.link ? `<a class="step step-clickable" href="${esc(x.link)}">${inner}</a>` : `<div class="step">${inner}</div>`;
    }).join('');
    return setText(fill(h, '<div class="steps" id="stepsGrid"></div>', steps), 'howTitle', 'h2', getSetting('how_title', ''));
  });
  safe((h) => {
    const home = models.filter((m) => !catBy[m.category] || catBy[m.category].show_home !== 0);
    if (!home.length) return h;
    const cards = home.map((m) => {
      const cat = catBy[m.category];
      let url = '/book';
      try { url = productUrl(m, cat); } catch { /* keep /book */ }
      const so = isSoldOut(m);
      const badge = m.badge ? `<span class="model-badge ${so ? 'soldout' : /hot/i.test(m.badge) ? 'hot' : 'avail'}">${esc(m.badge)}</span>` : '';
      const note = m.price ? priceNoteFor(m, cat) : '';
      return `<article class="model-card${so ? ' oos' : ''}" data-cat="${esc(m.category || '')}">
        ${m.image ? `<div class="model-img" style="background-image:url('${esc(m.image)}')">${badge}</div>` : `<div class="model-img placeholder">${badge}<span></span></div>`}
        <div class="model-body">
          <h3><a href="${esc(url)}">${esc(m.name)}</a></h3>
          ${m.specs ? `<p class="model-specs">${esc(m.specs)}</p>` : ''}
          ${m.description ? `<p class="model-desc">${esc(m.description)}</p>` : ''}
          <div class="model-pricerow">${m.price ? `<span class="model-price">${esc(m.price)}</span>` : ''}</div>
          <div class="model-meta">${note ? `<span class="model-gst">${esc(note)}</span>` : ''}${m.condition_grade ? `<a class="model-grade cond-pill ${gradeBadgeClass(m.condition_grade)}" href="/condition">${esc(m.condition_grade)}</a>` : ''}</div>
          ${m.warranty ? `<p class="model-warranty">${esc(m.warranty)}</p>` : ''}
          <div class="model-foot"><a class="model-cta" href="${esc(url)}">View details →</a></div>
        </div>
      </article>`;
    }).join('');
    h = show(fill(h, '<div class="models-grid car-track" id="modelsGrid"></div>', cards), '<section class="models" id="modelsSection" hidden>');
    h = setText(h, 'modelsTitle', 'h2', getSetting('models_title', ''));
    return setText(h, 'modelsSubtitle', 'p', getSetting('models_subtitle', ''));
  });
  safe((h) => {
    const text = getSetting('about_text', '').trim();
    if (getSetting('about_enabled', '1') !== '1' || !text) return h;
    const paras = text.split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
    return setText(show(fill(h, '<div class="about-text" id="aboutText"></div>', paras), '<section class="about" id="about" hidden>'), 'aboutTitle', 'h2', getSetting('about_title', ''));
  });
  safe((h) => {
    const items = parseJsonSetting('faq_items', []);
    if (getSetting('faq_enabled', '1') !== '1' || !Array.isArray(items) || !items.length) return h;
    const list = items.filter((f) => f && f.q).map((f) => `<details class="faq-item"><summary>${esc(f.q)}<span class="faq-plus">+</span></summary><div class="faq-answer">${esc(f.a)}</div></details>`).join('');
    return setText(show(fill(h, '<div class="faq-list" id="faqList"></div>', list), '<section class="faq" id="faqSection" hidden>'), 'faqTitle', 'h2', getSetting('faq_title', ''));
  });
  return html;
}

function renderIndex(req) {
  if (indexTemplate == null) indexTemplate = fs.readFileSync(INDEX_PATH, 'utf8');
  const base = baseUrl(req);
  const canonical = base + '/';
  const title = getSetting('meta_title', '') || getSetting('brand_name', 'Mobirapid');
  const desc = getSetting('meta_description', '');
  const kw = getSetting('meta_keywords', '');
  // Use the first share image that actually exists on disk (a deleted upload must not leave a broken og:image).
  let ogImg = [getSetting('og_image', ''), getSetting('banner_image', ''), '/og-default.png'].find((u) => {
    if (!u) return false;
    if (!u.startsWith('/')) return true;
    try { return fs.statSync(path.join(__dirname, 'public', u.split('?')[0])).isFile(); } catch { return false; }
  }) || '';
  if (ogImg && ogImg.startsWith('/')) ogImg = base + ogImg;
  const seo =
    `<title>${esc(title)}</title>\n` +
    `<meta name="description" content="${esc(desc)}">\n` +
    (kw ? `<meta name="keywords" content="${esc(kw)}">\n` : '') +
    `<link rel="canonical" href="${canonical}">\n` +
    HEAD_COMMON + '\n' +
    `<meta property="og:site_name" content="${esc(getSetting('brand_name', 'Mobirapid'))}">\n` +
    `<meta property="og:title" content="${esc(title)}">\n` +
    `<meta property="og:description" content="${esc(desc)}">\n` +
    `<meta property="og:type" content="website">\n` +
    `<meta property="og:url" content="${canonical}">\n` +
    (ogImg ? `<meta property="og:image" content="${esc(ogImg)}">\n` : '') +
    `<meta name="twitter:card" content="summary_large_image">\n` +
    `<meta name="twitter:title" content="${esc(title)}">\n` +
    `<meta name="twitter:description" content="${esc(desc)}">\n` +
    (ogImg ? `<meta name="twitter:image" content="${esc(ogImg)}">` : '');
  const ga = getSetting('ga_measurement_id', '').replace(/[^A-Za-z0-9-]/g, '');
  let head = ga
    ? `<script async src="https://www.googletagmanager.com/gtag/js?id=${ga}"></script>\n` +
      `<script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag('js',new Date());gtag('config','${ga}');</script>\n`
    : '';
  head += buildJsonLd(base);
  // Preload the hero (LCP) image so it starts downloading immediately.
  const bannerImg = getSetting('banner_image', '');
  if (bannerImg) head = `<link rel="preload" as="image" href="${esc(bannerImg)}" fetchpriority="high">\n` + head;
  head += getSetting('head_code', ''); // raw admin-provided code (GTM, pixel, verification…)
  const body = getSetting('body_code', '');
  let html = indexTemplate
    .replace('<!--SEO_META-->', seo)
    .replace('<!--HEAD_CODE-->', head)
    .replace('<!--BODY_CODE-->', body)
    .replace('href="/styles.css"', `href="${ver('/styles.css')}"`)
    .replace('src="/icons.js"', `src="${ver('/icons.js')}"`)
    .replace('src="/app.js"', `src="${ver('/app.js')}"`);
  // Server-render the hero background so LCP paints without waiting for JS.
  if (bannerImg) html = html.replace('<section class="hero" id="hero">', `<section class="hero has-image" id="hero" style="background-image:url('${esc(bannerImg)}')">`);
  // Server-render the above-the-fold hero text so crawlers see it without running JS.
  const eyebrow = getSetting('banner_eyebrow', '');
  const heading = getSetting('banner_heading', '');
  const sub = getSetting('banner_subtext', '');
  if (eyebrow) html = html.replace(/(<p class="eyebrow" id="eyebrow">)[\s\S]*?(<\/p>)/, `$1${esc(eyebrow)}$2`);
  if (heading) html = html.replace(/(<h1 id="heroHeading">)[\s\S]*?(<\/h1>)/, `$1${esc(heading)}$2`);
  if (sub) html = html.replace(/(<p class="lead" id="heroSub">)[\s\S]*?(<\/p>)/, `$1${esc(sub)}$2`);
  return ssrHome(html);
}
// Schema helpers: brand-new units must not be marked as refurbished, and only Apple products get the Apple brand.
function isNewUnit(m, cat) {
  const grade = String(m.condition_grade || '');
  if (/like[\s-]*new/i.test(grade)) return false;
  if (/\b(brand[\s-]*new|new|sealed)\b/i.test(grade)) return true;
  const c = cat || (() => { try { return catForProduct(m); } catch { return null; } })();
  return !!(c && /\bnew\b/i.test(String(c.url_prefix || '').replace(/-/g, ' ') + ' ' + String(c.name || '')) && !/refurb/i.test(String(c.name || '')));
}
const schemaCondition = (m, cat) => 'https://schema.org/' + (isNewUnit(m, cat) ? 'NewCondition' : 'RefurbishedCondition');
const isAppleProduct = (m) => /\b(apple|mac\s?book|imac|mac\s?mini|mac\s?studio|mac\s?pro|iphone|ipad|airpods|apple\s?watch)\b/i.test(String(m.name || ''));

// Structured data (schema.org) for rich results.
function buildJsonLd(base) {
  const abs = (u) => (u && u.startsWith('/') ? base + u : u);
  const brand = getSetting('brand_name', 'Mobirapid');
  const org = { '@type': 'Organization', '@id': base + '/#org', name: getSetting('legal_name', '') || brand, url: base + '/' };
  const logo = getSetting('logo_path', '');
  if (logo) org.logo = abs(logo);
  const email = getSetting('customer_care_email', '') || getSetting('footer_email', '');
  if (email) org.email = email;
  const phone = getSetting('customer_care_phone', '') || getSetting('social_phone', '');
  if (phone) org.telephone = phone;
  const addr = getSetting('registered_address', '');
  if (addr) org.address = { '@type': 'PostalAddress', streetAddress: addr, addressCountry: 'IN' };
  const same = ['social_instagram', 'social_facebook', 'social_linkedin'].map((k) => getSetting(k, '')).filter(Boolean);
  if (same.length) org.sameAs = same;
  // No aggregateRating here: Google does not support self-published ratings on an Organization
  // (the stars come from Google reviews, which are not first-party review markup on this page).

  const graph = [org];
  const models = db.prepare('SELECT * FROM macbook_models WHERE active = 1 ORDER BY sort_order ASC, id ASC').all();
  for (const m of models) {
    const isNew = isNewUnit(m);
    const product = {
      '@type': 'Product', name: m.name, description: m.description || m.specs || m.name,
      category: isNew ? 'Laptop' : 'Refurbished Laptop',
      itemCondition: schemaCondition(m),
    };
    if (isAppleProduct(m)) product.brand = { '@type': 'Brand', name: 'Apple' };
    let pUrl = base + '/book';
    try { pUrl = base + productUrl(m); } catch { /* product without a category: keep /book */ }
    if (m.image) product.image = abs(m.image);
    const priceNum = String(m.price || '').replace(/[^\d.]/g, '');
    if (priceNum) {
      product.offers = {
        '@type': 'Offer', price: priceNum, priceCurrency: 'INR',
        availability: isSoldOut(m) ? 'https://schema.org/OutOfStock' : 'https://schema.org/InStock',
        url: pUrl, itemCondition: schemaCondition(m), seller: { '@id': base + '/#org' },
      };
    }
    graph.push(product);
  }
  const json = JSON.stringify(graph).replace(/</g, '\\u003c');
  return `<script type="application/ld+json">${json}</script>\n`;
}
app.get('/', (req, res) => res.type('html').send(renderIndex(req)));

// Dedicated consultation page — the same homepage document scoped down (via the
// page-book body class + CSS) to header, form and footer. All prefill params
// (?model, ?cond, ?call, ?notify) work here exactly as they did on the homepage.
app.get('/book', (req, res) => {
  const brand = getSetting('brand_name', 'Mobirapid');
  const bookUrl = baseUrl(req) + '/book';
  const html = renderIndex(req)
    .replace('<body', '<body class="page-book"')
    .replace(/<title>[^<]*<\/title>/, `<title>Book a Free Consultation — ${esc(brand)}</title>`)
    // /book is its own page: canonical to itself (it used to point at the homepage).
    .replace(/<link rel="canonical" href="[^"]*">/, `<link rel="canonical" href="${bookUrl}">` + (Object.keys(req.query).length ? '\n' + NOINDEX : ''))
    .replace(/<meta property="og:url" content="[^"]*">/, `<meta property="og:url" content="${bookUrl}">`);
  res.type('html').send(html);
});

// ===========================================================================
// PARTNER WITH US — recruitment page + application form
// ===========================================================================
app.get('/partner', (req, res) => {
  const base = baseUrl(req);
  const brand = getSetting('brand_name', 'Mobirapid');
  // Page copy lives in the admin (Compliance Pages → "Partner With Us"), so it can
  // be edited without a deploy. The application form below stays in code.
  const page = db.prepare("SELECT title, content FROM content_pages WHERE slug = 'partner'").get();
  const title = `${page ? page.title : 'Partner With Us'} — ${brand}`;
  const desc = `Represent ${brand} in your city: handle open-box deliveries and warranty support. Earn ₹2,000 per device — up to ₹1 lakh a month.`;
  const eyebrow = esc(getSetting('partner_eyebrow', 'Partner programme'));
  const heading = esc(getSetting('partner_heading', `Become a ${brand} City Partner`));
  const sub = getSetting('partner_subheading', `Represent ${brand} in your city. Handle open-box deliveries and warranty support.<br><strong>Earn ₹2,000 per device — up to ₹1 lakh a month.</strong>`);
  res.send(
    pageHead(req, title, desc, base + '/partner') +
    siteHeaderHtml() +
    `<main class="partner">
      <section class="pt-hero">
        <div class="container pt-hero-in">
          <p class="pt-eyebrow">${eyebrow}</p>
          <h1>${heading}</h1>
          <p class="pt-lead">${sub}</p>
          <a class="pt-cta" href="#apply">${esc(getSetting('partner_cta_text', 'Apply to partner →'))}</a>
        </div>
      </section>

      <div class="container page-body">
        <div class="pt-content">${page ? page.content : ''}</div>

        <section class="pt-sec" id="apply">
          <div class="pt-form-card">
            <h2>${esc(getSetting('partner_form_title', 'Apply to become a partner'))}</h2>
            <p class="form-sub">${esc(getSetting('partner_form_sub', "Takes under a minute. We'll verify your number and call you for a short interview."))}</p>
            <form id="partnerForm" novalidate>
              <div class="field">
                <label for="p-name">Full name <span class="req">*</span></label>
                <input type="text" id="p-name" placeholder="e.g. Sachin Sharma" required />
              </div>
              <div class="field">
                <label for="p-phone">Phone number <span class="req">*</span></label>
                <div class="phone-row">
                  <input type="tel" id="p-phone" placeholder="+91 98765 43210" required />
                  <button type="button" id="p-sendOtp" class="otp-btn">Send code</button>
                </div>
                <small class="hint">Include your country code. We'll text you a verification code.</small>
              </div>
              <div class="field otp-field" id="p-otpField" hidden>
                <label for="p-otp">Enter the 6-digit code <span class="req">*</span></label>
                <div class="phone-row">
                  <input type="text" id="p-otp" inputmode="numeric" maxlength="6" placeholder="123456" autocomplete="one-time-code" />
                  <button type="button" id="p-verifyOtp" class="otp-btn">Verify</button>
                </div>
                <small class="hint" id="p-otpHint"></small>
              </div>
              <div class="field">
                <label for="p-city">City <span class="req">*</span></label>
                <input type="text" id="p-city" placeholder="e.g. Jaipur" required />
              </div>
              <div class="field">
                <label for="p-message">Anything about you? <span class="optional">(optional)</span></label>
                <textarea id="p-message" rows="3" placeholder="Your occupation, availability, transport, experience…"></textarea>
              </div>
              <label class="consent-row">
                <input type="checkbox" id="p-consent" required />
                <span>I consent to ${esc(brand)} collecting and using these details to contact me about this partner application, as described in the <a href="/p/privacy-policy" target="_blank" rel="noopener">Privacy Policy</a>. I can withdraw this consent at any time.</span>
              </label>
              <button type="submit" id="p-submit" class="submit-btn" disabled>Submit application</button>
              <p class="form-status" id="p-status" role="status"></p>
              <p class="privacy">${esc(getSetting('partner_form_note', "Applications are reviewed city by city. If we're not currently expanding in your city, we'll keep your details on file and contact you when we are."))}</p>
            </form>
          </div>
        </section>
      </div>
    </main>
    <script src="${ver('/partner.js')}"></script>` +
    pageTail()
  );
});

// ===========================================================================
// LEAD-GEN PAGES — Sell your device · Corporate (B2B) · Retailers
// One template + one endpoint. Every enquiry is saved as a lead tagged by its
// page (filter by Requirement in the admin Leads tab) and emailed like any lead.
// ===========================================================================
const LEAD_PAGES = {
  sell: {
    path: '/sell-your-device',
    tag: 'Sell device',
    clientType: 'Individual',
    nav: 'Sell your device',
    title: 'Sell Your Old MacBook, Laptop or Phone',
    desc: (brand) => `Sell your used MacBook, laptop, iPhone, iPad or tablet to ${brand}. Tell us about the device, get a quote from our team, and sell to a GST-registered company.`,
    eyebrow: 'Sell your device',
    heading: 'Sell your old MacBook, laptop or phone',
    lead: (brand) => `Tell us what you have and its condition. Our team calls you with a quote — <strong>no obligation to sell.</strong> You deal directly with ${esc(brand)}, a GST-registered refurbishment company.`,
    cta: 'Get my quote →',
    whyTitle: 'Why sell to us',
    why: [
      ['Sell to a company, not a stranger', 'No listings, no haggling with unknown buyers, no meeting people you found online.'],
      ['A quote from people who test devices daily', 'Refurbishing is our core business, so we price on what the device is actually worth.'],
      ['We buy most Apple devices and laptops', 'MacBooks, iPhones, iPads, Windows laptops, Android phones and tablets — working or not.'],
      ['No obligation', 'The quote is free. If the price does not work for you, you simply say no.'],
    ],
    stepsTitle: 'How it works',
    steps: [
      ['Tell us about your device', 'Fill in the short form: model, condition and your city.'],
      ['Get a quote on a call', 'We call you, ask a few questions and may request photos, then share our price.'],
      ['Inspection', 'We check the device against what was described and confirm the final price with you.'],
      ['Handover and payment', 'You hand over the device and receive payment. Payment and pickup details are confirmed with your quote.'],
    ],
    faq: [
      ['Which devices do you buy?', 'MacBooks, iPhones, iPads, Windows laptops, Android phones and tablets. If yours is not on the list, choose "Other" in the form and tell us the model.'],
      ['Do you buy devices that are damaged or not working?', 'Yes, tell us honestly what is wrong. Condition changes the price, but damaged and non-working devices are still worth sending us the details.'],
      ['Is the quote final?', 'The quote is based on what you tell us. The final price is confirmed after we inspect the device. If it matches your description, the quote holds.'],
      ['What should I do before handing over my device?', 'Back up your data, sign out of iCloud / Find My (or your Google account), and remove any screen lock. Keep the charger and box if you have them.'],
      ['Do I have to sell after getting a quote?', 'No. The quote is free and there is no obligation.'],
    ],
    formTitle: 'Get a quote for your device',
    formSub: "Takes under a minute. We'll verify your number and call you with a quote.",
    submit: 'Get my quote',
    done: 'Quote request received ✓',
    success: 'Thanks! We have your device details. Our team will call you shortly with a quote.',
    consentFor: 'this sell / buyback request',
    note: 'The final price is confirmed after we inspect the device.',
    fields: [
      { id: 'device_type', label: 'Device type', type: 'select', required: true, half: true, options: ['MacBook', 'iPhone', 'iPad', 'Windows laptop', 'Android phone', 'Tablet', 'Other'] },
      { id: 'model', label: 'Brand & model', type: 'text', required: true, half: true, col: 'interested_model', placeholder: 'e.g. MacBook Air M1 2020, 8GB / 256GB' },
      { id: 'condition', label: 'Condition', type: 'select', required: true, half: true, options: ['Like new', 'Good — light signs of use', 'Fair — visible wear', 'Screen or body damage', 'Not working'] },
      { id: 'city', label: 'City', type: 'text', required: true, half: true, placeholder: 'e.g. Jaipur' },
      { id: 'expected_price', label: 'Expected price', type: 'text', optional: true, col: 'budget', placeholder: 'e.g. ₹45,000' },
    ],
    messageLabel: 'Anything else we should know?',
    messagePh: 'Purchase year, battery health, repairs done, box and charger available…',
  },
  corporate: {
    path: '/corporate',
    tag: 'Corporate / B2B',
    clientType: 'Company',
    nav: 'Corporate',
    title: 'Refurbished Laptops, Buyback & Data Erasure for Companies',
    desc: (brand) => `${brand} for business: bulk refurbished MacBooks and laptops with GST invoices, buyback of old company devices, and data erasure. Request a quote.`,
    eyebrow: 'For companies',
    heading: 'Laptops in bulk, buyback and data erasure for your company',
    lead: (brand) => `Equip your team with quality-checked refurbished MacBooks and laptops, and retire old devices responsibly. <strong>One GST-registered partner for procurement, buyback and data erasure.</strong>`,
    cta: 'Request a quote →',
    whyTitle: 'What we do for companies',
    why: [
      ['Bulk refurbished MacBooks and laptops', 'Quality-checked devices for new joiners, interns, project teams and branch offices, at a lower cost than new.'],
      ['Procurement to your spec', 'Tell us the model, configuration and quantity you need and we source it for you.'],
      ['Buyback of old company devices', 'Sell your retired laptops, phones and tablets in one lot instead of letting them sit in a storeroom.'],
      ['Data erasure', 'Devices are wiped before they are reused or resold, so company data does not leave with the hardware.'],
      ['GST invoice with serial numbers', 'Every device is invoiced to your GSTIN with its serial number, ready for your asset register.'],
      ['One point of contact', 'A named person on our team handles your requirement from quote to delivery.'],
    ],
    stepsTitle: 'How it works',
    steps: [
      ['Share your requirement', 'Tell us what you need — purchase, buyback, data erasure — and roughly how many devices.'],
      ['We call and scope it', 'We confirm models, configurations, quantities, locations and timelines.'],
      ['Written quote', 'You receive a written quotation with commercial terms.'],
      ['Delivery or pickup', 'We deliver the devices, or collect the ones you are retiring, with GST documentation.'],
    ],
    faq: [
      ['Is there a minimum order quantity?', 'No fixed minimum. Tell us how many devices you need and we will quote for that quantity.'],
      ['Will we get a GST invoice?', 'Yes. Every device is invoiced to your GSTIN and the invoice shows each serial number.'],
      ['Can you supply one specific model and configuration for the whole team?', 'Share the model, RAM, storage and quantity. We will confirm what we can supply and by when.'],
      ['What happens to the data on devices we sell to you?', 'Devices are erased before they are refurbished or resold. If you need documentation of erasure for your records, mention it in the form and we will cover it in the quote.'],
      ['Which cities do you serve?', 'We have offices in Jaipur and Bengaluru and work with companies across India. Tell us your locations in the form.'],
    ],
    formTitle: 'Request a quote for your company',
    formSub: "Share your requirement. We'll verify your number and call you back.",
    submit: 'Request a quote',
    done: 'Request received ✓',
    success: 'Thanks! We have your requirement. Our team will call you shortly to scope it and send a quote.',
    consentFor: 'this business enquiry',
    note: 'Quotes depend on models, quantity and availability.',
    fields: [
      { id: 'company_name', label: 'Company name', type: 'text', required: true, half: true, col: 'company_name', placeholder: 'e.g. Acme Technologies Pvt Ltd' },
      { id: 'company_email', label: 'Work email', type: 'email', required: true, half: true, col: 'company_email', placeholder: 'you@company.com' },
      { id: 'need', label: 'What do you need?', type: 'select', required: true, col: 'interested_model', options: ['Buy refurbished laptops / MacBooks in bulk', 'Procure a specific model or configuration', 'Sell old company devices (bulk buyback)', 'Data erasure for old devices', 'More than one of these'] },
      { id: 'quantity', label: 'Approx. number of devices', type: 'select', required: true, half: true, col: 'budget', prefix: 'Qty: ', options: ['1–10', '11–50', '51–200', '200+'] },
      { id: 'city', label: 'City', type: 'text', required: true, half: true, placeholder: 'e.g. Bengaluru' },
      { id: 'gstin', label: 'GSTIN', type: 'text', optional: true, placeholder: '15-character GSTIN' },
    ],
    messageLabel: 'Tell us more',
    messagePh: 'Models, configurations, timelines, delivery locations…',
  },
  retailers: {
    path: '/retailers',
    tag: 'Retailer / Wholesale',
    clientType: 'Retailer',
    nav: 'Retailers',
    title: 'Wholesale Refurbished Laptops & MacBooks for Retailers',
    desc: (brand) => `Stock quality-checked refurbished MacBooks, laptops and phones from ${brand}. Wholesale supply for mobile and computer shops, with GST invoices. Apply for the price list.`,
    eyebrow: 'For retailers & resellers',
    heading: 'Stock tested refurbished laptops and MacBooks in your shop',
    lead: (brand) => `Run a mobile or computer shop? Buy quality-checked refurbished devices from ${esc(brand)} at trade prices. <strong>Start small — no large opening order needed.</strong>`,
    cta: 'Get the price list →',
    whyTitle: 'Why retailers buy from us',
    why: [
      ['Tested stock, fewer returns', 'Devices go through our quality check before dispatch, so you are not sorting good units from bad.'],
      ['GST invoice on every device', 'Clean billing with serial numbers, so you can sell onward with confidence.'],
      ['Start small', 'Order a few units first, see how they sell in your shop, then scale up.'],
      ['Regular supply', 'MacBooks, Windows laptops, phones and tablets, so you are not dependent on one-off lots.'],
      ['Direct from the refurbisher', 'You buy from the company that refurbishes the devices, not through layers of traders.'],
      ['A person to call', 'Your orders, replacements and questions go to one contact on our team.'],
    ],
    stepsTitle: 'How it works',
    steps: [
      ['Apply', 'Tell us about your shop, your city and what you want to stock.'],
      ['We call you', 'We understand your customers and price points, and share current stock and trade prices.'],
      ['Place your first order', 'Pick the units you want. We confirm payment and dispatch terms with you.'],
      ['Reorder as you sell', 'Get updates on fresh stock and reorder whenever you need.'],
    ],
    faq: [
      ['Do I need a GST number?', 'It helps, because we bill with GST, but tell us your situation in the form — we will explain how billing works for your shop.'],
      ['Is there a minimum order?', 'No large opening order is required. Most shops start with a few units and grow from there.'],
      ['What can I stock?', 'Refurbished MacBooks, Windows laptops, iPhones and other phones, and tablets. Availability changes with stock, so we share the current list on the call.'],
      ['Is there a warranty on the devices?', 'Warranty and replacement terms for trade orders are shared with the price list, before you place an order.'],
      ['Do you deliver to my city?', 'We supply retailers across India from our Jaipur and Bengaluru offices. Dispatch details are confirmed with your order.'],
    ],
    formTitle: 'Apply for trade pricing',
    formSub: "Takes under a minute. We'll verify your number and call you with the current price list.",
    submit: 'Get the price list',
    done: 'Application received ✓',
    success: 'Thanks! We have your details. Our team will call you shortly with current stock and trade prices.',
    consentFor: 'this retailer enquiry',
    note: 'Trade prices and stock change often; we share the current list on the call.',
    fields: [
      { id: 'shop_name', label: 'Shop / business name', type: 'text', required: true, half: true, col: 'company_name', placeholder: 'e.g. Sharma Mobiles' },
      { id: 'city', label: 'City', type: 'text', required: true, half: true, placeholder: 'e.g. Indore' },
      { id: 'stock', label: 'What do you want to stock?', type: 'select', required: true, half: true, col: 'interested_model', options: ['MacBooks', 'Windows laptops', 'iPhones & phones', 'Tablets', 'A mix of these'] },
      { id: 'volume', label: 'Units you expect to buy per month', type: 'select', required: true, half: true, col: 'budget', prefix: 'Units / month: ', options: ['1–5', '6–20', '21–50', '50+'] },
      { id: 'gstin', label: 'GSTIN', type: 'text', optional: true, placeholder: 'If you have one' },
    ],
    messageLabel: 'Anything about your shop?',
    messagePh: 'What you sell today, your customers, price range that moves fastest…',
  },
};
const LEAD_PAGE_KEYS = Object.keys(LEAD_PAGES);

// Admin overrides (Admin → Lead Pages) are stored as one JSON setting per page
// (lead_page_<key>) and merged over the defaults above, so a page's copy, FAQs and
// dropdown options can be edited — or the page switched off — without a deploy.
const LP_TEXT = ['title', 'desc', 'eyebrow', 'heading', 'lead', 'cta', 'whyTitle', 'stepsTitle', 'formTitle', 'formSub', 'submit', 'success', 'note', 'messageLabel', 'messagePh'];
const LP_LONG = new Set(['desc', 'lead', 'success', 'note', 'formSub', 'messagePh']);
const LP_LISTS = ['why', 'steps', 'faq'];
const isLeadPage = (key) => Object.prototype.hasOwnProperty.call(LEAD_PAGES, key);
function leadPageDefaults(key) {
  const P = LEAD_PAGES[key];
  const brand = getSetting('brand_name', 'Mobirapid');
  return { ...P, desc: P.desc(brand), lead: P.lead(brand) };
}
function leadPageOverrides(key) {
  const o = parseJsonSetting('lead_page_' + key, null);
  return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
}
const leadPageOn = (key) => leadPageOverrides(key).enabled !== false;
// The page as it should render: defaults with the admin's overrides applied.
function leadPage(key) {
  if (!isLeadPage(key)) return null;
  const D = leadPageDefaults(key);
  const o = leadPageOverrides(key);
  const P = { ...D, enabled: o.enabled !== false };
  for (const k of LP_TEXT) if (typeof o[k] === 'string' && o[k].trim()) P[k] = o[k];
  for (const k of LP_LISTS) if (Array.isArray(o[k]) && o[k].length) P[k] = o[k];
  const opts = o.options && typeof o.options === 'object' ? o.options : {};
  P.fields = D.fields.map((f) => (f.type === 'select' && Array.isArray(opts[f.id]) && opts[f.id].length ? { ...f, options: opts[f.id] } : f));
  return P;
}
// Header links for the enabled lead pages (shared by every server-rendered page).
function leadNavHtml() {
  const sell = leadPageOn('sell') ? `<a href="${LEAD_PAGES.sell.path}">Sell</a>` : '';
  const biz = [['corporate', 'For companies'], ['retailers', 'For retailers']].filter(([k]) => leadPageOn(k));
  return sell + (biz.length ? `<div class="nav-drop">
      <button type="button" class="nav-drop-btn" aria-expanded="false" aria-haspopup="true">Business <span class="nav-caret">&#9662;</span></button>
      <div class="nav-menu">${biz.map(([k, t]) => `<a href="${LEAD_PAGES[k].path}">${t}</a>`).join('')}</div>
    </div>` : '');
}

function leadFieldHtml(f) {
  const id = 'lf-' + f.id;
  const mark = f.required ? ' <span class="req">*</span>' : ' <span class="optional">(optional)</span>';
  const attrs = `id="${id}" data-f="${f.id}" data-label="${esc(f.label)}"${f.required ? ' required' : ''}`;
  let control;
  if (f.type === 'select') {
    control = `<select ${attrs}><option value="">Select…</option>${f.options.map((o) => `<option>${esc(o)}</option>`).join('')}</select>`;
  } else {
    control = `<input type="${f.type === 'email' ? 'email' : 'text'}" ${attrs} placeholder="${esc(f.placeholder || '')}" maxlength="200" />`;
  }
  return `<div class="field${f.half ? ' lp-half' : ''}"><label for="${id}">${esc(f.label)}${mark}</label>${control}</div>`;
}

for (const key of LEAD_PAGE_KEYS) {
  app.get(LEAD_PAGES[key].path, (req, res, next) => {
    const P = leadPage(key);
    if (!P.enabled) return next(); // switched off in the admin → falls through to the 404 page
    const base = baseUrl(req);
    const brand = getSetting('brand_name', 'Mobirapid');
    const url = base + P.path;
    const ld = [
      { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: base + '/' },
        { '@type': 'ListItem', position: 2, name: P.nav, item: url }] },
      { '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: P.faq.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) },
    ];
    const ldTag = ld.map((o) => `<script type="application/ld+json">${JSON.stringify(o).replace(/</g, '\\u003c')}</script>`).join('');
    const others = LEAD_PAGE_KEYS.filter((k) => k !== key && leadPageOn(k));
    res.send(
      pageHead(req, `${P.title} — ${brand}`, P.desc, url, ldTag) +
      siteHeaderHtml() +
      `<main class="partner lead-page lead-page-${key}">
      <section class="pt-hero">
        <div class="container pt-hero-in">
          <p class="pt-eyebrow">${esc(P.eyebrow)}</p>
          <h1>${esc(P.heading)}</h1>
          <p class="pt-lead">${P.lead}</p>
          <a class="pt-cta" href="#enquire">${esc(P.cta)}</a>
        </div>
      </section>

      <div class="container page-body">
        <section class="pt-sec">
          <h2>${esc(P.whyTitle)}</h2>
          <div class="lp-cards">${P.why.map(([t, d]) => `<div class="lp-card"><b>${esc(t)}</b><span>${esc(d)}</span></div>`).join('')}</div>
        </section>

        <section class="pt-sec">
          <h2>${esc(P.stepsTitle)}</h2>
          <ol class="pt-steps">${P.steps.map(([t, d]) => `<li><b>${esc(t)}</b><span>${esc(d)}</span></li>`).join('')}</ol>
        </section>

        <section class="pt-sec" id="enquire">
          <div class="pt-form-card">
            <h2>${esc(P.formTitle)}</h2>
            <p class="form-sub">${esc(P.formSub)}</p>
            <form id="leadPageForm" data-page="${key}" data-submit="${esc(P.submit)}" data-done="${esc(P.done)}" novalidate>
              <div class="field">
                <label for="lf-name">Full name <span class="req">*</span></label>
                <input type="text" id="lf-name" placeholder="e.g. Sachin Sharma" maxlength="120" required />
              </div>
              <div class="field">
                <label for="lf-phone">Phone number <span class="req">*</span></label>
                <div class="phone-row">
                  <input type="tel" id="lf-phone" placeholder="+91 98765 43210" required />
                  <button type="button" id="lf-sendOtp" class="otp-btn">Send code</button>
                </div>
                <small class="hint">Include your country code. We'll text you a verification code.</small>
              </div>
              <div class="field otp-field" id="lf-otpField" hidden>
                <label for="lf-otp">Enter the 6-digit code <span class="req">*</span></label>
                <div class="phone-row">
                  <input type="text" id="lf-otp" inputmode="numeric" maxlength="6" placeholder="123456" autocomplete="one-time-code" />
                  <button type="button" id="lf-verifyOtp" class="otp-btn">Verify</button>
                </div>
                <small class="hint" id="lf-otpHint"></small>
              </div>
              <div class="lp-grid">${P.fields.map(leadFieldHtml).join('')}</div>
              <div class="field">
                <label for="lf-message">${esc(P.messageLabel)} <span class="optional">(optional)</span></label>
                <textarea id="lf-message" rows="3" maxlength="1500" placeholder="${esc(P.messagePh)}"></textarea>
              </div>
              <label class="consent-row">
                <input type="checkbox" id="lf-consent" required />
                <span>I consent to ${esc(brand)} collecting and using these details to contact me about ${esc(P.consentFor)}, as described in the <a href="/p/privacy-policy" target="_blank" rel="noopener">Privacy Policy</a>. I can withdraw this consent at any time.</span>
              </label>
              <button type="submit" id="lf-submit" class="submit-btn" disabled>${esc(P.submit)}</button>
              <p class="form-status" id="lf-status" role="status"></p>
              <p class="privacy">${esc(P.note)}</p>
            </form>
          </div>
        </section>

        <section class="pt-sec">
          <h2>Frequently asked questions</h2>
          <div class="faq-list lp-faq">${P.faq.map(([q, a]) => `<details class="faq-item"><summary>${esc(q)}<span class="faq-plus">+</span></summary><div class="faq-answer">${esc(a)}</div></details>`).join('')}</div>
        </section>

        <p class="lp-also">Looking for something else? ${others.map((k) => `<a href="${LEAD_PAGES[k].path}">${esc(LEAD_PAGES[k].nav)}</a> · `).join('')}<a href="/book">Buy a refurbished MacBook</a></p>
      </div>
    </main>
    <script src="${ver('/leadform.js')}"></script>` +
      pageTail()
    );
  });
}

// Short, memorable aliases → canonical URLs.
app.get(['/sell', '/buyback'], (req, res) => res.redirect(301, LEAD_PAGES.sell.path));
app.get(['/b2b', '/business'], (req, res) => res.redirect(301, LEAD_PAGES.corporate.path));
app.get(['/retailer', '/wholesale'], (req, res) => res.redirect(301, LEAD_PAGES.retailers.path));

// Enquiry from any lead-gen page. Stored in the leads table (requirement = the
// page's tag) so it shows up in the admin Leads inbox, CSV export and lead emails.
app.post('/api/enquiry', submitLimiter, async (req, res) => {
  const b = req.body || {};
  const P = leadPage(String(b.page || ''));
  if (!P || !P.enabled) return res.status(400).json({ ok: false, error: 'Unknown form.' });
  const name = String(b.name || '').trim().slice(0, 120);
  const phone = normalizePhone(b.phone);
  if (!name) return res.status(400).json({ ok: false, error: 'Name is required.' });
  if (!phone) return res.status(400).json({ ok: false, error: 'A valid phone number is required.' });

  const input = (b.fields && typeof b.fields === 'object') ? b.fields : {};
  const cols = { company_name: '', company_email: '', interested_model: '', budget: '' };
  const details = [];
  for (const f of P.fields) {
    let v = String(input[f.id] ?? '').trim().slice(0, 200);
    if (f.type === 'select' && v && !f.options.includes(v)) v = '';
    if (f.required && !v) return res.status(400).json({ ok: false, error: `${f.label} is required.` });
    if (f.type === 'email' && v && !isEmail(v)) return res.status(400).json({ ok: false, error: 'A valid email address is required.' });
    if (!v) continue;
    if (f.col) cols[f.col] = (f.prefix || '') + v;
    else details.push(`${f.label}: ${v}`);
  }
  // DPDP Act, 2023: processing requires explicit, recorded consent.
  const consented = b.consent === true || b.consent === 'true' || b.consent === '1' || b.consent === 'on';
  if (!consented) return res.status(400).json({ ok: false, error: 'Please tick the consent box so we can process your enquiry.' });
  const otp = db.prepare('SELECT verified FROM otps WHERE phone = ?').get(phone);
  if (!otp || otp.verified !== 1) return res.status(400).json({ ok: false, error: 'Please verify your phone number first.' });

  const note = String(b.message || '').trim().slice(0, 1500);
  const message = [details.join('\n'), note].filter(Boolean).join('\n\n');
  const info = db.prepare(
    `INSERT INTO leads (name, phone, phone_verified, client_type, company_name, company_email, requirement, budget, best_time, call_type, interested_model, message, consent)
     VALUES (?, ?, 1, ?, ?, ?, ?, ?, '', '', ?, ?, ?)`
  ).run(name, phone, P.clientType, cols.company_name, cols.company_email, P.tag, cols.budget, cols.interested_model, message, 'v1 · ' + new Date().toISOString());
  const lead = db.prepare('SELECT * FROM leads WHERE id = ?').get(Number(info.lastInsertRowid));
  db.prepare('DELETE FROM otps WHERE phone = ?').run(phone);
  try { await sendLeadEmail(lead); } catch (e) { console.error('Enquiry email failed (lead still saved):', e.message); }
  sendMetaCapiLead(lead, req, {
    eventId: String(b.event_id || ''), fbp: String(b.fbp || ''), fbc: String(b.fbc || ''),
    sourceUrl: req.headers.referer || '',
  });
  res.json({ ok: true, message: P.success });
});

// ---- Shop pages (rendered shells; shop.js populates them) ----
function shopShell(req, title, bodyHtml) {
  const brand = getSetting('brand_name', 'Mobirapid');
  const reserveAmt = parseInt(String(getSetting('reserve_flat_amount', '1999')).replace(/[^\d]/g, ''), 10) || 1999;
  return pageHead(req, title + ' — ' + brand, title, baseUrl(req) + req.path, NOINDEX) +
    siteHeaderHtml() +
    `<main class="container page-body shop-page"><script>window.MOBI_RESERVE=${reserveAmt};window.MOBI_PREPAID_PCT=${parseFloat(getSetting('prepaid_discount_pct', '2')) || 0};</script>${bodyHtml}</main>` +
    `<script src="${ver('/shop.js')}"></script>` + pageTail();
}
app.get('/cart', (req, res) => {
  if (!shopOn()) return res.redirect('/');
  res.send(shopShell(req, 'Your cart', '<h1>Your cart</h1><div id="cartPage"></div>'));
});
app.get('/checkout', (req, res) => {
  if (!shopOn()) return res.redirect('/');
  res.send(shopShell(req, 'Checkout', '<h1>Checkout</h1><div id="checkoutPage"></div>'));
});
app.get('/account', (req, res) => {
  if (!shopOn()) return res.redirect('/');
  res.send(shopShell(req, 'My account', '<h1>My account</h1><p><a class="pdp-book" href="/orders">My orders</a> &nbsp; <button class="pdp-compare" id="logoutBtn">Log out</button></p>'));
});
app.get('/orders', (req, res) => {
  if (!shopOn()) return res.redirect('/');
  res.send(shopShell(req, 'My orders', '<h1>My orders</h1><div id="ordersPage"></div>'));
});
// Order confirmation page.
app.get('/order/:no', (req, res) => {
  if (!shopOn()) return res.redirect('/');
  const o = db.prepare('SELECT * FROM orders WHERE order_no = ?').get(req.params.no);
  if (!o) return res.status(404).send(shopShell(req, 'Order not found', '<h1>Order not found</h1><p><a href="/">Back to home</a></p>'));
  const items = safeJson(o.items);
  const payline = o.payment_mode === 'openbox'
    ? 'Our representative will contact you to arrange open-box delivery. You pay after inspecting the device.'
    : (o.payment_status === 'paid' ? 'Payment received.' : 'Complete your payment to confirm dispatch.');
  res.send(shopShell(req, 'Order placed', `
    <div class="order-done">
      <div class="reserve-check">✓</div>
      <h1>Order placed</h1>
      <p>Your order <strong>#${esc(o.order_no)}</strong> has been received.</p>
      <div class="order-done-items">${items.map((i) => `<div class="co-line"><span>${i.qty}× ${esc(i.name)}</span><b>₹${(i.line).toLocaleString('en-IN')}</b></div>`).join('')}
        <div class="co-line co-total"><span>Total</span><b>₹${Number(o.total).toLocaleString('en-IN')}</b></div></div>
      <p class="muted">${payline}</p>
      <p><a class="pdp-book" href="/orders">View my orders</a> &nbsp; <a class="pdp-compare" href="/#modelsSection">Continue shopping</a></p>
    </div>`));
});
// Pay online for an order via the existing PayU flow.
app.get('/pay/:no', (req, res) => {
  if (!shopOn()) return res.redirect('/');
  const o = db.prepare('SELECT * FROM orders WHERE order_no = ?').get(req.params.no);
  if (!o) return res.redirect('/');
  const reserveAmt = parseInt(String(getSetting('reserve_flat_amount', '1999')).replace(/[^\d]/g, ''), 10) || 1999;
  const amount = (o.payment_mode === 'full' ? o.total : reserveAmt); // o.total already has the prepaid discount applied
  const key = getSetting('payu_merchant_key', ''), salt = getSetting('payu_salt', '');
  if (getSetting('payu_enabled', '0') !== '1' || !key || !salt || amount <= 0) {
    return res.redirect('/order/' + encodeURIComponent(o.order_no));
  }
  const amt = Number(amount).toFixed(2);
  const txnid = 'ORD' + o.id + Date.now().toString(36);
  db.prepare('UPDATE orders SET txnid = ? WHERE id = ?').run(txnid, o.id);
  const productinfo = ('Order ' + o.order_no).slice(0, 100);
  const firstname = String(o.name || 'Customer').slice(0, 60);
  const email = String(o.email || 'orders@mobirapid.in').slice(0, 120);
  const phone = String(o.phone || '').replace(/[^\d+]/g, '').slice(0, 15);
  const base = baseUrl(req);
  const udf = ['', '', '', '', '', '', '', '', '', ''];
  const hash = crypto.createHash('sha512').update([key, txnid, amt, productinfo, firstname, email, ...udf, salt].join('|')).digest('hex');
  const f = (n, v) => `<input type="hidden" name="${n}" value="${String(v).replace(/"/g, '&quot;')}">`;
  res.send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Redirecting to secure payment…</title></head>
    <body style="font-family:sans-serif;text-align:center;padding:60px;"><p>Redirecting you to PayU secure checkout…</p>
    <form id="payu" method="POST" action="${payuUrl()}">
      ${f('key', key)}${f('txnid', txnid)}${f('amount', amt)}${f('productinfo', productinfo)}
      ${f('firstname', firstname)}${f('email', email)}${f('phone', phone)}
      ${f('surl', base + '/order/paid')}${f('furl', base + '/order/failed')}${f('hash', hash)}
    </form><script>document.getElementById('payu').submit();</script></body></html>`);
});
app.post('/order/paid', (req, res) => {
  const ok = verifyPayu(req.body);
  const o = db.prepare('SELECT * FROM orders WHERE txnid = ?').get(String(req.body.txnid || ''));
  if (o && ok) db.prepare('UPDATE orders SET payment_status = ?, amount_paid = ?, status = ? WHERE id = ?')
    .run('paid', Math.round(parseFloat(req.body.amount) || 0), 'Confirmed', o.id);
  res.redirect('/order/' + encodeURIComponent(o ? o.order_no : ''));
});
app.post('/order/failed', (req, res) => {
  const o = db.prepare('SELECT order_no FROM orders WHERE txnid = ?').get(String(req.body.txnid || ''));
  res.redirect('/order/' + encodeURIComponent(o ? o.order_no : ''));
});

app.get('/robots.txt', (req, res) => {
  res.type('text/plain').send(`User-agent: *\nAllow: /\nDisallow: /manage\nDisallow: /api/\nDisallow: /track/\nSitemap: ${baseUrl(req)}/sitemap.xml\n`);
});
app.get('/sitemap.xml', (req, res) => {
  const base = baseUrl(req);
  const today = new Date().toISOString().slice(0, 10);
  const pages = db.prepare("SELECT slug FROM content_pages WHERE slug != 'partner' ORDER BY sort_order").all();
  const posts = db.prepare('SELECT slug, updated_at, created_at FROM blog_posts WHERE published = 1 ORDER BY id DESC').all();
  const cats = db.prepare('SELECT slug, url_prefix FROM categories WHERE active = 1').all();
  const prefixOf = {}; for (const c of cats) prefixOf[c.slug] = c.url_prefix;
  const prods = db.prepare(`SELECT m.slug, m.category FROM macbook_models m
    LEFT JOIN categories c ON c.slug = m.category
    WHERE m.active = 1 AND m.slug IS NOT NULL AND (c.active = 1 OR c.slug IS NULL) ORDER BY m.sort_order`).all();
  const entries = [
    { loc: '/', lastmod: today, priority: '1.0' },
    { loc: '/book', lastmod: today, priority: '0.9' },
    { loc: '/partner', lastmod: today, priority: '0.7' },
    ...LEAD_PAGE_KEYS.filter(leadPageOn).map((k) => ({ loc: LEAD_PAGES[k].path, lastmod: today, priority: '0.8' })),
    { loc: '/compare', lastmod: today, priority: '0.7' },
    { loc: '/condition', lastmod: today, priority: '0.5' },
    { loc: '/blog', lastmod: today, priority: '0.8' },
    ...Object.keys(CITY_PAGES).map((k) => ({ loc: cityPath(k), lastmod: today, priority: '0.8' })),
    ...cats.map((c) => ({ loc: '/c/' + c.slug, lastmod: today, priority: '0.8' })),
    ...prods.map((p) => ({ loc: '/' + (prefixOf[p.category] || 'macbook') + '/' + p.slug, lastmod: today, priority: '0.7' })),
    ...pages.map((p) => ({ loc: '/p/' + p.slug, lastmod: today, priority: '0.4' })),
    ...posts.map((p) => ({ loc: '/blog/' + p.slug, lastmod: String(p.updated_at || p.created_at || today).slice(0, 10), priority: '0.6' })),
  ];
  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    entries.map((e) => `  <url><loc>${base}${e.loc}</loc><lastmod>${e.lastmod}</lastmod><priority>${e.priority}</priority></url>`).join('\n') +
    `\n</urlset>`;
  res.type('application/xml').send(xml);
});

// ---------------------------------------------------------------------------
// Blog (server-rendered for SEO)
// ---------------------------------------------------------------------------
function siteHeaderHtml() {
  const brand = esc(getSetting('brand_name', 'Mobirapid'));
  const logo = getSetting('logo_path', '');
  return `<header class="site-header"><div class="container header-inner">
  <a class="brand" href="/">${logo ? `<img class="brand-logo" src="${esc(logo)}" alt="${brand}">` : `<span class="brand-mark">${brand.charAt(0)}</span>`}<span class="brand-name">${brand}</span></a>
  <nav class="header-nav">${(() => {
    const cats = db.prepare('SELECT slug, name FROM categories WHERE active = 1 ORDER BY sort_order ASC, id ASC').all();
    const shop = cats.length ? `<div class="nav-drop">
      <button type="button" class="nav-drop-btn" aria-expanded="false" aria-haspopup="true">Shop <span class="nav-caret">&#9662;</span></button>
      <div class="nav-menu">${cats.map((c) => `<a href="/c/${esc(c.slug)}">${esc(String(c.name).replace(/^Refurbished\s+/i, ''))}</a>`).join('')}<a class="nav-menu-all" href="/#modelsSection">All products</a></div>
    </div>` : '';
    return shop;
  })()}<a href="/compare">Compare</a><a href="/condition">Condition</a><a href="/blog">Blog</a>${leadNavHtml()}<a class="nav-partner" href="/partner">Partner with us</a></nav>
  <button class="nav-toggle" type="button" aria-label="Menu" aria-expanded="false"><span></span><span></span><span></span></button>
  ${shopHeaderHtml()}
  <span class="header-ctas"><a class="header-cta header-cta-ghost" href="/partner">Partner with us</a><a class="header-cta" href="/book">${esc(getSetting('header_cta_text', 'Book Consultation'))}</a></span>
</div>
<div class="cta-bar"><a class="cta-bar-btn ghost" href="/partner">Partner with us</a><a class="cta-bar-btn" href="/book">${esc(getSetting('header_cta_text', 'Book Consultation'))}</a></div>
</header>`;
}
// Cart + account icons — only when the shop is enabled.
function shopHeaderHtml() {
  if (!shopOn()) return '';
  return `<span class="shop-icons">
    <a class="shop-ic" id="accountLink" href="/account" aria-label="Account"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 4-6 8-6s8 2 8 6"/></svg><span class="shop-ic-tx">Login</span></a>
    <a class="shop-ic" href="/cart" aria-label="Cart"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="21" r="1.6"/><circle cx="18" cy="21" r="1.6"/><path d="M2 3h3l2.5 13h11l2-8H6"/></svg><span class="shop-badge" id="cartBadge" hidden>0</span></a>
  </span>`;
}
function siteFooterHtml() {
  const legal = esc(getSetting('legal_name', '') || getSetting('brand_name', 'Mobirapid'));
  const pages = db.prepare("SELECT slug, title FROM content_pages WHERE slug != 'partner' ORDER BY sort_order ASC").all();
  const links = ['<a href="/blog">Blog</a>', '<a href="/condition">Condition grades</a>', '<a href="/partner">Partner with us</a>', ...LEAD_PAGE_KEYS.filter(leadPageOn).map((k) => `<a href="${LEAD_PAGES[k].path}">${esc(LEAD_PAGES[k].nav)}</a>`), ...Object.keys(CITY_PAGES).map((k) => `<a href="${cityPath(k)}">Refurbished MacBooks in ${CITY_PAGES[k].city}</a>`)].concat(pages.map((p) => `<a href="/p/${esc(p.slug)}">${esc(p.title)}</a>`)).join(' · ');
  let trust = '';
  try {
    const logos = (JSON.parse(getSetting('trust_logos', '[]')) || []).filter((l) => l && ((l.label || '').trim() || l.image));
    const items = (logos.length ? logos : [{ label: 'Startup India' }, { label: 'iStart Rajasthan' }, { label: 'Ingram Micro' }])
      .map((l) => l.image ? `<span class="ft-logo"><img src="${esc(l.image)}" alt="${esc(l.label || 'Partner logo')}" loading="lazy"></span>` : `<span class="ft-badge">${esc(l.label)}</span>`).join('');
    trust = `<div class="footer-trust"><div class="container footer-trust-inner"><span class="ft-label">Recognised &amp; partnered with</span>${items}</div></div>`;
  } catch { trust = ''; }
  return `<footer class="site-footer">${trust}<div class="footer-bottom"><div class="container footer-bottom-inner">
  <span>© ${new Date().getFullYear()} ${legal}. All rights reserved.</span>
  <span class="footer-links">${links}</span>
  <span class="pay-badge"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="10" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg> Secure payments · Powered by <b>PayU</b></span>
</div></div></footer>`;
}
function pageHead(req, title, desc, canonical, extra) {
  const ga = getSetting('ga_measurement_id', '').replace(/[^A-Za-z0-9-]/g, '');
  const gaTag = ga
    ? `<script async src="https://www.googletagmanager.com/gtag/js?id=${ga}"></script><script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag('js',new Date());gtag('config','${ga}');</script>`
    : '';
  return `<!DOCTYPE html><html lang="en"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${canonical}">
${HEAD_COMMON}
<meta property="og:site_name" content="${esc(getSetting('brand_name', 'Mobirapid'))}"><meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}"><meta property="og:type" content="article">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${esc(title)}"><meta name="twitter:description" content="${esc(desc)}">
<link rel="stylesheet" href="${ver('/styles.css')}">
${gaTag}${getSetting('head_code', '')}${extra || ''}
</head><body>`;
}
// Shared page tail. Includes the header "Shop" dropdown behaviour, since
// server-rendered pages don't load app.js.
const NAV_SCRIPT = `<script>(function(){var t=document.querySelector('.nav-toggle'),n=document.querySelector('.header-nav');if(t&&n){t.addEventListener('click',function(){var o=n.classList.toggle('open');t.classList.toggle('on',o);t.setAttribute('aria-expanded',o?'true':'false');});document.addEventListener('click',function(e){if(!n.contains(e.target)&&!t.contains(e.target)){n.classList.remove('open');t.classList.remove('on');t.setAttribute('aria-expanded','false');}});}document.querySelectorAll('.nav-drop').forEach(function(d){var b=d.querySelector('.nav-drop-btn');if(!b)return;b.addEventListener('click',function(e){e.preventDefault();e.stopPropagation();var o=d.classList.toggle('open');b.setAttribute('aria-expanded',o?'true':'false');});document.addEventListener('click',function(e){if(!d.contains(e.target)){d.classList.remove('open');b.setAttribute('aria-expanded','false');}});document.addEventListener('keydown',function(e){if(e.key==='Escape'){d.classList.remove('open');b.setAttribute('aria-expanded','false');}});});})();</script>`;
function pageTail() { return `${siteFooterHtml()}${NAV_SCRIPT}${shopOn() ? `<script src="${ver('/shop.js')}"></script>` : ''}${getSetting('body_code', '')}</body></html>`; }
function fmtBlogDate(s) {
  try { return new Date(String(s).replace(' ', 'T') + 'Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }); } catch { return ''; }
}

function postTags(p) { return String(p.tags || '').split(',').map((t) => t.trim()).filter(Boolean); }
function blogCardHtml(p, brand) {
  return `
    <a class="blog-card" href="/blog/${esc(p.slug)}">
      <div class="blog-cover" style="${p.cover_image ? `background-image:url('${esc(p.cover_image)}')` : ''}">${p.cover_image ? '' : '<span></span>'}</div>
      <div class="blog-card-body">
        <h3>${esc(p.title)}</h3>
        <p class="blog-excerpt">${esc(p.excerpt || '')}</p>
        <span class="blog-meta">${esc(p.author || brand)} · ${fmtBlogDate(p.created_at)}</span>
      </div>
    </a>`;
}
app.get('/blog', (req, res) => {
  const base = baseUrl(req);
  const brand = getSetting('brand_name', 'Mobirapid');
  const q = String(req.query.q || '').trim().toLowerCase();
  const tag = String(req.query.tag || '').trim().toLowerCase();
  let posts = db.prepare('SELECT slug, title, excerpt, cover_image, author, created_at, tags FROM blog_posts WHERE published = 1 ORDER BY id DESC').all();
  if (tag) posts = posts.filter((p) => postTags(p).map((t) => t.toLowerCase()).includes(tag));
  if (q) posts = posts.filter((p) => `${p.title} ${p.excerpt || ''} ${p.tags || ''}`.toLowerCase().includes(q));

  // Tag cloud from all published posts
  const allTags = {};
  for (const p of db.prepare('SELECT tags FROM blog_posts WHERE published = 1').all()) for (const t of postTags(p)) allTags[t] = (allTags[t] || 0) + 1;
  const tagChips = Object.keys(allTags).sort().map((t) =>
    `<a class="blog-tag${t.toLowerCase() === tag ? ' active' : ''}" href="/blog?tag=${encodeURIComponent(t)}">${esc(t)}</a>`).join('');

  const PER_PAGE = 9;
  const totalPages = Math.max(1, Math.ceil(posts.length / PER_PAGE));
  let page = parseInt(req.query.page, 10) || 1;
  if (page < 1) page = 1; if (page > totalPages) page = totalPages;
  const pagePosts = posts.slice((page - 1) * PER_PAGE, page * PER_PAGE);
  const qs = (pg) => { const p = new URLSearchParams(); if (req.query.q) p.set('q', req.query.q); if (req.query.tag) p.set('tag', req.query.tag); if (pg > 1) p.set('page', pg); const s = p.toString(); return '/blog' + (s ? '?' + s : ''); };
  const pager = totalPages > 1
    ? `<div class="blog-pager">${page > 1 ? `<a href="${qs(page - 1)}">← Newer</a>` : '<span></span>'}<span class="blog-pager-info">Page ${page} of ${totalPages}</span>${page < totalPages ? `<a href="${qs(page + 1)}">Older →</a>` : '<span></span>'}</div>` : '';
  const cards = pagePosts.map((p) => blogCardHtml(p, brand)).join('');
  const heading = tag ? `Articles tagged "${esc(req.query.tag)}"` : q ? `Search: "${esc(req.query.q)}"` : esc(getSetting('blog_title', 'Blog'));
  const title = getSetting('blog_title', 'Blog') + ' — ' + brand;
  const desc = getSetting('blog_subtitle', '') || `${brand} blog — MacBook guides and Apple ecosystem tips.`;
  res.send(
    pageHead(req, title, desc, base + '/blog', (tag || q) ? NOINDEX : '') +
    siteHeaderHtml() +
    `<main class="container page-body blog-index">
      <a class="back-link" href="/">← Back to home</a>
      <h1>${heading}</h1>
      <form class="blog-search" method="get" action="/blog"><input type="search" name="q" value="${esc(req.query.q || '')}" placeholder="Search articles…"><button type="submit">Search</button></form>
      ${tagChips ? `<div class="blog-tags-bar">${(tag || q) ? '<a class="blog-tag" href="/blog">All</a>' : ''}${tagChips}</div>` : ''}
      <div class="blog-grid">${cards || '<p class="muted">No articles found.</p>'}</div>
      ${pager}
    </main>` +
    pageTail()
  );
});

app.get('/blog/:slug', (req, res) => {
  const post = db.prepare('SELECT * FROM blog_posts WHERE slug = ? AND published = 1').get(req.params.slug);
  if (!post) return res.status(404).send('Post not found');
  const base = baseUrl(req);
  const brand = getSetting('brand_name', 'Mobirapid');
  const url = base + '/blog/' + esc(post.slug);
  const desc = post.meta_description || post.excerpt || post.title;
  const ld = {
    '@context': 'https://schema.org', '@type': 'BlogPosting', headline: post.title,
    description: post.excerpt || post.meta_description || post.title,
    datePublished: post.created_at, dateModified: post.updated_at || post.created_at,
    author: { '@type': 'Organization', name: post.author || brand },
    publisher: { '@type': 'Organization', name: getSetting('legal_name', '') || brand },
    mainEntityOfPage: url,
  };
  if (post.cover_image) ld.image = post.cover_image.startsWith('/') ? base + post.cover_image : post.cover_image;
  const ldTag = `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>`;

  const tags = postTags(post);
  const tagsHtml = tags.length
    ? `<div class="blog-tags-bar">${tags.map((t) => `<a class="blog-tag" href="/blog?tag=${encodeURIComponent(t)}">${esc(t)}</a>`).join('')}</div>` : '';

  // Related: prefer posts sharing a tag, then fill with latest.
  const others = db.prepare('SELECT slug, title, excerpt, cover_image, author, created_at, tags FROM blog_posts WHERE published = 1 AND id != ? ORDER BY id DESC').all(post.id);
  const lower = tags.map((t) => t.toLowerCase());
  let related = others.filter((o) => postTags(o).some((t) => lower.includes(t.toLowerCase())));
  for (const o of others) { if (related.length >= 3) break; if (!related.includes(o)) related.push(o); }
  related = related.slice(0, 3);
  const relatedHtml = related.length
    ? `<section class="blog-related"><h2>Related articles</h2><div class="blog-grid">${related.map((p) => blogCardHtml(p, brand)).join('')}</div></section>` : '';

  res.send(
    pageHead(req, post.title + ' — ' + brand, desc, url, ldTag) +
    siteHeaderHtml() +
    `<main class="container page-body blog-post"><a class="back-link" href="/blog">← All articles</a>
    <h1>${esc(post.title)}</h1>
    <p class="blog-meta">${esc(post.author || brand)} · ${fmtBlogDate(post.created_at)}</p>
    ${post.cover_image ? `<img class="blog-hero-img" src="${esc(post.cover_image)}" alt="${esc(post.title)}"${imgSize(post.cover_image)}>` : ''}
    <div class="page-content blog-content">${post.content || ''}</div>
    ${tagsHtml}
    <div class="blog-cta"><a class="hero-button" href="/book">Book a free consultation →</a></div>
    ${relatedHtml}
    </main>` +
    pageTail()
  );
});

// ===========================================================================
// PUBLIC API
// ===========================================================================

// Site content for the landing page
app.get('/api/site', (req, res) => {
  const all = getAllSettings();
  const s = {};
  for (const k of Object.keys(all)) if (!PRIVATE_KEYS.has(k) && !k.startsWith('lead_page_')) s[k] = all[k]; // never expose secrets
  // Only products in active categories (a hidden category hides all its products site-wide).
  const models = db
    .prepare(`SELECT m.* FROM macbook_models m
              LEFT JOIN categories c ON c.slug = m.category
              WHERE m.active = 1 AND (c.active = 1 OR c.slug IS NULL)
              ORDER BY m.sort_order ASC, m.id ASC`)
    .all();
  const pages = db
    .prepare("SELECT slug, title FROM content_pages WHERE slug != 'partner' ORDER BY sort_order ASC, title ASC")
    .all();
  const posts = getSetting('blog_enabled', '1') === '1'
    ? db.prepare('SELECT slug, title, excerpt, cover_image, author, created_at FROM blog_posts WHERE published = 1 ORDER BY id DESC LIMIT 3').all()
    : [];
  const reviewsEnabled = getSetting('reviews_enabled', '0') === '1';
  let reviews = reviewsEnabled
    ? db.prepare('SELECT id, author, rating, text, date_label FROM reviews WHERE active = 1 ORDER BY sort_order ASC, id ASC').all()
    : [];
  // Live Google rating (overrides the manual rating/count, and reviews if available)
  if (googleLiveEnabled()) {
    if (Date.now() - gCache.at > G_TTL) refreshGoogleRating(); // async refresh; serve cached meanwhile
    if (gCache.rating != null) { s.google_rating = String(gCache.rating); s.google_review_count = String(gCache.count || 0); }
    if (reviewsEnabled && gCache.reviews && gCache.reviews.length) reviews = gCache.reviews;
  }
  res.json({
    ok: true,
    settings: {
      ...s,
      reviews_enabled: reviewsEnabled,
      about_enabled: getSetting('about_enabled', '1') === '1',
      contact_enabled: getSetting('contact_enabled', '1') === '1',
      blog_enabled: getSetting('blog_enabled', '1') === '1',
      qc_enabled: getSetting('qc_enabled', '1') === '1',
      qc_video_enabled: getSetting('qc_video_enabled', '1') === '1',
      qc_items: parseJsonSetting('qc_items', []),
      faq_enabled: getSetting('faq_enabled', '1') === '1',
      faq_items: parseJsonSetting('faq_items', []),
      usps_enabled: getSetting('usps_enabled', '1') === '1',
      usps: parseJsonSetting('usps', []),
      trust_points: parseJsonSetting('trust_points', []),
      requirement_options: parseJsonSetting('requirement_options', []),
      budget_options: parseJsonSetting('budget_options', []),
      lead_pages: Object.fromEntries(LEAD_PAGE_KEYS.map((k) => [k, leadPageOn(k)])),
    },
    models,
    categories: db.prepare('SELECT slug, name, singular, url_prefix, tagline, fields, price_note, sort_order, icon_image, CASE WHEN show_home = 0 THEN 0 ELSE 1 END AS show_home FROM categories WHERE active = 1 ORDER BY sort_order ASC, id ASC').all(),
    pages,
    reviews,
    posts,
  });
});

// security.txt (RFC 9116) — how to report a security issue. Expires auto-renews.
app.get(['/.well-known/security.txt', '/security.txt'], (req, res) => {
  const email = getSetting('customer_care_email', '') || getSetting('footer_email', '') || 'security@mobirapid.com';
  const expires = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
  const host = req.headers.host || 'mobirapid.in';
  res.type('text/plain').send(
    `Contact: mailto:${email}\n` +
    `Expires: ${expires}\n` +
    `Preferred-Languages: en\n` +
    `Canonical: https://${host}/.well-known/security.txt\n`
  );
});

// Compare page (server-rendered fallback + interactive picker)
app.get('/compare', (req, res) => {
  const base = baseUrl(req);
  const brand = getSetting('brand_name', 'Mobirapid');
  const priceNote = getSetting('price_note', '');
  const models = db.prepare('SELECT * FROM macbook_models WHERE active = 1 ORDER BY sort_order ASC, id ASC').all();
  const ROWS = [
    ['price', 'Price'], ['cpu', 'Chip / CPU'], ['gpu', 'GPU'], ['memory', 'Memory'],
    ['storage', 'Storage'], ['display', 'Display'], ['condition_grade', 'Condition'], ['warranty', 'Warranty'],
  ];
  // Server-rendered fallback: full spec table for all models (SEO + no-JS)
  const fallbackCols = models.map((m) =>
    `<th scope="col"><a href="${esc(productUrl(m))}">${esc(m.name)}</a></th>`).join('');
  const fallbackRows = ROWS.map(([k, label]) =>
    `<tr><th scope="row">${esc(label)}</th>${models.map((m) => `<td>${esc(m[k] || '—')}</td>`).join('')}</tr>`).join('');
  const fallback = `<div class="cmp-scroll"><table class="cmp-table"><thead><tr><th></th>${fallbackCols}</tr></thead>
    <tbody>${fallbackRows}</tbody></table></div>`;

  const data = models.map((m) => ({
    slug: m.slug, name: m.name, url: productUrl(m), image: m.image || '', price: m.price || '', mrp: m.mrp || '', condition_prices: m.condition_prices || '', best_for: m.best_for || '', badge: m.badge || '',
    cpu: m.cpu || '', gpu: m.gpu || '', memory: m.memory || '', storage: m.storage || '',
    display: m.display || '', condition_grade: m.condition_grade || '', warranty: m.warranty || '',
  }));
  const jsonData = JSON.stringify(data).replace(/</g, '\\u003c');
  const jsonRows = JSON.stringify(ROWS);
  const preIds = String(req.query.ids || '').split(',').map((s) => s.trim()).filter(Boolean);

  const ld = {
    '@context': 'https://schema.org', '@type': 'ItemList', name: 'Compare refurbished MacBooks',
    itemListElement: models.map((m, i) => ({ '@type': 'ListItem', position: i + 1, url: base + productUrl(m), name: m.name })),
  };
  const ldTag = `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>`;

  res.send(
    pageHead(req, 'Compare Refurbished MacBooks — ' + brand,
      'Compare refurbished MacBook models side by side — chip, CPU & GPU cores, memory, storage, display and price. Pick the right Mac for your work.',
      base + '/compare', ldTag + (Object.keys(req.query).length ? NOINDEX : '')) +
    siteHeaderHtml() +
    `<main class="container page-body cmp">
      <a class="back-link" href="/#modelsSection">← All MacBooks</a>
      <h1>Compare refurbished MacBooks</h1>
      <p class="cmp-intro">Select up to four models to compare specs side by side.${priceNote ? ' ' + esc(priceNote) + '.' : ''}</p>
      <div class="cmp-picker" id="cmpPicker">${models.map((m) =>
        `<label class="cmp-chip"><input type="checkbox" value="${esc(m.slug)}"> ${esc(m.name)}</label>`).join('')}</div>
      <div id="cmpApp" hidden></div>
      <noscript>${fallback}</noscript>
      <div id="cmpFallback">${fallback}</div>
    </main>
    <script>
    (function(){
      var DATA = ${jsonData}, ROWS = ${jsonRows}, PRE = ${JSON.stringify(preIds)};
      var picker = document.getElementById('cmpPicker');
      var app = document.getElementById('cmpApp');
      var fallback = document.getElementById('cmpFallback');
      var boxes = Array.prototype.slice.call(picker.querySelectorAll('input'));
      function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];});}
      function selected(){return boxes.filter(function(b){return b.checked;}).map(function(b){return b.value;});}
      function bySlug(s){for(var i=0;i<DATA.length;i++){if(DATA[i].slug===s)return DATA[i];}return null;}
      function build(){
        var sel = selected();
        if(!sel.length){app.innerHTML='<p class="cmp-empty">Pick at least two models above to compare.</p>';return;}
        var models = sel.map(bySlug).filter(Boolean);
        var head='<tr><th></th>'+models.map(function(m){
          return '<th scope="col"><div class="cmp-card">'+
            (m.image?'<img src="'+esc(m.image)+'" alt="'+esc(m.name)+'">':'<div class="cmp-ph"></div>')+
            (m.badge?'<span class="cmp-badge">'+esc(m.badge)+'</span>':'')+
            '<a href="'+esc(m.url||('/macbook/'+m.slug))+'">'+esc(m.name)+'</a></div></th>';
        }).join('')+'</tr>';
        var body=ROWS.map(function(r){
          return '<tr><th scope="row">'+esc(r[1])+'</th>'+models.map(function(m){
            return '<td'+(r[0]==='price'?' class="cmp-price"':'')+'>'+esc(m[r[0]]||'—')+'</td>';
          }).join('')+'</tr>';
        }).join('');
        var cta='<tr><th scope="row"></th>'+models.map(function(m){
          return '<td><a class="cmp-book" href="/book?model='+encodeURIComponent(m.slug)+'#lead-form">Book Now →</a></td>';
        }).join('')+'</tr>';
        app.innerHTML='<div class="cmp-scroll"><table class="cmp-table cmp-live"><thead>'+head+'</thead><tbody>'+body+cta+'</tbody></table></div>';
      }
      function limit(){
        var sel=selected();
        boxes.forEach(function(b){var over=sel.length>=4&&!b.checked;b.disabled=over;b.parentNode.classList.toggle('disabled',over);});
      }
      function syncUrl(){
        var sel=selected();var u=new URL(location.href);
        if(sel.length)u.searchParams.set('ids',sel.join(','));else u.searchParams.delete('ids');
        history.replaceState(null,'',u);
      }
      boxes.forEach(function(b){b.addEventListener('change',function(){limit();build();syncUrl();});});
      // initial selection: from ?ids or first three
      var init = PRE.filter(function(s){return bySlug(s);});
      if(!init.length) init = DATA.slice(0,3).map(function(m){return m.slug;});
      boxes.forEach(function(b){b.checked = init.indexOf(b.value)>-1;});
      fallback.hidden=true; app.hidden=false; limit(); build();
    })();
    </script>` +
    pageTail()
  );
});

// --- Category helpers ---
function catByPrefix(prefix) { return db.prepare('SELECT * FROM categories WHERE url_prefix = ? AND active = 1').get(prefix); }
function catBySlug(slug) { return db.prepare('SELECT * FROM categories WHERE slug = ? AND active = 1').get(slug); }
function catForProduct(m) { return db.prepare('SELECT * FROM categories WHERE slug = ?').get(m.category) || { slug: m.category, name: 'Products', singular: 'Product', url_prefix: 'macbook', fields: 'macbook' }; }
function productUrl(m, cat) { return '/' + (cat || catForProduct(m)).url_prefix + '/' + m.slug; }
// Flat "Reserve with ₹X" button. Uses a fixed PayU payment link if set, else the dynamic flow.
// Booking amount = max(percent of sale price, floor). Both admin-configurable.
// GST / price note: per-product override → category note → global default.
function priceNoteFor(m, cat) {
  return (m.price_note || '').trim() || ((cat && cat.price_note) || '').trim() || getSetting('price_note', '');
}
function bookingAmount(priceLike) {
  const price = digits(priceLike);
  if (!price) return 0;
  const pct = parseFloat(getSetting('booking_percent', '10')) || 0;
  const floor = parseInt(String(getSetting('booking_min_amount', '3999')).replace(/[^\d]/g, ''), 10) || 0;
  return Math.max(Math.round(price * pct / 100), floor);
}
// Effective price for a product (falls back to the lowest condition variant).
function effectivePrice(m) {
  if (digits(m.price)) return digits(m.price);
  const lv = lowestVariant(m);
  return lv ? digits(lv.price) : 0;
}
// Single source of truth for a product's booking amount — used by BOTH the
// "Book with ₹X" button and the /reserve payment page, so they always match.
function bookingAmountForSlug(slug) {
  const m = db.prepare('SELECT price, condition_prices FROM macbook_models WHERE slug = ? AND active = 1').get(slug);
  if (!m) return 0;
  const isDeal = getSetting('offer_model_slug', '') === slug;
  const explicit = digits(isDeal ? getSetting('offer_reserve_amount', '') : '');
  if (explicit) return explicit;
  return bookingAmount(effectivePrice(m));
}
function reserveButton(slug, cls) {
  if (getSetting('reserve_button_enabled', '1') !== '1') return '';
  const link = getSetting('reserve_payment_link', '').trim();
  const payuOn = getSetting('payu_enabled', '0') === '1';
  if (!link && !payuOn) return '';
  const amt = bookingAmountForSlug(slug);
  if (!amt) return '';
  const href = link || ('/reserve?model=' + encodeURIComponent(slug));
  const ext = link ? ' target="_blank" rel="noopener"' : '';
  return `<a class="${cls || 'pdp-reserve'}" href="${esc(href)}"${ext}>Book with ₹${amt.toLocaleString('en-IN')} →</a>`;
}

// A product is out of stock when its badge says "Sold out" / "Out of stock".
function isSoldOut(m) { return /sold|out\s*of\s*stock/i.test(m.badge || ''); }
// Bare numbers entered as prices get the ₹ symbol and Indian grouping automatically
// ("14000" -> "₹14,000"). Values that already have ₹ or contain text pass through unchanged.
function normalizePrice(s) {
  const t = String(s || '').trim();
  if (!t || t.includes('₹')) return t;
  const numeric = t.replace(/(?:rs\.?|inr)/i, '').replace(/[,\s]/g, '');
  if (/^\d+(\.\d+)?$/.test(numeric)) return '₹' + Number(numeric).toLocaleString('en-IN');
  return t;
}
// "Best for" use-case tags shown under the price (comma-separated on the model row).
function bestForHtml(m, max) {
  const tags = String(m.best_for || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, max || 6);
  if (!tags.length) return '';
  return `<div class="bestfor"><span class="bestfor-label">Best for:</span>${tags.map((t) => `<span class="bestfor-tag">${esc(t)}</span>`).join('')}</div>`;
}
// Per-condition price variations: JSON [{grade, price, mrp}] on the model row (empty = single price).
function condPrices(m) {
  // Variant rows: {grade?, ram?, storage?, price, mrp?} — any combination of the three attributes.
  try { const v = JSON.parse(m.condition_prices || '[]'); return Array.isArray(v) ? v.filter((r) => r && r.price && (r.grade || r.ram || r.storage)) : []; } catch { return []; }
}
// Human-readable variant identity, e.g. "Very Good · 16GB · 512GB". Used as the cart/checkout variant key too.
function variantKey(v) { return [v.grade, v.ram, v.storage].map((x) => String(x || '').trim()).filter(Boolean).join(' · '); }
const priceNum2 = (s) => parseFloat(String(s || '').replace(/[^\d.]/g, '')) || 0;
// Lowest-priced variant (for "From ₹X" on cards); null when the product has no variations.
function lowestVariant(m) {
  const v = condPrices(m);
  if (!v.length) return null;
  return v.reduce((a, b) => (priceNum2(b.price) < priceNum2(a.price) ? b : a));
}
// Strike-through MRP + auto "% off" tag when the MRP is higher than the selling price.
function discountInfo(m) {
  const num = (s) => parseFloat(String(s || '').replace(/[^\d.]/g, '')) || 0;
  const mrp = num(m.mrp), price = num(m.price);
  if (!mrp || !price || mrp <= price) return null;
  const pct = Math.round(((mrp - price) / mrp) * 100);
  return { mrp: '₹' + Math.round(mrp).toLocaleString('en-IN'), pct };
}
function discountHtml(m) {
  const d = discountInfo(m);
  return d ? ` <span class="mrp-strike">${esc(d.mrp)}</span> <span class="off-tag">${d.pct}% off</span>` : '';
}
// CTA shown on out-of-stock products — takes the visitor to the lead form with the model pre-noted.
function availabilityButton(m, cls) {
  return `<a class="${cls || 'pdp-avail'}" href="/book?notify=${encodeURIComponent(m.slug)}#lead-form">Check future availability →</a>`;
}

// Product detail page (server-rendered, Product schema) — category-aware.
// Generic route: /:prefix/:slug where :prefix matches a category url_prefix (else next()).
app.get('/:prefix/:slug', (req, res, next) => {
  const cat = catByPrefix(req.params.prefix);
  if (!cat) return next(); // not a product prefix — let /p/:slug, /blog/:slug, etc. handle it
  const m = db.prepare('SELECT * FROM macbook_models WHERE slug = ? AND category = ? AND active = 1').get(req.params.slug, cat.slug);
  if (m) return renderProductPage(req, res, m, cat);
  // Slug exists but under a DIFFERENT (or renamed) category prefix → 301 to the correct URL.
  // Keeps old /macbook/… links and shared/ad links working after a category rename.
  const any = db.prepare('SELECT * FROM macbook_models WHERE slug = ? AND active = 1').get(req.params.slug);
  if (any) return res.redirect(301, productUrl(any));
  return res.status(404).send('Product not found');
});

// Extra product-page content, built only from what the admin has entered (description, specs,
// condition grades, warranty, USPs, FAQ) so it can never disagree with the rest of the site.
function pdpExtraHtml(m, cat, isPhone) {
  const out = [];
  const kind = isPhone ? 'phone' : (isAppleProduct(m) ? 'MacBook' : 'device');
  const bits = [m.cpu, m.memory, m.storage].filter(Boolean);
  const about = [];
  if (m.description) about.push(esc(m.description));
  if (bits.length) about.push(`This ${isNewUnit(m, cat) ? 'unit' : 'refurbished unit'} is configured with ${esc(bits.join(', '))}${m.display ? `, and a ${esc(m.display)} display` : ''}.`);
  if (m.best_for) about.push(`It is a good fit for ${esc(String(m.best_for).split(',').map((t) => t.trim()).filter(Boolean).join(', ').toLowerCase())}.`);
  if (m.battery_health) about.push(`Battery health: ${esc(m.battery_health)}.`);
  if (about.length) out.push(`<section class="pdp-section"><h2>About this ${kind}</h2>${about.map((p) => `<p>${p}</p>`).join('')}</section>`);

  const grades = parseJsonSetting('condition_grades', []);
  const g = (Array.isArray(grades) ? grades : []).find((x) => x && String(x.grade || '').trim().toLowerCase() === String(m.condition_grade || '').trim().toLowerCase());
  if (g && (g.summary || g.detail)) {
    out.push(`<section class="pdp-section"><h2>Condition: ${esc(g.grade)}</h2>${g.summary ? `<p><b>${esc(g.summary)}.</b></p>` : ''}${g.detail ? `<p>${esc(g.detail).replace(/\n/g, '<br>')}</p>` : ''}<p><a href="/condition">See how all our condition grades compare →</a></p></section>`);
  }

  out.push(`<section class="pdp-section"><h2>Warranty</h2><p>${m.warranty ? `This ${kind} comes with: <b>${esc(m.warranty)}</b>.` : `The warranty for this ${kind} is confirmed with you at purchase.`} The warranty covers hardware faults that arise in normal use. Accidental damage, liquid damage and unauthorised repair are not covered. To make a claim, contact us with your invoice and the device serial number.</p><p><a href="/p/warranty-policy">Read the full warranty policy →</a></p></section>`);

  const usps = parseJsonSetting('usps', []);
  const list = (Array.isArray(usps) ? usps : []).filter((u) => u && String(u.title || '').trim());
  if (list.length) out.push(`<section class="pdp-section"><h2>Included with every purchase</h2><ul class="pdp-included">${list.map((u) => `<li>${esc(u.title)}${u.note ? ` <span>(${esc(u.note)})</span>` : ''}</li>`).join('')}</ul></section>`);

  const faq = siteFaqHtml();
  if (faq) out.push(`<section class="pdp-section"><h2>${esc(getSetting('faq_title', 'Frequently asked questions'))}</h2><div class="faq-list">${faq}</div></section>`);
  return out.join('\n');
}

function renderProductPage(req, res, m, cat) {
  const isPhone = cat.fields === 'phone';
  const base = baseUrl(req);
  const brand = getSetting('brand_name', 'Mobirapid');
  const priceNote = priceNoteFor(m, cat);
  const bookUrl = `/book?model=${encodeURIComponent(m.slug)}#lead-form`;
  const priceNum = String(m.price || '').replace(/[^\d.]/g, '');
  const ld = {
    '@context': 'https://schema.org', '@type': 'Product', name: m.name,
    description: m.description || m.specs || m.name,
    category: (isNewUnit(m, cat) ? '' : 'Refurbished ') + (isPhone ? 'Mobile Phone' : 'Laptop'),
    itemCondition: schemaCondition(m, cat),
  };
  if (isAppleProduct(m)) ld.brand = { '@type': 'Brand', name: 'Apple' };
  if (m.image) ld.image = m.image.startsWith('/') ? base + m.image : m.image;
  const specRows = isPhone
    ? [['Processor', m.cpu], ['Storage', m.storage], ['Battery health', m.battery_health], ['Colour', m.colour], ['Condition', m.condition_grade ? m.condition_grade + (isNewUnit(m, cat) ? '' : ' (refurbished)') : ''], ['Warranty', m.warranty]]
    : [['Chip / CPU', m.cpu], ['GPU', m.gpu], ['Memory (RAM)', m.memory], ['Storage', m.storage], ['Display', m.display], ['Condition', m.condition_grade ? m.condition_grade + (isNewUnit(m, cat) ? '' : ' (refurbished)') : ''], ['Warranty', m.warranty]];
  const rows = specRows.filter((r) => r[1]);
  const props = rows.filter((r) => !/Condition|Warranty/.test(r[0]));
  if (props.length) ld.additionalProperty = props.map((p) => ({ '@type': 'PropertyValue', name: p[0], value: p[1] }));
  const soldOut = isSoldOut(m);
  // Condition-based price variations (if configured) — buyer picks the condition on the page.
  const variants = condPrices(m);
  const defVariant = variants.length ? (variants.find((v) => v.grade === m.condition_grade) || variants[0]) : null;
  const availLd = soldOut ? 'https://schema.org/OutOfStock' : 'https://schema.org/InStock';
  if (variants.length) {
    const nums = variants.map((v) => priceNum2(v.price)).filter(Boolean);
    ld.offers = { '@type': 'AggregateOffer', lowPrice: Math.min(...nums), highPrice: Math.max(...nums), priceCurrency: 'INR', offerCount: variants.length, availability: availLd, itemCondition: schemaCondition(m, cat), url: base + productUrl(m, cat) };
  } else if (priceNum) ld.offers = { '@type': 'Offer', price: priceNum, priceCurrency: 'INR', availability: availLd, itemCondition: schemaCondition(m, cat), url: base + productUrl(m, cat) };
  const ldTag = `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>`;
  const desc = (m.description || m.specs || m.name).slice(0, 180);
  const badge = m.badge ? `<span class="pdp-badge ${soldOut ? 'soldout' : /hot/i.test(m.badge) ? 'hot' : 'avail'}">${esc(m.badge)}</span>` : '';
  const metaBits = isPhone
    ? [m.condition_grade ? `<a class="pdp-tag cond-pill ${gradeBadgeClass(m.condition_grade)}" href="/condition" title="What does this grade mean?">${esc(m.condition_grade)} ⓘ</a>` : '', m.battery_health ? `<span class="pdp-tag">Battery ${esc(m.battery_health)}</span>` : '', m.warranty ? `<span class="pdp-tag">${esc(m.warranty)}</span>` : '']
    : [m.condition_grade ? `<a class="pdp-tag cond-pill ${gradeBadgeClass(m.condition_grade)}" href="/condition" title="What does this grade mean?">${esc(m.condition_grade)} ⓘ</a>` : '', m.warranty ? `<span class="pdp-tag">${esc(m.warranty)}</span>` : ''];
  res.send(
    pageHead(req, m.name + ' — ' + brand, desc, base + productUrl(m, cat), ldTag) +
    siteHeaderHtml() +
    `<main class="container page-body pdp">
      <a class="back-link" href="/c/${esc(cat.slug)}">← All ${esc(cat.name)}</a>
      <div class="pdp-grid">
        ${(() => {
          let gallery = [];
          try { gallery = JSON.parse(m.images || '[]'); } catch { gallery = []; }
          if (!gallery.length && m.image) gallery = [m.image];
          gallery = gallery.filter(Boolean);
          if (!gallery.length) return `<div class="pdp-media"><div class="pdp-media-ph"><span></span></div>${badge}</div>`;
          const main = `<div class="pdp-media" id="pdpMain">${badge}<img id="pdpMainImg" src="${esc(gallery[0])}" alt="${esc(m.name)}"${imgSize(gallery[0])} fetchpriority="high"></div>`;
          const thumbs = gallery.length > 1
            ? `<div class="pdp-thumbs" id="pdpThumbs">${gallery.map((g, i) => `<button type="button" class="pdp-thumb${i === 0 ? ' on' : ''}" data-img="${esc(g)}"><img src="${esc(g)}" alt="${esc(m.name)} photo ${i + 1}" loading="lazy"></button>`).join('')}</div>`
            : '';
          return `<div class="pdp-gallery">${main}${thumbs}</div>`;
        })()}
        <div class="pdp-info">
          <h1>${esc(m.name)}</h1>
          ${m.specs ? `<p class="pdp-specs">${esc(m.specs)}</p>` : ''}
          ${(() => {
            if (!defVariant) return m.price ? `<div class="pdp-price">${esc(m.price)}${discountHtml(m)} ${priceNote ? `<span class="pdp-gst">${esc(priceNote)}</span>` : ''}</div>` : '<div class="pdp-price-req">Price on request</div>';
            const dm = priceNum2(defVariant.mrp), dp = priceNum2(defVariant.price), hasD = dm > dp;
            // One chip group per attribute that any variant uses (Condition / RAM / Storage).
            const attrs = [['grade', 'Condition', '/condition'], ['ram', 'RAM', ''], ['storage', 'Storage', '']]
              .map(([k, label, link]) => ({ k, label, link, vals: [...new Set(variants.map((v) => String(v[k] || '').trim()).filter(Boolean))] }))
              .filter((g) => g.vals.length);
            const single = attrs.length === 1; // classic condition-only setup → show price on each chip
            const priceOf = (k, val) => { const r = variants.find((v) => String(v[k] || '').trim() === val); return r ? r.price : ''; };
            const groups = attrs.map((g) => `<div class="pdp-cond-label">${g.label} ${g.link ? `<a href="${g.link}" title="What do these grades mean?">ⓘ</a>` : ''}</div>
              <div class="pdp-cond-opts">${g.vals.map((val) => `<button type="button" class="pdp-cond-opt${String(defVariant[g.k] || '').trim() === val ? ' on' : ''}" data-attr="${g.k}" data-val="${esc(val)}"><b>${esc(val)}</b>${single ? `<small>${esc(priceOf(g.k, val))}</small>` : ''}</button>`).join('')}</div>`).join('');
            return `<div class="pdp-price"><span id="pdpPriceVal">${esc(defVariant.price)}</span> <span class="mrp-strike" id="pdpStrike"${hasD ? '' : ' hidden'}>${hasD ? '₹' + Math.round(dm).toLocaleString('en-IN') : ''}</span> <span class="off-tag" id="pdpOff"${hasD ? '' : ' hidden'}>${hasD ? Math.round(((dm - dp) / dm) * 100) + '% off' : ''}</span> ${priceNote ? `<span class="pdp-gst">${esc(priceNote)}</span>` : ''}</div>
            <div id="condOpts">${groups}<input type="hidden" id="pdpVariantKey" value="${esc(variantKey(defVariant))}"></div>`;
          })()}
          ${bestForHtml(m)}
          <div class="pdp-meta">${metaBits.filter(Boolean).join('')}</div>
          ${m.description ? `<p class="pdp-desc">${esc(m.description)}</p>` : ''}
          ${soldOut ? '<p class="pdp-oos-note">This product is currently <strong>out of stock</strong>. Leave your details and we\'ll tell you when it\'s available again.</p>' : ''}
          <div class="pdp-actions">
            ${(() => {
              if (soldOut) return `${availabilityButton(m, 'pdp-book pdp-avail')}
                ${!isPhone ? `<a class="pdp-compare" href="/compare?ids=${encodeURIComponent(m.slug)}">Compare with other models</a>` : ''}`;
              const canBuy = shopOn() && effectivePrice(m) > 0;   // priced products only
              const g = defVariant ? variantKey(defVariant) : '';
              const prepaidPct = parseFloat(getSetting('prepaid_discount_pct', '2')) || 0;
              const prepaidNote = prepaidPct > 0 ? `<p class="pdp-prepaid-note">${prepaidPct}% discount on prepaid order</p>` : '';
              const shopBtns = canBuy ? `<button class="pdp-book pdp-buynow" data-buy-now data-pdp="1" data-slug="${esc(m.slug)}" data-grade="${esc(g)}">Buy Now with full amount →</button>
                <button class="pdp-book pdp-addcart" data-add-cart data-pdp="1" data-slug="${esc(m.slug)}" data-grade="${esc(g)}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="21" r="1.6"/><circle cx="18" cy="21" r="1.6"/><path d="M2 3h3l2.5 13h11l2-8H6"/></svg> Add to cart</button>${prepaidNote}` : '';
              let book = reserveButton(m.slug, canBuy ? 'pdp-reserve' : 'pdp-book'); // '' if PayU off / no price
              if (book) book += `<p class="pdp-openbox-note">For <a href="/p/open-box-delivery">Open Box Delivery</a> — pay the balance after inspecting the device</p>`;
              // Consultation button only when nothing else is available (no buy, no booking button).
              const consultPrimary = !canBuy && !book;
              const consult = consultPrimary ? `<a class="pdp-book" id="pdpBookBtn" data-base="/book?model=${encodeURIComponent(m.slug)}" href="${defVariant ? `/book?model=${encodeURIComponent(m.slug)}&cond=${encodeURIComponent(variantKey(defVariant))}#lead-form` : bookUrl}">Book a consultation</a>` : '';
              const video = `<a class="pdp-book pdp-video" rel="nofollow" href="/track/video-call?model=${encodeURIComponent(m.slug)}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m16 13 5.2 3.5a.5.5 0 0 0 .8-.4V7.9a.5.5 0 0 0-.8-.4L16 11"/><rect x="2" y="6" width="14" height="12" rx="2"/></svg> Schedule video call</a>`;
              const compare = !isPhone ? `<a class="pdp-compare" href="/compare?ids=${encodeURIComponent(m.slug)}">Compare with other models</a>` : '';
              return `${book}${consult}${video}${shopBtns}${compare}`;
            })()}
          </div>
          <ul class="pdp-trust">
            <li>✓ 35-point quality check</li>
            <li>✓ GST invoice with serial number</li>
            <li>✓ Free video-call verification before you pay</li>
          </ul>
        </div>
      </div>
      ${(() => {
        const openBox = /new|sealed|open box/i.test(m.condition_grade || '');
        const wMain = openBox ? 'Brand warranty' : '6 months warranty';
        const wSub = openBox ? 'Manufacturer warranty' : 'Mobirapid warranty';
        return `<div class="pdp-trustbar">
          <a class="pdp-tb" href="/p/refund-policy">
            <span class="pdp-tb-ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/></svg></span><span class="pdp-tb-tx"><b>Easy returns</b><small>Read return policy</small></span>
          </a>
          <div class="pdp-tb">
            <span class="pdp-tb-ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/></svg></span><span class="pdp-tb-tx"><b>${wMain}</b><small>${wSub}</small></span>
          </div>
          <div class="pdp-tb">
            <span class="pdp-tb-ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 18V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a1 1 0 0 0 1 1h2"/><path d="M15 18h-5"/><path d="M20 18h2v-7l-3-5h-5v12"/><circle cx="7" cy="18" r="2"/><circle cx="17" cy="18" r="2"/></svg></span><span class="pdp-tb-tx"><b>Free shipping</b><small>Across India</small></span>
          </div>
        </div>`;
      })()}
      ${rows.length ? `<section class="pdp-section">
          <h2>Full configuration</h2>
          <table class="pdp-spec-table"><tbody>
            ${rows.map((r) => `<tr><th>${esc(r[0])}</th><td>${esc(r[1])}</td></tr>`).join('')}
          </tbody></table>
        </section>` : ''}
      ${(!isPhone && m.software) ? `<section class="pdp-section">
        <h2>What can this MacBook run?</h2>
        <p class="pdp-software">${esc(m.software)}</p>
      </section>` : ''}
      ${pdpExtraHtml(m, cat, isPhone)}
    </main>
    <script>(function(){var t=document.getElementById('pdpThumbs');if(!t)return;var main=document.getElementById('pdpMainImg');t.addEventListener('click',function(e){var b=e.target.closest('.pdp-thumb');if(!b)return;main.src=b.getAttribute('data-img');t.querySelectorAll('.pdp-thumb').forEach(function(x){x.classList.toggle('on',x===b);});});})();</script>
    <script>(function(){var w=document.getElementById('condOpts');if(!w)return;
      var V=${JSON.stringify(variants).replace(/</g, '\\u003c')};
      var KEYS=['grade','ram','storage'].filter(function(k){return V.some(function(r){return String(r[k]||'').trim();});});
      var pv=document.getElementById('pdpPriceVal'),st=document.getElementById('pdpStrike'),off=document.getElementById('pdpOff'),book=document.getElementById('pdpBookBtn'),keyEl=document.getElementById('pdpVariantKey');
      var num=function(s){return parseFloat(String(s||'').replace(/[^\\d.]/g,''))||0;};
      var val=function(r,k){return String(r[k]||'').trim();};
      var kOf=function(r){return KEYS.map(function(k){return val(r,k);}).filter(Boolean).join(' \\u00b7 ');};
      var sel={};
      function apply(row){
        KEYS.forEach(function(k){sel[k]=val(row,k);});
        w.querySelectorAll('.pdp-cond-opt').forEach(function(x){x.classList.toggle('on',sel[x.dataset.attr]===x.dataset.val);});
        var p=num(row.price),mv=num(row.mrp),has=mv>p;
        if(pv)pv.textContent=row.price;
        if(st){st.hidden=!has;if(has)st.textContent='₹'+Math.round(mv).toLocaleString('en-IN');}
        if(off){off.hidden=!has;if(has)off.textContent=Math.round(((mv-p)/mv)*100)+'% off';}
        var key=kOf(row);
        if(book&&book.dataset.base)book.href=book.dataset.base+'&cond='+encodeURIComponent(key)+'#lead-form';
        if(keyEl)keyEl.value=key;
        document.querySelectorAll('[data-pdp="1"]').forEach(function(b){b.setAttribute('data-grade',key);});
      }
      // Initial selection from the server-rendered default.
      (function(){var k0=keyEl?keyEl.value:'';var r0=V.find(function(r){return kOf(r)===k0;})||V[0];if(r0)KEYS.forEach(function(k){sel[k]=val(r0,k);});})();
      w.addEventListener('click',function(e){var b=e.target.closest('.pdp-cond-opt');if(!b)return;
        var k=b.dataset.attr,v2=b.dataset.val;
        var row=V.find(function(r){return KEYS.every(function(x){return val(r,x)===(x===k?v2:sel[x]);});});
        if(!row)row=V.find(function(r){return val(r,k)===v2;}); // no exact combo — jump to the nearest variant with that value
        if(row)apply(row);
      });})();</script>` +
    pageTail()
  );
}

// Category landing page (server-rendered) — lists all products in a category.
// ===========================================================================
// CITY PAGES — /refurbished-macbook-jaipur and /refurbished-macbook-bengaluru
// One page per office, for people searching "refurbished MacBook <city>". The office
// details below mirror the registered addresses shown in the site footer: update both together.
// ===========================================================================
const CITY_PAGES = {
  jaipur: { city: 'Jaipur', region: 'Rajasthan', office: 'Head office', street: 'A1, Above HDFC Bank, First Floor, Dev Nagar, Tonk Road', postal: '', gstin: '08AAPCM9747E1ZV', mapKey: 'google_maps_embed' },
  bengaluru: { city: 'Bengaluru', region: 'Karnataka', office: 'Branch office', street: 'AVS Compound, 27, 4th Block, Koramangala', postal: '560034', gstin: '29AAPCM9747E1ZR', mapKey: 'google_maps_embed_2' },
};
const cityPath = (key) => '/refurbished-macbook-' + key;
function siteFaqHtml() {
  const items = parseJsonSetting('faq_items', []);
  if (getSetting('faq_enabled', '1') !== '1' || !Array.isArray(items)) return '';
  return items.filter((f) => f && f.q).map((f) => `<details class="faq-item"><summary>${esc(f.q)}<span class="faq-plus">+</span></summary><div class="faq-answer">${esc(f.a)}</div></details>`).join('');
}
for (const key of Object.keys(CITY_PAGES)) {
  app.get(cityPath(key), (req, res) => {
    const c = CITY_PAGES[key];
    const base = baseUrl(req);
    const brand = getSetting('brand_name', 'Mobirapid');
    const url = base + cityPath(key);
    const phone = (getSetting('customer_care_phone', '') || getSetting('social_phone', '')).trim();
    const phoneDigits = phone.replace(/[^\d]/g, '');
    const wa = (getSetting('social_whatsapp', '') || '').replace(/[^\d]/g, '');
    const fullAddr = `${c.street}, ${c.city}, ${c.region}${c.postal ? ' ' + c.postal : ''}`;
    let mapSrc = getSetting(c.mapKey, '').trim();
    const im = mapSrc.match(/src=["']([^"']+)["']/i);
    if (im) mapSrc = im[1];
    if (!/^https:\/\/www\.google\.com\/maps\/embed/.test(mapSrc)) mapSrc = '';
    const cats = db.prepare('SELECT * FROM categories WHERE active = 1').all();
    const catBy = {}; for (const k of cats) catBy[k.slug] = k;
    const items = db.prepare(`SELECT m.* FROM macbook_models m LEFT JOIN categories k ON k.slug = m.category
                              WHERE m.active = 1 AND (k.active = 1 OR k.slug IS NULL) ORDER BY m.sort_order ASC, m.id ASC`).all()
      .filter((m) => isAppleProduct(m) && !isSoldOut(m));
    let steps = parseJsonSetting('how_steps', []);
    steps = (Array.isArray(steps) ? steps : []).filter((x) => x && String(x.title || '').trim());
    const other = Object.keys(CITY_PAGES).filter((k) => k !== key);
    const ld = [
      { '@context': 'https://schema.org', '@type': 'ElectronicsStore', '@id': url + '#store', name: `${brand} — ${c.city}`, url,
        parentOrganization: { '@id': base + '/#org' },
        address: { '@type': 'PostalAddress', streetAddress: c.street, addressLocality: c.city, addressRegion: c.region, ...(c.postal ? { postalCode: c.postal } : {}), addressCountry: 'IN' },
        ...(phoneDigits ? { telephone: '+91' + phoneDigits.slice(-10) } : {}),
        ...(getSetting('logo_path', '') ? { image: base + getSetting('logo_path', '') } : {}),
        areaServed: { '@type': 'City', name: c.city } },
      { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: base + '/' },
        { '@type': 'ListItem', position: 2, name: `Refurbished MacBooks in ${c.city}`, item: url }] },
    ];
    const ldTag = ld.map((o) => `<script type="application/ld+json">${JSON.stringify(o).replace(/</g, '\\u003c')}</script>`).join('');
    const cards = items.map((m) => {
      const cat = catBy[m.category];
      const lv = lowestVariant(m);
      const note = priceNoteFor(m, cat);
      const price = lv ? `<span class="from-tag">From</span> ${esc(lv.price)}` : esc(m.price || '');
      return `<article class="model-card">
        <div class="model-media">${m.image ? `<img src="${esc(m.image)}" alt="${esc(m.name)}"${imgSize(m.image)} loading="lazy" decoding="async">` : '<div class="model-ph"></div>'}</div>
        <div class="model-body">
          <h3><a href="${esc(productUrl(m, cat))}">${esc(m.name)}</a></h3>
          ${m.specs ? `<p class="model-specs">${esc([m.specs, m.condition_grade].filter(Boolean).join(' · '))}</p>` : ''}
          ${price ? `<div class="model-price">${price}${note ? ` <span class="model-gst">${esc(note)}</span>` : ''}</div>` : ''}
          <div class="model-foot"><a class="model-cta" href="${esc(productUrl(m, cat))}">View details →</a></div>
        </div>
      </article>`;
    }).join('');
    res.send(
      pageHead(req, `Refurbished MacBooks in ${c.city} — ${brand}`,
        `Buy a quality-checked refurbished MacBook in ${c.city} from ${brand}: live video check before you pay, GST invoice with serial number, and pickup from our ${c.city} office.`,
        url, ldTag) +
      siteHeaderHtml() +
      `<main class="container page-body city-page">
        <a class="back-link" href="/">← Home</a>
        <h1>Refurbished MacBooks in ${esc(c.city)}</h1>
        <p class="cat-tagline">Buy a quality-checked refurbished MacBook from ${esc(brand)}'s ${esc(c.city)} office. See the exact device on a live video call first, then collect it from our office or have it delivered.</p>
        <section class="pdp-section">
          <h2>Our ${esc(c.city)} office</h2>
          <div class="addr-card">
            <div class="addr-info">
              <span class="contact-label">${esc(c.office)} · ${esc(c.city)}</span>
              <p class="addr-body">${esc(fullAddr)}</p>
              <ul class="addr-list">
                ${phone ? `<li><b>Call</b><span><a href="tel:+91${esc(phoneDigits.slice(-10))}">${esc(phone)}</a></span></li>` : ''}
                ${wa ? `<li><b>WhatsApp</b><span><a href="https://wa.me/91${esc(wa.slice(-10))}" target="_blank" rel="noopener">Chat with us</a></span></li>` : ''}
                <li><b>GSTIN</b><span>${esc(c.gstin)}</span></li>
              </ul>
              <a class="addr-link" href="/book">Book a visit or a video call →</a>
            </div>
            ${mapSrc ? `<div class="addr-map"><iframe src="${esc(mapSrc)}" loading="lazy" referrerpolicy="no-referrer-when-downgrade" allowfullscreen title="${esc(brand)} ${esc(c.city)} office on Google Maps"></iframe></div>` : ''}
          </div>
          <p class="city-note">Please call or book before you visit, so the device you want is ready for you to inspect.</p>
        </section>
        ${steps.length ? `<section class="pdp-section">
          <h2>How buying works in ${esc(c.city)}</h2>
          <ol class="city-steps">${steps.map((x) => `<li><b>${esc(x.title)}</b>${x.note ? ` — ${esc(x.note)}` : ''}${x.link ? ` <a href="${esc(x.link)}">${esc(x.link_text || 'Learn more')}</a>` : ''}</li>`).join('')}</ol>
        </section>` : ''}
        ${cards ? `<section class="pdp-section">
          <h2>MacBooks available now</h2>
          <div class="models-grid cat-grid-page">${cards}</div>
          <p style="margin-top:18px;"><a class="pdp-compare" href="/compare">Compare all models side by side</a></p>
        </section>` : ''}
        <section class="pdp-section">
          <h2>GST invoice for ${esc(c.city)} buyers and businesses</h2>
          <p>Every purchase comes with a GST invoice that shows the device's serial number. Our ${esc(c.city)} office is registered in ${esc(c.region)} under GSTIN ${esc(c.gstin)}. If you are buying for a company, tell us your GSTIN when you book and we will put it on the invoice.</p>
        </section>
        ${siteFaqHtml() ? `<section class="pdp-section"><h2>${esc(getSetting('faq_title', 'Frequently asked questions'))}</h2><div class="faq-list">${siteFaqHtml()}</div></section>` : ''}
        <section class="pdp-section">
          <p>Also buying in ${other.map((k) => `<a href="${cityPath(k)}">${esc(CITY_PAGES[k].city)}</a>`).join(' or ')}? We have an office there too.</p>
          <p style="margin-top:18px;"><a class="pdp-book" href="/book">Book a free consultation →</a></p>
        </section>
      </main>` +
      pageTail()
    );
  });
}

app.get('/c/:slug', (req, res) => {
  const cat = catBySlug(req.params.slug);
  if (!cat) return res.status(404).send('Category not found');
  const base = baseUrl(req);
  const brand = getSetting('brand_name', 'Mobirapid');
  const items = db.prepare('SELECT * FROM macbook_models WHERE category = ? AND active = 1 ORDER BY sort_order ASC, id ASC').all(cat.slug);
  const ld = { '@context': 'https://schema.org', '@type': 'ItemList', name: cat.name,
    itemListElement: items.map((m, i) => ({ '@type': 'ListItem', position: i + 1, url: base + productUrl(m, cat), name: m.name })) };
  let cardIdx = 0; // first row of product photos loads eagerly (they are above the fold)
  const card = (m) => {
    const priceNote = priceNoteFor(m, cat);
    const sub = cat.fields === 'phone'
      ? [m.cpu, m.storage, m.battery_health ? 'Battery ' + m.battery_health : '', m.condition_grade].filter(Boolean).join(' · ')
      : [m.specs || [m.cpu, m.memory, m.storage].filter(Boolean).join(' · '), m.condition_grade].filter(Boolean).join(' · ');
    const so = isSoldOut(m);
    const bd = m.badge ? `<span class="model-badge ${so ? 'soldout' : /hot/i.test(m.badge) ? 'hot' : 'avail'}">${esc(m.badge)}</span>` : '';
    return `<article class="model-card${so ? ' oos' : ''}">
      <div class="model-media">${m.image ? `<img src="${esc(m.image)}" alt="${esc(m.name)}"${imgSize(m.image)}${cardIdx++ < 4 ? ' fetchpriority="' + (cardIdx === 1 ? 'high' : 'auto') + '"' : ' loading="lazy"'} decoding="async">` : '<div class="model-ph"></div>'}${bd}</div>
      <div class="model-body">
        <h3>${esc(m.name)}</h3>
        ${sub ? `<p class="model-specs">${esc(sub)}</p>` : ''}
        ${(() => {
          const lv = lowestVariant(m);
          if (lv) return `<div class="model-price"><span class="from-tag">From</span> ${esc(lv.price)}${priceNote ? ` <span class="model-gst">${esc(priceNote)}</span>` : ''}</div>`;
          return m.price ? `<div class="model-price">${esc(m.price)}${discountHtml(m)}${priceNote ? ` <span class="model-gst">${esc(priceNote)}</span>` : ''}</div>` : '';
        })()}
        ${bestForHtml(m, 3)}
        <div class="model-foot">
          ${so ? availabilityButton(m, 'model-reserve model-avail') : (shopOn() && effectivePrice(m) > 0 ? `<button class="model-reserve" data-add-cart data-slug="${esc(m.slug)}">Add to cart</button>` : reserveButton(m.slug, 'model-reserve'))}
          <a class="model-cta" href="${productUrl(m, cat)}">View details →</a>
        </div>
      </div>
    </article>`;
  };
  res.send(
    pageHead(req, cat.name + ' — ' + brand, cat.tagline || cat.name, base + '/c/' + esc(cat.slug), `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>`) +
    siteHeaderHtml() +
    `<main class="container page-body">
      <a class="back-link" href="/">← Home</a>
      <h1>${esc(cat.name)}</h1>
      ${cat.tagline ? `<p class="cat-tagline">${esc(cat.tagline)}</p>` : ''}
      ${items.length ? `<div class="models-grid cat-grid-page">${items.map(card).join('')}</div>` : '<p class="muted">New stock coming soon. Please check back or book a consultation.</p>'}
      <p style="margin-top:26px;"><a class="pdp-book" href="/book">Book a free consultation →</a></p>
    </main>` +
    pageTail()
  );
});

// Condition-grade badge colour (best → most worn)
function gradeBadgeClass(grade) {
  const g = String(grade || '').toLowerCase();
  if (/new|sealed/.test(g)) return 'g-new';
  if (/non-activated|non activated/.test(g)) return 'g-mint';
  if (/open box|activated/.test(g)) return 'g-teal';
  if (/excellent/.test(g)) return 'g-excellent';
  if (/very good/.test(g)) return 'g-verygood';
  if (/good/.test(g)) return 'g-good';
  if (/fair/.test(g)) return 'g-fair';
  return 'g-good';
}
// Condition grades page (server-rendered) — definitions with coloured badges.
app.get('/condition', (req, res) => {
  const base = baseUrl(req);
  const brand = getSetting('brand_name', 'Mobirapid');
  let grades = [];
  try { grades = JSON.parse(getSetting('condition_grades', '[]')) || []; } catch { grades = []; }
  const title = getSetting('condition_title', 'Condition grades explained');
  const intro = getSetting('condition_intro', '');
  const cards = grades.map((g) => `
    <div class="cond-card">
      <span class="cond-badge ${gradeBadgeClass(g.grade)}">${esc(g.grade)}</span>
      ${g.summary ? `<p class="cond-summary">${esc(g.summary)}</p>` : ''}
      ${g.detail ? `<p class="cond-detail">${esc(g.detail)}</p>` : ''}
    </div>`).join('');
  res.send(
    pageHead(req, title + ' — ' + brand, intro.slice(0, 180) || title, base + '/condition', '') +
    siteHeaderHtml() +
    `<main class="container page-body cond-page">
      <a class="back-link" href="/">← Home</a>
      <h1>${esc(title)}</h1>
      ${intro ? `<p class="cond-intro">${esc(intro)}</p>` : ''}
      <div class="cond-grid">${cards}</div>
      <p style="margin-top:26px;color:var(--muted);font-size:.9rem;">Every device — regardless of grade — passes our 35-point quality check and comes with a GST invoice and warranty. You can verify your exact unit on a free video call before you pay.</p>
    </main>` +
    pageTail()
  );
});

// ---------------------------------------------------------------------------
// Reserve / booking payment via PayU (hosted checkout)
// ---------------------------------------------------------------------------
function digits(v) { return parseInt(String(v || '').replace(/[^\d]/g, ''), 10) || 0; }
function reserveContext(slug) {
  const model = db.prepare('SELECT * FROM macbook_models WHERE slug = ? AND active = 1').get(slug);
  if (!model) return null;
  const amount = bookingAmountForSlug(slug); // shared with the button so amounts always match
  return { model, amount };
}
function payuUrl() { return getSetting('payu_mode', 'test') === 'live' ? 'https://secure.payu.in/_payment' : 'https://test.payu.in/_payment'; }

app.get('/reserve', (req, res) => {
  const base = baseUrl(req);
  const brand = getSetting('brand_name', 'Mobirapid');
  const ctx = reserveContext(String(req.query.model || ''));
  if (getSetting('payu_enabled', '0') !== '1' || !ctx || !ctx.amount) return res.redirect('/');
  const m = ctx.model;
  const amtStr = '₹' + ctx.amount.toLocaleString('en-IN');
  res.send(
    pageHead(req, 'Reserve ' + m.name + ' — ' + brand, 'Reserve your MacBook with a small booking amount.', base + '/reserve', NOINDEX) +
    siteHeaderHtml() +
    `<main class="container page-body reserve-page">
      <a class="back-link" href="/">← Back</a>
      <h1>Reserve your MacBook</h1>
      <div class="reserve-card">
        <div class="reserve-item">
          ${m.image ? `<img src="${esc(m.image)}" alt="${esc(m.name)}">` : ''}
          <div><strong>${esc(m.name)}</strong>${m.specs ? `<br><small>${esc(m.specs)}</small>` : ''}</div>
        </div>
        <p class="reserve-amt">Booking amount: <strong>${esc(amtStr)}</strong> <span>(adjusted in your final invoice)</span></p>
        <form method="POST" action="/api/reserve/initiate" class="reserve-form">
          <input type="hidden" name="model" value="${esc(m.slug)}">
          <label>Full name <span>*</span><input type="text" name="firstname" required></label>
          <label>Email <span>*</span><input type="email" name="email" required></label>
          <label>Phone <span>*</span><input type="tel" name="phone" required pattern="[0-9+ ]{8,15}"></label>
          <button type="submit" class="reserve-pay">Pay ${esc(amtStr)} securely →</button>
          <p class="reserve-secure">🔒 Payment processed securely by PayU. ${getSetting('payu_mode','test') === 'test' ? '(Test mode)' : ''}</p>
        </form>
      </div>
    </main>` +
    pageTail()
  );
});

app.post('/api/reserve/initiate', (req, res) => {
  if (getSetting('payu_enabled', '0') !== '1') return res.redirect('/');
  const ctx = reserveContext(String(req.body.model || ''));
  const key = getSetting('payu_merchant_key', '');
  const salt = getSetting('payu_salt', '');
  if (!ctx || !ctx.amount || !key || !salt) return res.status(400).send('Reservation is not available right now.');
  const firstname = String(req.body.firstname || '').trim().slice(0, 60);
  const email = String(req.body.email || '').trim().slice(0, 120);
  const phone = String(req.body.phone || '').replace(/[^\d+]/g, '').slice(0, 15);
  if (!firstname || !email || !phone) return res.status(400).send('Name, email and phone are required.');
  const amount = ctx.amount.toFixed(2);
  const txnid = 'MOBI' + Date.now() + Math.random().toString(36).slice(2, 7);
  const productinfo = ('Reserve ' + ctx.model.name).slice(0, 100);
  const base = baseUrl(req);
  const surl = base + '/reserve/success';
  const furl = base + '/reserve/failure';
  // PayU request hash: key|txnid|amount|productinfo|firstname|email|udf1..udf10(empty)|salt
  const udf = ['', '', '', '', '', '', '', '', '', ''];
  const hashStr = [key, txnid, amount, productinfo, firstname, email, ...udf, salt].join('|');
  const hash = crypto.createHash('sha512').update(hashStr).digest('hex');
  const f = (n, v) => `<input type="hidden" name="${n}" value="${String(v).replace(/"/g, '&quot;')}">`;
  res.send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Redirecting to secure payment…</title></head>
    <body style="font-family:sans-serif;text-align:center;padding:60px;">
    <p>Redirecting you to PayU secure checkout…</p>
    <form id="payu" method="POST" action="${payuUrl()}">
      ${f('key', key)}${f('txnid', txnid)}${f('amount', amount)}${f('productinfo', productinfo)}
      ${f('firstname', firstname)}${f('email', email)}${f('phone', phone)}
      ${f('surl', surl)}${f('furl', furl)}${f('hash', hash)}
    </form>
    <script>document.getElementById('payu').submit();</script></body></html>`);
});

function verifyPayu(body) {
  const salt = getSetting('payu_salt', '');
  const key = getSetting('payu_merchant_key', '');
  const { status, txnid, amount, productinfo, firstname, email } = body;
  // PayU reverse hash: salt|status|udf10..udf1(empty)|email|firstname|productinfo|amount|txnid|key
  const udf = ['', '', '', '', '', '', '', '', '', ''];
  const str = [salt, status, ...udf, email, firstname, productinfo, amount, txnid, key].join('|');
  const calc = crypto.createHash('sha512').update(str).digest('hex');
  return calc === String(body.hash || '');
}
function reservePage(req, title, body) {
  return pageHead(req, title + ' — ' + getSetting('brand_name', 'Mobirapid'), title, baseUrl(req) + '/reserve', NOINDEX) +
    siteHeaderHtml() + `<main class="container page-body reserve-page">${body}</main>` + pageTail();
}
app.post('/reserve/success', (req, res) => {
  const ok = verifyPayu(req.body);
  if (!ok) return res.send(reservePage(req, 'Payment received', `<div class="reserve-result"><h1>Payment received</h1><p>We could not automatically verify the payment signature. If money was deducted, please contact us with your transaction ID <strong>${esc(String(req.body.txnid || ''))}</strong> and we'll confirm your reservation.</p><a class="pdp-book" href="/">Back to home</a></div>`));
  const msg = esc(getSetting('reserve_thankyou_text', 'Thank you! Your reservation payment was received.'));
  res.send(reservePage(req, 'Reservation confirmed', `<div class="reserve-result ok">
    <div class="reserve-check">✓</div>
    <h1>Reservation confirmed</h1>
    <p>${msg}</p>
    <p class="reserve-ref">Amount: <strong>₹${esc(String(digits(req.body.amount).toLocaleString('en-IN')))}</strong> · Txn ID: <strong>${esc(String(req.body.txnid || ''))}</strong></p>
    <a class="pdp-book" href="/">Back to home</a>
  </div>`));
});
app.post('/reserve/failure', (req, res) => {
  res.send(reservePage(req, 'Payment not completed', `<div class="reserve-result fail">
    <h1>Payment not completed</h1>
    <p>Your payment was not completed${req.body.txnid ? ` (Txn ID: <strong>${esc(String(req.body.txnid))}</strong>)` : ''}. No amount has been reserved. You can try again or book a free video call instead.</p>
    <a class="pdp-book" href="/book">Book a video call</a>
  </div>`));
});

// Business & contact details block (from admin settings) appended to every policy page —
// required by payment aggregators (legal name, registered address, GSTIN, contact).
function businessDetailsHtml() {
  const legal = getSetting('legal_name', '') || getSetting('brand_name', 'Mobirapid');
  const addr = getSetting('registered_address', '');
  const gstin = getSetting('gstin', '');
  const email = getSetting('customer_care_email', '') || getSetting('social_email', '');
  const phone = getSetting('customer_care_phone', '') || getSetting('social_phone', '');
  const goName = getSetting('grievance_officer_name', '');
  const goEmail = getSetting('grievance_officer_email', '');
  const goPhone = getSetting('grievance_officer_phone', '');
  const rows = [];
  if (legal) rows.push(['Legal entity', esc(legal)]);
  if (addr) rows.push(['Registered address', esc(addr).replace(/\n/g, '<br>')]);
  if (gstin) rows.push(['GSTIN', esc(gstin)]);
  if (email) rows.push(['Customer care email', `<a href="mailto:${esc(email)}">${esc(email)}</a>`]);
  if (phone) rows.push(['Customer care phone', `<a href="tel:${esc(phone.replace(/\s/g, ''))}">${esc(phone)}</a>`]);
  if (goName || goEmail || goPhone) {
    rows.push(['Grievance Officer', [esc(goName), goEmail ? `<a href="mailto:${esc(goEmail)}">${esc(goEmail)}</a>` : '', esc(goPhone)].filter(Boolean).join(' · ')]);
  }
  if (!rows.length) return '';
  return `<section class="biz-details">
    <h2>Business &amp; contact details</h2>
    <table class="biz-table"><tbody>${rows.map((r) => `<tr><th>${r[0]}</th><td>${r[1]}</td></tr>`).join('')}</tbody></table>
    <p class="biz-note">Online payments are processed securely by PayU (PCI-DSS compliant). All prices are in Indian Rupees (₹) and include applicable taxes as shown at checkout.</p>
  </section>`;
}

// Compliance / content page (server-rendered)
app.get('/p/:slug', (req, res) => {
  if (req.params.slug === 'partner') return res.redirect(301, '/partner'); // real page has the form
  const page = db.prepare('SELECT * FROM content_pages WHERE slug = ?').get(req.params.slug);
  if (!page) return res.status(404).send('Page not found');
  const brand = esc(getSetting('brand_name', 'Mobirapid'));
  const logo = getSetting('logo_path', '');
  const footer = esc(getSetting('footer_text', ''));
  const pages = db.prepare('SELECT slug, title FROM content_pages ORDER BY sort_order ASC').all();
  const footerLinks = pages
    .map((p) => `<a href="/p/${esc(p.slug)}">${esc(p.title)}</a>`)
    .join(' · ');
  const headCode = getSetting('ga_measurement_id', '').replace(/[^A-Za-z0-9-]/g, '')
    ? `<script async src="https://www.googletagmanager.com/gtag/js?id=${getSetting('ga_measurement_id', '').replace(/[^A-Za-z0-9-]/g, '')}"></script>` +
      `<script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag('js',new Date());gtag('config','${getSetting('ga_measurement_id', '').replace(/[^A-Za-z0-9-]/g, '')}');</script>`
    : '';
  res.send(`<!DOCTYPE html><html lang="en"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${esc(page.title)} — ${brand}</title>
<meta name="description" content="${esc(page.title)} — ${brand}">
<link rel="canonical" href="${baseUrl(req)}/p/${esc(req.params.slug)}">
<link rel="stylesheet" href="${ver('/styles.css')}">
${headCode}${getSetting('head_code', '')}
</head><body>
<header class="site-header"><div class="container header-inner">
  <a class="brand" href="/">${logo ? `<img class="brand-logo" src="${esc(logo)}" alt="${brand}">` : `<span class="brand-mark">${brand.charAt(0)}</span>`}<span class="brand-name">${brand}</span></a>
  <button class="nav-toggle" type="button" aria-label="Menu" aria-expanded="false"><span></span><span></span><span></span></button>
  <span class="header-ctas"><a class="header-cta header-cta-ghost" href="/partner">Partner with us</a><a class="header-cta" href="/book">${esc(getSetting('header_cta_text', 'Book Consultation'))}</a></span>
</div>
<div class="cta-bar"><a class="cta-bar-btn ghost" href="/partner">Partner with us</a><a class="cta-bar-btn" href="/book">${esc(getSetting('header_cta_text', 'Book Consultation'))}</a></div>
</header>
<main class="container page-body">
  <a class="back-link" href="/">← Back to home</a>
  <h1>${esc(page.title)}</h1>
  <div class="page-content">${page.content || ''}</div>
  ${businessDetailsHtml()}
</main>
<footer class="site-footer"><div class="container footer-inner">
  <span>${footer}</span>
  <span class="footer-links">${footerLinks}</span>
</div></footer>
</body></html>`);
});

// Send OTP
app.post('/api/otp/send', otpLimiter, async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  if (!phone) return res.status(400).json({ ok: false, error: 'Please enter a valid phone number with country code.' });
  const code = genOtp();
  const expires = Date.now() + otpTtlMinutes() * 60 * 1000;
  db.prepare(
    `INSERT INTO otps (phone, code, expires_at, attempts, verified) VALUES (?, ?, ?, 0, 0)
     ON CONFLICT(phone) DO UPDATE SET code=excluded.code, expires_at=excluded.expires_at, attempts=0, verified=0`
  ).run(phone, code, expires);
  try {
    await sendSms(phone, code);
  } catch (e) {
    console.error('SMS send failed:', e.message);
    return res.status(502).json({ ok: false, error: 'Could not send the code. Please try again.' });
  }
  res.json({ ok: true, message: 'Verification code sent.', mock: otpProvider() === 'mock' });
});

// Verify OTP
app.post('/api/otp/verify', otpLimiter, (req, res) => {
  const phone = normalizePhone(req.body.phone);
  const code = String(req.body.code || '').trim();
  if (!phone || !code) return res.status(400).json({ ok: false, error: 'Phone and code are required.' });
  const row = db.prepare('SELECT * FROM otps WHERE phone = ?').get(phone);
  if (!row) return res.status(400).json({ ok: false, error: 'Please request a code first.' });
  if (Date.now() > row.expires_at) return res.status(400).json({ ok: false, error: 'Code expired. Request a new one.' });
  if (row.attempts >= 5) return res.status(429).json({ ok: false, error: 'Too many attempts. Request a new code.' });
  if (row.code !== code) {
    db.prepare('UPDATE otps SET attempts = attempts + 1 WHERE phone = ?').run(phone);
    return res.status(400).json({ ok: false, error: 'Incorrect code.' });
  }
  db.prepare('UPDATE otps SET verified = 1 WHERE phone = ?').run(phone);
  res.json({ ok: true, message: 'Phone verified.' });
});

// ===========================================================================
// SHOP: customer accounts (mobile+OTP), cart pricing, orders
// ===========================================================================
function shopOn() { return getSetting('shop_enabled', '0') === '1'; }
function orderStatuses() {
  const list = String(getSetting('order_statuses', '')).split(',').map((s) => s.trim()).filter(Boolean);
  return list.length ? list.slice(0, 20) : ['New', 'Confirmed', 'Dispatched', 'Delivered', 'Cancelled'];
}
// Customer session cookie — same signing scheme as admin, namespaced with role 'customer'.
function signCustomer(id, phone) {
  const payload = Buffer.from(JSON.stringify({ cid: id, phone, k: 'cust', t: Date.now() })).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
function customerFromReq(req) {
  const token = req.cookies.customer_session;
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  if (crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url') !== sig) return null;
  try {
    const d = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (d.k !== 'cust') return null;
    return db.prepare('SELECT id, phone, name, email FROM customers WHERE id = ?').get(d.cid) || null;
  } catch { return null; }
}
function requireCustomer(req, res, next) {
  const c = customerFromReq(req);
  if (!c) return res.status(401).json({ ok: false, error: 'Please log in.' });
  req.customer = c; next();
}
const priceToNum = (s) => Math.round(parseFloat(String(s || '').replace(/[^\d.]/g, '')) || 0);
// Server-side price for a product+condition (never trust the client's price).
function serverPrice(slug, grade) {
  const m = db.prepare('SELECT price, condition_prices FROM macbook_models WHERE slug = ? AND active = 1').get(slug);
  if (!m) return null;
  if (grade) {
    try {
      const v = JSON.parse(m.condition_prices || '[]');
      // Match by full variant key ("Good · 16GB · 512GB") or by plain grade (older carts).
      const hit = Array.isArray(v) ? v.find((x) => x && (variantKey(x) === grade || x.grade === grade)) : null;
      if (hit && hit.price) return priceToNum(hit.price);
    } catch { /* ignore */ }
  }
  return priceToNum(m.price);
}

// Log in / register a customer after their phone is OTP-verified.
app.post('/api/customer/login', otpLimiter, (req, res) => {
  if (!shopOn()) return res.status(403).json({ ok: false, error: 'Shop is not enabled.' });
  const phone = normalizePhone(req.body.phone);
  if (!phone) return res.status(400).json({ ok: false, error: 'A valid phone number is required.' });
  const otp = db.prepare('SELECT verified FROM otps WHERE phone = ?').get(phone);
  if (!otp || otp.verified !== 1) return res.status(400).json({ ok: false, error: 'Please verify your phone number first.' });
  let c = db.prepare('SELECT * FROM customers WHERE phone = ?').get(phone);
  if (!c) {
    const info = db.prepare('INSERT INTO customers (phone, name) VALUES (?, ?)').run(phone, String(req.body.name || '').trim().slice(0, 80) || null);
    c = db.prepare('SELECT * FROM customers WHERE id = ?').get(Number(info.lastInsertRowid));
  } else if (req.body.name && !c.name) {
    db.prepare('UPDATE customers SET name = ? WHERE id = ?').run(String(req.body.name).trim().slice(0, 80), c.id);
  }
  db.prepare('DELETE FROM otps WHERE phone = ?').run(phone);
  res.cookie('customer_session', signCustomer(c.id, c.phone), { httpOnly: true, sameSite: 'lax', maxAge: 60 * 24 * 60 * 60 * 1000 });
  res.json({ ok: true, customer: { id: c.id, phone: c.phone, name: c.name, email: c.email } });
});
app.get('/api/customer/me', (req, res) => {
  const c = customerFromReq(req);
  res.json({ ok: true, loggedIn: !!c, customer: c || null, shop_enabled: shopOn() });
});
app.post('/api/customer/logout', (req, res) => { res.clearCookie('customer_session'); res.json({ ok: true }); });
app.get('/api/customer/addresses', requireCustomer, (req, res) => {
  res.json({ ok: true, addresses: db.prepare('SELECT * FROM addresses WHERE customer_id = ? ORDER BY is_default DESC, id DESC').all(req.customer.id) });
});

// Validate a cart against live products/prices (client sends slugs+grade+qty only).
function priceCart(items) {
  const out = [];
  let subtotal = 0;
  for (const it of Array.isArray(items) ? items : []) {
    const slug = String(it.slug || '').trim();
    const grade = String(it.grade || '').trim() || null;
    const qty = Math.max(1, Math.min(10, parseInt(it.qty, 10) || 1));
    const m = db.prepare('SELECT slug, name, image, badge FROM macbook_models WHERE slug = ? AND active = 1').get(slug);
    if (!m) continue;
    if (/sold|out\s*of\s*stock/i.test(m.badge || '')) continue;
    const price = serverPrice(slug, grade);
    if (!price) continue;
    out.push({ slug, name: m.name + (grade ? ' — ' + grade : ''), image: m.image || '', grade, price, qty, line: price * qty });
    subtotal += price * qty;
  }
  return { items: out, subtotal };
}
app.post('/api/cart/price', (req, res) => {
  if (!shopOn()) return res.status(403).json({ ok: false, error: 'Shop is not enabled.' });
  res.json({ ok: true, ...priceCart(req.body.items) });
});

// Place an order. payment_mode: 'full' (pay device price online), 'reserve'
// (pay the reservation amount online, balance at open-box), 'openbox' (book, pay at delivery).
app.post('/api/order', submitLimiter, (req, res) => {
  if (!shopOn()) return res.status(403).json({ ok: false, error: 'Shop is not enabled.' });
  const c = customerFromReq(req);
  if (!c) return res.status(401).json({ ok: false, error: 'Please log in to place an order.' });
  const b = req.body || {};
  const { items, subtotal } = priceCart(b.items);
  if (!items.length) return res.status(400).json({ ok: false, error: 'Your cart is empty or the items are no longer available.' });
  const a = b.address || {};
  const need = ['name', 'phone', 'line1', 'city', 'state', 'pincode'];
  for (const k of need) if (!String(a[k] || '').trim()) return res.status(400).json({ ok: false, error: 'Please complete the delivery address.' });
  if (!/^\d{6}$/.test(String(a.pincode).trim())) return res.status(400).json({ ok: false, error: 'Enter a valid 6-digit PIN code.' });
  const mode = ['full', 'reserve', 'openbox'].includes(b.payment_mode) ? b.payment_mode : 'openbox';
  const reserveAmt = parseInt(String(getSetting('reserve_flat_amount', '1999')).replace(/[^\d]/g, ''), 10) || 1999;
  // Prepaid (full online payment) discount — computed server-side so it can't be gamed.
  const prepaidPct = parseFloat(getSetting('prepaid_discount_pct', '2')) || 0;
  const discount = mode === 'full' ? Math.round(subtotal * prepaidPct / 100) : 0;
  const total = subtotal - discount;
  const addrStr = [a.name, a.phone, a.line1, a.line2, a.city, a.state, a.pincode].filter(Boolean).join(', ');
  const orderNo = 'MR' + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 5).toUpperCase();
  // Save the address for reuse
  try { db.prepare('INSERT INTO addresses (customer_id, name, phone, line1, line2, city, state, pincode) VALUES (?,?,?,?,?,?,?,?)').run(c.id, a.name, a.phone, a.line1, a.line2 || '', a.city, a.state, a.pincode); } catch (e) {}
  const info = db.prepare(
    `INSERT INTO orders (order_no, customer_id, name, phone, email, address, items, subtotal, discount, total, payment_mode, payment_status, status, consent)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(orderNo, c.id, a.name, a.phone, String(b.email || c.email || '').trim(), addrStr, JSON.stringify(items), subtotal, discount, total, mode, 'pending', 'New', 'v1 · ' + new Date().toISOString());
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(info.lastInsertRowid));
  // Notify the team (reuse the lead email plumbing).
  try {
    sendLeadEmail({ id: order.order_no, name: a.name, phone: a.phone, phone_verified: 1,
      requirement: 'ORDER (' + mode + ')', best_time: addrStr,
      message: items.map((i) => `${i.qty}× ${i.name} @ ₹${i.price.toLocaleString('en-IN')}`).join('\n') + `\nSubtotal: ₹${subtotal.toLocaleString('en-IN')}`,
      created_at: order.created_at });
  } catch (e) { console.error('Order email failed:', e.message); }
  const payAmount = mode === 'full' ? total : (mode === 'reserve' ? reserveAmt : 0);
  res.json({ ok: true, order_no: orderNo, pay_amount: payAmount, payment_mode: mode, discount,
    pay_online: payAmount > 0 && getSetting('payu_enabled', '0') === '1' });
});
app.get('/api/customer/orders', requireCustomer, (req, res) => {
  const rows = db.prepare('SELECT order_no, items, subtotal, total, amount_paid, payment_mode, payment_status, status, created_at FROM orders WHERE customer_id = ? ORDER BY id DESC').all(req.customer.id);
  res.json({ ok: true, orders: rows.map((o) => ({ ...o, items: safeJson(o.items) })) });
});
function safeJson(s) { try { return JSON.parse(s || '[]'); } catch { return []; } }

// Submit lead
// Partner application — stored as a lead tagged "Partner application" so it lands
// in the same admin inbox (filter by Requirement) and email flow as other enquiries.
app.post('/api/partner', submitLimiter, async (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim();
  const phone = normalizePhone(b.phone);
  const city = String(b.city || '').trim().slice(0, 80);
  const message = String(b.message || '').trim().slice(0, 2000);
  if (!name) return res.status(400).json({ ok: false, error: 'Name is required.' });
  if (!phone) return res.status(400).json({ ok: false, error: 'A valid phone number is required.' });
  if (!city) return res.status(400).json({ ok: false, error: 'City is required.' });
  const consented = b.consent === true || b.consent === 'true' || b.consent === '1' || b.consent === 'on';
  if (!consented) return res.status(400).json({ ok: false, error: 'Please tick the consent box so we can process your application.' });
  const otp = db.prepare('SELECT verified FROM otps WHERE phone = ?').get(phone);
  if (!otp || otp.verified !== 1) return res.status(400).json({ ok: false, error: 'Please verify your phone number first.' });

  db.prepare(
    `INSERT INTO partners (name, phone, city, message, stage, consent) VALUES (?, ?, ?, ?, 'New', ?)`
  ).run(name, phone, city, message, 'v1 · ' + new Date().toISOString());
  db.prepare('DELETE FROM otps WHERE phone = ?').run(phone);
  // Notify the team using the existing lead-email plumbing (shaped like a lead).
  try {
    await sendLeadEmail({
      id: '—', name, phone, phone_verified: 1, requirement: PARTNER_TAG,
      best_time: 'City: ' + city, message, created_at: new Date().toISOString(),
    });
  } catch (e) { console.error('Partner email failed (application still saved):', e.message); }
  res.json({ ok: true, message: 'Thanks! Your partner application has been received. Our team will call you shortly for a short interview.' });
});

app.post('/api/lead', submitLimiter, async (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim();
  const phone = normalizePhone(b.phone);
  const clientType = String(b.client_type || '').trim();
  const companyName = String(b.company_name || '').trim();
  const companyEmail = String(b.company_email || '').trim();
  const requirement = String(b.requirement || '').trim();
  const budget = String(b.budget || '').trim();
  const bestTime = String(b.best_time || '').trim();
  const callType = String(b.call_type || '').trim();
  const interestedModel = String(b.interested_model || '').trim().slice(0, 200);
  const message = String(b.message || '').trim().slice(0, 2000);

  if (!name) return res.status(400).json({ ok: false, error: 'Name is required.' });
  if (!phone) return res.status(400).json({ ok: false, error: 'A valid phone number is required.' });
  // DPDP Act, 2023: processing requires explicit, recorded consent.
  const consented = b.consent === true || b.consent === 'true' || b.consent === '1' || b.consent === 'on';
  if (!consented) return res.status(400).json({ ok: false, error: 'Please tick the consent box so we can process your enquiry.' });
  const consentRecord = 'v1 · ' + new Date().toISOString(); // consent-text version + timestamp (audit trail)

  if (clientType === 'Company') {
    if (!companyName) return res.status(400).json({ ok: false, error: 'Company name is required.' });
    if (!isEmail(companyEmail)) return res.status(400).json({ ok: false, error: 'A valid company email is required.' });
  }

  const otp = db.prepare('SELECT verified FROM otps WHERE phone = ?').get(phone);
  if (!otp || otp.verified !== 1) return res.status(400).json({ ok: false, error: 'Please verify your phone number first.' });

  const info = db.prepare(
    `INSERT INTO leads (name, phone, phone_verified, client_type, company_name, company_email, requirement, budget, best_time, call_type, interested_model, message, consent)
     VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(name, phone, clientType, companyName, companyEmail, requirement, budget, bestTime, callType, interestedModel, message, consentRecord);

  const lead = db.prepare('SELECT * FROM leads WHERE id = ?').get(Number(info.lastInsertRowid));
  db.prepare('DELETE FROM otps WHERE phone = ?').run(phone);
  try { await sendLeadEmail(lead); } catch (e) { console.error('Lead email failed (lead still saved):', e.message); }
  // Meta Conversions API (server-side Lead event, deduped with the browser Pixel via event_id)
  sendMetaCapiLead(lead, req, {
    eventId: String(b.event_id || ''), fbp: String(b.fbp || ''), fbc: String(b.fbc || ''),
    sourceUrl: req.headers.referer || '',
  });
  res.json({ ok: true, message: 'Thanks! Your consultation request has been received. Our team will reach out shortly.' });
});

// ===========================================================================
// ADMIN AUTH  (roles: "admin" = full access; staff roles: "leads", "catalog", "orders")
// ===========================================================================
function signToken(user, role, scope) {
  const payload = Buffer.from(JSON.stringify({ user, role, scope: scope || null, t: Date.now() })).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
function verifyToken(token) {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  if (sig !== expected) return null;
  try { return JSON.parse(Buffer.from(payload, 'base64url').toString()); } catch { return null; }
}
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(String(pw), salt, 64).toString('hex');
}
function verifyPassword(pw, stored) {
  try {
    const [salt, h] = String(stored).split(':');
    const test = crypto.scryptSync(String(pw), salt, 64).toString('hex');
    return crypto.timingSafeEqual(Buffer.from(h, 'hex'), Buffer.from(test, 'hex'));
  } catch { return false; }
}
// Authenticate the request and return the token payload, or null.
function authOf(req) { return verifyToken(req.cookies.admin_session); }

function requireAdmin(req, res, next) {
  const data = authOf(req);
  if (!data) {
    if (req.path.startsWith('/api/')) return res.status(401).json({ ok: false, error: 'Not authenticated.' });
    return res.redirect('/manage/login');
  }
  req.authUser = data;
  next();
}
// Lead-only staff can view leads but not modify/delete them.
function requireFullRole(req, res, next) {
  const role = (req.authUser && req.authUser.role) || 'admin';
  if (role !== 'admin') return res.status(403).json({ ok: false, error: 'You can view leads but not modify them.' });
  next();
}

// ---------------------------------------------------------------------------
// Two-step login (authenticator app / TOTP). Opt-in per account: each user turns
// it on for their own login from the admin header. No extra dependencies.
// Emergency bypass if someone is locked out: set ADMIN_MFA_DISABLED=1 in .env and restart.
// ---------------------------------------------------------------------------
db.exec(`
  CREATE TABLE IF NOT EXISTS admin_mfa (
    username   TEXT PRIMARY KEY,
    secret     TEXT NOT NULL,
    enabled    INTEGER NOT NULL DEFAULT 0,
    recovery   TEXT NOT NULL DEFAULT '[]',
    last_step  INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
const MFA_OFF = String(process.env.ADMIN_MFA_DISABLED || '') === '1';
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32encode(buf) {
  let bits = '', out = '';
  for (const b of buf) bits += b.toString(2).padStart(8, '0');
  for (let i = 0; i < bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
  return out;
}
function b32decode(str) {
  let bits = '';
  for (const ch of String(str).toUpperCase().replace(/[^A-Z2-7]/g, '')) bits += B32.indexOf(ch).toString(2).padStart(5, '0');
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}
function totpAt(secret, step) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', b32decode(secret)).update(msg).digest();
  const o = h[h.length - 1] & 0x0f;
  const n = (((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1000000;
  return String(n).padStart(6, '0');
}
// Returns the matching 30-second time step (current, previous or next), or 0.
function totpMatchStep(secret, code) {
  const c = String(code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(c)) return 0;
  const now = Math.floor(Date.now() / 30000);
  for (const d of [0, -1, 1]) {
    if (crypto.timingSafeEqual(Buffer.from(totpAt(secret, now + d)), Buffer.from(c))) return now + d;
  }
  return 0;
}
const mfaKey = (u) => String(u || '').trim();
function mfaRow(username) { return db.prepare('SELECT * FROM admin_mfa WHERE username = ?').get(mfaKey(username)); }
function mfaEnabledFor(username) { if (MFA_OFF) return false; const r = mfaRow(username); return !!(r && r.enabled); }
// Accepts a 6-digit app code (each code works once) or a one-time recovery code.
function mfaCheck(username, code) {
  const r = mfaRow(username);
  if (!r) return false;
  const step = totpMatchStep(r.secret, code);
  if (step) {
    if (step <= r.last_step) return false;
    db.prepare('UPDATE admin_mfa SET last_step = ? WHERE username = ?').run(step, r.username);
    return true;
  }
  const rc = String(code || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (rc.length < 10) return false;
  const hash = crypto.createHash('sha256').update(rc).digest('hex');
  let list = [];
  try { list = JSON.parse(r.recovery || '[]'); } catch { list = []; }
  const i = list.indexOf(hash);
  if (i < 0) return false;
  list.splice(i, 1);
  db.prepare('UPDATE admin_mfa SET recovery = ? WHERE username = ?').run(JSON.stringify(list), r.username);
  return true;
}
// Short-lived "password OK, code still needed" ticket. Signed with a different key
// than admin_session, so it can never be used as a logged-in session.
function signPending(user, role, scope) {
  const payload = Buffer.from(JSON.stringify({ user, role, scope: scope || null, t: Date.now() })).toString('base64url');
  return payload + '.' + crypto.createHmac('sha256', SESSION_SECRET + '|mfa-pending').update(payload).digest('base64url');
}
function verifyPending(token) {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  if (sig !== crypto.createHmac('sha256', SESSION_SECRET + '|mfa-pending').update(payload).digest('base64url')) return null;
  try {
    const d = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return Date.now() - d.t < 5 * 60 * 1000 ? d : null;
  } catch { return null; }
}
const mfaLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false });


// Gate for all /api/admin/* routes: any logged-in user may use the leads (and /me)
// endpoints; everything else requires the full "admin" role.
app.use('/api/admin', (req, res, next) => {
  const data = authOf(req);
  if (!data) return res.status(401).json({ ok: false, error: 'Not authenticated.' });
  req.authUser = data;
  if (req.path === '/mfa' || req.path.startsWith('/mfa/')) return next(); // own two-step login settings
  // Tokens issued before roles existed have no role — treat them as full admin
  // (only the .env admin could have logged in back then).
  const role = data.role || 'admin';
  if (role === 'admin') return next();
  // Staff users can hold multiple roles (stored as a comma-separated list, e.g. "leads,catalog").
  const roles = String(role).split(',').map((s) => s.trim()).filter(Boolean);
  const leadsOk = req.path === '/me' || req.path.startsWith('/leads');
  // Category uploader ('catalog') may manage products + upload images + read categories.
  const catalogOk = req.path === '/me' || req.path.startsWith('/models') || req.path === '/upload' || req.path === '/categories';
  // Orders staff ('orders') may read orders + export them, and update status / payment / remark.
  // Deleting an order and the shop/order-status settings stay admin-only.
  const ordersOk = req.path === '/me' || req.path === '/orders' || req.path === '/orders.csv'
    || (req.method === 'POST' && /^\/orders\/\d+\/(status|payment|remark)$/.test(req.path));
  if (roles.includes('leads') && leadsOk) return next();
  if (roles.includes('catalog') && catalogOk) return next();
  if (roles.includes('orders') && ordersOk) return next();
  return res.status(403).json({ ok: false, error: 'You do not have access to this section.' });
});

// Admin UI lives at /manage (not /admin) to avoid clashing with a /admin path
// that some hosts/other apps occupy. The /api/admin/* API paths are unaffected.
// Deploy sanity check (no secrets): confirms which admin build the running app serves.
app.get('/manage/version', (req, res) => {
  let html = '';
  try { html = fs.readFileSync(path.join(__dirname, 'views', 'admin.html'), 'utf8'); } catch { /* ignore */ }
  res.set('Cache-Control', 'no-store');
  res.json({
    build: ASSET_VER,
    sidebar: html.includes('admin-side'),
    ordersRoleCheckbox: html.includes('u-role-orders'),
    startedAt: SERVER_STARTED,
  });
});
const SERVER_STARTED = new Date().toISOString();
app.get(['/manage/login', '/admin/login'], (req, res) => res.sendFile(path.join(__dirname, 'views', 'login.html')));
app.post(['/manage/login', '/admin/login'], (req, res) => {
  const { username, password } = req.body;
  let role = null, scope = null;
  if (username === ADMIN_USER && password === ADMIN_PASSWORD) {
    role = 'admin';
  } else {
    const u = db.prepare('SELECT * FROM users WHERE username = ?').get(String(username || '').trim());
    if (u && verifyPassword(password, u.pass_hash)) { role = u.role || 'leads'; scope = u.scope || null; }
  }
  if (role) {
    if (mfaEnabledFor(username)) {
      // Password is right, but this account has two-step login on: ask for the app code first.
      res.cookie('admin_mfa_pending', signPending(username, role, scope), { httpOnly: true, sameSite: 'lax', maxAge: 5 * 60 * 1000 });
      return res.redirect('/manage/login/verify');
    }
    res.cookie('admin_session', signToken(username, role, scope), { httpOnly: true, sameSite: 'lax', maxAge: 8 * 60 * 60 * 1000 });
    return res.redirect('/manage');
  }
  res.redirect('/manage/login?error=1');
});
app.get(['/manage/login/verify', '/admin/login/verify'], (req, res) => {
  if (!verifyPending(req.cookies.admin_mfa_pending)) return res.redirect('/manage/login');
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'views', 'login-verify.html'));
});
app.post(['/manage/login/verify', '/admin/login/verify'], mfaLimiter, (req, res) => {
  const p = verifyPending(req.cookies.admin_mfa_pending);
  if (!p) return res.redirect('/manage/login');
  if (!mfaEnabledFor(p.user) || mfaCheck(p.user, req.body.code)) {
    res.clearCookie('admin_mfa_pending');
    res.cookie('admin_session', signToken(p.user, p.role, p.scope), { httpOnly: true, sameSite: 'lax', maxAge: 8 * 60 * 60 * 1000 });
    return res.redirect('/manage');
  }
  res.redirect('/manage/login/verify?error=1');
});
app.post(['/manage/logout', '/admin/logout'], (req, res) => { res.clearCookie('admin_session'); res.clearCookie('admin_mfa_pending'); res.redirect('/manage/login'); });
// Serve the admin with cache-busted asset URLs so admins always get the latest admin.js/styles after a deploy.
app.get(['/manage', '/admin'], requireAdmin, (req, res) => {
  const html = fs.readFileSync(path.join(__dirname, 'views', 'admin.html'), 'utf8')
    .replace('href="/styles.css"', `href="${ver('/styles.css')}"`)
    .replace('src="/admin.js"', `src="${ver('/admin.js')}"`)
    .replace('</body>', `<!-- build ${ASSET_VER} --></body>`);
  // Never cache the admin shell — not in the browser and not in LiteSpeed's page cache.
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.set('X-LiteSpeed-Cache-Control', 'no-cache');
  res.set('X-Admin-Build', ASSET_VER);
  res.type('html').send(html);
});

// ===========================================================================
// ADMIN API
// ===========================================================================

// Who am I (used by the admin UI to show/hide tabs by role)
app.get('/api/admin/me', (req, res) => res.json({ ok: true, user: req.authUser.user, role: req.authUser.role || 'admin', scope: req.authUser.scope || null }));

// Two-step login for the logged-in user's own account (any role).
app.get('/api/admin/mfa', (req, res) => {
  const r = mfaRow(req.authUser.user);
  let left = 0;
  try { left = r && r.enabled ? JSON.parse(r.recovery || '[]').length : 0; } catch { left = 0; }
  res.json({ ok: true, user: mfaKey(req.authUser.user), enabled: !!(r && r.enabled), recoveryLeft: left, bypassed: MFA_OFF });
});
app.post('/api/admin/mfa/setup', mfaLimiter, (req, res) => {
  const user = mfaKey(req.authUser.user);
  const r = mfaRow(user);
  if (r && r.enabled) return res.status(400).json({ ok: false, error: 'Two-step login is already on for this account.' });
  const secret = b32encode(crypto.randomBytes(20));
  db.prepare("INSERT INTO admin_mfa (username, secret, enabled, recovery, last_step, updated_at) VALUES (?, ?, 0, '[]', 0, datetime('now')) ON CONFLICT(username) DO UPDATE SET secret = excluded.secret, enabled = 0, recovery = '[]', last_step = 0, updated_at = excluded.updated_at").run(user, secret);
  const label = encodeURIComponent('Mobirapid Admin:' + user);
  res.json({ ok: true, secret, uri: `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent('Mobirapid Admin')}&algorithm=SHA1&digits=6&period=30` });
});
app.post('/api/admin/mfa/enable', mfaLimiter, (req, res) => {
  const user = mfaKey(req.authUser.user);
  const r = mfaRow(user);
  if (!r) return res.status(400).json({ ok: false, error: 'Start the setup first.' });
  if (r.enabled) return res.status(400).json({ ok: false, error: 'Two-step login is already on for this account.' });
  const step = totpMatchStep(r.secret, req.body.code);
  if (!step) return res.status(400).json({ ok: false, error: 'That code is not right. Check the app and try the newest code.' });
  const codes = Array.from({ length: 8 }, () => crypto.randomBytes(5).toString('hex'));
  const hashes = codes.map((c) => crypto.createHash('sha256').update(c).digest('hex'));
  db.prepare("UPDATE admin_mfa SET enabled = 1, last_step = ?, recovery = ?, updated_at = datetime('now') WHERE username = ?").run(step, JSON.stringify(hashes), user);
  res.json({ ok: true, recoveryCodes: codes.map((c) => c.slice(0, 5) + '-' + c.slice(5)) });
});
app.post('/api/admin/mfa/disable', mfaLimiter, (req, res) => {
  const user = mfaKey(req.authUser.user);
  const r = mfaRow(user);
  if (!r || !r.enabled) { db.prepare('DELETE FROM admin_mfa WHERE username = ?').run(user); return res.json({ ok: true }); }
  if (!mfaCheck(user, req.body.code)) return res.status(400).json({ ok: false, error: 'Enter a current code from the app (or a recovery code) to turn it off.' });
  db.prepare('DELETE FROM admin_mfa WHERE username = ?').run(user);
  res.json({ ok: true });
});

// User management (full admin only — enforced by the gate above)
app.get('/api/admin/users', (req, res) => {
  const on = new Set(db.prepare('SELECT username FROM admin_mfa WHERE enabled = 1').all().map((r) => r.username));
  res.json({ ok: true, users: db.prepare('SELECT id, username, role, scope, created_at FROM users ORDER BY id DESC').all().map((u) => ({ ...u, mfa: on.has(u.username) })) });
});
// Main admin can switch a staff member's two-step login off (lost phone); they can set it up again themselves.
app.post('/api/admin/users/:id/mfa-reset', (req, res) => {
  const u = db.prepare('SELECT username FROM users WHERE id = ?').get(parseInt(req.params.id, 10));
  if (!u) return res.status(404).json({ ok: false, error: 'Not found.' });
  db.prepare('DELETE FROM admin_mfa WHERE username = ?').run(u.username);
  res.json({ ok: true });
});
// Parse the requested access: roles may be an array (multi-role) or a legacy single `role` string.
// Returns { role: 'leads,catalog,orders', scope } or { error }. Blank catalog scope = all categories.
function parseUserRoles(b) {
  let roles = Array.isArray(b.roles) ? b.roles : [b.role];
  roles = [...new Set(roles.map((r) => String(r || '').trim()).filter((r) => r === 'leads' || r === 'catalog' || r === 'orders'))];
  if (!roles.length) return { error: 'Pick at least one access type.' };
  let scope = null;
  if (roles.includes('catalog')) {
    scope = String(b.scope || '').trim() || null;
    if (scope && !db.prepare('SELECT id FROM categories WHERE slug = ?').get(scope)) return { error: 'Pick a valid category for the uploader.' };
  }
  return { role: roles.join(','), scope };
}
app.post('/api/admin/users', (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if (!/^[a-zA-Z0-9._@-]{3,60}$/.test(username)) return res.status(400).json({ ok: false, error: 'Username must be 3-60 chars (letters, numbers, . _ - @).' });
  if (password.length < 6) return res.status(400).json({ ok: false, error: 'Password must be at least 6 characters.' });
  if (username === ADMIN_USER) return res.status(400).json({ ok: false, error: 'That username is reserved.' });
  if (db.prepare('SELECT id FROM users WHERE username = ?').get(username)) return res.status(400).json({ ok: false, error: 'That username already exists.' });
  const parsed = parseUserRoles(req.body);
  if (parsed.error) return res.status(400).json({ ok: false, error: parsed.error });
  db.prepare('DELETE FROM admin_mfa WHERE username = ?').run(username);
  db.prepare('INSERT INTO users (username, pass_hash, role, scope) VALUES (?, ?, ?, ?)').run(username, hashPassword(password), parsed.role, parsed.scope);
  res.json({ ok: true });
});
app.put('/api/admin/users/:id', (req, res) => {
  const id = parseInt(req.params.id, 10);
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!u) return res.status(404).json({ ok: false, error: 'Not found.' });
  const username = String(req.body.username || u.username).trim();
  if (!/^[a-zA-Z0-9._@-]{3,60}$/.test(username)) return res.status(400).json({ ok: false, error: 'Username must be 3-60 chars (letters, numbers, . _ - @).' });
  if (username === ADMIN_USER) return res.status(400).json({ ok: false, error: 'That username is reserved.' });
  if (db.prepare('SELECT id FROM users WHERE username = ? AND id != ?').get(username, id)) return res.status(400).json({ ok: false, error: 'That username already exists.' });
  const parsed = parseUserRoles(req.body);
  if (parsed.error) return res.status(400).json({ ok: false, error: parsed.error });
  const password = String(req.body.password || '');
  if (password && password.length < 6) return res.status(400).json({ ok: false, error: 'Password must be at least 6 characters.' });
  if (password) db.prepare('UPDATE users SET username=?, role=?, scope=?, pass_hash=? WHERE id=?').run(username, parsed.role, parsed.scope, hashPassword(password), id);
  else db.prepare('UPDATE users SET username=?, role=?, scope=? WHERE id=?').run(username, parsed.role, parsed.scope, id);
  if (username !== u.username) { db.prepare('DELETE FROM admin_mfa WHERE username = ?').run(username); db.prepare('UPDATE admin_mfa SET username = ? WHERE username = ?').run(username, u.username); }
  res.json({ ok: true });
});
app.delete('/api/admin/users/:id', (req, res) => {
  const gone = db.prepare('SELECT username FROM users WHERE id = ?').get(parseInt(req.params.id, 10));
  if (gone) db.prepare('DELETE FROM admin_mfa WHERE username = ?').run(gone.username);
  db.prepare('DELETE FROM users WHERE id = ?').run(parseInt(req.params.id, 10));
  res.json({ ok: true });
});

// Trackable CTA: records the click server-side, then lands on the lead form with
// the model + video call preselected. UTM params make it visible in Google Analytics too.
app.get('/track/video-call', (req, res) => {
  const model = String(req.query.model || '').slice(0, 120);
  try { db.prepare('INSERT INTO click_events (kind, model) VALUES (?, ?)').run('video-call', model); } catch (e) { console.error('click_events insert failed:', e.message); }
  const q = new URLSearchParams({ ...(model ? { model } : {}), call: 'video', utm_source: 'site', utm_medium: 'pdp', utm_campaign: 'schedule_video_call' });
  res.set('X-Robots-Tag', 'noindex, nofollow'); // a click counter, not a page
  res.redirect('/book?' + q.toString() + '#lead-form');
});

// ---------------------------------------------------------------------------
// Orders (admin)
// ---------------------------------------------------------------------------
app.get('/api/admin/orders', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT * FROM orders ORDER BY id DESC').all();
  res.json({ ok: true, orders: rows.map((o) => ({ ...o, items: safeJson(o.items) })), statuses: orderStatuses() });
});
app.post('/api/admin/orders/:id/status', requireAdmin, (req, res) => {
  if (!orderStatuses().includes(req.body.status)) return res.status(400).json({ ok: false, error: 'Invalid status.' });
  db.prepare('UPDATE orders SET status = ? WHERE id = ?').run(req.body.status, parseInt(req.params.id, 10));
  res.json({ ok: true });
});
app.post('/api/admin/orders/:id/payment', requireAdmin, (req, res) => {
  const st = ['pending', 'paid', 'failed'].includes(req.body.payment_status) ? req.body.payment_status : 'pending';
  db.prepare('UPDATE orders SET payment_status = ? WHERE id = ?').run(st, parseInt(req.params.id, 10));
  res.json({ ok: true });
});
app.post('/api/admin/orders/:id/remark', requireAdmin, (req, res) => {
  db.prepare('UPDATE orders SET remark = ? WHERE id = ?').run(String(req.body.remark || '').trim().slice(0, 1000), parseInt(req.params.id, 10));
  res.json({ ok: true });
});
app.delete('/api/admin/orders/:id', requireAdmin, requireFullRole, (req, res) => {
  db.prepare('DELETE FROM orders WHERE id = ?').run(parseInt(req.params.id, 10));
  res.json({ ok: true });
});
app.get('/api/admin/orders.csv', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT * FROM orders ORDER BY id DESC').all();
  const cols = ['order_no', 'created_at', 'name', 'phone', 'email', 'address', 'items', 'subtotal', 'discount', 'total', 'amount_paid', 'payment_mode', 'payment_status', 'status', 'remark'];
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="mobirapid-orders.csv"');
  res.send([cols.join(','), ...rows.map((r) => cols.map((c) => q(r[c])).join(','))].join('\n'));
});

// ---------------------------------------------------------------------------
// Partner applications (admin)
// ---------------------------------------------------------------------------
function partnerStages() {
  const list = String(getSetting('partner_stages', '')).split(',').map((s) => s.trim()).filter(Boolean);
  return list.length ? list.slice(0, 20) : ['New', 'Interview scheduled', 'Interviewed', 'Selected', 'Agreement sent', 'Onboarded', 'Rejected'];
}
app.get('/api/admin/partners', requireAdmin, (req, res) => {
  res.json({ ok: true, partners: db.prepare('SELECT * FROM partners ORDER BY id DESC').all(), stages: partnerStages() });
});
app.post('/api/admin/partners/:id/stage', requireAdmin, (req, res) => {
  const stage = req.body.stage;
  if (!partnerStages().includes(stage)) return res.status(400).json({ ok: false, error: 'Invalid stage.' });
  db.prepare('UPDATE partners SET stage = ? WHERE id = ?').run(stage, parseInt(req.params.id, 10));
  res.json({ ok: true });
});
app.post('/api/admin/partners/:id/remark', requireAdmin, (req, res) => {
  db.prepare('UPDATE partners SET remark = ? WHERE id = ?').run(String(req.body.remark || '').trim().slice(0, 1000), parseInt(req.params.id, 10));
  res.json({ ok: true });
});
app.delete('/api/admin/partners/:id', requireAdmin, requireFullRole, (req, res) => {
  db.prepare('DELETE FROM partners WHERE id = ?').run(parseInt(req.params.id, 10));
  res.json({ ok: true });
});
app.get('/api/admin/partners.csv', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT * FROM partners ORDER BY id DESC').all();
  const cols = ['id', 'name', 'phone', 'city', 'stage', 'remark', 'message', 'consent', 'created_at'];
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="mobirapid-partners.csv"');
  res.send([cols.join(','), ...rows.map((r) => cols.map((c) => q(r[c])).join(','))].join('\n'));
});

// Leads
// Status options are configurable in the admin (Leads tab). Comma-separated setting; falls back to the defaults.
function leadStatuses() {
  const list = String(getSetting('lead_statuses', '')).split(',').map((s) => s.trim()).filter(Boolean);
  return list.length ? list.slice(0, 20) : ['New', 'Contacted', 'Converted', 'Lost'];
}
app.get('/api/admin/leads', requireAdmin, (req, res) => {
  const videoClicks = db.prepare("SELECT COUNT(*) AS n FROM click_events WHERE kind = 'video-call'").get().n;
  res.json({ ok: true, leads: db.prepare('SELECT * FROM leads ORDER BY id DESC').all(), statuses: leadStatuses(), video_clicks: videoClicks });
});
app.put('/api/admin/leads/:id', requireAdmin, requireFullRole, (req, res) => {
  const b = req.body || {};
  const lead = {
    id: parseInt(req.params.id, 10),
    name: String(b.name || '').trim(),
    phone: String(b.phone || '').trim(),
    client_type: String(b.client_type || '').trim(),
    company_name: String(b.company_name || '').trim(),
    company_email: String(b.company_email || '').trim(),
    requirement: String(b.requirement || '').trim(),
    budget: String(b.budget || '').trim(),
    best_time: String(b.best_time || '').trim(),
    call_type: String(b.call_type || '').trim(),
    interested_model: String(b.interested_model || '').trim().slice(0, 200),
    message: String(b.message || '').trim().slice(0, 2000),
    remark: String(b.remark || '').trim().slice(0, 1000),
    status: leadStatuses().includes(b.status) ? b.status : 'New',
  };
  if (!lead.name) return res.status(400).json({ ok: false, error: 'Name is required.' });
  db.prepare(
    `UPDATE leads SET name=@name, phone=@phone, client_type=@client_type, company_name=@company_name,
     company_email=@company_email, requirement=@requirement, budget=@budget, best_time=@best_time,
     call_type=@call_type, interested_model=@interested_model, message=@message, remark=@remark, status=@status WHERE id=@id`
  ).run(lead);
  res.json({ ok: true });
});
// Quick status change (inline dropdown)
// Both admin and lead-only staff may change a lead's status (but not edit/delete the lead).
app.post('/api/admin/leads/:id/status', requireAdmin, (req, res) => {
  const status = req.body.status;
  if (!leadStatuses().includes(status)) return res.status(400).json({ ok: false, error: 'Invalid status.' });
  db.prepare('UPDATE leads SET status = ? WHERE id = ?').run(status, parseInt(req.params.id, 10));
  res.json({ ok: true });
});
// Quick remark edit (inline) — any staff with lead access may add/update a remark.
app.post('/api/admin/leads/:id/remark', requireAdmin, (req, res) => {
  const remark = String(req.body.remark || '').trim().slice(0, 1000);
  db.prepare('UPDATE leads SET remark = ? WHERE id = ?').run(remark, parseInt(req.params.id, 10));
  res.json({ ok: true });
});
app.delete('/api/admin/leads/:id', requireAdmin, requireFullRole, (req, res) => {
  db.prepare('DELETE FROM leads WHERE id = ?').run(parseInt(req.params.id, 10));
  res.json({ ok: true });
});
// Bulk delete
app.post('/api/admin/leads/bulk-delete', requireAdmin, requireFullRole, (req, res) => {
  const ids = Array.isArray(req.body.ids) ? req.body.ids.map((n) => parseInt(n, 10)).filter((n) => !isNaN(n)) : [];
  if (!ids.length) return res.status(400).json({ ok: false, error: 'No leads selected.' });
  const del = db.prepare('DELETE FROM leads WHERE id = ?');
  db.exec('BEGIN');
  try { for (const id of ids) del.run(id); db.exec('COMMIT'); }
  catch (e) { db.exec('ROLLBACK'); return res.status(500).json({ ok: false, error: 'Delete failed.' }); }
  res.json({ ok: true, deleted: ids.length });
});
app.get('/api/admin/leads.csv', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT * FROM leads ORDER BY id DESC').all();
  const cols = ['id', 'name', 'phone', 'phone_verified', 'client_type', 'company_name', 'company_email', 'requirement', 'interested_model', 'budget', 'call_type', 'best_time', 'status', 'remark', 'message', 'consent', 'created_at'];
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = [cols.join(','), ...rows.map((r) => cols.map((c) => q(r[c])).join(','))].join('\n');
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="mobirapid-leads.csv"');
  res.send(csv);
});

// Lead pages (Sell your device · Corporate · Retailers) — copy, FAQs, dropdown options, on/off.
// Admin-only: staff roles are stopped by the /api/admin gate above.
function leadPageAdminView(key) {
  const D = leadPageDefaults(key);
  const P = leadPage(key);
  const pick = (o) => Object.fromEntries([...LP_TEXT, ...LP_LISTS].map((k) => [k, o[k]]));
  return {
    key, path: D.path, tag: D.tag, name: D.nav, enabled: P.enabled,
    customised: Object.keys(leadPageOverrides(key)).some((k) => k !== 'enabled'),
    values: pick(P), defaults: pick(D),
    selects: D.fields.filter((f) => f.type === 'select').map((f) => ({
      id: f.id, label: f.label, options: P.fields.find((x) => x.id === f.id).options, defaults: f.options,
    })),
  };
}
app.get('/api/admin/lead-pages', requireAdmin, requireFullRole, (req, res) => {
  res.json({ ok: true, pages: LEAD_PAGE_KEYS.map(leadPageAdminView) });
});
app.put('/api/admin/lead-pages/:key', requireAdmin, requireFullRole, (req, res) => {
  const key = String(req.params.key || '');
  if (!isLeadPage(key)) return res.status(404).json({ ok: false, error: 'Unknown page.' });
  const b = req.body || {};
  const D = leadPageDefaults(key);
  const same = (a, c) => JSON.stringify(a) === JSON.stringify(c);
  const out = {};
  if (b.enabled === false || b.enabled === 'false' || b.enabled === '0') out.enabled = false;
  // Only what differs from the built-in copy is stored, so untouched fields keep following the defaults.
  for (const k of LP_TEXT) {
    if (typeof b[k] !== 'string') continue;
    const v = b[k].trim().slice(0, LP_LONG.has(k) ? 2000 : 300);
    if (v && v !== D[k]) out[k] = v;
  }
  for (const k of LP_LISTS) {
    if (!Array.isArray(b[k])) continue;
    const list = b[k]
      .map((row) => (Array.isArray(row) ? [String(row[0] ?? '').trim().slice(0, 300), String(row[1] ?? '').trim().slice(0, 1500)] : null))
      .filter((row) => row && row[0]).slice(0, 12);
    if (list.length && !same(list, D[k])) out[k] = list;
  }
  if (b.options && typeof b.options === 'object') {
    const opts = {};
    for (const f of D.fields) {
      if (f.type !== 'select' || !Array.isArray(b.options[f.id])) continue;
      const list = [...new Set(b.options[f.id].map((x) => String(x ?? '').trim().slice(0, 120)).filter(Boolean))].slice(0, 30);
      if (list.length && !same(list, f.options)) opts[f.id] = list;
    }
    if (Object.keys(opts).length) out.options = opts;
  }
  setSetting('lead_page_' + key, Object.keys(out).length ? JSON.stringify(out) : '');
  res.json({ ok: true, page: leadPageAdminView(key) });
});
// Reset a page to the built-in copy (also switches it back on).
app.delete('/api/admin/lead-pages/:key', requireAdmin, requireFullRole, (req, res) => {
  const key = String(req.params.key || '');
  if (!isLeadPage(key)) return res.status(404).json({ ok: false, error: 'Unknown page.' });
  setSetting('lead_page_' + key, '');
  res.json({ ok: true, page: leadPageAdminView(key) });
});

// Settings (branding, header/footer, options)
app.get('/api/admin/settings', requireAdmin, (req, res) => {
  res.json({ ok: true, settings: getAllSettings() });
});
app.post('/api/admin/settings', requireAdmin, (req, res) => {
  const body = req.body || {};
  // For array-type settings sent as arrays, store as JSON
  for (const [k, v] of Object.entries(body)) {
    if (Array.isArray(v)) setSetting(k, JSON.stringify(v.map((x) => String(x).trim()).filter(Boolean)));
    else setSetting(k, v);
  }
  res.json({ ok: true, message: 'Saved.' });
});

// Image upload — returns the public path
app.post('/api/admin/upload', requireAdmin, (req, res) => {
  upload.single('image')(req, res, (err) => {
    if (err) return res.status(400).json({ ok: false, error: err.message });
    if (!req.file) return res.status(400).json({ ok: false, error: 'No file uploaded.' });
    res.json({ ok: true, path: '/uploads/' + req.file.filename });
  });
});

// Test the configured SMS provider
app.post('/api/admin/test-sms', requireAdmin, async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  if (!phone) return res.status(400).json({ ok: false, error: 'Enter a valid phone number with country code.' });
  const provider = otpProvider();
  if (provider === 'mock') {
    return res.json({ ok: true, message: 'Provider is "mock" — no real SMS sent. The code prints to the server console. Switch to 2factor or twilio for real SMS.' });
  }
  try {
    await sendSms(phone, genOtp());
    res.json({ ok: true, message: `Test SMS sent via ${provider} to ${phone}.` });
  } catch (e) {
    res.status(502).json({ ok: false, error: e.message });
  }
});

// Test the configured email (SMTP)
app.post('/api/admin/test-email', requireAdmin, async (req, res) => {
  const to = (req.body.to || '').trim() || leadNotifyTo();
  if (!isEmail(to)) return res.status(400).json({ ok: false, error: 'Enter a valid email address.' });
  const t = buildTransporter();
  if (!t) return res.status(400).json({ ok: false, error: 'SMTP is not configured. Fill in the SMTP fields and save first.' });
  try {
    await t.sendMail({
      from: cfg('mail_from', 'MAIL_FROM') || 'Mobirapid Leads <no-reply@mobirapid.com>',
      to,
      subject: 'Mobirapid test email',
      text: 'This is a test email confirming your SMTP settings work. — Mobirapid admin',
    });
    res.json({ ok: true, message: 'Test email sent to ' + to + '.' });
  } catch (e) {
    res.status(502).json({ ok: false, error: e.message });
  }
});

// Delete an uploaded image file from disk
app.post('/api/admin/upload/delete', requireAdmin, (req, res) => {
  const p = String((req.body && req.body.path) || '');
  // Only allow simple filenames inside /uploads/ (no path traversal)
  if (!/^\/uploads\/[A-Za-z0-9._-]+$/.test(p)) {
    return res.status(400).json({ ok: false, error: 'Invalid path.' });
  }
  const fp = path.join(UPLOAD_DIR, path.basename(p));
  fs.unlink(fp, () => {}); // ignore "file not found" etc.
  res.json({ ok: true });
});

// Products (MacBooks + phones + any category) CRUD
function userScope(req) {
  const role = String((req.authUser && req.authUser.role) || '');
  if (!role || role === 'admin') return null;
  // A blank scope on a catalog user means "all categories" (unrestricted).
  return role.split(',').includes('catalog') ? (req.authUser.scope || null) : null;
}
app.get('/api/admin/models', requireAdmin, (req, res) => {
  const scope = userScope(req);
  const rows = scope
    ? db.prepare('SELECT * FROM macbook_models WHERE category = ? ORDER BY sort_order ASC, id ASC').all(scope)
    : db.prepare('SELECT * FROM macbook_models ORDER BY sort_order ASC, id ASC').all();
  res.json({ ok: true, models: rows });
});
function modelFromBody(b) {
  const name = String(b.name || '').trim();
  const catSlug = String(b.category || 'macbooks').trim();
  const cat = db.prepare('SELECT slug FROM categories WHERE slug = ?').get(catSlug);
  // Gallery images (JSON array). Primary image = first in the list (or the legacy `image`).
  let gallery = Array.isArray(b.images) ? b.images.map((x) => String(x).trim()).filter(Boolean).slice(0, 12) : [];
  const primary = String(b.image || '').trim() || gallery[0] || '';
  if (primary && !gallery.length) gallery = [primary];
  return {
    name,
    category: cat ? cat.slug : 'macbooks',
    slug: b.slug ? slugify(b.slug) : slugify(name),
    price: normalizePrice(String(b.price || '').trim()),
    mrp: normalizePrice(String(b.mrp || '').trim()),
    best_for: String(b.best_for || '').trim().slice(0, 300),
    price_note: String(b.price_note || '').trim().slice(0, 60),
    condition_prices: JSON.stringify(
      (Array.isArray(b.condition_prices) ? b.condition_prices : [])
        .map((r) => ({ grade: String((r && r.grade) || '').trim().slice(0, 60), ram: String((r && r.ram) || '').trim().slice(0, 40), storage: String((r && r.storage) || '').trim().slice(0, 40), price: normalizePrice(String((r && r.price) || '').trim().slice(0, 30)), mrp: normalizePrice(String((r && r.mrp) || '').trim().slice(0, 30)) }))
        .filter((r) => r.price && (r.grade || r.ram || r.storage))
        .slice(0, 24)
    ),
    image: primary,
    images: JSON.stringify(gallery),
    specs: String(b.specs || '').trim(),
    description: String(b.description || '').trim().slice(0, 600),
    badge: String(b.badge || '').trim(),
    condition_grade: String(b.condition_grade || '').trim(),
    warranty: String(b.warranty || '').trim(),
    cpu: String(b.cpu || '').trim().slice(0, 120),
    gpu: String(b.gpu || '').trim().slice(0, 120),
    memory: String(b.memory || '').trim().slice(0, 120),
    storage: String(b.storage || '').trim().slice(0, 120),
    display: String(b.display || '').trim().slice(0, 200),
    software: String(b.software || '').trim().slice(0, 600),
    battery_health: String(b.battery_health || '').trim().slice(0, 40),
    colour: String(b.colour || '').trim().slice(0, 60),
    sort_order: parseInt(b.sort_order || '0', 10) || 0,
    active: b.active === false || b.active === 'false' || b.active === 0 ? 0 : 1,
  };
}
app.post('/api/admin/models', requireAdmin, (req, res) => {
  const m = modelFromBody(req.body);
  if (!m.name) return res.status(400).json({ ok: false, error: 'Model name is required.' });
  const scope = userScope(req);
  if (scope) m.category = scope; // uploaders can only create in their own category
  let slug = m.slug, n = 2;
  while (db.prepare('SELECT id FROM macbook_models WHERE slug = ?').get(slug)) slug = m.slug + '-' + n++;
  const info = db.prepare(
    `INSERT INTO macbook_models (name, category, slug, price, mrp, best_for, price_note, condition_prices, image, images, specs, description, badge, condition_grade, warranty, cpu, gpu, memory, storage, display, software, battery_health, colour, sort_order, active)
     VALUES (@name, @category, @slug, @price, @mrp, @best_for, @price_note, @condition_prices, @image, @images, @specs, @description, @badge, @condition_grade, @warranty, @cpu, @gpu, @memory, @storage, @display, @software, @battery_health, @colour, @sort_order, @active)`
  ).run({ ...m, slug });
  res.json({ ok: true, id: Number(info.lastInsertRowid), slug });
});
app.put('/api/admin/models/:id', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const existing = db.prepare('SELECT category FROM macbook_models WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ ok: false, error: 'Not found.' });
  const scope = userScope(req);
  if (scope && existing.category !== scope) return res.status(403).json({ ok: false, error: 'You can only edit your own category.' });
  const m = modelFromBody(req.body);
  if (!m.name) return res.status(400).json({ ok: false, error: 'Model name is required.' });
  if (scope) m.category = scope;
  let slug = m.slug, n = 2;
  while (db.prepare('SELECT id FROM macbook_models WHERE slug = ? AND id != ?').get(slug, id)) slug = m.slug + '-' + n++;
  db.prepare(
    `UPDATE macbook_models SET name=@name, category=@category, slug=@slug, price=@price, mrp=@mrp, best_for=@best_for, price_note=@price_note, condition_prices=@condition_prices, image=@image, images=@images, specs=@specs, description=@description, badge=@badge,
     condition_grade=@condition_grade, warranty=@warranty, cpu=@cpu, gpu=@gpu, memory=@memory, storage=@storage, display=@display, software=@software,
     battery_health=@battery_health, colour=@colour, sort_order=@sort_order, active=@active WHERE id=@id`
  ).run({ ...m, slug, id });
  res.json({ ok: true, slug });
});
app.delete('/api/admin/models/:id', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const scope = userScope(req);
  if (scope) {
    const ex = db.prepare('SELECT category FROM macbook_models WHERE id = ?').get(id);
    if (ex && ex.category !== scope) return res.status(403).json({ ok: false, error: 'You can only delete your own category.' });
  }
  db.prepare('DELETE FROM macbook_models WHERE id = ?').run(id);
  res.json({ ok: true });
});

// Categories CRUD (read allowed for catalog uploaders; writes are admin-only)
app.get('/api/admin/categories', requireAdmin, (req, res) => {
  res.json({ ok: true, categories: db.prepare('SELECT * FROM categories ORDER BY sort_order ASC, id ASC').all() });
});
app.post('/api/admin/categories', requireAdmin, requireFullRole, (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim();
  if (!name) return res.status(400).json({ ok: false, error: 'Category name is required.' });
  const slug = slugify(b.slug || name);
  const prefix = slugify(b.url_prefix || b.singular || name).replace(/s$/, '');
  if (db.prepare('SELECT id FROM categories WHERE slug = ? OR url_prefix = ?').get(slug, prefix)) return res.status(400).json({ ok: false, error: 'A category with that slug/prefix already exists.' });
  const info = db.prepare('INSERT INTO categories (slug, name, singular, url_prefix, tagline, fields, sort_order, active, price_note, show_home, icon_image) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(slug, name, String(b.singular || name).trim(), prefix, String(b.tagline || '').trim(), b.fields === 'phone' ? 'phone' : 'macbook', parseInt(b.sort_order || '0', 10) || 0, b.active === '0' || b.active === 0 ? 0 : 1, String(b.price_note || '').trim(), b.show_home === '0' || b.show_home === 0 ? 0 : 1, String(b.icon_image || '').trim());
  res.json({ ok: true, id: Number(info.lastInsertRowid), slug });
});
app.put('/api/admin/categories/:id', requireAdmin, requireFullRole, (req, res) => {
  const b = req.body || {};
  const id = parseInt(req.params.id, 10);
  const name = String(b.name || '').trim();
  if (!name) return res.status(400).json({ ok: false, error: 'Category name is required.' });
  const cur = db.prepare('SELECT slug FROM categories WHERE id = ?').get(id);
  if (!cur) return res.status(404).json({ ok: false, error: 'Not found.' });
  // Optional slug change — cascades to the products and uploader accounts that reference it.
  let slug = cur.slug;
  if (b.slug !== undefined && String(b.slug).trim()) {
    const next = slugify(String(b.slug));
    if (!next) return res.status(400).json({ ok: false, error: 'Slug cannot be empty.' });
    if (next !== cur.slug) {
      if (db.prepare('SELECT id FROM categories WHERE slug = ? AND id != ?').get(next, id)) return res.status(400).json({ ok: false, error: 'A category with that slug already exists.' });
      db.prepare('UPDATE macbook_models SET category = ? WHERE category = ?').run(next, cur.slug);
      db.prepare('UPDATE users SET scope = ? WHERE scope = ?').run(next, cur.slug);
      slug = next;
    }
  }
  db.prepare('UPDATE categories SET slug=?, name=?, singular=?, tagline=?, fields=?, sort_order=?, active=?, price_note=?, show_home=?, icon_image=? WHERE id=?')
    .run(slug, name, String(b.singular || name).trim(), String(b.tagline || '').trim(), b.fields === 'phone' ? 'phone' : 'macbook', parseInt(b.sort_order || '0', 10) || 0, b.active === '0' || b.active === 0 ? 0 : 1, String(b.price_note || '').trim(), b.show_home === '0' || b.show_home === 0 ? 0 : 1, String(b.icon_image || '').trim(), id);
  res.json({ ok: true, slug });
});
app.delete('/api/admin/categories/:id', requireAdmin, requireFullRole, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const cat = db.prepare('SELECT slug FROM categories WHERE id = ?').get(id);
  if (!cat) return res.status(404).json({ ok: false, error: 'Not found.' });
  const count = db.prepare('SELECT COUNT(*) AS n FROM macbook_models WHERE category = ?').get(cat.slug).n;
  if (count > 0) return res.status(400).json({ ok: false, error: `Move or delete the ${count} product(s) in this category first.` });
  db.prepare('DELETE FROM categories WHERE id = ?').run(id);
  res.json({ ok: true });
});

// Fetch the live Google rating now (admin "Fetch now" button)
app.post('/api/admin/google/refresh', requireAdmin, async (req, res) => {
  const c = await refreshGoogleRating();
  if (c.error) return res.status(502).json({ ok: false, error: c.error });
  res.json({ ok: true, rating: c.rating, count: c.count, reviews: c.reviews.length });
});

// Reviews CRUD (Google Reviews integration — curated entries)
app.get('/api/admin/reviews', requireAdmin, (req, res) => {
  res.json({ ok: true, reviews: db.prepare('SELECT * FROM reviews ORDER BY sort_order ASC, id ASC').all() });
});
function reviewFromBody(b) {
  let rating = parseInt(b.rating, 10);
  if (isNaN(rating) || rating < 1) rating = 5;
  if (rating > 5) rating = 5;
  return {
    author: String(b.author || '').trim(),
    rating,
    text: String(b.text || '').trim().slice(0, 1000),
    date_label: String(b.date_label || '').trim(),
    sort_order: parseInt(b.sort_order || '0', 10) || 0,
    active: b.active === false || b.active === 'false' || b.active === 0 ? 0 : 1,
  };
}
app.post('/api/admin/reviews', requireAdmin, (req, res) => {
  const r = reviewFromBody(req.body);
  if (!r.author) return res.status(400).json({ ok: false, error: 'Reviewer name is required.' });
  const info = db.prepare(
    'INSERT INTO reviews (author, rating, text, date_label, sort_order, active) VALUES (@author, @rating, @text, @date_label, @sort_order, @active)'
  ).run(r);
  res.json({ ok: true, id: Number(info.lastInsertRowid) });
});
app.put('/api/admin/reviews/:id', requireAdmin, (req, res) => {
  const r = reviewFromBody(req.body);
  if (!r.author) return res.status(400).json({ ok: false, error: 'Reviewer name is required.' });
  db.prepare(
    'UPDATE reviews SET author=@author, rating=@rating, text=@text, date_label=@date_label, sort_order=@sort_order, active=@active WHERE id=@id'
  ).run({ ...r, id: parseInt(req.params.id, 10) });
  res.json({ ok: true });
});
app.delete('/api/admin/reviews/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM reviews WHERE id = ?').run(parseInt(req.params.id, 10));
  res.json({ ok: true });
});

// Blog posts CRUD
function slugify(s) {
  return String(s || '').toLowerCase().trim().replace(/[^a-z0-9\s-]/g, '').replace(/\s+/g, '-').replace(/-+/g, '-').slice(0, 80) || 'post';
}
app.get('/api/admin/blog', requireAdmin, (req, res) => {
  res.json({ ok: true, posts: db.prepare('SELECT id, slug, title, excerpt, cover_image, author, published, created_at FROM blog_posts ORDER BY id DESC').all() });
});
app.get('/api/admin/blog/:id', requireAdmin, (req, res) => {
  const p = db.prepare('SELECT * FROM blog_posts WHERE id = ?').get(parseInt(req.params.id, 10));
  if (!p) return res.status(404).json({ ok: false, error: 'Not found.' });
  res.json({ ok: true, post: p });
});
function blogFromBody(b) {
  return {
    title: String(b.title || '').trim(),
    slug: (String(b.slug || '').trim() ? slugify(b.slug) : slugify(b.title)),
    excerpt: String(b.excerpt || '').trim().slice(0, 400),
    content: String(b.content || ''),
    cover_image: String(b.cover_image || '').trim(),
    author: String(b.author || '').trim(),
    meta_description: String(b.meta_description || '').trim().slice(0, 300),
    tags: String(b.tags || '').split(',').map((t) => t.trim()).filter(Boolean).join(', ').slice(0, 200),
    published: b.published === false || b.published === 'false' || b.published === 0 ? 0 : 1,
  };
}
app.post('/api/admin/blog', requireAdmin, (req, res) => {
  const p = blogFromBody(req.body);
  if (!p.title) return res.status(400).json({ ok: false, error: 'Title is required.' });
  // ensure unique slug
  let slug = p.slug, n = 2;
  while (db.prepare('SELECT id FROM blog_posts WHERE slug = ?').get(slug)) slug = p.slug + '-' + n++;
  const info = db.prepare(
    `INSERT INTO blog_posts (slug, title, excerpt, content, cover_image, author, meta_description, tags, published)
     VALUES (@slug, @title, @excerpt, @content, @cover_image, @author, @meta_description, @tags, @published)`
  ).run({ ...p, slug });
  res.json({ ok: true, id: Number(info.lastInsertRowid), slug });
});
app.put('/api/admin/blog/:id', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const p = blogFromBody(req.body);
  if (!p.title) return res.status(400).json({ ok: false, error: 'Title is required.' });
  let slug = p.slug, n = 2;
  while (db.prepare('SELECT id FROM blog_posts WHERE slug = ? AND id != ?').get(slug, id)) slug = p.slug + '-' + n++;
  db.prepare(
    `UPDATE blog_posts SET slug=@slug, title=@title, excerpt=@excerpt, content=@content, cover_image=@cover_image,
     author=@author, meta_description=@meta_description, tags=@tags, published=@published, updated_at=datetime('now') WHERE id=@id`
  ).run({ ...p, slug, id });
  res.json({ ok: true, slug });
});
app.delete('/api/admin/blog/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM blog_posts WHERE id = ?').run(parseInt(req.params.id, 10));
  res.json({ ok: true });
});

// Content / compliance pages
app.get('/api/admin/pages', requireAdmin, (req, res) => {
  res.json({ ok: true, pages: db.prepare('SELECT * FROM content_pages ORDER BY sort_order ASC').all() });
});
app.put('/api/admin/pages/:slug', requireAdmin, (req, res) => {
  const slug = req.params.slug;
  const title = String(req.body.title || '').trim();
  const content = String(req.body.content || '');
  const exists = db.prepare('SELECT slug FROM content_pages WHERE slug = ?').get(slug);
  if (!exists) return res.status(404).json({ ok: false, error: 'Page not found.' });
  db.prepare("UPDATE content_pages SET title=?, content=?, updated_at=datetime('now') WHERE slug=?")
    .run(title || exists.title, content, slug);
  res.json({ ok: true });
});

// Branded 404 (noindex) — catch-all for anything not matched above.
app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ ok: false, error: 'Not found.' });
  const brand = getSetting('brand_name', 'Mobirapid');
  res.status(404).send(
    pageHead(req, 'Page not found — ' + brand, 'The page you are looking for could not be found.', baseUrl(req) + req.originalUrl, NOINDEX) +
    siteHeaderHtml() +
    `<main class="container page-body" style="text-align:center;padding:80px 20px;">
      <h1 style="font-size:3rem;">404</h1>
      <p style="color:var(--muted);font-size:1.1rem;">Sorry, that page could not be found.</p>
      <p style="margin-top:24px;"><a class="hero-button" href="/" style="background:var(--brand);color:#fff;">← Back to home</a> &nbsp; <a class="hero-button" href="/blog" style="background:#fff;border:1px solid var(--line);">Read the blog</a></p>
    </main>` +
    pageTail()
  );
});

app.listen(PORT, () => {
  console.log(`\nMobirapid lead-gen running:  http://localhost:${PORT}`);
  console.log(`Admin panel:                 http://localhost:${PORT}/manage`);
  const prov = otpProvider();
  console.log(`OTP provider: ${prov}${prov === 'mock' ? '  (codes printed to this console)' : ''}`);
  console.log(`Lead emails -> ${leadNotifyTo()}${buildTransporter() ? '' : '  (SMTP not set: emails printed to console)'}`);
  console.log(`Configure SMS/email from the admin → "SMS & Email" tab.\n`);
});
