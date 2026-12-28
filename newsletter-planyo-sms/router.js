/**
 * Router Express per Newsletter Planyo SMS - montabile in un'app esistente
 * Uso: app.use('/newsletter-sms', require('./newsletter-planyo-sms/router'));
 * URL: https://tuodominio.com/newsletter-sms
 */
require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const express = require('express');
const path = require('path');
const fs = require('fs');
const router = express.Router();

const mailchimp = require('./services/mailchimp');
const smshosting = require('./services/smshosting');
const resendPrivacy = require('./services/resend');
const emailService = require('./services/emailService');
const { runNewsletterSmsJob, checkPhoneInLists, getSmsPreview, sendStoredSmsList } = require('./jobs/newsletter-sms-job');
const { buildEmailListData, filterByEventIds, filterBySegment, filterByEvent, takeBlock, mergeListDFromCsv, mergeListEFromManual } = require('./jobs/newsletter-email-job');
const planyoReportCsv = require('./services/planyoReportCsv');
const dataCache = require('./services/dataCache');
const config = require('./config/segments');
const adminControl = require('./services/adminControl');
const smsQueue = require('./services/smsQueue');
const blackList = require('./services/blackList');
blackList.ensureSeeded();

const PUBLIC_PATH = path.join(__dirname, 'public');
const { dataFile } = require('./services/dataDir');
const UI_CONFIG_FILE = dataFile('ui-config.json');
const SMS_RUN_LOCK_FILE = dataFile('sms-run-lock.json');
const SMS_RUN_LOCK_TTL_MS = Math.max(60 * 1000, parseInt(process.env.SMS_RUN_LOCK_TTL_MS || String(3 * 60 * 1000), 10) || (3 * 60 * 1000));
const SMS_RUN_LOCK_STALE_MS = Math.max(60 * 1000, parseInt(process.env.SMS_RUN_LOCK_STALE_MS || String(2 * 60 * 1000), 10) || (2 * 60 * 1000));

router.use(express.json({ limit: '30mb' }));

// Basic Auth: se NEWSLETTER_SMS_USER e NEWSLETTER_SMS_PASSWORD sono impostati, richiede login
const authUser = process.env.NEWSLETTER_SMS_USER;
const authPass = process.env.NEWSLETTER_SMS_PASSWORD;
const authRequired = !!(authUser && authPass);

function basicAuthMiddleware(req, res, next) {
  if (!authRequired) return next();
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Basic ')) {
    res.setHeader('WWW-Authenticate', 'Basic realm="Newsletter SMS"');
    return res.status(401).json({ error: 'Autenticazione richiesta' });
  }
  try {
    const b64 = auth.slice(6);
    const [user, pass] = Buffer.from(b64, 'base64').toString().split(':');
    if (user === authUser && pass === authPass) return next();
  } catch (_) {}
  res.setHeader('WWW-Authenticate', 'Basic realm="Newsletter SMS"');
  return res.status(401).json({ error: 'Credenziali non valide' });
}

router.use(basicAuthMiddleware);

let runAbortRequested = false;
let smsRunInProgress = false;
const smsRunState = {
  status: 'idle',
  startedAt: null,
  finishedAt: null,
  result: null,
  error: null,
  logs: [],
  aborted: false,
  progress: { inserted: 0, notInserted: 0, skipped: 0, duplicates: 0, blacklisted: 0 }
};

function resetSmsRunState(partial = {}) {
  smsRunState.status = partial.status || 'idle';
  smsRunState.startedAt = partial.startedAt || null;
  smsRunState.finishedAt = partial.finishedAt || null;
  smsRunState.result = partial.result || null;
  smsRunState.error = partial.error || null;
  smsRunState.logs = Array.isArray(partial.logs) ? partial.logs : [];
  smsRunState.aborted = !!partial.aborted;
  smsRunState.progress = {
    inserted: 0,
    notInserted: 0,
    skipped: 0,
    duplicates: 0,
    blacklisted: 0,
    ...(partial.progress || {})
  };
}
const RESEND_BATCH_SIZE = Math.min(100, Math.max(1, parseInt(process.env.RESEND_BATCH_SIZE || '100', 10) || 100));
const RESEND_BATCH_CONCURRENCY = 1;
const RESEND_BATCH_PAUSE_MS = Math.max(2500, parseInt(process.env.RESEND_BATCH_PAUSE_MS || '2500', 10) || 2500);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function chunkArray(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

async function sendChunkHoldingOnRateLimit({ chunk, subject, body, html, abortCheck }) {
  for (let round = 0; ; round++) {
    if (typeof abortCheck === 'function' && abortCheck()) {
      return { sentEmails: [], failed: [] };
    }
    try {
      return await emailService.sendPersonalizedBatch({
        rows: chunk,
        subject,
        body,
        html,
        abortCheck
      });
    } catch (err) {
      if (typeof abortCheck === 'function' && abortCheck()) {
        return { sentEmails: [], failed: [] };
      }
      const quota = emailService.isQuotaError(err) || /quota resend/i.test(String(err?.message || ''));
      if (quota) throw err;
      const rateLimited = emailService.isRateLimitError(err) || /status code 429|too many requests|rate limit/i.test(String(err?.message || ''));
      if (rateLimited) {
        const waitMs = 15000;
        console.warn('[Email] Batch ancora 429 dopo i retry interni, attesa extra ' + waitMs + 'ms (round ' + (round + 1) + ')');
        await sleep(waitMs);
        continue;
      }
      return {
        sentEmails: [],
        failed: chunk.map((r) => ({
          email: String(r.email || '').toLowerCase(),
          error: err.message || 'Errore invio batch'
        }))
      };
    }
  }
}

function loadUiConfig() {
  try {
    const data = fs.readFileSync(UI_CONFIG_FILE, 'utf8');
    return JSON.parse(data);
  } catch {
    return {};
  }
}

function saveUiConfig(obj) {
  const dir = path.dirname(UI_CONFIG_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(UI_CONFIG_FILE, JSON.stringify(obj, null, 2), 'utf8');
}

function loadSmsRunLockRaw() {
  try {
    const data = fs.readFileSync(SMS_RUN_LOCK_FILE, 'utf8');
    const parsed = JSON.parse(data);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function saveSmsRunLock(lock) {
  const dir = path.dirname(SMS_RUN_LOCK_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(SMS_RUN_LOCK_FILE, JSON.stringify(lock, null, 2), 'utf8');
}

function clearSmsRunLockFile() {
  try {
    if (fs.existsSync(SMS_RUN_LOCK_FILE)) fs.unlinkSync(SMS_RUN_LOCK_FILE);
  } catch (_) {}
}

function getActiveSmsRunLock() {
  const lock = loadSmsRunLockRaw();
  if (!lock) return null;
  const now = Date.now();
  const expiresAtMs = new Date(lock.expiresAt || 0).getTime();
  const lastSeenMs = new Date(lock.lastSeenAt || lock.startedAt || 0).getTime();
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) {
    clearSmsRunLockFile();
    return null;
  }
  if (Number.isFinite(lastSeenMs) && now - lastSeenMs > SMS_RUN_LOCK_STALE_MS) {
    clearSmsRunLockFile();
    return null;
  }
  return lock;
}

function forceUnlockSmsRun(reason) {
  runAbortRequested = true;
  smsRunInProgress = false;
  clearSmsRunLockFile();
  smsRunState.status = 'idle';
  smsRunState.aborted = true;
  smsRunState.error = reason || 'Sbloccato';
  smsRunState.finishedAt = new Date().toISOString();
}

clearSmsRunLockFile();

function acquireSmsRunLock() {
  const active = getActiveSmsRunLock();
  if (active) return { ok: false, lock: active };
  const now = Date.now();
  const token = `smsrun-${process.pid}-${now}-${Math.random().toString(36).slice(2, 10)}`;
  const lock = {
    token,
    pid: process.pid,
    startedAt: new Date(now).toISOString(),
    lastSeenAt: new Date(now).toISOString(),
    expiresAt: new Date(now + SMS_RUN_LOCK_TTL_MS).toISOString()
  };
  saveSmsRunLock(lock);
  return { ok: true, lock };
}

function refreshSmsRunLock(token) {
  const current = loadSmsRunLockRaw();
  if (!current || current.token !== token) return false;
  const now = Date.now();
  current.lastSeenAt = new Date(now).toISOString();
  current.expiresAt = new Date(now + SMS_RUN_LOCK_TTL_MS).toISOString();
  saveSmsRunLock(current);
  return true;
}

function releaseSmsRunLock(token) {
  const current = loadSmsRunLockRaw();
  if (!current) return;
  if (token && current.token !== token) return;
  clearSmsRunLockFile();
}

function getConfiguredTargetResourceId() {
  const cfg = loadUiConfig();
  const cfgValue = formatTargetResourceIds(cfg.targetResourceId ?? '', '');
  const legacyDefault = formatTargetResourceIds(config.targetResourceId ?? '', '');
  if (!cfgValue || (legacyDefault && cfgValue === legacyDefault)) return '';
  return cfgValue;
}

function captureLogs(fn) {
  const logs = [];
  const origLog = console.log;
  const origError = console.error;
  const origWarn = console.warn;
  console.log = (...args) => {
    logs.push({ type: 'log', msg: args.map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ') });
    origLog.apply(console, args);
  };
  console.error = (...args) => {
    logs.push({ type: 'error', msg: args.map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ') });
    origError.apply(console, args);
  };
  console.warn = (...args) => {
    logs.push({ type: 'warn', msg: args.map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ') });
    origWarn.apply(console, args);
  };
  return {
    run: async () => {
      try {
        const result = await fn();
        return { success: true, result, logs };
      } catch (err) {
        logs.push({ type: 'error', msg: err.message });
        return { success: false, error: err.message, logs };
      } finally {
        console.log = origLog;
        console.error = origError;
        console.warn = origWarn;
      }
    }
  };
}

function classifyEmailError(err) {
  const code = String(err?.code || '').trim();
  const responseCode = String(err?.responseCode || '').trim();
  const msg = String(err?.message || err || '').replace(/\s+/g, ' ').trim();
  const raw = [responseCode, code, msg].filter(Boolean).join(' | ');
  const low = raw.toLowerCase();

  let reason = 'Errore invio provider';
  if (
    low.includes('quota') ||
    low.includes('daily') ||
    low.includes('limit') ||
    low.includes('too many') ||
    low.includes('rate') ||
    low.includes('4.7.0')
  ) {
    reason = 'Limite/quota provider email';
  } else if (
    low.includes('invalid recipient') ||
    low.includes('recipient address rejected') ||
    low.includes('mailbox unavailable') ||
    low.includes('no recipients defined') ||
    low.includes('bad destination mailbox') ||
    low.includes('5.1.1')
  ) {
    reason = 'Indirizzo destinatario non valido';
  } else if (
    low.includes('auth') ||
    low.includes('invalid login') ||
    low.includes('username and password not accepted') ||
    low.includes('5.7.8') ||
    low.includes('535')
  ) {
    reason = 'Autenticazione account mittente';
  }

  return {
    reason,
    detail: raw.slice(0, 280) || 'Errore sconosciuto'
  };
}

function normalizePrivacyEmail(email) {
  return String(email || '').toLowerCase().trim();
}

function sourceLabel(key) {
  if (key === 'mailchimp') return 'Mailchimp';
  if (key === 'planyo') return 'Planyo';
  if (key === 'smshosting') return 'SMS Hosting';
  if (key === 'resend') return 'Resend';
  return key;
}

function buildPrivacyMessage(resultsBySource) {
  const deleted = [];
  const found = [];
  const notFound = [];
  const foundNotDeleted = [];
  const skipped = [];
  const errors = [];
  for (const [key, r] of Object.entries(resultsBySource || {})) {
    const label = sourceLabel(key);
    if (r?.status === 'deleted') deleted.push(label);
    else if (r?.status === 'found') found.push(label);
    else if (r?.status === 'not_found') notFound.push(label);
    else if (r?.status === 'found_not_deleted') foundNotDeleted.push(label);
    else if (r?.status === 'skipped') skipped.push(label);
    else if (r?.status === 'error') errors.push(label);
  }

  const chunks = [];
  if (deleted.length) chunks.push('Contatto cancellato da ' + deleted.join(' - '));
  if (found.length) chunks.push('contatto trovato in ' + found.join(' - '));
  if (notFound.length) chunks.push('contatto non trovato in ' + notFound.join(' - '));
  if (foundNotDeleted.length) chunks.push('contatto trovato in ' + foundNotDeleted.join(' - ') + ' ma non cancellato');
  if (skipped.length) chunks.push('fonte non configurata/skippata: ' + skipped.join(' - '));
  if (errors.length) chunks.push('errore su ' + errors.join(' - '));
  if (!chunks.length) return 'Nessuna operazione eseguita.';
  return chunks.join(' | ');
}

function mapMailchimpPrivacyLookup(found) {
  if (!found?.found) {
    if (found?.status === 'error') {
      return { source: 'mailchimp', status: 'error', reason: found.reason || 'Lookup fallito' };
    }
    return { source: 'mailchimp', status: 'not_found' };
  }
  return {
    source: 'mailchimp',
    status: 'found',
    listId: found.listId,
    memberStatus: found.memberStatus
  };
}

function mapPlanyoPrivacyLookup(found) {
  if (!found?.found) {
    if (found?.status === 'error') {
      return { source: 'planyo', status: 'error', reason: found.reason || 'Lookup fallito' };
    }
    return { source: 'planyo', status: 'not_found', reason: found?.reason || undefined };
  }
  return {
    source: 'planyo',
    status: 'found',
    email: found.email || '',
    reservations: Array.isArray(found.reservations) ? found.reservations.length : undefined,
    reason: found.reason || (found.foundVia ? ('Trovato (' + found.foundVia + ')') : undefined)
  };
}

function uniquePrivacyEmails(...values) {
  const out = [];
  for (const value of values.flat()) {
    const email = normalizePrivacyEmail(value);
    if (email && email.includes('@') && !out.includes(email)) out.push(email);
  }
  return out;
}

async function firstPrivacyFound(tasks, fallback) {
  const results = await Promise.all(tasks);
  return results.find((item) => item?.status === 'deleted')
    || results.find((item) => item?.found || item?.status === 'found')
    || results.find((item) => item?.status === 'found_not_deleted')
    || results.find((item) => item?.status === 'error')
    || results[0]
    || fallback;
}

// Pagina principale
router.get('/', (req, res) => {
  res.sendFile(path.join(PUBLIC_PATH, 'index.html'));
});

// Static files (CSS, etc. se presenti)
router.use(express.static(PUBLIC_PATH));

// Test API Planyo: conta prenotazioni confermate (creation_date) ultimi 18 mesi
router.get('/api/test-planyo', async (req, res) => {
  try {
    const planyo = require('./services/planyo');
    const months = parseInt(req.query.months || '18', 10) || 18;
    const byEmail = await planyo.loadReservationsByEmail(months);
    const totalRes = [...byEmail.values()].reduce((s, e) => s + (e.reservations?.length || 0), 0);
    const { buildListAAndB } = planyo;
    const targetId = getConfiguredTargetResourceId();
    const { listA, listB, emailsInA } = buildListAAndB(byEmail, targetId);
    res.json({
      success: true,
      months,
      totalEmails: byEmail.size,
      totalReservations: totalRes,
      listA_count: listA.length,
      listB_count: listB.length,
      emailsInA_count: emailsInA.size
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Preload Planyo (Lista A) in background - avviato al caricamento pagina per velocizzare Calcola contatti
router.get('/api/preload-planyo', (req, res) => {
  res.json({ success: true, message: 'Preload Lista A avviato' });
  if (process.env.PLANYO_API_KEY) {
    const planyo = require('./services/planyo');
    const config = require('./config/segments');
    planyo.loadReservationsByEmail(config.monthsLookback).catch((err) => {
      console.warn('[Preload] Planyo:', err.message);
    });
  }
});

router.get('/api/planyo/resources', async (_req, res) => {
  try {
    if (!process.env.PLANYO_API_KEY) {
      return res.json({ success: true, resources: [], message: 'PLANYO_API_KEY non configurata' });
    }
    const planyo = require('./services/planyo');
    const resources = await planyo.getPublishedResources();
    res.json({ success: true, resources });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

function collectFoundPrivacySources(results) {
  return ['planyo', 'mailchimp', 'smshosting', 'resend']
    .filter((key) => results?.[key]?.status === 'found' || results?.[key]?.status === 'found_not_deleted')
    .map((key) => sourceLabel(key));
}

function buildPrivacyFoundPrompt(foundSources) {
  if (!foundSources.length) {
    return 'Contatto non trovato in: Planyo, Mailchimp, SMS Hosting, Resend.';
  }
  return 'Contatto trovato in: ' + foundSources.join(', ') + ' - VUOI ELIMINARLO?';
}

async function runPrivacyLookup(emailInput, phoneInput) {
  const cached = dataCache.findContactInCaches(emailInput, phoneInput);
  let email = normalizePrivacyEmail(emailInput || cached.email);
  let phone = smshosting.normalizePhone(phoneInput || cached.phone);
  const planyo = require('./services/planyo');

  const [smsRaw, planyoRaw] = await Promise.all([
    smshosting.findContactForPrivacy({ email, phone })
      .catch((err) => ({ source: 'smshosting', status: 'error', found: false, reason: err.message })),
    planyo.findContactForPrivacy({ email, phone }, config.monthsLookback)
      .catch((err) => ({ source: 'planyo', status: 'error', found: false, reason: err.message }))
  ]);
  if (smsRaw?.email && (!email || !email.includes('@'))) email = normalizePrivacyEmail(smsRaw.email);
  if (planyoRaw?.email && (!email || !email.includes('@'))) email = normalizePrivacyEmail(planyoRaw.email);
  if (smsRaw?.phone && !phone) phone = smshosting.normalizePhone(smsRaw.phone);
  if (planyoRaw?.phone && !phone) phone = smshosting.normalizePhone(planyoRaw.phone) || phone;

  const emails = uniquePrivacyEmails(email, smsRaw?.email, planyoRaw?.email, planyoRaw?.emails);
  const hasEmail = emails.length > 0;
  const [mailchimpRaw, resendRaw] = await Promise.all([
    hasEmail
      ? firstPrivacyFound(
        emails.map((itemEmail) => mailchimp.findMemberByEmailAcrossLists(itemEmail)
          .catch((err) => ({ status: 'error', reason: err.message }))),
        { status: 'not_found' }
      )
      : Promise.resolve({ status: 'not_found', reason: 'Email non disponibile per la ricerca Mailchimp' }),
    hasEmail
      ? firstPrivacyFound(
        emails.map((itemEmail) => resendPrivacy.findContactByEmailForPrivacy(itemEmail)
          .catch((err) => ({ source: 'resend', status: 'error', reason: err.message }))),
        { source: 'resend', status: 'not_found', found: false }
      )
      : Promise.resolve({ source: 'resend', status: 'not_found', found: false, reason: 'Resend cerca in rubrica per email' })
  ]);

  const results = {
    mailchimp: mapMailchimpPrivacyLookup(mailchimpRaw),
    planyo: mapPlanyoPrivacyLookup(planyoRaw),
    smshosting: smsRaw?.source ? smsRaw : { source: 'smshosting', status: 'error', reason: 'Lookup SMS Hosting non disponibile' },
    resend: resendRaw?.source ? resendRaw : { source: 'resend', status: 'error', reason: 'Lookup Resend non disponibile' }
  };
  const foundSources = collectFoundPrivacySources(results);
  return {
    email: hasEmail ? email : '',
    phone: phone || '',
    results,
    foundSources,
    found: foundSources.length > 0,
    message: buildPrivacyFoundPrompt(foundSources)
  };
}

router.post('/api/privacy/check', async (req, res) => {
  try {
    const email = normalizePrivacyEmail(req.body?.email);
    const phone = String(req.body?.phone || '').trim();
    if ((!email || !email.includes('@')) && !smshosting.normalizePhone(phone)) {
      return res.status(400).json({ success: false, error: 'Inserisci una email valida oppure un cellulare.' });
    }

    const lookup = await runPrivacyLookup(email, phone);
    const hasError = Object.values(lookup.results).some((r) => r?.status === 'error');
    return res.status(hasError ? 207 : 200).json({
      success: !hasError,
      email: lookup.email,
      phone: lookup.phone,
      found: lookup.found,
      foundSources: lookup.foundSources,
      message: lookup.message,
      results: lookup.results
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/privacy/delete', async (req, res) => {
  try {
    const emailInput = normalizePrivacyEmail(req.body?.email);
    const phoneRaw = String(req.body?.phone || '').trim();
    if ((!emailInput || !emailInput.includes('@')) && !smshosting.normalizePhone(phoneRaw)) {
      return res.status(400).json({ success: false, error: 'Inserisci una email valida oppure un cellulare.' });
    }
    const resolved = dataCache.findContactInCaches(emailInput, phoneRaw);
    let email = (emailInput && emailInput.includes('@')) ? emailInput : normalizePrivacyEmail(resolved.email);
    let phone = smshosting.normalizePhone(phoneRaw || resolved.phone);
    let extraPlanyoEmails = [];
    const planyo = require('./services/planyo');
    if ((!email || !email.includes('@')) && phone) {
      const [smsLookup, planyoLookup] = await Promise.all([
        smshosting.findContactForPrivacy({ phone }).catch(() => null),
        planyo.findContactForPrivacy({ phone }, config.monthsLookback).catch(() => null)
      ]);
      if (smsLookup?.email) email = normalizePrivacyEmail(smsLookup.email);
      if ((!email || !email.includes('@')) && planyoLookup?.email) email = normalizePrivacyEmail(planyoLookup.email);
      extraPlanyoEmails = uniquePrivacyEmails(planyoLookup?.email, planyoLookup?.emails);
    }
    const emails = uniquePrivacyEmails(email, extraPlanyoEmails);
    const hasEmail = emails.length > 0;

    const [mailchimpResult, planyoResult, resendResult] = await Promise.all([
      hasEmail
        ? firstPrivacyFound(
          emails.map((itemEmail) => mailchimp.deleteMemberByEmailForPrivacy(itemEmail)
            .catch((err) => ({ source: 'mailchimp', status: 'error', reason: err.message }))),
          { source: 'mailchimp', status: 'not_found' }
        )
        : Promise.resolve({ source: 'mailchimp', status: 'not_found', reason: 'Email non disponibile per la cancellazione Mailchimp' }),
      planyo.deleteContactForPrivacy({ email, phone }, config.monthsLookback)
        .catch((err) => ({ source: 'planyo', status: 'error', reason: err.message })),
      hasEmail
        ? firstPrivacyFound(
          emails.map((itemEmail) => resendPrivacy.deleteContactByEmailForPrivacy(itemEmail)
            .catch((err) => ({ source: 'resend', status: 'error', reason: err.message }))),
          { source: 'resend', status: 'not_found' }
        )
        : Promise.resolve({ source: 'resend', status: 'not_found', reason: 'Resend cancella dalla rubrica per email' })
    ]);

    const smsPhoneCandidate = phone
      || (() => {
        const mc = dataCache.loadMailchimpCache();
        const c = mc?.contacts?.[email];
        return String(c?.telefono || c?.cellulare || '').trim();
      })();

    const cacheResult = dataCache.removeContactFromCaches(email, smsPhoneCandidate || phoneRaw);

    const smsResult = await smshosting.deleteContactByPhoneForPrivacy(smsPhoneCandidate, email)
      .catch((err) => ({ source: 'smshosting', status: 'error', reason: err.message }));

    const results = {
      mailchimp: mailchimpResult,
      planyo: planyoResult,
      smshosting: smsResult,
      resend: resendResult
    };
    const deletedSources = Object.entries(results)
      .filter(([, item]) => item?.status === 'deleted')
      .map(([key]) => key);
    const blackListResult = blackList.addFromPrivacy({
      email,
      phone: smsPhoneCandidate || phoneRaw,
      sources: deletedSources.length ? deletedSources : ['privacy']
    });
    const message = buildPrivacyMessage(results);
    const hasError = Object.values(results).some((r) => r?.status === 'error');

    return res.status(hasError ? 207 : 200).json({
      success: !hasError,
      email,
      phone: smshosting.normalizePhone(smsPhoneCandidate || ''),
      message,
      results,
      cache: cacheResult,
      blackList: {
        saved: !!blackListResult.added,
        total: blackListResult.total || 0
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/privacy/blacklist', (req, res) => {
  try {
    const email = normalizePrivacyEmail(req.body?.email);
    const phone = String(req.body?.phone || '').trim();
    if ((!email || !email.includes('@')) && !smshosting.normalizePhone(phone) && !blackList.phoneKey(phone)) {
      return res.status(400).json({ success: false, error: 'Inserisci una email valida oppure un cellulare.' });
    }
    const result = blackList.addFromPrivacy({
      email,
      phone,
      sources: ['manual'],
      via: 'manual'
    });
    if (result.skippedAdmin) {
      return res.status(400).json({ success: false, error: 'Il contatto admin non puo entrare in black list.' });
    }
    if (!result.added) {
      return res.status(400).json({ success: false, error: 'Nessun dato valido da inserire in black list.' });
    }
    return res.json({
      success: true,
      message: 'Contatto aggiunto in black list. Non ricevera SMS ne email dagli invii di questa interfaccia.',
      email: result.contact?.email || '',
      phone: result.contact?.phone || '',
      blackList: { saved: true, total: result.total || 0 }
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// API
router.get('/api/config', (req, res) => {
  try {
    const cfg = loadUiConfig();
    const targetResourceId = getConfiguredTargetResourceId();
    const mailchimpEngagementType = parseEngagementType(cfg.mailchimpEngagementType || 'open');
    const emailSubject = typeof cfg.emailSubject === 'string' ? cfg.emailSubject : '';
    const emailBody = typeof cfg.emailBody === 'string' ? cfg.emailBody : '';
    const emailHtml = typeof cfg.emailHtml === 'string' ? cfg.emailHtml : '';
    const emailEditorHtml = typeof cfg.emailEditorHtml === 'string' ? cfg.emailEditorHtml : '';
    const emailComposeMode = parseEmailComposeMode(cfg.emailComposeMode);
    dataCache.startWeeklyNewsletterRefresh(mailchimpEngagementType);
    const cacheStatus = dataCache.getCacheStatus();
    const ready = dataCache.isReadyForOperations();
    res.json({ success: true, targetResourceId, mailchimpEngagementType, emailSubject, emailBody, emailHtml, emailEditorHtml, emailComposeMode, cacheStatus, ready });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/config', (req, res) => {
  try {
    const body = req.body || {};
    const cfg = loadUiConfig();

    if (Object.prototype.hasOwnProperty.call(body, 'targetResourceId')) {
      const parsedIds = parseTargetResourceIdsParam(body.targetResourceId);
      if (parsedIds === null) {
        return res.status(400).json({ success: false, error: 'Valore evento target non valido' });
      }
      cfg.targetResourceId = parsedIds.length ? parsedIds.join(',') : '';
    }

    if (Object.prototype.hasOwnProperty.call(body, 'mailchimpEngagementType')) {
      cfg.mailchimpEngagementType = parseEngagementType(body.mailchimpEngagementType);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'emailSubject')) {
      cfg.emailSubject = String(body.emailSubject || '').slice(0, 200);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'emailBody')) {
      cfg.emailBody = String(body.emailBody || '').slice(0, 20000);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'emailHtml')) {
      cfg.emailHtml = String(body.emailHtml || '').slice(0, 200000);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'emailEditorHtml')) {
      cfg.emailEditorHtml = String(body.emailEditorHtml || '').slice(0, 200000);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'emailComposeMode')) {
      cfg.emailComposeMode = parseEmailComposeMode(body.emailComposeMode);
    }

    saveUiConfig(cfg);
    res.json({
      success: true,
      targetResourceId: getConfiguredTargetResourceId(),
      mailchimpEngagementType: parseEngagementType(cfg.mailchimpEngagementType || 'open'),
      emailSubject: typeof cfg.emailSubject === 'string' ? cfg.emailSubject : '',
      emailBody: typeof cfg.emailBody === 'string' ? cfg.emailBody : '',
      emailHtml: typeof cfg.emailHtml === 'string' ? cfg.emailHtml : '',
      emailEditorHtml: typeof cfg.emailEditorHtml === 'string' ? cfg.emailEditorHtml : '',
      emailComposeMode: parseEmailComposeMode(cfg.emailComposeMode)
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/api/campaigns', async (req, res) => {
  res.json({ success: true, campaigns: [{ id: dataCache.UPLOADED_CAMPAIGN_ID, subject: 'CSV Newsletter caricato', send_time: null }] });
});

const updateJobs = new Map();

router.post('/api/upload-newsletter-csv', (req, res) => {
  try {
    const csvText = String(req.body?.csvText || '');
    if (!csvText.trim()) return res.status(400).json({ success: false, error: 'CSV vuoto' });
    const out = dataCache.importNewsletterCsv(csvText);
    res.json({ success: true, ...out });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/api/upload-manual-file', (req, res) => {
  try {
    const filename = String(req.body?.filename || '');
    const contentBase64 = String(req.body?.contentBase64 || '');
    if (!filename.trim() || !contentBase64.trim()) {
      return res.status(400).json({ success: false, error: 'File manuale mancante' });
    }
    const out = dataCache.importManualFile(filename, contentBase64);
    res.json({ success: true, ...out, cacheStatus: dataCache.getCacheStatus() });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/api/upload-manual-contacts', (req, res) => {
  try {
    const contacts = req.body?.contacts;
    if (!Array.isArray(contacts)) {
      return res.status(400).json({ success: false, error: 'Formato contatti non valido' });
    }
    const out = dataCache.importManualContacts(contacts, {
      replace: !!req.body?.replace,
      filename: String(req.body?.filename || '')
    });
    res.json({ success: true, ...out, cacheStatus: dataCache.getCacheStatus() });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/api/upload-newsletter-contacts', (req, res) => {
  try {
    const contacts = req.body?.contacts;
    if (!Array.isArray(contacts)) {
      return res.status(400).json({ success: false, error: 'Formato contatti non valido' });
    }
    const replace = !!req.body?.replace;
    const out = dataCache.importNewsletterContacts(contacts, { replace });
    res.json({ success: true, ...out });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/api/update-newsletter', (req, res) => {
  const jobId = 'nu_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
  updateJobs.set(jobId, { status: 'pending', createdAt: Date.now() });
  const mode = parseEngagementType(req.body?.engagementType || loadUiConfig().mailchimpEngagementType || 'open');
  setImmediate(async () => {
    try {
      const result = await dataCache.runUpdateNewsletter(mode);
      const job = updateJobs.get(jobId);
      if (job) {
        job.status = 'done';
        job.result = result;
      }
    } catch (err) {
      const job = updateJobs.get(jobId);
      if (job) {
        job.status = 'error';
        job.error = err.message;
      }
    }
  });
  res.json({ success: true, jobId });
});

router.post('/api/update-newsletter/force', (req, res) => {
  const jobId = 'nuf_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
  updateJobs.set(jobId, { status: 'pending', createdAt: Date.now() });
  setImmediate(async () => {
    try {
      const result = await dataCache.runForceRebuildNewsletterCache();
      const job = updateJobs.get(jobId);
      if (job) {
        job.status = 'done';
        job.result = result;
      }
    } catch (err) {
      const job = updateJobs.get(jobId);
      if (job) {
        job.status = 'error';
        job.error = err.message;
      }
    }
  });
  res.json({ success: true, jobId });
});

router.get('/api/update-newsletter/status/:jobId', (req, res) => {
  const job = updateJobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ success: false, error: 'Job non trovato o scaduto' });
  if (job.status === 'done') {
    res.json({ success: true, status: 'done', ...job.result });
  } else if (job.status === 'error') {
    res.json({ success: false, status: 'error', error: job.error });
  } else {
    res.json({ success: true, status: 'pending' });
  }
});

router.post('/api/update-prenotazioni', (req, res) => {
  const jobId = 'pr_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
  updateJobs.set(jobId, { status: 'pending', createdAt: Date.now() });
  setImmediate(async () => {
    try {
      const result = await dataCache.runUpdatePrenotazioni();
      const job = updateJobs.get(jobId);
      if (job) {
        job.status = 'done';
        job.result = result;
      }
    } catch (err) {
      const job = updateJobs.get(jobId);
      if (job) {
        job.status = 'error';
        job.error = err.message;
      }
    }
  });
  res.json({ success: true, jobId });
});

router.post('/api/update-prenotazioni-api', async (req, res) => {
  try {
    const planyo = require('./services/planyo');
    const months = 18;
    const byEmail = await planyo.loadReservationsByEmail(months);
    const totalReservations = [...byEmail.values()].reduce((sum, e) => sum + (e.reservations?.length || 0), 0);
    res.json({
      success: true,
      months,
      updatedAt: new Date().toISOString(),
      contacts: byEmail.size,
      reservations: totalReservations
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/exclude-target/build', async (req, res) => {
  try {
    if (!process.env.PLANYO_API_KEY) {
      return res.status(400).json({ success: false, error: 'PLANYO_API_KEY non configurata' });
    }
    const targetResourceId = parseTargetResourceIdsParam(req.body?.targetResourceId);
    const targetId = targetResourceId ?? getConfiguredTargetResourceId();
    await validateExcludeTargetSetup(true, targetId);
    const planyo = require('./services/planyo');
    const segmented = await planyo.getCachedListAAndB(targetId, config.monthsLookback);
    res.json({
      success: true,
      targetResourceId: formatTargetResourceIds(targetId, ''),
      excludedContacts: segmented.emailsInA.size,
      updatedAt: new Date().toISOString()
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.get('/api/update-prenotazioni/status/:jobId', (req, res) => {
  const job = updateJobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ success: false, error: 'Job non trovato o scaduto' });
  if (job.status === 'done') {
    res.json({ success: true, status: 'done', ...job.result });
  } else if (job.status === 'error') {
    res.json({ success: false, status: 'error', error: job.error });
  } else {
    res.json({ success: true, status: 'pending' });
  }
});

async function executeSmsRun(body_, extraJobOptions = {}) {
  const { campaignIds, campaignId, segments = ['A', 'B', 'C'], dryRun = false, prepareOnly = false, targetResourceId, eventIds, smsText, engagementType, excludeTargetBooked } = body_ || {};
  const customSmsText = (typeof smsText === 'string' && smsText.trim()) ? smsText.trim().slice(0, 160) : null;
  if (!customSmsText) {
    throw new Error('Testo SMS obbligatorio');
  }
  const listDFilters = parseListDFilters(body_);
  const forceReportOnly = !!(listDFilters && listDFilters.eventNameContains);
  const excludeTarget = forceReportOnly ? false : parseBoolParam(excludeTargetBooked);
  const targetId = targetResourceId != null ? targetResourceId : getConfiguredTargetResourceId();
  await validateExcludeTargetSetup(excludeTarget, targetId);

  const cap = captureLogs(async () => {
    const seg = forceReportOnly ? ['D'] : (Array.isArray(segments) ? segments : [segments]);
    const segFilter = seg.length > 0 ? seg.filter((s) => ['A', 'B', 'C', 'D', 'E'].includes(String(s).toUpperCase())) : null;
    const onlyD = segFilter && segFilter.length === 1 && segFilter[0].toUpperCase() === 'D';

    let ids = [];
    if (onlyD && process.env.PLANYO_LISTD_CSV_URL) {
      ids = ['list-d-only'];
    } else if (campaignIds && Array.isArray(campaignIds) && campaignIds.length > 0) {
      ids = campaignIds.slice(0, 2);
    } else if (campaignId) {
      ids = [campaignId];
    } else {
      ids = [dataCache.UPLOADED_CAMPAIGN_ID];
    }
    if (ids.length === 0) throw new Error('Nessuna campagna trovata (o Lista D senza PLANYO_LISTD_CSV_URL)');

    const evIds = parseEventIdsParam(eventIds);
    const mode = parseEngagementType(engagementType || loadUiConfig().mailchimpEngagementType || 'open');
    const abortCheck = extraJobOptions.ignoreAbort ? () => false : () => runAbortRequested;
    let total = { inserted: 0, notInserted: 0, duplicates: 0, skipped: 0 };
    for (const id of ids) {
      if (abortCheck()) break;
      const r = await runNewsletterSmsJob(id, {
        dryRun,
        prepareOnly: parseBoolParam(prepareOnly),
        segments: segFilter,
        targetResourceId: targetId,
        eventIds: forceReportOnly ? null : evIds,
        listDFilters,
        smsText: customSmsText,
        abortCheck,
        engagementType: mode,
        excludeTargetBooked: excludeTarget,
        progress: extraJobOptions.progress
      });
      total.inserted += r.inserted || 0;
      total.notInserted += r.notInserted || 0;
      total.duplicates += r.duplicates || 0;
      total.skipped += r.skipped || 0;
      if (ids.length > 1) await new Promise((r) => setTimeout(r, 2000));
    }
    return total;
  });
  return cap.run();
}

async function beginRealSmsRun(body_, hooks = {}) {
  if (smsRunInProgress) {
    return {
      ok: false,
      status: 409,
      error: 'Invio SMS già in corso. Attendi il completamento prima di avviarne un altro.'
    };
  }
  const lockAcq = acquireSmsRunLock();
  if (!lockAcq.ok) {
    return {
      ok: false,
      status: 409,
      error: 'Invio SMS già in corso (lock server attivo). Attendi il completamento prima di avviarne un altro.',
      runningSince: lockAcq.lock?.startedAt || null
    };
  }
  const lockToken = lockAcq.lock.token;
  const listDFilters = parseListDFilters(body_);
  const forceReportOnly = !!(listDFilters && listDFilters.eventNameContains);
  const excludeTarget = forceReportOnly ? false : parseBoolParam(body_.excludeTargetBooked);
  const targetId = body_.targetResourceId != null ? body_.targetResourceId : getConfiguredTargetResourceId();
  try {
    await validateExcludeTargetSetup(excludeTarget, targetId);
  } catch (err) {
    releaseSmsRunLock(lockToken);
    return { ok: false, status: 400, error: err.message };
  }

  resetSmsRunState({
    status: 'running',
    startedAt: new Date().toISOString()
  });
  smsRunInProgress = true;
  runAbortRequested = false;

  const heartbeat = setInterval(() => {
    refreshSmsRunLock(lockToken);
  }, Math.min(30000, Math.max(5000, Math.floor(SMS_RUN_LOCK_TTL_MS / 4))));
  if (typeof heartbeat.unref === 'function') heartbeat.unref();

  setImmediate(async () => {
    try {
      const out = Array.isArray(hooks.recipients) && hooks.recipients.length
        ? {
          success: true,
          logs: [],
          result: await sendStoredSmsList(hooks.recipients, body_.smsText, {
            abortCheck: () => runAbortRequested,
            progress: smsRunState.progress
          })
        }
        : await executeSmsRun(body_, { progress: smsRunState.progress });
      smsRunState.status = out.success === false ? 'error' : 'done';
      smsRunState.result = out.result || null;
      smsRunState.error = out.error || null;
      smsRunState.logs = out.logs || [];
      smsRunState.aborted = runAbortRequested;
      if (out.result) {
        smsRunState.progress = {
          inserted: out.result.inserted || 0,
          notInserted: out.result.notInserted || 0,
          skipped: out.result.skipped || 0,
          duplicates: out.result.duplicates || 0
        };
      }
    } catch (err) {
      smsRunState.status = 'error';
      smsRunState.error = err.message;
      smsRunState.logs = [{ type: 'error', msg: err.message }];
    } finally {
      smsRunState.finishedAt = new Date().toISOString();
      clearInterval(heartbeat);
      releaseSmsRunLock(lockToken);
      smsRunInProgress = false;
      if (typeof hooks.onDone === 'function') {
        try { hooks.onDone({ ...smsRunState, progress: { ...smsRunState.progress } }); } catch (_) {}
      }
    }
  });

  return { ok: true, startedAt: smsRunState.startedAt };
}

router.post('/api/run', async (req, res) => {
  const body_ = req.body || {};
  const isPreview = parseBoolParam(body_.dryRun) || parseBoolParam(body_.prepareOnly);
  const customSmsText = (typeof body_.smsText === 'string' && body_.smsText.trim()) ? body_.smsText.trim().slice(0, 160) : null;
  if (!customSmsText) {
    return res.status(400).json({ success: false, error: 'Testo SMS obbligatorio' });
  }

  if (isPreview) {
    res.setTimeout(180 * 1000);
    try {
      const out = await executeSmsRun(body_, { ignoreAbort: true });
      return res.json({ ...out, aborted: false });
    } catch (err) {
      return res.status(400).json({ success: false, error: err.message });
    }
  }

  const started = await beginRealSmsRun(body_);
  if (!started.ok) {
    return res.status(started.status || 400).json({
      success: false,
      running: started.status === 409,
      error: started.error,
      runningSince: started.runningSince || null,
      progress: smsRunState.progress
    });
  }
  res.json({
    success: true,
    started: true,
    async: true,
    running: true,
    runningSince: started.startedAt
  });
});

router.get('/api/run/state', (_req, res) => {
  const lock = getActiveSmsRunLock();
  res.json({
    success: true,
    running: !!(smsRunInProgress || lock),
    status: smsRunState.status,
    runningSince: smsRunState.startedAt || lock?.startedAt || null,
    finishedAt: smsRunState.finishedAt,
    progress: smsRunState.progress,
    result: smsRunState.result,
    logs: smsRunState.logs,
    error: smsRunState.error,
    aborted: smsRunState.aborted
  });
});

router.post('/api/run/abort', (req, res) => {
  const force = parseBoolParam(req.body?.force) || parseBoolParam(req.query?.force) || true;
  runAbortRequested = true;
  if (force) forceUnlockSmsRun('Sbloccato da Annulla/Sblocca');
  res.json({ ok: true, unlocked: !!force, message: 'Invio sbloccato. Puoi cliccare di nuovo Avvia invio.' });
});

router.post('/api/test', async (req, res) => {
  const { phone, smsText: customText } = req.body || {};
  if (!phone || !String(phone).replace(/\D/g, '').length) {
    return res.status(400).json({ success: false, error: 'Numero telefono richiesto' });
  }
  const smsText = (typeof customText === 'string' && customText.trim()) ? customText.trim().slice(0, 160) : '';
  if (!smsText) {
    return res.status(400).json({ success: false, error: 'Testo SMS obbligatorio' });
  }
  try {
    const preview = emailService.applyTemplate(smsText, {
      nome: 'Mario',
      first_name: 'Mario',
      cognome: 'Rossi',
      email: 'prova@example.com',
      phone: phone,
      telefono: phone,
      evento: 'Castello delle Sorprese',
      eventoPrenotato: 'Castello delle Sorprese',
      voucher: 'GROTTA-TEST-123'
    });
    const suffix = ' [' + Date.now().toString(36).slice(-6) + ']';
    const text = preview.length + suffix.length <= 160 ? preview + suffix : preview.slice(0, 160 - suffix.length) + suffix;
    const result = await smshosting.sendSms(phone, text);
    res.json({
      success: result.success,
      error: result.error,
      message: result.success ? 'SMS inviato con successo' : (result.error || 'Invio fallito')
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/check-phone', async (req, res) => {
  if (!requireCacheReady(res)) return;
  const { phone, campaignId, lastN = 2, targetResourceId, engagementType } = req.body || {};
  if (!phone || !String(phone).replace(/\D/g, '').length) {
    return res.status(400).json({ success: false, error: 'Numero telefono richiesto' });
  }
  try {
    let cid = campaignId;
    if (!cid) cid = dataCache.UPLOADED_CAMPAIGN_ID;
    const targetId = targetResourceId != null ? targetResourceId : getConfiguredTargetResourceId();
    const mode = parseEngagementType(engagementType || loadUiConfig().mailchimpEngagementType || 'open');
    const result = await checkPhoneInLists(cid, phone, { targetResourceId: targetId, engagementType: mode });
    res.json({
      success: true,
      found: result.found,
      segment: result.segment,
      email: result.email,
      message: result.found ? `Trovato in Lista ${result.segment} (${result.email})` : 'Numero non trovato in nessuna lista'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// --- Newsletter EMAIL API ---

function escapeCsv(val) {
  const s = String(val ?? '');
  if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

function toRegistryTimestamp(date = new Date()) {
  return date.toISOString().replace('T', ' ').slice(0, 19);
}

function sanitizeRegistryValue(v) {
  return String(v ?? '').replace(/\r?\n/g, '\n').trim();
}

function normalizeRegistryRows(rows, fallbackSubject = '', fallbackBody = '') {
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const raw of rows) {
    const email = String(raw?.email || '').trim().toLowerCase();
    if (!email || !email.includes('@')) continue;
    out.push({
      nome: sanitizeRegistryValue(raw?.nome),
      cognome: sanitizeRegistryValue(raw?.cognome),
      email,
      telefono: sanitizeRegistryValue(raw?.telefono),
      voucher: sanitizeRegistryValue(raw?.voucher),
      stelle: sanitizeRegistryValue(raw?.stelle || raw?.stars || raw?.rating),
      recensione: sanitizeRegistryValue(raw?.recensione || raw?.review || raw?.testo_recensione),
      data_invio_email: sanitizeRegistryValue(raw?.data_invio_email),
      // fallback usati solo per retrocompatibilità (non salvati nel nuovo formato)
      _oggetto_email: sanitizeRegistryValue(raw?.oggetto_email || fallbackSubject),
      _contenuto_email: sanitizeRegistryValue(raw?.contenuto_email || fallbackBody)
    });
  }
  return out;
}

function buildRegistryRowsFromData(data, subject, body, sentSet = new Set(), sentMap = new Map()) {
  const rows = [];
  const seen = new Set();
  for (const r of data || []) {
    const email = String(r?.email || '').trim().toLowerCase();
    if (!email || seen.has(email)) continue;
    seen.add(email);
    const alreadySent = sentSet.has(email);
    const sentAt = alreadySent ? String(sentMap.get(email) || '').trim() : '';
    rows.push({
      nome: sanitizeRegistryValue(r?.nome),
      cognome: sanitizeRegistryValue(r?.cognome),
      email,
      telefono: sanitizeRegistryValue(r?.telefono),
      voucher: sanitizeRegistryValue(r?.voucher),
      stelle: sanitizeRegistryValue(r?.stelle || r?.stars || r?.rating),
      recensione: sanitizeRegistryValue(r?.recensione || r?.review || r?.testo_recensione),
      data_invio_email: sentAt,
      _oggetto_email: sanitizeRegistryValue(subject),
      _contenuto_email: sanitizeRegistryValue(body)
    });
  }
  return rows;
}

function registryRowsToCsv(rows, subject = '', body = '') {
  const subjectB64 = Buffer.from(String(subject || ''), 'utf8').toString('base64');
  const bodyB64 = Buffer.from(String(body || ''), 'utf8').toString('base64');
  const meta = [
    '# REGISTRO_INVII_EMAIL',
    '# OGGETTO_EMAIL_BASE64:' + subjectB64,
    '# CONTENUTO_EMAIL_BASE64:' + bodyB64,
    ''
  ].join('\n');
  const header = 'nome,cognome,email,telefono,voucher,stelle,recensione,data_invio_email';
  const lines = (rows || []).map((r) => [
    escapeCsv(r.nome),
    escapeCsv(r.cognome),
    escapeCsv(r.email),
    escapeCsv(r.telefono),
    escapeCsv(r.voucher),
    escapeCsv(r.stelle),
    escapeCsv(r.recensione),
    escapeCsv(r.data_invio_email)
  ].join(','));
  return '\uFEFF' + meta + '\n' + header + '\n' + lines.join('\n');
}

function parseSegmentsParam(val) {
  if (!val) return null;
  const arr = Array.isArray(val) ? val : (typeof val === 'string' ? val.split(',') : []);
  const seg = arr.map((s) => String(s).toUpperCase()).filter((s) => ['A', 'B', 'C', 'D', 'E'].includes(s));
  return seg.length > 0 ? seg : null;
}

function usesOnlyExtraLists(segments) {
  const set = new Set((segments || []).map((s) => String(s).toUpperCase()));
  if (!set.size) return false;
  return [...set].every((s) => s === 'D' || s === 'E');
}

function parseEventIdsParam(val) {
  if (val === undefined || val === null || val === '') return null;
  const str = String(val).trim();
  if (!str) return null;
  const ids = str.split(',').map((s) => parseInt(s.trim(), 10)).filter((n) => !isNaN(n) && n > 0);
  return ids.length > 0 ? ids : null;
}

function parseTargetResourceIdsParam(val) {
  if (val === undefined || val === null) return null;
  const str = String(val).trim();
  if (!str) return [];
  const ids = str.split(',').map((s) => parseInt(s.trim(), 10)).filter((n) => !isNaN(n) && n > 0);
  return ids;
}

function formatTargetResourceIds(idsOrValue, fallback = '') {
  if (Array.isArray(idsOrValue)) return idsOrValue.join(',');
  if (idsOrValue == null) return fallback;
  const str = String(idsOrValue).trim();
  return str;
}

function parseEngagementType(val) {
  return String(val || 'open').toLowerCase().trim() === 'click' ? 'click' : 'open';
}

function parseEmailComposeMode(val) {
  const mode = String(val || 'text').toLowerCase().trim();
  if (mode === 'editor' || mode === 'html') return mode;
  return 'text';
}

function parseBoolParam(val) {
  return val === true || val === 'true' || val === '1' || val === 1 || val === 'on';
}

function parsePositiveInteger(val) {
  const num = Number(val);
  if (!Number.isInteger(num) || num < 1) return null;
  return num;
}

function parseEmailLimitOrDefault(val, fallback = 100) {
  if (val === undefined || val === null || String(val).trim() === '') return fallback;
  return parsePositiveInteger(String(val).trim());
}

async function sendAdminControlEmail({ subject, body, html }) {
  const row = adminControl.buildAdminEmailRow();
  try {
    await emailService.sendPersonalizedEmail({
      to: row.email,
      subject,
      body,
      html,
      data: row
    });
    console.log('[Email] Copia di controllo inviata a', row.email);
    return { ok: true, email: row.email };
  } catch (err) {
    console.error('[Email] Copia di controllo non inviata:', err.message);
    return { ok: false, email: row.email, error: err.message };
  }
}

async function resolveAlreadySentForAudience({ subject, campaignId, segments, engagementType, listDFilters }) {
  const batchId = emailService.getBatchId({
    subject: subject || '',
    campaignId: campaignId || '',
    segments,
    engagementType,
    listDEventNameContains: listDFilters?.eventNameContains,
    listDStatuses: listDFilters?.statuses?.join(',')
  });
  const sentSet = subject
    ? await emailService.collectAlreadySentEmails(batchId, subject)
    : emailService.getSentForBatch(batchId);
  return { batchId, sentSet };
}

function splitAudienceByBlackList(data) {
  const kept = [];
  let blacklisted = 0;
  for (const row of data || []) {
    if (blackList.isListed(row?.email, row?.telefono || row?.phone || row?.cellulare)) {
      blacklisted += 1;
    } else {
      kept.push(row);
    }
  }
  return { data: kept, blacklisted };
}

function splitAudienceBySent(data, sentSet) {
  const pending = [];
  let alreadySent = 0;
  for (const row of data || []) {
    const email = String(row?.email || '').toLowerCase();
    if (email && sentSet.has(email)) {
      alreadySent += 1;
    } else {
      pending.push(row);
    }
  }
  return { pending, alreadySent };
}

async function validateExcludeTargetSetup(excludeTargetBooked, targetResourceId) {
  if (!excludeTargetBooked) return;
  const targetIds = parseTargetResourceIdsParam(targetResourceId);
  if (!targetIds || targetIds.length === 0) {
    throw new Error('ID evento inesistente: inserisci un ID evento Planyo valido.');
  }
  const planyo = require('./services/planyo');
  const check = await planyo.validateTargetResourceIds(targetIds);
  if (!check.ok) {
    const idsText = (check.missing || []).join(', ');
    throw new Error('ID evento inesistente su Planyo: ' + idsText);
  }
}

async function getListAExclusions(targetResourceId) {
  const empty = { emailsInA: new Set() };
  if (!process.env.PLANYO_API_KEY) return empty;
  try {
    const planyo = require('./services/planyo');
    const { emailsInA } = await planyo.getCachedListAAndB(targetResourceId, config.monthsLookback);
    return { emailsInA };
  } catch (err) {
    console.warn('[ListaD] Impossibile calcolare esclusioni Lista A:', err.message);
    return empty;
  }
}

function parseListDFilters(query) {
  const eventNameContains = (query.listDEventNameContains || '').trim() || undefined;
  const eventIds = parseEventIdsParam(query.listDEventIds);
  const statuses = query.listDStatuses ? (Array.isArray(query.listDStatuses) ? query.listDStatuses : String(query.listDStatuses).split(',')).map((s) => s.trim()).filter(Boolean) : undefined;
  return { eventNameContains, eventIds, statuses };
}

function requireCacheReady(res) {
  if (!dataCache.isReadyForOperations()) {
    res.status(400).json({
      success: false,
      error: 'Aggiorna prima Newsletter e Prenotazioni per procedere.',
      code: 'CACHE_NOT_READY'
    });
    return false;
  }
  return true;
}

const previewJobs = new Map();
const JOB_TTL_MS = 15 * 60 * 1000;

function getJobId() {
  return 'j_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
}

function cleanupOldJobs() {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, job] of previewJobs) {
    if (job.createdAt < cutoff) previewJobs.delete(id);
  }
}

router.post('/api/sms/preview/start', async (req, res) => {
  try {
    const q = req.body || req.query || {};
    const campaignId = q.campaignId;
    const targetResourceId = parseTargetResourceIdsParam(q.targetResourceId);
    const engagementType = parseEngagementType(q.engagementType || loadUiConfig().mailchimpEngagementType || 'open');
    const excludeTargetBooked = parseBoolParam(q.excludeTargetBooked);
    const eventIds = parseEventIdsParam(q.eventIds);
    const segments = parseSegmentsParam(q.segments);
    const listDFilters = parseListDFilters(q);
    const forceReportOnly = !!(listDFilters && listDFilters.eventNameContains);

    const cid = campaignId || dataCache.UPLOADED_CAMPAIGN_ID;

    const targetId = targetResourceId ?? getConfiguredTargetResourceId();
    const effectiveExcludeTarget = forceReportOnly ? false : excludeTargetBooked;
    await validateExcludeTargetSetup(effectiveExcludeTarget, targetId);
    const jobId = getJobId();
    previewJobs.set(jobId, { status: 'pending', createdAt: Date.now() });
    cleanupOldJobs();

    setImmediate(async () => {
      try {
        const result = await getSmsPreview(cid, {
          targetResourceId: targetId,
          eventIds: forceReportOnly ? null : eventIds,
          segments: forceReportOnly ? ['D'] : (segments || ['A', 'B', 'C']),
          listDFilters,
          engagementType,
          excludeTargetBooked: effectiveExcludeTarget
        });
        const job = previewJobs.get(jobId);
        if (job) {
          job.status = 'done';
          job.result = result;
        }
      } catch (err) {
        const job = previewJobs.get(jobId);
        if (job) {
          job.status = 'error';
          job.error = err.message;
        }
      }
    });

    res.json({ success: true, jobId });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/api/sms/preview/status/:jobId', (req, res) => {
  const job = previewJobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ success: false, error: 'Job non trovato o scaduto' });
  if (job.status === 'done') {
    res.json({ success: true, status: 'done', ...job.result });
  } else if (job.status === 'error') {
    res.json({ success: false, status: 'error', error: job.error });
  } else {
    res.json({ success: true, status: 'pending' });
  }
});

router.get('/api/sms/preview', async (req, res) => {
  res.setTimeout(90000);
  try {
    const campaignId = req.query.campaignId;
    const targetResourceId = parseTargetResourceIdsParam(req.query.targetResourceId);
    const engagementType = parseEngagementType(req.query.engagementType || loadUiConfig().mailchimpEngagementType || 'open');
    const excludeTargetBooked = parseBoolParam(req.query.excludeTargetBooked);
    const eventIds = parseEventIdsParam(req.query.eventIds);
    const segments = parseSegmentsParam(req.query.segments);
    const listDFilters = parseListDFilters(req.query);
    const forceReportOnly = !!(listDFilters && listDFilters.eventNameContains);

    const cid = campaignId || dataCache.UPLOADED_CAMPAIGN_ID;

    const targetId = targetResourceId ?? getConfiguredTargetResourceId();
    const effectiveExcludeTarget = forceReportOnly ? false : excludeTargetBooked;
    await validateExcludeTargetSetup(effectiveExcludeTarget, targetId);
    const result = await getSmsPreview(cid, {
      targetResourceId: targetId,
      eventIds: forceReportOnly ? null : eventIds,
      segments: forceReportOnly ? ['D'] : (segments || ['A', 'B', 'C']),
      listDFilters,
      engagementType,
      excludeTargetBooked: effectiveExcludeTarget
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/email/preview/start', (req, res) => {
  try {
    const q = req.body || req.query || {};
    const campaignId = q.campaignId;
    const targetResourceId = parseTargetResourceIdsParam(q.targetResourceId);
    const engagementType = parseEngagementType(q.engagementType || loadUiConfig().mailchimpEngagementType || 'open');
    const eventFilter = (q.eventFilter || '').trim();
    const eventIds = parseEventIdsParam(q.eventIds);
    const segments = parseSegmentsParam(q.segments);
    const listDFilters = parseListDFilters(q);
    const excludeTargetBooked = parseBoolParam(q.excludeTargetBooked);
    const subject = String(q.subject || '').trim();
    const limit = parseEmailLimitOrDefault(q.limit, 100);
    if (limit == null) {
      return res.status(400).json({ success: false, error: 'Il blocco email deve essere un intero maggiore o uguale a 1.' });
    }

    const onlyD = segments && segments.length === 1 && segments[0].toUpperCase() === 'D';
    const cid = campaignId || dataCache.UPLOADED_CAMPAIGN_ID;

    const jobId = getJobId();
    const targetId = targetResourceId ?? getConfiguredTargetResourceId();
    previewJobs.set(jobId, { status: 'pending', createdAt: Date.now() });
    cleanupOldJobs();

    setImmediate(async () => {
      try {
        const excludeListA = excludeTargetBooked ? await getListAExclusions(targetId) : { emailsInA: new Set() };
        let data = usesOnlyExtraLists(segments) ? [] : await buildEmailListData(cid, { targetResourceId: targetId, engagementType });
        data = filterByEventIds(data, eventIds);
        data = filterBySegment(data, segments);
        data = filterByEvent(data, eventFilter);
        data = await mergeListDFromCsv(data, segments || ['A', 'B', 'C', 'D'], listDFilters, excludeListA);
        data = mergeListEFromManual(data, segments || [], excludeListA);
        const audienceTotal = data.length;
        const blackListSplit = splitAudienceByBlackList(data);
        data = blackListSplit.data;
        const { sentSet } = await resolveAlreadySentForAudience({
          subject,
          campaignId: cid,
          segments,
          engagementType,
          listDFilters
        });
        const { pending, alreadySent } = splitAudienceBySent(data, sentSet);
        const total = audienceTotal;
        const block = takeBlock(pending, limit);
        const preview = block.slice(0, 10);
        const limitInfo = emailService.checkDailyLimit();
        const job = previewJobs.get(jobId);
        if (job) {
          job.status = 'done';
          job.result = {
            total,
            alreadySent,
            blacklisted: blackListSplit.blacklisted,
            pending: pending.length,
            limit: block.length,
            preview,
            dailyLimit: {
              enabled: limitInfo.enabled,
              sent: limitInfo.today,
              remaining: limitInfo.remaining,
              max: limitInfo.enabled ? limitInfo.limit : null
            }
          };
        }
      } catch (err) {
        const job = previewJobs.get(jobId);
        if (job) {
          job.status = 'error';
          job.error = err.message;
        }
      }
    });

    res.json({ success: true, jobId });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/api/email/preview/status/:jobId', (req, res) => {
  const job = previewJobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ success: false, error: 'Job non trovato o scaduto' });
  if (job.status === 'done') {
    res.json({ success: true, status: 'done', ...job.result });
  } else if (job.status === 'error') {
    res.json({ success: false, status: 'error', error: job.error });
  } else {
    res.json({ success: true, status: 'pending' });
  }
});

router.get('/api/email/export', async (req, res) => {
  res.setTimeout(90000);
  try {
    const campaignId = req.query.campaignId;
    const targetResourceId = parseTargetResourceIdsParam(req.query.targetResourceId);
    const engagementType = parseEngagementType(req.query.engagementType || loadUiConfig().mailchimpEngagementType || 'open');
    const eventFilter = (req.query.eventFilter || '').trim();
    const eventIds = parseEventIdsParam(req.query.eventIds);
    const segments = parseSegmentsParam(req.query.segments);
    const listDFilters = parseListDFilters(req.query);
    const excludeTargetBooked = parseBoolParam(req.query.excludeTargetBooked);
    const basicFields = parseBoolParam(req.query.basicFields);
    const cleanFields = parseBoolParam(req.query.cleanFields);
    const registryMode = parseBoolParam(req.query.registry);
    const subject = String(req.query.subject || '').trim();
    const emailBody = String(req.query.body || '').trim();

    const cid = campaignId || dataCache.UPLOADED_CAMPAIGN_ID;

    const targetId = targetResourceId ?? getConfiguredTargetResourceId();
    const excludeListA = excludeTargetBooked ? await getListAExclusions(targetId) : { emailsInA: new Set() };
    let data = usesOnlyExtraLists(segments) ? [] : await buildEmailListData(cid, { targetResourceId: targetId, engagementType });
    data = filterByEventIds(data, eventIds);
    data = filterBySegment(data, segments);
    data = filterByEvent(data, eventFilter);
    data = await mergeListDFromCsv(data, segments || ['A', 'B', 'C', 'D'], listDFilters, excludeListA);
    data = mergeListEFromManual(data, segments || [], excludeListA);
    data = splitAudienceByBlackList(data).data;

    let csv;
    let filename;
    if (registryMode) {
      const registryRows = buildRegistryRowsFromData(data, subject, emailBody, new Set());
      csv = registryRowsToCsv(registryRows, subject, emailBody);
      filename = 'REGISTRO_INVII_EMAIL_' + new Date().toISOString().slice(0, 10) + '.csv';
    } else if (cleanFields) {
      const header = 'nome,cognome,email,indirizzo';
      const rows = data.map((r) => [escapeCsv(r.nome), escapeCsv(r.cognome), escapeCsv(r.email), escapeCsv(r.email)].join(','));
      csv = '\uFEFF' + header + '\n' + rows.join('\n');
      filename = 'newsletter-contatti.csv';
    } else {
      const header = basicFields ? 'nome,cognome,email,telefono' : 'nome,cognome,email,telefono,evento,voucher,segment';
      const rows = data.map((r) => {
        const base = [escapeCsv(r.nome), escapeCsv(r.cognome), escapeCsv(r.email), escapeCsv(r.telefono)];
        if (basicFields) return base.join(',');
        return [...base, escapeCsv(r.eventoPrenotato), escapeCsv(r.voucher), escapeCsv(r.segment)].join(',');
      });
      csv = '\uFEFF' + header + '\n' + rows.join('\n');
      filename = 'newsletter-email-export.csv';
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="' + filename + '"');
    res.send(csv);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/api/email/preview', async (req, res) => {
  res.setTimeout(90000);
  try {
    const campaignId = req.query.campaignId;
    const targetResourceId = parseTargetResourceIdsParam(req.query.targetResourceId);
    const engagementType = parseEngagementType(req.query.engagementType || loadUiConfig().mailchimpEngagementType || 'open');
    const eventFilter = (req.query.eventFilter || '').trim();
    const eventIds = parseEventIdsParam(req.query.eventIds);
    const segments = parseSegmentsParam(req.query.segments);
    const listDFilters = parseListDFilters(req.query);
    const excludeTargetBooked = parseBoolParam(req.query.excludeTargetBooked);
    const subject = String(req.query.subject || '').trim();
    const limit = parseEmailLimitOrDefault(req.query.limit, 100);
    if (limit == null) {
      return res.status(400).json({ success: false, error: 'Il blocco email deve essere un intero maggiore o uguale a 1.' });
    }

    const cid = campaignId || dataCache.UPLOADED_CAMPAIGN_ID;

    const targetId = targetResourceId ?? getConfiguredTargetResourceId();
    const excludeListA = excludeTargetBooked ? await getListAExclusions(targetId) : { emailsInA: new Set() };
    let data = usesOnlyExtraLists(segments) ? [] : await buildEmailListData(cid, { targetResourceId: targetId, engagementType });
    data = filterByEventIds(data, eventIds);
    data = filterBySegment(data, segments);
    data = filterByEvent(data, eventFilter);
    data = await mergeListDFromCsv(data, segments || ['A', 'B', 'C', 'D'], listDFilters, excludeListA);
    data = mergeListEFromManual(data, segments || [], excludeListA);
    const audienceTotal = data.length;
    const blackListSplit = splitAudienceByBlackList(data);
    data = blackListSplit.data;
    const { sentSet } = await resolveAlreadySentForAudience({
      subject,
      campaignId: cid,
      segments,
      engagementType,
      listDFilters
    });
    const { pending, alreadySent } = splitAudienceBySent(data, sentSet);
    const total = audienceTotal;
    const block = takeBlock(pending, limit);
    const preview = block.slice(0, 10);

    const limitInfo = emailService.checkDailyLimit();

    res.json({
      success: true,
      total,
      alreadySent,
      blacklisted: blackListSplit.blacklisted,
      pending: pending.length,
      limit: block.length,
      preview,
      dailyLimit: {
        enabled: limitInfo.enabled,
        sent: limitInfo.today,
        remaining: limitInfo.remaining,
        max: limitInfo.enabled ? limitInfo.limit : null
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/api/email/limits', (_req, res) => {
  try {
    const limitInfo = emailService.checkDailyLimit();
    res.json({
      success: true,
      maxPerRun: null,
      unlimitedPerRun: true,
      dailyLimitEnabled: !!limitInfo.enabled,
      dailyLimit: limitInfo.enabled ? limitInfo.limit : null,
      dailyRemaining: limitInfo.remaining,
      dailySent: limitInfo.today
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/api/listd/debug', async (req, res) => {
  try {
    const listDFilters = parseListDFilters(req.query);
    const debug = await planyoReportCsv.debugListD(listDFilters);
    res.json(debug);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/api/email/batch-status', async (req, res) => {
  try {
    const subject = (req.query.subject || '').trim();
    const campaignId = (req.query.campaignId || '').trim();
    const segments = parseSegmentsParam(req.query.segments);
    const listDFilters = parseListDFilters(req.query);
    const engagementType = parseEngagementType(req.query.engagementType || loadUiConfig().mailchimpEngagementType || 'open');
    const { batchId, sentSet } = await resolveAlreadySentForAudience({
      subject,
      campaignId,
      segments,
      engagementType,
      listDFilters
    });
    const limitInfo = emailService.checkDailyLimit();
    res.json({
      batchId,
      batchSent: sentSet.size,
      dailyRemaining: limitInfo.remaining,
      dailyLimit: limitInfo.enabled ? limitInfo.limit : null
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/email/test', async (req, res) => {
  const { email, subject, body, html } = req.body || {};
  const bodyText = String(body || '').trim();
  const htmlText = String(html || '').trim();
  if (!email || !String(email).trim().includes('@')) {
    return res.status(400).json({ success: false, error: 'Indirizzo email richiesto' });
  }
  if (!subject || (!bodyText && !htmlText)) {
    return res.status(400).json({ success: false, error: 'Oggetto e contenuto email richiesti (testo o HTML).' });
  }
  try {
    await emailService.sendTestEmail({
      to: email.trim(),
      subject: subject.trim(),
      body: bodyText || undefined,
      html: htmlText || undefined
    });
    res.json({ success: true, message: 'Email di prova inviata con successo' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

let emailAbortRequested = false;

router.post('/api/email/send', async (req, res) => {
  res.setTimeout(3 * 60 * 60 * 1000);
  const body_ = req.body || {};
  const { campaignId, targetResourceId, eventFilter, eventIds, segments, limit = 100, subject, body: emailBody, html: emailHtml, engagementType, excludeTargetBooked } = body_;
  const emailBodyText = String(emailBody || '').trim();
  const emailHtmlText = String(emailHtml || '').trim();
  const listDFilters = parseListDFilters(body_);
  const segFilter = parseSegmentsParam(segments);
  const evIds = parseEventIdsParam(eventIds);
  const onlyD = segFilter && segFilter.length === 1 && segFilter[0].toUpperCase() === 'D';

  if (!subject || (!emailBodyText && !emailHtmlText)) {
    return res.status(400).json({ success: false, error: 'subject e contenuto email richiesti (testo o HTML)' });
  }
  if (onlyD && !process.env.PLANYO_LISTD_CSV_URL) {
    return res.status(400).json({ success: false, error: 'PLANYO_LISTD_CSV_URL richiesto per invio solo Lista D' });
  }

  const limitNum = parseEmailLimitOrDefault(limit, 100);
  if (limitNum == null) {
    return res.status(400).json({ success: false, error: 'Il blocco email deve essere un intero maggiore o uguale a 1.' });
  }
  const limitInfo = emailService.checkDailyLimit();
  const batchId = emailService.getBatchId({
    subject,
    campaignId: campaignId || '',
    segments: segFilter,
    engagementType: parseEngagementType(engagementType || loadUiConfig().mailchimpEngagementType || 'open'),
    listDEventNameContains: listDFilters.eventNameContains,
    listDStatuses: listDFilters.statuses?.join(',')
  });
  const maxToSend = limitInfo.enabled
    ? Math.max(0, Math.min(limitNum, limitInfo.remaining))
    : limitNum;

  const cap = captureLogs(async () => {
    const sentSet = await emailService.collectAlreadySentEmails(batchId, subject);
    const sentMap = emailService.getSentMapForBatch(batchId);
    const targetId = targetResourceId != null ? targetResourceId : getConfiguredTargetResourceId();
    const mode = parseEngagementType(engagementType || loadUiConfig().mailchimpEngagementType || 'open');
    const excludeListA = parseBoolParam(excludeTargetBooked) ? await getListAExclusions(targetId) : { emailsInA: new Set() };
    let data = usesOnlyExtraLists(segFilter) ? [] : await buildEmailListData(campaignId || dataCache.UPLOADED_CAMPAIGN_ID, { targetResourceId: targetId, engagementType: mode });
    data = filterByEventIds(data, evIds);
    data = filterBySegment(data, segFilter);
    data = filterByEvent(data, (eventFilter || '').trim());
    data = await mergeListDFromCsv(data, segFilter || ['A', 'B', 'C', 'D'], listDFilters, excludeListA);
    data = mergeListEFromManual(data, segFilter || [], excludeListA);
    const audienceTotal = data.length;
    const blackListSplit = splitAudienceByBlackList(data);
    data = blackListSplit.data;
    const registryRows = buildRegistryRowsFromData(data, subject, emailBodyText, sentSet, sentMap);
    const pendingData = data.filter((r) => !sentSet.has((r.email || '').toLowerCase()) && !adminControl.isAdminEmail(r.email));
    const toSend = maxToSend > 0 ? takeBlock(pendingData, maxToSend) : [];
    console.log('[Email] Destinatari da inviare: ' + toSend.length + ' + copia controllo admin (saltati gia ricevuti: ' + Math.max(0, data.length - pendingData.length) + ', black list: ' + blackListSplit.blacklisted + ')');

    emailAbortRequested = false;
    let sent = 0;
    let failed = 0;
    const successfullySent = [];
    const sentAtByEmail = {};
    const failureByReason = new Map();
    const failureSamples = [];
    let apiBatchCalls = 0;

    const adminCopy = await sendAdminControlEmail({
      subject,
      body: emailBodyText || undefined,
      html: emailHtmlText || undefined
    });
    if (adminCopy.ok) sent += 1;
    else {
      failed += 1;
      failureByReason.set(adminCopy.error || 'Copia controllo admin non inviata', 1);
    }

    const chunks = chunkArray(toSend, RESEND_BATCH_SIZE);
    for (let i = 0; i < chunks.length; i++) {
      if (emailAbortRequested) break;
      const chunk = chunks[i];
      apiBatchCalls += 1;
      const result = await sendChunkHoldingOnRateLimit({
        chunk,
        subject,
        body: emailBodyText || undefined,
        html: emailHtmlText || undefined,
        abortCheck: () => emailAbortRequested
      });

      const batchSentNow = [];
      for (const email of result.sentEmails || []) {
        const key = String(email || '').toLowerCase();
        sent++;
        successfullySent.push(key);
        batchSentNow.push(key);
        sentAtByEmail[key] = toRegistryTimestamp();
        const rr = registryRows.find((x) => x.email === key);
        if (rr) rr.data_invio_email = sentAtByEmail[key];
      }
      if (batchSentNow.length) {
        emailService.addSentToBatch(batchId, batchSentNow, subject, sentAtByEmail);
      }
      for (const f of result.failed || []) {
        failed++;
        const reason = String(f.error || 'Errore invio provider');
        failureByReason.set(reason, (failureByReason.get(reason) || 0) + 1);
        if (failureSamples.length < 8) {
          failureSamples.push({ email: String(f.email || '').toLowerCase(), reason });
        }
        console.error('[Email] Errore per', f.email, reason);
      }
      console.log('[Email] Inviati:', sent, '| Falliti:', failed, '| Batch', (i + 1) + '/' + chunks.length);
      if (i + 1 < chunks.length && RESEND_BATCH_PAUSE_MS > 0) {
        await sleep(RESEND_BATCH_PAUSE_MS);
      }
    }
    const dailyLimitAfter = emailService.checkDailyLimit();

    return {
      sent,
      failed,
      total: toSend.length + 1,
      batchSent: sentSet.size + successfullySent.length,
      batchRemaining: pendingData.length - successfullySent.length,
      failureSummary: [...failureByReason.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([reason, count]) => ({ reason, count })),
      failureSamples,
      sendReport: {
        requestedRecipients: toSend.length + 1,
        acceptedByResend: sent,
        failedByResend: failed,
        skippedAlreadySentInBatch: Math.max(0, data.length - pendingData.length),
        blacklisted: blackListSplit.blacklisted,
        audienceTotal,
        pendingAfterRun: Math.max(0, pendingData.length - successfullySent.length),
        batchApiCalls: apiBatchCalls,
        batchCountPlanned: chunks.length,
        resendBatchSize: RESEND_BATCH_SIZE,
        resendBatchConcurrency: RESEND_BATCH_CONCURRENCY,
        dailyLimitEnabled: !!limitInfo.enabled,
        dailyLimitValue: limitInfo.enabled ? limitInfo.limit : null,
        dailySentAfterRun: dailyLimitAfter.today,
        dailyRemainingAfterRun: dailyLimitAfter.remaining,
        aborted: !!emailAbortRequested
      },
      registryCsv: registryRowsToCsv(registryRows, subject, emailBodyText),
      registryFilename: 'REGISTRO_INVII_EMAIL_' + new Date().toISOString().slice(0, 10) + '.csv'
    };
  });

  const out = await cap.run();
  res.json({ ...out, aborted: emailAbortRequested });
});

router.post('/api/email/send-from-registry', async (req, res) => {
  res.setTimeout(3 * 60 * 60 * 1000);
  try {
    const body = req.body || {};
    const subject = String(body.subject || '').trim();
    const emailText = String(body.body || '');
    const rows = normalizeRegistryRows(body.rows || [], subject, emailText);
    const limit = parseEmailLimitOrDefault(body.limit, 100);
    if (limit == null) {
      return res.status(400).json({ success: false, error: 'Il blocco email deve essere un intero maggiore o uguale a 1.' });
    }
    if (!rows.length) {
      return res.status(400).json({ success: false, error: 'Registro vuoto o non valido' });
    }
    if (!subject || !emailText.trim()) {
      return res.status(400).json({ success: false, error: 'Oggetto o contenuto email mancanti nel registro' });
    }

    const limitInfo = emailService.checkDailyLimit();
    const maxToSend = limitInfo.enabled ? Math.max(0, Math.min(limit, limitInfo.remaining)) : limit;
    const pending = rows.filter((r) => {
      if (adminControl.isAdminEmail(r.email) || String(r.data_invio_email || '').trim()) return false;
      return !blackList.isListed(r.email, r.telefono || r.phone || r.cellulare);
    }).slice(0, maxToSend);

    emailAbortRequested = false;
    let sent = 0;
    let failed = 0;
    const failureByReason = new Map();
    const failureSamples = [];
    const adminCopy = await sendAdminControlEmail({
      subject,
      body: emailText
    });
    if (adminCopy.ok) sent += 1;
    else {
      failed += 1;
      failureByReason.set(adminCopy.error || 'Copia controllo admin non inviata', 1);
    }
    const chunks = chunkArray(pending, RESEND_BATCH_SIZE);
    for (let i = 0; i < chunks.length; i++) {
      if (emailAbortRequested) break;
      const chunk = chunks[i];
      const result = await sendChunkHoldingOnRateLimit({
        chunk,
        subject,
        body: emailText,
        abortCheck: () => emailAbortRequested
      });
      for (const email of result.sentEmails || []) {
        sent++;
        const key = String(email || '').toLowerCase();
        const row = rows.find((r) => String(r.email || '').toLowerCase() === key);
        if (row) row.data_invio_email = toRegistryTimestamp();
      }
      for (const f of result.failed || []) {
        failed++;
        const info = classifyEmailError({ message: f.error });
        failureByReason.set(info.reason, (failureByReason.get(info.reason) || 0) + 1);
        if (failureSamples.length < 8) {
          failureSamples.push({
            email: String(f.email || '').toLowerCase(),
            reason: info.detail
          });
        }
        console.error('[Email-Registro] Errore invio', f.email, info.detail);
      }
      if (i + 1 < chunks.length && RESEND_BATCH_PAUSE_MS > 0) {
        await sleep(RESEND_BATCH_PAUSE_MS);
      }
    }

    return res.json({
      success: true,
      result: {
        sent,
        failed,
        total: pending.length + 1,
        remaining: rows.filter((r) => !String(r.data_invio_email || '').trim()).length,
        failureSummary: [...failureByReason.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([reason, count]) => ({ reason, count })),
        failureSamples,
        throttle: {
          batchSize: RESEND_BATCH_SIZE,
          batchConcurrency: RESEND_BATCH_CONCURRENCY,
          dailyLimit: limitInfo.enabled ? limitInfo.limit : null
        },
        registryCsv: registryRowsToCsv(rows, subject, emailText),
        registryFilename: 'REGISTRO_INVII_EMAIL_' + new Date().toISOString().slice(0, 10) + '.csv'
      },
      aborted: emailAbortRequested
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/email/abort', (_req, res) => {
  emailAbortRequested = true;
  res.json({ ok: true, message: 'Annullamento richiesto' });
});

function queueItemPublic(item) {
  if (!item) return item;
  const { recipients, ...rest } = item;
  return { ...rest, recipientCount: Array.isArray(recipients) ? recipients.length : 0 };
}

router.get('/api/sms/queue', (_req, res) => {
  res.json({
    success: true,
    items: smsQueue.listQueue().map(queueItemPublic),
    maxDelayHours: smsQueue.MAX_DELAY_HOURS
  });
});

router.post('/api/sms/queue', async (req, res) => {
  res.setTimeout(180 * 1000);
  try {
    const body_ = req.body || {};
    const smsText = String(body_.smsText || '').trim().slice(0, 160);
    if (!smsText) return res.status(400).json({ success: false, error: 'Testo SMS obbligatorio' });
    const segments = Array.isArray(body_.segments) ? body_.segments : [];
    if (!segments.length) return res.status(400).json({ success: false, error: 'Seleziona un pubblico prima di mettere in coda.' });
    const listDFilters = parseListDFilters(body_);
    const forceReportOnly = !!(listDFilters && listDFilters.eventNameContains);
    const captured = [];
    await runNewsletterSmsJob(body_.campaignId || dataCache.UPLOADED_CAMPAIGN_ID, {
      dryRun: true,
      prepareOnly: true,
      captureOnly: true,
      captureRows: captured,
      segments: forceReportOnly ? ['D'] : segments,
      targetResourceId: body_.targetResourceId != null ? body_.targetResourceId : getConfiguredTargetResourceId(),
      eventIds: forceReportOnly ? null : parseEventIdsParam(body_.eventIds),
      listDFilters,
      smsText,
      engagementType: parseEngagementType(body_.engagementType || 'open'),
      excludeTargetBooked: forceReportOnly ? false : parseBoolParam(body_.excludeTargetBooked)
    });
    if (!captured.length) {
      return res.status(400).json({ success: false, error: 'Nessun destinatario da mettere in coda con questo pubblico e questo testo.' });
    }
    const item = smsQueue.addQueuedSend({
      delayHours: body_.delayHours,
      plannedCount: captured.length,
      skippedCount: body_.skippedCount,
      audienceLabel: body_.audienceLabel,
      recipients: captured,
      payload: {
        campaignId: body_.campaignId || dataCache.UPLOADED_CAMPAIGN_ID,
        segments,
        excludeTargetBooked: body_.excludeTargetBooked,
        engagementType: body_.engagementType,
        targetResourceId: body_.targetResourceId,
        smsText,
        listDEventNameContains: body_.listDEventNameContains,
        listDStatuses: body_.listDStatuses
      }
    });
    res.json({ success: true, item: queueItemPublic(item) });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/api/sms/queue/:id/cancel', (req, res) => {
  const out = smsQueue.cancelItem(req.params.id);
  if (!out.ok) return res.status(400).json({ success: false, error: out.error });
  res.json({ success: true, item: out.item });
});

let queueTickBusy = false;
async function tickSmsQueue() {
  if (queueTickBusy || smsRunInProgress) return;
  const due = smsQueue.nextDue();
  if (!due) return;
  queueTickBusy = true;
  smsQueue.updateItem(due.id, { status: 'running', startedAt: new Date().toISOString(), error: null });
  const started = await beginRealSmsRun(due.payload || {}, {
    recipients: due.recipients,
    onDone: (state) => {
      const failed = state.status === 'error' || state.aborted;
      smsQueue.updateItem(due.id, {
        status: failed ? 'error' : 'sent',
        result: state.result || state.progress || null,
        error: state.error || (state.aborted ? 'Annullato' : null),
        finishedAt: new Date().toISOString()
      });
      queueTickBusy = false;
    }
  });
  if (!started.ok) {
    smsQueue.updateItem(due.id, {
      status: started.status === 409 ? 'queued' : 'error',
      error: started.error || 'Avvio non riuscito',
      startedAt: null
    });
    queueTickBusy = false;
  }
}

const queueTimer = setInterval(() => {
  tickSmsQueue().catch((err) => {
    queueTickBusy = false;
    console.error('[SMS queue]', err.message);
  });
}, 20000);
if (typeof queueTimer.unref === 'function') queueTimer.unref();

module.exports = router;
