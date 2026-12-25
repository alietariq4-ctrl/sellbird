let currentTab = 'today';
let companyDrill = false;      // true while viewing a single company's contacts
let _companies = [], _prospects = [], _campaigns = [];
let _signals = null;           // last /api/signals payload, for the cohort builder
let _desk = { items: [], i: 0 };

// ── Appearance ──
//
// Three states, not two: "auto" follows the OS and is the default, so the
// dashboard matches the rest of your machine until you deliberately override
// it. Stored per-browser; nothing is sent anywhere.

const THEMES = ['auto', 'light', 'dark'];

function applyTheme(mode) {
  const root = document.documentElement;
  if (mode === 'auto') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', mode);
  document.querySelectorAll('[data-theme-opt]').forEach((b) =>
    b.setAttribute('aria-pressed', String(b.dataset.themeOpt === mode)));
  const metaTheme = typeof document.querySelector === 'function' ? document.querySelector('meta[name="theme-color"]') : null;
  if (metaTheme) {
    const isLight = mode === 'light' || (mode === 'auto' && window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches);
    metaTheme.setAttribute('content', isLight ? '#ffffff' : '#0b0b0d');
  }
}

function setTheme(mode) {
  try {
    localStorage.setItem('leadgen-theme', mode);
    if (mode === 'auto') localStorage.removeItem('leadgen-showcase-theme');
    else localStorage.setItem('leadgen-showcase-theme', mode);
  } catch { /* private mode */ }
  applyTheme(mode);
}

function toggleOledTheme() {
  const attr = document.documentElement.getAttribute('data-theme');
  const isDark = attr === 'dark' || (!attr && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  setTheme(isDark ? 'light' : 'dark');
}

(function initTheme() {
  let saved = 'auto';
  try {
    // Carry the choice over from Harvey or landing showcase theme.
    const legacy = localStorage.getItem('harvey-theme');
    if (legacy && !localStorage.getItem('leadgen-theme')) localStorage.setItem('leadgen-theme', legacy);
    if (legacy) localStorage.removeItem('harvey-theme');
    const showcase = localStorage.getItem('leadgen-showcase-theme');
    saved = localStorage.getItem('leadgen-theme') || showcase || 'auto';
  } catch { /* ignore */ }
  applyTheme(THEMES.includes(saved) ? saved : 'auto');
})();

function debounceFn(fn, waitMs) {
  let timer = null;
  return function debounced(...args) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; fn.apply(this, args); }, waitMs || 220);
  };
}

async function withBtnLock(btn, fn, busyLabel) {
  if (btn && btn.disabled) return;
  const orig = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    if (busyLabel) btn.textContent = busyLabel;
  }
  try {
    return await fn();
  } finally {
    if (btn) {
      btn.disabled = false;
      if (busyLabel) btn.textContent = orig;
    }
  }
}

// ── Utilities ──

function escHtml(s) {
  if (s === null || s === undefined || s === '') return '';
  return String(s).replace(/[&<>"']/g, ch => (
    {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]
  ));
}

// A value placed inside an onclick handler as a JS string: JSON-quote it,
// then escape for the attribute (escHtml alone is undone before the JS runs).
function jsq(v) {
  return escHtml(JSON.stringify(String(v ?? '')));
}

// The reason a failed action gave, or a fallback when it gave none.
function failMsg(data, fallback) {
  return (data && (data.message || data.error || data.detail)) || fallback;
}

// Lookup tables keyed by stored strings: "constructor" must not hit Object's.
function own(table, key) {
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}

// Links built from collected data (websites, profiles) open only as http(s):
// a javascript: URL from a scraped page must never run in the dashboard.
function isHttpUrl(u) {
  return /^https?:\/\//i.test(String(u || '').trim());
}
function safeHref(u) {
  const s = String(u || '').trim();
  return isHttpUrl(s) ? escHtml(s) : '';
}

// ── One status vocabulary ──
//
// LeadGen's tables each carry their own words for state: a prospect is `new`,
// a campaign is `draft`, an email is `pending_review`, a signal is `proposed`.
// Five of those mean "waiting on you" and the old dashboard styled every one
// differently. Everything now resolves through this map, so a status reads the
// same way no matter which table it came out of.
//
// tone: waiting (needs a human) | active (in flight) | good | bad | idle
const STATUS = {
  // prospects
  new:            ['New', 'active'],
  contacted:      ['Contacted', 'active'],
  replied:        ['Replied', 'good'],
  accepted_offer: ['Said yes to your offer', 'good'],
  interested:     ['Interested', 'good'],
  meeting:        ['Meeting booked', 'note'],
  meeting_booked: ['Meeting booked', 'good'],
  not_interested: ['Not interested', 'bad'],
  bounced:        ['Bounced', 'bad'],
  write_failed:   ["Couldn't write", 'bad'],
  no_tip:         ['Nothing to write about yet', 'idle'],
  queued:         ['Queued', 'active'],
  opted_out:      ['Opted out', 'bad'],
  // campaigns
  draft:          ['Draft', 'waiting'],
  active:         ['Active', 'good'],
  completed:      ['Completed', 'idle'],
  paused:         ['Paused', 'bad'],
  // conversations
  open:           ['Open', 'active'],
  closed:         ['Closed', 'idle'],
  closed_won:     ['Won', 'good'],
  closed_lost:    ['Lost', 'bad'],
  objection:      ['Objection', 'waiting'],
  question:       ['Question', 'active'],
  ooo:            ['Out of office', 'idle'],
  wrong_person:   ['Wrong person', 'waiting'],
  unsubscribe:    ['Unsubscribed', 'bad'],
  escalate:       ['Needs a human', 'bad'],
  needs_human:    ['Needs you', 'waiting'],
  // outbox
  pending_review: ['Waiting on you', 'waiting'],
  approved:       ['Approved', 'good'],
  sending:        ['Sending now', 'active'],
  scheduled:      ['Scheduled', 'active'],
  sent:           ['Sent', 'good'],
  awaiting_reply: ['Awaiting reply', 'active'],
  failed:         ['Failed', 'bad'],
  rejected:       ['Rejected', 'idle'],
  cancelled:      ['Cancelled', 'idle'],
  // signals
  proposed:       ['Waiting on you', 'waiting'],
  confirmed:      ['Confirmed', 'good'],
  // email deliverability
  verified:       ['Verified', 'good'],
  risky:          ['Catch-all', 'waiting'],
  guess:          ['Pattern Guess', 'idle'],
  unknown:        ['Unverified', 'idle'],
  invalid:        ['Invalid', 'bad'],
  // runs
  running:        ['Running', 'active'],
  stale:          ['Stale', 'bad'],
  stalled:        ['Stopped', 'bad'],
};

function statusMeta(status) {
  const key = String(status || '').toLowerCase().replace(/[^a-z0-9]+/g, '_');
  const hit = own(STATUS, key);
  if (hit) return { label: hit[0], tone: hit[1] };
  const label = String(status || 'unknown').replace(/_/g, ' ');
  return { label: label.charAt(0).toUpperCase() + label.slice(1), tone: 'idle' };
}

function badge(status) {
  const m = statusMeta(status);
  return '<span class="badge t-' + m.tone + '">' + escHtml(m.label) + '</span>';
}

function formatDate(d) {
  if (!d) return '';
  try {
    let t = String(d).trim().replace(' ', 'T');
    if (/^\d{4}-\d\d-\d\dT/.test(t) && !/[zZ]$|[+-]\d\d:?\d\d$/.test(t)) t += 'Z';  // stored UTC
    const dt = new Date(t);
    if (isNaN(dt)) return escHtml(d);
    return dt.toLocaleString('en-US', {month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});
  } catch { return escHtml(d); }
}

// ── Small render helpers ──

// The sprite in index.html holds every icon; this just references one.
function icon(name, cls) {
  return '<svg class="icon' + (cls ? ' ' + cls : '') + '" aria-hidden="true"><use href="#i-' + name + '"/></svg>';
}

function initials(first, last, fallback) {
  const a = String(first || '').trim(), b = String(last || '').trim();
  const ch = x => Array.from(x)[0] || '';  // whole characters, not UTF-16 halves
  let s = ch(a) + ch(b);
  if (!s && fallback) {
    const raw = String(fallback || '').trim().replace(/@.*$/, '');
    const parts = raw.split(/[\s._-]+/).filter(Boolean);
    s = parts.length >= 2 ? (ch(parts[0]) + ch(parts[1])) : raw.slice(0, 2);
  }
  return escHtml((s || '?').toUpperCase());
}

const _ACRONYM_TOKENS = new Set(['CEO', 'CTO', 'CFO', 'COO', 'CMO', 'CRO', 'VP', 'SVP', 'EVP', 'MD', 'AI', 'ML', 'IT', 'HR', 'PR', 'QA', 'UI', 'UX', 'US', 'UK', 'EU', 'USA', 'B2B', 'SAAS', 'IT', 'OPS', 'GM']);

function formatRoleTitle(raw) {
  const t = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  const letters = t.replace(/[^A-Za-z]/g, '');
  const upper = t.replace(/[^A-Z]/g, '');
  if (letters.length >= 12 && upper.length / letters.length > 0.65) {
    return t.split(' ').map(w => {
      const clean = w.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
      if (_ACRONYM_TOKENS.has(clean)) return w.toUpperCase();
      return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
    }).join(' ');
  }
  return t;
}

function contactDisplayName(p) {
  const full = [p.first_name, p.last_name].filter(Boolean).join(' ').trim();
  if (full) return { text: full, roleFallback: false };
  const local = String(p.email || '').split('@')[0].trim().toLowerCase();
  const roleMap = { info: 'Info Desk', hello: 'Hello Inbox', contact: 'Contact Desk', sales: 'Sales Desk', support: 'Support Desk', admin: 'Admin Desk', office: 'Office Desk', team: 'Team Inbox', billing: 'Billing Desk', hi: 'General Inbox' };
  if (roleMap[local]) return { text: roleMap[local], roleFallback: true };
  if (local) {
    const label = local.split(/[._-]+/).filter(Boolean).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
    return { text: label || 'General Inbox', roleFallback: !label };
  }
  return { text: 'Unnamed Contact', roleFallback: true };
}

// Stored times are UTC, often without a zone ("2026-10-21 03:07:57").
function parseTs(d) {
  let t = String(d || '').trim().replace(' ', 'T');
  if (t && !/[zZ]$|[+-]\d\d:?\d\d$/.test(t)) t += 'Z';
  return new Date(t);
}

// "3m ago", "5h ago", "Yesterday", then a date: recent things read faster.
function relTime(d) {
  if (!d) return '';
  const dt = parseTs(d);
  if (isNaN(dt)) return escHtml(d);
  const mins = Math.round((Date.now() - dt) / 60000);
  if (mins < -1 && mins > -60) return 'in ' + -mins + 'm';
  if (mins < -1 && mins > -60 * 24) return 'in ' + Math.round(-mins / 60) + 'h';
  if (mins >= -1 && mins < 1) return 'just now';
  if (mins >= 1 && mins < 60) return mins + 'm ago';
  if (mins >= 60 && mins < 60 * 24) return Math.round(mins / 60) + 'h ago';
  if (mins >= 60 * 24 && mins < 60 * 48) return 'Yesterday';
  const opts = {month: 'short', day: 'numeric'};
  if (dt.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return dt.toLocaleDateString('en-US', opts);
}

function dayLabel(d) {
  const dt = parseTs(d);
  if (isNaN(dt)) return '';
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const that = new Date(dt); that.setHours(0, 0, 0, 0);
  const diff = Math.round((today - that) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return dt.toLocaleDateString('en-US', {weekday: 'long', month: 'short', day: 'numeric'});
}

function timeOfDay(d) {
  const dt = parseTs(d);
  return isNaN(dt) ? '' : dt.toLocaleTimeString('en-US', {hour: 'numeric', minute: '2-digit'});
}

// Columns of a tiny bar chart; the last day is "today".
function sparkBars(values, title, days) {
  const vals = (values || []).map(v => Number(v) || 0);
  if (!vals.length || vals.every(v => v === 0)) return '';
  const max = Math.max(...vals, 1);
  return '<span class="spark" role="group" aria-label="' + escHtml(title || 'trend') + '">' +
    vals.map((v, i) => {
      const lbl = (Array.isArray(days) && days[i]) ? days[i] : ('Day ' + (i + 1));
      const tip = lbl + ': ' + v;
      return '<i role="img" class="' + (v ? 'on' : '') + '" tabindex="0" data-tip="' + escHtml(tip) +
        '" aria-label="' + escHtml(tip) + '" style="height:' + Math.max(2, Math.round(v / max * 28)) + 'px"></i>';
    }).join('') + '</span>';
}

// A segmented meter, 0-100.
function meterHtml(pct, segments) {
  const n = segments || 10;
  const v = Math.max(0, Math.min(100, Number(pct) || 0));
  const on = Math.round(v / 100 * n);
  return '<span class="meter-row"><span class="meter" role="meter" aria-label="Score ' + v + ' out of 100" aria-valuemin="0" ' +
    'aria-valuemax="100" aria-valuenow="' + v + '">' +
    Array.from({length: n}, (_, i) => '<i class="' + (i < on ? 'on' : '') + '"></i>').join('') +
    '</span><span class="v">' + v + '</span></span>';
}

const SOURCE_LABELS = {
  company_website: 'Team page', known_company_backfill: 'Team page',
  scraped_mailto: 'Published address', hunter_domain_search: 'Hunter', linkedin_search: 'LinkedIn',
  job_board: 'Job board', web_search: 'Web search', company_inbox: 'Company inbox',
  osm: 'OpenStreetMap', dataforseo_listings: 'DataForSEO', dataforseo_serp: 'DataForSEO SERP', dataforseo_maps: 'DataForSEO Maps',
  serper: 'Serper', tinyfish: 'TinyFish', scavio_maps: 'Scavio Maps', scavio_search: 'Scavio Search',
};
function sourceLabel(s) {
  if (!s) return '';
  return escHtml(Object.prototype.hasOwnProperty.call(SOURCE_LABELS, s) ? SOURCE_LABELS[s]
    : String(s).replace(/_/g, ' ').replace(/^./, c => c.toUpperCase()));
}

const AGENT_ICONS = {scout: 'discover', writer: 'pen', sender: 'campaigns', handler: 'message',
                     analyst: 'usage', user: 'contacts', main: 'refresh'};
// One plain sentence per logged action, from the details each agent records.
function actionText(a) {
  const d = a.details || {};
  const who = escHtml(d.prospect_email || d.prospect || d.to || '');
  const camp = escHtml(d.campaign_name || d.campaign || '');
  const intent = d.intent ? ' · ' + escHtml(String(d.intent).replace(/_/g, ' ')) : '';
  const n = (v, one, many) => (Number(v) || 0) + ' ' + ((Number(v) || 0) === 1 ? one : many);
  switch (a.action_type) {
    case 'prospect': return 'Found ' + n(d.prospects_found, 'new contact', 'new contacts');
    case 'write_campaign': return 'Wrote “' + camp + '” for ' + n(d.prospect_count, 'contact', 'contacts');
    case 'write_failed': return 'Couldn’t write for some contacts' + (camp ? ' in “' + camp + '”' : '');
    case 'stage_campaign': return 'Queued ' + n(d.staged, 'email', 'emails') + ' from “' + camp + '”' +
      (d.mode ? ' · ' + escHtml(d.mode) : '');
    case 'send_campaign': return 'Sent “' + camp + '” to Instantly · ' + n(d.leads_added, 'lead', 'leads');
    case 'email_sent': return d.kind === 'reply' ? 'Sent a reply to ' + who
      : 'Sent email ' + escHtml(String(d.step || 1)) + ' to ' + who;
    case 'reply': return 'Answered ' + who + intent;
    case 'reply_queued': return 'Drafted a reply to ' + who + intent;
    case 'opt_out': return who + ' opted out' + (d.why ? ' · ' + escHtml(d.why) : '');
    case 'opt_out_undone': return 'You undid ' + (who || 'a contact') + '’s opt-out';
    case 'reply_after_opt_out': return who + ' wrote again after opting out · no reply sent';
    case 'escalation': return 'Flagged ' + who + ' for you' + (d.reason ? ' · ' + escHtml(d.reason) : '');
    case 'bounce': return 'Email to ' + who + ' bounced';
    case 'manual_send': return 'You marked a contact as emailed by hand';
    case 'manual_send_undone': return 'You undid a hand-sent mark';
    case 'outbox_edited': return 'You edited a draft';
    case 'outbox_test_sent': return 'Sent test email to ' + escHtml(d.to_email || 'recipient');
    case 'campaign_created': return 'Created campaign “' + escHtml(d.name || camp || 'sequence') + '” (' + Number(d.steps || 1) + ' step' + (Number(d.steps || 1) === 1 ? '' : 's') + ')';
    case 'campaign_updated': return 'Updated campaign settings';
    case 'campaign_status': return 'Marked campaign “' + escHtml(d.status || 'updated') + '”';
    case 'campaign_cloned': return 'Cloned campaign';
    case 'campaign_deleted': return 'Deleted campaign';
    case 'prospects_bulk': return 'Bulk action (' + escHtml(d.action || 'update') + ') on ' + n(d.count, 'contact', 'contacts');
    case 'prospect_updated': return 'Updated contact ' + escHtml(d.email || '');
    case 'conversation_reply_drafted': return 'Drafted conversation reply';
    case 'competitor_watch_saved': return 'Added competitor monitor';
    case 'segment_saved': return 'Saved smart list “' + escHtml(d.name || '') + '”';
    case 'sending_mode': return 'Updated sending mode (' + escHtml(d.mode || 'review') + ')';
    case 'scout_run': return 'Scouted ' + n(d.added, 'new lead', 'new leads');
    case 'agent_cycle': return 'Completed agent cycle';
    case 'conversation_status':
      return d.to === 'closed' ? 'You closed a conversation'
        : d.from === 'needs_human' ? 'You handed a conversation back to LeadGen' : 'You reopened a conversation';
  }
  const text = escHtml(String(a.action_type || '').replace(/_/g, ' '));
  return a.agent === 'main' ? 'Heartbeat: ' + text : text;
}

function emptyState(glyph, title, copy) {
  return '<div class="empty"><div class="glyph">' + glyph + '</div>' +
    '<div class="title">' + title + '</div>' +
    '<div class="copy">' + copy + '</div></div>';
}

function offlineState() {
  const isCloud = (_cloudAuthState && _cloudAuthState.mode === 'cloud') ||
    (typeof document !== 'undefined' && document.body && document.body.dataset && document.body.dataset.cloudMode === '1');
  if (isCloud) {
    return emptyState('&#9888;', 'Connection to LeadGen interrupted',
      'The workspace server could not be reached right now. Check your connection and refresh this page.');
  }
  return emptyState('&#9888;', 'Dashboard can\'t reach the server',
    'The dashboard process may have stopped. Restart it with <b>leadgen dashboard</b> and refresh this page.');
}

// A tab's content while its fetch is in flight. Replaced by whatever renders
// next — data, an empty state, or offlineState() — so every loader must write
// its container before returning.
function loadingState() {
  return '<div class="loading" role="status">Loading…</div>';
}

async function api(path, opts) {
  if (_locked) return null;
  try {
    const r = await authFetch(path, opts);
    if (await lockIfRefused(r)) return null;
    if (!r.ok) {
      // An action the server refused says why ("a run is already going");
      // pass that body on so the toast can show it. Reads stay null.
      if (!opts || !opts.method || opts.method === 'GET') {
        if (!r.bodyUsed) {
          try {
            if (typeof r.text === 'function') await r.text();
            else if (r.body && typeof r.body.cancel === 'function') await r.body.cancel();
          } catch { /* ignore */ }
        }
        return null;
      }
      const body = await r.json().catch(() => null);
      if (!body && !r.bodyUsed) {
        try {
          if (typeof r.text === 'function') await r.text();
          else if (r.body && typeof r.body.cancel === 'function') await r.body.cancel();
        } catch { /* ignore */ }
      }
      if (r.status === 429 && (!body || !body.message)) {
        const retry = r.headers && typeof r.headers.get === 'function' ? r.headers.get('Retry-After') : '';
        return { success: false, message: 'Rate limited — please wait ' + (retry ? retry + 's' : 'a moment') + ' and retry.' };
      }
      return body && typeof body === 'object' ? {success: false, ...body} : {success: false, status: r.status};
    }
    return await r.json();
  } catch {
    return null;
  }
}

// ── Locked: no token, a wrong one, or the server can't load its own ──

let _locked = false;

async function lockIfRefused(r) {
  if (!r || (r.status !== 401 && r.status !== 503)) {
    if (r && r.ok && _locked) hideLock();
    return false;
  }
  let why = '';
  if (r.status === 503) {
    try { why = ((await r.json()) || {}).message || ''; } catch { /* ignore */ }
  }
  if (!r.bodyUsed) {
    try {
      if (typeof r.text === 'function') await r.text();
      else if (r.body && typeof r.body.cancel === 'function') await r.body.cancel();
    } catch { /* ignore */ }
  }
  showLock(r.status === 503
    ? 'The dashboard server can\'t use its token file, so it is refusing every request. ' + why
    : authToken()
      ? 'The saved token was not accepted (the dashboard may have a new one).'
      : 'This tab doesn\'t have the dashboard token yet.');
  return true;
}

let _cloudAuthState = null;
let _cloudAuthMode = 'login';

function showLock(reason) {
  _locked = true;
  const el = document.getElementById('lock-screen');
  if (!el) return;
  if (_cloudAuthState && _cloudAuthState.mode === 'cloud') {
    showCloudAuthScreen(_cloudAuthState);
    return;
  }
  const localPanel = document.getElementById('lock-local-panel');
  const cloudPanel = document.getElementById('lock-cloud-panel');
  if (localPanel) localPanel.style.display = 'block';
  if (cloudPanel) cloudPanel.style.display = 'none';
  document.getElementById('lock-reason').textContent = reason;
  el.style.display = 'flex';
  const dot = document.getElementById('header-dot');
  const text = document.getElementById('header-status-text');
  if (dot) dot.className = 'status-dot offline';
  if (text) text.textContent = 'Locked';
}

function showCloudAuthScreen(st) {
  _locked = true;
  _cloudAuthState = st || _cloudAuthState || { mode: 'cloud', has_users: true, allow_signup: true };
  const el = document.getElementById('lock-screen');
  const localPanel = document.getElementById('lock-local-panel');
  const cloudPanel = document.getElementById('lock-cloud-panel');
  if (localPanel) localPanel.style.display = 'none';
  if (cloudPanel) cloudPanel.style.display = 'block';
  if (el) el.style.display = 'flex';

  const tabs = document.getElementById('cloud-auth-tabs');
  const regBtn = document.getElementById('cloud-tab-register');
  if (tabs && regBtn) {
    regBtn.style.display = _cloudAuthState.allow_signup ? '' : 'none';
  }
  const wantsRegister = (window.location.pathname === '/register') || (!_cloudAuthState.has_users && _cloudAuthState.allow_signup);
  setCloudAuthMode(wantsRegister ? 'register' : 'login');

  const dot = document.getElementById('header-dot');
  const text = document.getElementById('header-status-text');
  if (dot) dot.className = 'status-dot offline';
  if (text) text.textContent = 'Sign in required';
}

function setCloudAuthMode(mode) {
  _cloudAuthMode = (mode === 'register' && (!_cloudAuthState || _cloudAuthState.allow_signup)) ? 'register' : 'login';
  const isReg = _cloudAuthMode === 'register';
  const loginBtn = document.getElementById('cloud-tab-login');
  const regBtn = document.getElementById('cloud-tab-register');
  if (loginBtn) {
    loginBtn.classList.toggle('active', !isReg);
    loginBtn.setAttribute('aria-selected', !isReg ? 'true' : 'false');
  }
  if (regBtn) {
    regBtn.classList.toggle('active', isReg);
    regBtn.setAttribute('aria-selected', isReg ? 'true' : 'false');
  }
  const nameGroup = document.getElementById('cloud-name-group');
  const heading = document.getElementById('cloud-auth-heading');
  const sub = document.getElementById('cloud-auth-subtitle');
  const submit = document.getElementById('cloud-auth-submit');
  const pw = document.getElementById('cloud-auth-password');
  const errEl = document.getElementById('cloud-auth-error');
  if (errEl) { errEl.style.display = 'none'; errEl.textContent = ''; }
  if (nameGroup) nameGroup.style.display = isReg ? '' : 'none';
  if (pw) pw.setAttribute('autocomplete', isReg ? 'new-password' : 'current-password');
  if (heading) heading.textContent = isReg
    ? (_cloudAuthState && !_cloudAuthState.has_users ? 'Create admin workspace account' : 'Create your LeadGen account')
    : 'Sign in to LeadGen';
  if (sub) sub.textContent = isReg
    ? (_cloudAuthState && !_cloudAuthState.has_users
      ? 'Set up the first administrator account for this cloud workspace.'
      : 'Create an account to access this LeadGen workspace.')
    : 'Access your LeadGen & outbound workspace, AI enrichment pipeline, and team inbox.';
  if (submit) submit.textContent = isReg ? 'Create account' : 'Sign in';
}

async function submitCloudAuth(event) {
  event.preventDefault();
  const errEl = document.getElementById('cloud-auth-error');
  const submit = document.getElementById('cloud-auth-submit');
  const email = (document.getElementById('cloud-auth-email')?.value || '').trim();
  const password = document.getElementById('cloud-auth-password')?.value || '';
  const name = (document.getElementById('cloud-auth-name')?.value || '').trim();
  if (errEl) { errEl.style.display = 'none'; errEl.textContent = ''; }
  if (submit) submit.disabled = true;
  try {
    const endpoint = _cloudAuthMode === 'register' ? '/api/auth/register' : '/api/auth/login';
    const payload = _cloudAuthMode === 'register' ? { email, password, name } : { email, password };
    const r = await authFetch(endpoint, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await r.json().catch(() => null);
    if (!r.ok || !data || !data.success) {
      if (errEl) {
        errEl.textContent = (data && data.message) || 'Authentication failed. Check your credentials.';
        errEl.style.display = 'block';
      }
      return;
    }
    if (data.token && typeof setAuthToken === 'function') setAuthToken(data.token);
    _cloudAuthState = { mode: 'cloud', authenticated: true, user: data.user, has_users: true, allow_signup: _cloudAuthState?.allow_signup ?? true };
    applyCloudUserUi(data.user);
    hideLock();
    if (window.location.pathname === '/login' || window.location.pathname === '/register') {
      try { history.replaceState(null, '', '/app'); } catch { /* ignore */ }
    }
    await bootWorkspaceData();
  } catch {
    if (errEl) {
      errEl.textContent = 'Could not reach the server. Please try again.';
      errEl.style.display = 'block';
    }
  } finally {
    if (submit) submit.disabled = false;
  }
}

function applyCloudUserUi(user, perms) {
  const bar = document.getElementById('cloud-user-bar');
  const accTab = document.getElementById('settings-account-tab');
  const role = (user && user.role) || 'member';
  const canAdmin = perms ? !!perms.can_admin : (role === 'admin');
  const canEdit = perms ? !!perms.can_edit : (role !== 'viewer');
  if (bar && user) {
    bar.style.display = 'flex';
    const nameEl = document.getElementById('cloud-user-name');
    const roleEl = document.getElementById('cloud-user-role');
    if (nameEl) nameEl.textContent = user.name || user.email || 'Account';
    if (roleEl) roleEl.textContent = role;
  }
  if (accTab && user) accTab.style.display = '';
  if (typeof document !== 'undefined' && document.body && document.body.dataset) {
    document.body.dataset.cloudMode = (_cloudAuthState && _cloudAuthState.mode === 'cloud') ? '1' : '0';
    document.body.dataset.cloudRole = role;
    document.body.dataset.canAdmin = canAdmin ? '1' : '0';
    document.body.dataset.canEdit = canEdit ? '1' : '0';
  }
  const accNameEl = document.getElementById('acc-display-name');
  if (accNameEl && user && user.name) accNameEl.value = user.name;
  const viewerPill = document.getElementById('topbar-viewer-pill');
  if (viewerPill) viewerPill.style.display = (user && !canEdit) ? '' : 'none';
  const teamCard = document.getElementById('settings-team-card');
  const isCloudMode = !!(_cloudAuthState && _cloudAuthState.mode === 'cloud');
  if (teamCard && isCloudMode) {
    teamCard.style.display = canAdmin ? '' : 'none';
  }
  const settingsSub = document.getElementById('settings-subtitle');
  if (settingsSub && isCloudMode) {
    settingsSub.textContent = 'API keys are stored securely in your workspace config and never exposed in browser responses.';
  }
}

async function logoutCloudSession() {
  try {
    await authFetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
  } catch { /* ignore */ }
  if (typeof clearAuthToken === 'function') clearAuthToken();
  window.location.href = '/login';
}

function openWelcomePage() {
  const url = (_cloudAuthState && _cloudAuthState.mode === 'cloud') ? '/welcome' : '/static/welcome.html';
  window.open(url, '_blank', 'noopener');
}

function hideLock() {
  _locked = false;
  const el = document.getElementById('lock-screen');
  if (el) el.style.display = 'none';
}

function unlockWithToken(event) {
  event.preventDefault();
  const input = document.getElementById('lock-token');
  const value = (input.value || '').trim();
  input.value = '';
  if (!setAuthToken(value)) {
    document.getElementById('lock-reason').textContent =
      'That doesn\'t look like a dashboard token. Copy it again from the link or data/dashboard-token.';
    return;
  }
  hideLock();
  loadCurrentTab();
  loadLeadGenStatus();
}

// Downloads go through the same authorised fetch and are handed to the
// browser as a local blob, so no download URL ever carries the token.
async function downloadCsv(path, filename, btn) {
  if (btn) btn.disabled = true;
  try {
    const r = await authFetch(path, { credentials: 'same-origin' });
    if (await lockIfRefused(r)) return;
    if (!r.ok) {
      if (!r.bodyUsed) {
        try {
          if (typeof r.text === 'function') await r.text();
          else if (r.body && typeof r.body.cancel === 'function') await r.body.cancel();
        } catch { /* ignore */ }
      }
      showToast('Export failed.', 'error');
      return;
    }
    const href = URL.createObjectURL(await r.blob());
    const a = document.createElement('a');
    a.href = href;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 10000);
  } catch {
    showToast('Export failed — is the dashboard still running?', 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

let _saasPromptResolver = null;

function _openSaasModal(opts) {
  const dlg = document.getElementById('saas-prompt-dialog');
  if (!dlg || typeof dlg.showModal !== 'function') {
    return Promise.resolve(opts && opts.hasInput ? null : true);
  }
  if (_saasPromptResolver) {
    try { _saasPromptResolver(null); } catch {}
    _saasPromptResolver = null;
  }
  const titleEl = document.getElementById('saas-prompt-title');
  const msgEl = document.getElementById('saas-prompt-message');
  const fieldEl = document.getElementById('saas-prompt-field');
  const labelEl = document.getElementById('saas-prompt-label');
  const inpEl = document.getElementById('saas-prompt-input');
  const okBtn = document.getElementById('saas-prompt-confirm');
  if (titleEl) titleEl.textContent = (opts && opts.title) || 'Confirm action';
  if (msgEl) msgEl.textContent = (opts && opts.message) || '';
  if (okBtn) {
    okBtn.textContent = (opts && opts.confirmLabel) || 'Confirm';
    okBtn.classList.toggle('btn-danger', !!(opts && opts.danger));
    okBtn.classList.toggle('btn-primary', !(opts && opts.danger));
  }
  if (fieldEl && inpEl) {
    if (opts && opts.hasInput) {
      fieldEl.style.display = 'block';
      if (labelEl) labelEl.textContent = opts.label || 'Value';
      inpEl.type = opts.inputType || 'text';
      inpEl.placeholder = opts.placeholder || '';
      inpEl.value = opts.defaultValue || '';
      inpEl.required = opts.required !== false;
    } else {
      fieldEl.style.display = 'none';
      inpEl.required = false;
      inpEl.value = '';
    }
  }
  dlg.oncancel = (e) => { e.preventDefault(); cancelSaasPrompt(); };
  return new Promise(resolve => {
    _saasPromptResolver = resolve;
    dlg.showModal();
    setTimeout(() => {
      if (opts && opts.hasInput && inpEl) inpEl.focus();
      else if (okBtn) okBtn.focus();
    }, 30);
  });
}

function saasConfirm(opts) {
  return _openSaasModal({ ...(opts || {}), hasInput: false }).then(v => v === true);
}

function saasPrompt(opts) {
  return _openSaasModal({ ...(opts || {}), hasInput: true }).then(v => (typeof v === 'string' ? v : null));
}

function submitSaasPrompt(event) {
  if (event && typeof event.preventDefault === 'function') event.preventDefault();
  const dlg = document.getElementById('saas-prompt-dialog');
  const fieldEl = document.getElementById('saas-prompt-field');
  const inpEl = document.getElementById('saas-prompt-input');
  const res = (fieldEl && fieldEl.style.display !== 'none') ? String((inpEl && inpEl.value) || '') : true;
  const resolve = _saasPromptResolver;
  _saasPromptResolver = null;
  if (dlg && dlg.open) dlg.close();
  if (resolve) resolve(res);
}

function cancelSaasPrompt() {
  const dlg = document.getElementById('saas-prompt-dialog');
  const resolve = _saasPromptResolver;
  _saasPromptResolver = null;
  if (dlg && dlg.open) dlg.close();
  if (resolve) resolve(null);
}

function showToast(msg, type = 'info') {
  const stack = document.getElementById('toast-stack') || document.body;
  if (stack && typeof stack.showPopover === 'function') {
    try {
      if (typeof stack.matches !== 'function' || !stack.matches(':popover-open')) stack.showPopover();
    } catch { /* ignore if disconnected or unsupported */ }
  }
  const kind = type || 'info';
  const t = document.createElement('div');
  t.className = 'toast ' + kind;
  if (typeof t.setAttribute === 'function') t.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  const glyph = kind === 'error' ? 'alert' : kind === 'success' ? 'check' : 'activity';
  t.innerHTML =
    '<svg class="icon toast-icon" aria-hidden="true"><use href="#i-' + glyph + '"/></svg>' +
    '<span class="toast-msg">' + escHtml(msg) + '</span>' +
    '<button type="button" class="toast-close" aria-label="Dismiss notification">&times;</button>';
  const closeBtn = typeof t.querySelector === 'function' ? t.querySelector('.toast-close') : null;
  if (closeBtn) closeBtn.onclick = () => t.remove();
  if (stack && typeof stack.appendChild === 'function') stack.appendChild(t);
  if (stack && stack.id === 'toast-stack' && stack.children && stack.children.length > 3) {
    stack.children[0].remove();
  }
  setTimeout(() => { if (typeof t.remove === 'function') t.remove(); }, 3200);
}

function toggleVisibility(inputId, btn) {
  const el = document.getElementById(inputId);
  if (!el) return;
  const show = el.type === 'password';
  el.type = show ? 'text' : 'password';
  const tog = btn || (el.parentElement && el.parentElement.querySelector('button[onclick*="toggleVisibility"]'));
  if (tog) {
    tog.textContent = show ? 'Hide' : 'Show';
    tog.setAttribute('aria-pressed', show ? 'true' : 'false');
    tog.setAttribute('aria-label', show ? 'Hide secret' : 'Show secret');
  }
}

// ── Tabs ──

const TAB_TITLES = {
  today: 'Today Analytics', company: 'Your Company & Offer', outbox: 'Outbox Queue',
  inboxes: 'Sender Inboxes', conversations: 'Unibox Replies', signals: 'Lead Signals',
  discover: 'Lead Finder', companies: 'Companies', prospects: 'Contacts',
  campaigns: 'Campaign Studio', enrichment: 'AI Enrichment', brain: 'AI Models',
  activity: 'Activity Log', usage: 'Cost & Usage', controls: 'Agent Loop',
  settings: 'Settings', help: 'Help & Docs',
};

function syncTopbar(id) {
  const crumb = document.getElementById('topbar-crumb');
  if (crumb) crumb.textContent = own(TAB_TITLES, id) || id;
}

function topbarQuickSearch(q) {
  const query = (q || '').trim();
  _contactQuery = query;
  _prospectsView = 'table';
  if (_apolloFacets) _apolloFacets.page = 1;
  goTab('prospects');
  const inp = document.getElementById('contact-search');
  if (inp && inp.value !== query) inp.value = query;
}

function toggleMobileNav(force) {
  const app = document.querySelector('.app');
  if (!app) return;
  const open = typeof force === 'boolean' ? force : !app.classList.contains('mobile-nav-open');
  app.classList.toggle('mobile-nav-open', open);
  const btn = document.getElementById('mobile-nav-btn');
  if (btn) {
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.setAttribute('aria-label', open ? 'Close navigation menu' : 'Open navigation menu');
    btn.innerHTML = open
      ? '<svg class="icon" aria-hidden="true"><use href="#i-close"/></svg><span>Close</span>'
      : '<svg class="icon" aria-hidden="true"><use href="#i-panel"/></svg><span>Menu</span>';
  }
}

function toggleSidebarRail() {
  const app = document.querySelector('.app');
  if (!app) return;
  const next = !app.classList.contains('rail-collapsed');
  app.classList.toggle('rail-collapsed', next);
  const btn = document.getElementById('sidebar-rail-btn');
  if (btn) {
    btn.setAttribute('aria-expanded', next ? 'false' : 'true');
    btn.setAttribute('aria-label', next ? 'Expand sidebar' : 'Collapse sidebar');
    btn.setAttribute('title', next ? 'Expand sidebar ([)' : 'Collapse sidebar ([)');
  }
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem('vr_rail_collapsed', next ? '1' : '0');
  } catch {}
}

(function restoreSidebarRail() {
  try {
    if (typeof localStorage === 'undefined' || !document.querySelector) return;
    if (localStorage.getItem('vr_rail_collapsed') === '1') {
      const app = document.querySelector('.app');
      if (app) app.classList.add('rail-collapsed');
      const btn = document.getElementById('sidebar-rail-btn');
      if (btn) {
        btn.setAttribute('aria-expanded', 'false');
        btn.setAttribute('aria-label', 'Expand sidebar');
      }
    }
  } catch {}
})();

function toggleNavGroup(btn) {
  const grp = btn && typeof btn.closest === 'function' ? btn.closest('.nav-group') : null;
  if (!grp) return;
  const nextCollapsed = !grp.classList.contains('collapsed');
  grp.classList.toggle('collapsed', nextCollapsed);
  if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-expanded', nextCollapsed ? 'false' : 'true');
  try {
    const key = typeof grp.getAttribute === 'function' ? grp.getAttribute('data-nav-group') : null;
    if (key && typeof localStorage !== 'undefined') {
      const saved = JSON.parse(localStorage.getItem('vr_nav_collapsed') || '{}');
      saved[key] = nextCollapsed;
      localStorage.setItem('vr_nav_collapsed', JSON.stringify(saved));
    }
  } catch {}
}

(function restoreNavGroups() {
  try {
    if (typeof localStorage === 'undefined' || !document.querySelectorAll) return;
    const saved = JSON.parse(localStorage.getItem('vr_nav_collapsed') || '{}');
    document.querySelectorAll('.nav-group[data-nav-group]').forEach(grp => {
      const key = typeof grp.getAttribute === 'function' ? grp.getAttribute('data-nav-group') : null;
      if (key && saved[key]) {
        grp.classList.add('collapsed');
        const btn = typeof grp.querySelector === 'function' ? grp.querySelector('.nav-group-toggle') : null;
        if (btn && typeof btn.setAttribute === 'function') btn.setAttribute('aria-expanded', 'false');
      }
    });
  } catch {}
})();

function showTab(id, btn, skipLoad) {
  currentTab = id;
  if (id !== 'discover' && typeof _discoverPoll !== 'undefined' && _discoverPoll) {
    clearInterval(_discoverPoll);
    _discoverPoll = null;
  }
  const apply = () => {
    currentTab = id;
    if (id === 'companies') companyDrill = false;
    document.querySelectorAll('.section').forEach(s => s.classList.remove('active'));
    document.querySelectorAll('nav .nav-items button').forEach(b => {
      b.classList.remove('active');
      b.removeAttribute('aria-current');
    });
    const sec = document.getElementById(id);
    if (sec) sec.classList.add('active');
    const activeBtn = btn || Array.from(document.querySelectorAll('nav .nav-items button'))
      .find(b => (b.dataset && b.dataset.tab === id) || (b.getAttribute('onclick') || '').includes("'" + id + "'"));
    if (activeBtn) {
      activeBtn.classList.add('active');
      activeBtn.setAttribute('aria-current', 'page');
      const grp = typeof activeBtn.closest === 'function' ? activeBtn.closest('.nav-group') : null;
      if (grp && grp.classList && grp.classList.contains('collapsed')) {
        grp.classList.remove('collapsed');
        const tog = grp.querySelector('.nav-group-toggle');
        if (tog) tog.setAttribute('aria-expanded', 'true');
      }
    }
    syncTopbar(id);
    if (!skipLoad && typeof history !== 'undefined' && history.replaceState &&
        (!window.location.hash || !window.location.hash.startsWith('#token='))) {
      try { history.replaceState(null, '', '#' + id); } catch { /* ignore */ }
    }
    if (typeof toggleMobileNav === 'function') toggleMobileNav(false);
    if (!skipLoad && typeof window.scrollTo === 'function') window.scrollTo(0, 0);
  };
  const finishLoad = () => { if (!skipLoad) loadCurrentTab(); };
  const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!skipLoad && typeof document.startViewTransition === 'function' && !reduced) {
    try {
      const vt = document.startViewTransition(apply);
      if (vt && vt.updateCallbackDone && typeof vt.updateCallbackDone.then === 'function') {
        vt.updateCallbackDone.then(finishLoad, finishLoad);
      } else {
        finishLoad();
      }
      return;
    } catch { apply(); }
  } else {
    apply();
  }
  finishLoad();
}

function goToTab(id) { showTab(id, null); }

const CMDK_ITEMS = [
  { group: 'Outreach', label: 'Today Dashboard', meta: 'Overview', icon: 'today', run: () => goTab('today') },
  { group: 'Outreach', label: 'Outbox Queue', meta: 'Approve & send', icon: 'outbox', run: () => goTab('outbox') },
  { group: 'Outreach', label: 'Conversations Unibox', meta: 'Replies', icon: 'conversations', run: () => goTab('conversations') },
  { group: 'Outreach', label: 'Campaigns', meta: 'Sequences', icon: 'campaigns', run: () => goTab('campaigns') },
  { group: 'Prospecting & CRM', label: 'Discover', meta: 'Lead Finder', icon: 'discover', run: () => goTab('discover') },
  { group: 'Prospecting & CRM', label: 'Companies', meta: 'Accounts', icon: 'companies', run: () => goTab('companies') },
  { group: 'Prospecting & CRM', label: 'Contacts', meta: 'Prospects', icon: 'contacts', run: () => goTab('prospects') },
  { group: 'Prospecting & CRM', label: 'Signals', meta: 'Intent rules', icon: 'signals', run: () => goTab('signals') },
  { group: 'Prospecting & CRM', label: 'AI Enrichment', meta: 'Clay columns', icon: 'enrichment', run: () => goTab('enrichment') },
  { group: 'Infrastructure & AI', label: 'Sender Inboxes', meta: 'Mailboxes', icon: 'inboxes', run: () => goTab('inboxes') },
  { group: 'Infrastructure & AI', label: 'AI Models', meta: 'LLM routing', icon: 'brain', run: () => goTab('brain') },
  { group: 'Infrastructure & AI', label: 'Agent Loop', meta: 'Runner', icon: 'controls', run: () => goTab('controls') },
  { group: 'Infrastructure & AI', label: 'Activity Log', meta: 'Events', icon: 'activity', run: () => goTab('activity') },
  { group: 'Infrastructure & AI', label: 'Cost & Usage', meta: 'Spend', icon: 'usage', run: () => goTab('usage') },
  { group: 'Workspace', label: 'Your Company & Offer', meta: 'ICP & Messaging', icon: 'company', run: () => goTab('company') },
  { group: 'Workspace', label: 'Settings', meta: 'SMTP, Keys, DNS', icon: 'settings', run: () => goTab('settings') },
  { group: 'Workspace', label: 'Help & Docs', meta: 'Guide', icon: 'help', run: () => goTab('help') },
  { group: 'Quick Actions', label: 'New Campaign Sequence', meta: 'Create', icon: 'plus', run: () => { goTab('campaigns'); setTimeout(() => openCampaignBuilderModal(), 90); } },
  { group: 'Quick Actions', label: 'Send Test Email', meta: 'Resend / SMTP', icon: 'message', run: () => openTestSendModal() },
  { group: 'Quick Actions', label: 'Toggle Dark / Light Theme', meta: 'Appearance', icon: 'moon', run: () => toggleOledTheme() },
];
let _cmdkFiltered = [];
let _cmdkActiveIdx = 0;

function openCmdk(initialQuery) {
  const dlg = document.getElementById('cmdk-dialog');
  const inp = document.getElementById('cmdk-input');
  if (!dlg || typeof dlg.showModal !== 'function') return;
  if (inp) inp.value = initialQuery || '';
  _cmdkActiveIdx = 0;
  renderCmdkList(initialQuery || '');
  if (!dlg.open) dlg.showModal();
  if (inp) setTimeout(() => inp.focus(), 20);
}

function closeCmdk() {
  const dlg = document.getElementById('cmdk-dialog');
  if (dlg && dlg.open && typeof dlg.close === 'function') dlg.close();
}

function renderCmdkList(query) {
  const list = document.getElementById('cmdk-list');
  if (!list) return;
  const q = String(query || '').trim().toLowerCase();
  const base = q
    ? CMDK_ITEMS.filter(it => (it.label + ' ' + it.group + ' ' + it.meta).toLowerCase().includes(q))
    : CMDK_ITEMS;
  const rows = base.slice();
  if (q) {
    rows.push({
      group: 'Search',
      label: 'Search Contacts matching "' + query.trim() + '"',
      meta: 'Enter',
      icon: 'contacts',
      run: () => topbarQuickSearch(query.trim()),
    });
  }
  _cmdkFiltered = rows;
  _cmdkActiveIdx = Math.max(0, Math.min(_cmdkActiveIdx, rows.length - 1));
  if (!rows.length) {
    list.innerHTML = '<div class="cmdk-empty">No matching pages or actions.</div>';
    return;
  }
  let lastGroup = '';
  list.innerHTML = rows.map((it, idx) => {
    const hdr = it.group !== lastGroup ? '<div class="cmdk-group">' + escHtml(it.group) + '</div>' : '';
    lastGroup = it.group;
    return hdr +
      '<button type="button" class="cmdk-item" role="option" data-cmdk-idx="' + idx +
      '" aria-selected="' + (idx === _cmdkActiveIdx ? 'true' : 'false') + '" onclick="runCmdkIdx(' + idx + ')">' +
        '<span class="cmdk-item-l">' + icon(it.icon) + '<span>' + escHtml(it.label) + '</span></span>' +
        '<span class="cmdk-item-meta">' + escHtml(it.meta) + '</span>' +
      '</button>';
  }).join('');
}

function runCmdkIdx(idx) {
  const item = _cmdkFiltered[idx];
  closeCmdk();
  if (item && typeof item.run === 'function') item.run();
}

(function wireCmdk() {
  if (typeof document.addEventListener !== 'function') return;
  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && String(e.key || '').toLowerCase() === 'k') {
      e.preventDefault();
      openCmdk();
      return;
    }
    if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key === '[') {
      const t = e.target;
      const tag = t && t.tagName ? t.tagName.toLowerCase() : '';
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || (t && t.isContentEditable)) return;
      if (window.innerWidth > 1000 && typeof toggleSidebarRail === 'function') {
        e.preventDefault();
        toggleSidebarRail();
      }
    }
  });
  const dlg = document.getElementById('cmdk-dialog');
  const inp = document.getElementById('cmdk-input');
  if (dlg) {
    dlg.addEventListener('click', e => { if (e.target === dlg) closeCmdk(); });
  }
  if (inp) {
    inp.addEventListener('input', () => { _cmdkActiveIdx = 0; renderCmdkList(inp.value); });
    inp.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (!_cmdkFiltered.length) return;
        _cmdkActiveIdx = Math.min(_cmdkFiltered.length - 1, _cmdkActiveIdx + 1);
        renderCmdkList(inp.value);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (!_cmdkFiltered.length) return;
        _cmdkActiveIdx = Math.max(0, _cmdkActiveIdx - 1);
        renderCmdkList(inp.value);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        runCmdkIdx(_cmdkActiveIdx);
      }
    });
  }
})();

(function wireUiTooltips() {
  if (typeof document.addEventListener !== 'function') return;
  let activeEl = null;
  const show = (target) => {
    const tip = document.getElementById('ui-tooltip');
    const text = target && typeof target.getAttribute === 'function' ? target.getAttribute('data-tip') : '';
    if (!tip || !text || typeof target.getBoundingClientRect !== 'function') return;
    activeEl = target;
    tip.textContent = text;
    tip.classList.add('open');
    tip.setAttribute('aria-hidden', 'false');
    const r = target.getBoundingClientRect();
    const tr = tip.getBoundingClientRect();
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    const x = Math.max(8, Math.min(vw - tr.width - 8, r.left + r.width / 2 - tr.width / 2));
    const aboveY = r.top - tr.height - 6;
    const y = aboveY >= 8 ? aboveY : Math.min(vh - tr.height - 8, r.bottom + 6);
    tip.style.left = Math.round(x) + 'px';
    tip.style.top = Math.round(y) + 'px';
  };
  const hide = () => {
    const tip = document.getElementById('ui-tooltip');
    if (tip) { tip.classList.remove('open'); tip.setAttribute('aria-hidden', 'true'); }
    activeEl = null;
  };
  document.addEventListener('mouseover', e => {
    const t = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-tip]') : null;
    if (t) show(t); else if (activeEl) hide();
  }, { passive: true });
  document.addEventListener('focusin', e => {
    const t = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-tip]') : null;
    if (t) show(t);
  });
  document.addEventListener('focusout', () => hide());
})();

let _asciiTimer = null;
let _asciiIdx = 0;
const _ASCII_FRAMES = ['|', '/', '-', '\\'];

function updateAsciiTelemetry(runningNow) {
  const stateEl = document.getElementById('ascii-state');
  const barsEl = document.getElementById('ascii-bars');
  const spinEl = document.getElementById('ascii-spinner');
  if (!stateEl || !barsEl) return;
  const stats = typeof _todayStats === 'object' && _todayStats ? _todayStats : {};
  const busy = !!(runningNow || _todayLoopRunning);
  stateEl.textContent = busy ? 'Loop active' : 'Pipeline ready';
  const co = Number(stats.companies_total ?? stats.companies ?? 0) || 0;
  const pr = Number(stats.prospects_total ?? stats.prospects ?? 0) || 0;
  const ob = Number(stats.outbox_pending ?? 0) || 0;
  const parts = [
    co + (co === 1 ? ' company' : ' companies'),
    pr + (pr === 1 ? ' contact' : ' contacts'),
  ];
  if (ob > 0) parts.push(ob + ' queued');
  barsEl.textContent = (busy ? 'Active: ' : '') + parts.join(', ');
  if (spinEl) {
    if (busy && !_asciiTimer) {
      _asciiTimer = setInterval(() => {
        _asciiIdx = (_asciiIdx + 1) % _ASCII_FRAMES.length;
        spinEl.textContent = _ASCII_FRAMES[_asciiIdx];
      }, 180);
    } else if (!busy) {
      if (_asciiTimer) { clearInterval(_asciiTimer); _asciiTimer = null; }
      spinEl.textContent = '';
    }
  }
}

(function wireSpecularDepth() {
  if (typeof document.addEventListener !== 'function') return;
  document.addEventListener('pointermove', (e) => {
    const t = e.target && typeof e.target.closest === 'function'
      ? e.target.closest('.kpi, .stat-card, .prov-card, .preset-card') : null;
    if (!t || typeof t.getBoundingClientRect !== 'function') return;
    const r = t.getBoundingClientRect();
    if (!r.width || !r.height) return;
    t.style.setProperty('--mx', Math.round(((e.clientX - r.left) / r.width) * 100) + '%');
    t.style.setProperty('--my', Math.round(((e.clientY - r.top) / r.height) * 100) + '%');
  }, { passive: true });
})();

// The container each tab refills, painted with loadingState() while its
// fetch is in flight. Controls and Help are static; Today's smaller cards
// keep their last numbers on a failed read (the queue says why).
const TAB_LOADING = {
  today: ['today-queue', 'live-status'],
  signals: ['signals-groups'],
  discover: ['discover-providers'],
  companies: ['companies-list'],
  prospects: ['prospects-table'],
  campaigns: ['campaigns-list'],
  outbox: ['outbox-desk', 'outbox-list'],
  conversations: ['conversations-list'],
  activity: ['activity-list'],
  brain: ['brain-chain-container', 'brain-roles-grid'],
  enrichment: ['clay-column-list'],
  inboxes: ['inboxes-list'],
  usage: ['usage-stats'],
  settings: ['sending-mode-card', 'cw-watches'],
  company: ['company-body'],
};

function showTabLoading(id) {
  // A drilled-in company view isn't reloaded on tab entry; don't wipe it.
  if (id === 'companies' && companyDrill) return;
  for (const cid of own(TAB_LOADING, id) || []) {
    const el = document.getElementById(cid);
    if (el) el.innerHTML = loadingState();
  }
}

function loadCurrentTab() {
  showTabLoading(currentTab);
  switch (currentTab) {
    case 'today': loadLiveStatus(); loadRenameNotice(); loadToday(); loadTrend(); loadFunnel(); loadTodayInsights(); loadSetupStatus(); loadTodayResendCard(); loadRuns(); loadTodayActivity(); break;
    case 'signals': loadSignals(); break;
    case 'discover': loadDiscoverProviders(); break;
    case 'companies': if (!companyDrill) loadCompanies(); break;
    case 'prospects': loadProspects(); break;
    case 'campaigns': loadCampaigns(); break;
    case 'outbox': loadOutbox(); break;
    case 'conversations': loadConversations(); break;
    case 'activity': loadActivity(); break;
    case 'brain': loadBrainStudio(); break;
    case 'enrichment': loadEnrichment(); break;
    case 'inboxes': loadInboxes(); break;
    case 'usage': loadUsage(); break;
    case 'settings': loadSettings(); loadSendingModeCard(); loadCompetitorWatch(); break;
    case 'company': loadCompany(); break;
    case 'controls': loadLeadGenStatus(); loadLogs(); break;
  }
}

// ── Today: what needs a human ──

async function loadToday() {
  const data = await api('/api/today');
  const el = document.getElementById('today-queue');
  if (!data) { el.innerHTML = offlineState(); return; }
  if (data.error) {
    // A failed check must never read as "Nothing needs you".
    el.innerHTML = emptyState(icon('alert'), 'Couldn\'t check what needs you',
      'The dashboard hit an error reading LeadGen\'s data: ' + escHtml(data.error));
    return;
  }

  navCount('nav-today', (data.items || []).filter(i => i.tone !== 'good').length);
  navCount('nav-outbox', (data.stats || {}).outbox_pending || 0);
  navCount('nav-signals', (data.stats || {}).signals_proposed || 0);
  navCount('nav-conversations', (data.stats || {}).needs_human || 0);
  _todayStats = data.stats || {};
  renderFigures(_todayStats);
  renderTodayAgentic(data.agentic || null);
  renderTodayWorkflowGuide(_todayStats, data.items || []);
  updateAsciiTelemetry(!!(data.agentic && data.agentic.running));

  const items = data.items || [];
  if (!items.length) {
    el.innerHTML = '<div class="queue-clear">' +
      '<div class="queue-icon">' + icon('check') + '</div><div>' +
      '<div class="qtitle">Nothing needs you</div>' +
      '<div class="qdetail">LeadGen has everything it needs. Anything that requires a ' +
      'decision — an email to approve, a signal to confirm — shows up here.</div>' +
      '</div></div>';
    return;
  }

  const tabGlyph = {settings: 'settings', signals: 'signals', outbox: 'outbox', campaigns: 'campaigns', discover: 'discover', company: 'company', inboxes: 'inboxes'};
  const glyph = {bad: 'alert', warn: 'flag', good: 'check'};
  el.innerHTML = '<div class="queue">' + items.map(it => {
    const tone = escHtml(it.tone || 'warn');
    const iconName = tabGlyph[it.tab] || glyph[it.tone] || 'flag';
    const href = safeHref(it.url);
    const linkBtn = href
      ? '<a class="btn btn-primary btn-sm" href="' + href + '" target="_blank" rel="noopener noreferrer">' +
          escHtml(it.url_label || 'Open') + '</a>'
      : '';
    return '<div class="queue-item ' + tone + '">' +
      '<div class="queue-icon">' + icon(iconName) + '</div>' +
      '<div class="qtext">' +
        '<div class="qtitle">' + escHtml(it.title) + '</div>' +
        '<div class="qdetail">' + escHtml(it.detail) + '</div>' +
      '</div>' +
      linkBtn +
      '<button class="btn btn-secondary btn-sm" onclick="goTab(' + jsq(it.tab) + ')">' +
        escHtml(it.action) + '</button>' +
    '</div>';
  }).join('') + '</div>';
}

// ── Live status: the "what's happening?" answer, kept on screen ──

async function loadLiveStatus() {
  const el = document.getElementById('live-status');
  if (!el) return;
  const d = await api('/api/live-status');
  if (!d || !Array.isArray(d.steps)) {
    // Keep the last good numbers on screen, but never let them pass for live.
    const flag = el.querySelector('.live-flag');
    if (flag) flag.textContent = "Can't reach LeadGen right now — numbers below may be old.";
    else el.innerHTML = '<p class="muted live-flag">Can\'t reach LeadGen right now. ' +
      'Is the dashboard window still open?</p>';
    return;
  }
  const glyph = {done: icon('check'), running: '<span class="live-dot" aria-hidden="true"></span>', partial: '', waiting: ''};
  const fill = {done: 'var(--good)', running: 'var(--accent)', partial: 'var(--accent)', waiting: 'var(--line-strong)'};
  const rows = d.steps.map(s => {
    const st = Object.prototype.hasOwnProperty.call(glyph, s.state) ? s.state : 'waiting';
    const pct = s.total ? Math.min(100, Math.round(100 * s.done / s.total)) : 0;
    const bar = s.total
      ? '<div class="bar"><span style="width:' + pct + '%;background:' + fill[st] + '"></span></div>'
      : '';
    return '<div class="step">' +
      '<span class="step-icon ' + st + '">' + glyph[st] + '</span>' +
      '<span class="step-label">' + escHtml(s.label) + '</span>' +
      '<span class="step-detail">' + escHtml(s.detail) + '</span>' + bar +
    '</div>';
  }).join('');
  const jobName = r => r.stage === 'profile' ? 'Reading websites'
    : r.stage === 'discover' ? 'Searching for businesses (' + (r.provider || '') + ')'
    : String(r.stage || 'Job');
  const running = d.running || [];
  const runningHtml = running.length
    ? running.map(r => '<span class="live-now"><span class="live-dot" aria-hidden="true"></span>' + escHtml(jobName(r)) +
        ' · ' + r.elapsed_min + ' min' + (r.eta_text ? ' · ' + escHtml(r.eta_text) : '') + '</span>').join('')
    : '<span class="live-now">Nothing running right now</span>';
  const stoppedHtml = (d.stopped || []).length
    ? '<div class="banner bad" style="margin:8px 0 0">' + icon('alert') + '<p style="color:inherit">' +
      (d.stopped || []).map(r => escHtml(jobName(r))).join(', ') + ' stopped before finishing.</p></div>'
    : '';
  el.innerHTML =
    '<div class="live-head">' + runningHtml +
      '<span class="setup-pct">Cost so far $' + Number(d.cost_usd || 0).toFixed(2) + '</span></div>' +
    stoppedHtml +
    '<div class="steps">' + rows + '</div>' +
    (d.next ? '<div class="live-next">' + icon('arrow') + '<span><b>Next:</b> ' + escHtml(d.next) + '</span>' +
      (d.next_tab ? '<button class="btn btn-secondary btn-sm" onclick="goTab(' + jsq(d.next_tab) + ')">Go</button>' : '') +
      '</div>' : '') +
    '<div class="live-flag">Updated ' + new Date().toLocaleTimeString() + ' (refreshes every 10s)</div>';
}

// KPI cards. Totals come from /api/today; the 14-day bars from /api/trend.
function renderFigures(stats) {
  const el = document.getElementById('today-kpis');
  if (!el) return;
  const t = _trend || {};
  const sum = a => (a || []).reduce((x, y) => x + (Number(y) || 0), 0);
  const last7 = a => sum((a || []).slice(-7));
  const card = (label, value, spark, note) =>
    '<div class="kpi"><div class="kpi-label">' + label + '</div>' +
    '<div class="kpi-main"><span class="kpi-value' + (value ? '' : ' zero') + '">' + value + '</span>' + spark + '</div>' +
    '<span class="kpi-note">' + note + '</span></div>';

  // Instantly sends from its own servers, so the Outbox never sees them.
  const sent = stats.email_provider === 'instantly'
    ? card('Emails sent', '&mdash;', '', 'Instantly tracks sends')
    : card('Emails sent', sum(t.sent), sparkBars(t.sent, 'Emails sent per day, last 14 days', t.days),
           'Last 14 days, <b>' + (stats.outbox_approved || 0) + '</b> scheduled');
  const waiting = (stats.outbox_pending || 0) + (stats.needs_human || 0);
  const waitNote = [
    stats.outbox_pending ? stats.outbox_pending + ' to approve' : '',
    stats.needs_human ? stats.needs_human + ' handed to you' : '',
  ].filter(Boolean).join(', ') || 'nothing to approve';
  const facts = document.getElementById('today-facts');
  if (facts) facts.innerHTML =
    '<span><b>' + (stats.companies || 0) + '</b> companies</span>' +
    '<span><b>' + (stats.unprofiled || 0) + '</b> sites not read yet</span>' +
    '<span><b>' + (stats.signals_confirmed || 0) + '</b> signals on</span>';

  el.innerHTML = '<div class="kpis">' +
    card('Contacts found', stats.prospects || 0, sparkBars(t.found, 'Contacts found per day, last 14 days', t.days),
         '<b>+' + last7(t.found) + '</b> this week') +
    sent +
    card('Conversations', stats.open_conversations || 0, sparkBars(t.replies, 'New replies per day, last 14 days', t.days),
         '<b>' + sum(t.replies) + '</b> new in 14 days') +
    card('Waiting on you', waiting, '', waitNote) +
  '</div>';
}

let _todayStats = {};
let _trend = null;

async function loadTrend() {
  const t = await api('/api/trend?days=14&tz=' + -new Date().getTimezoneOffset());
  if (t && Array.isArray(t.days)) { _trend = t; renderFigures(_todayStats); }
}

// Contacts by stage: one bar, one legend, from /api/stats.
async function loadFunnel() {
  const el = document.getElementById('today-figures');
  if (!el) return;
  const data = await api('/api/stats');
  if (!data) return;  // offline: keep the last numbers; Today's queue says so
  if (data.error) { el.innerHTML = '<p class="muted" style="font-size:13px">Couldn\'t read the pipeline.</p>'; return; }
  const total = (data.prospects || {}).total || 0;
  const pipe = data.pipeline || {};
  const stages = [
    ['To write', pipe.to_write || 0, 'c-accent-soft'],
    ['Contacted', pipe.contacted || 0, 'c-accent'],
    ['Replied', pipe.replied || 0, 'c-active'],
    ['Interested', pipe.interested || 0, 'c-good'],
    ['Ready to meet', pipe.ready_to_meet || 0, 'c-note'],
    ['Closed out', pipe.closed_out || 0, 'c-idle'],
  ];
  if (!total) {
    el.innerHTML = '<p class="muted" style="font-size:13px">No contacts yet. Scout adds them as it finds people.</p>';
    return;
  }
  el.innerHTML =
    '<div class="funnel-bar" role="group" aria-label="Contacts by stage">' +
      stages.filter(s => s[1] > 0).map(s =>
        '<span class="seg ' + s[2] + '" role="img" tabindex="0" style="flex:' + s[1] + '" data-tip="' +
        escHtml(s[0] + ': ' + s[1] + ' (' + Math.round(100 * s[1] / total) + '%)') +
        '" aria-label="' + escHtml(s[0] + ': ' + s[1]) + '"></span>').join('') +
    '</div>' +
    '<div class="legend-rows">' + stages.map(s =>
      '<div class="legend-row"><span class="legend-key"><i class="' + s[2] + '"></i>' + s[0] + '</span>' +
      '<span class="legend-val">' + s[1] + '</span>' +
      '<span class="legend-pct">' + Math.round(100 * s[1] / total) + '%</span></div>'
    ).join('') + '</div>';
}

async function loadTodayActivity() {
  const el = document.getElementById('today-activity');
  if (!el) return;
  const data = await api('/api/activity');
  if (!Array.isArray(data)) return;  // offline: Today's queue says so
  // Heartbeats are noise here; the Activity tab keeps them.
  const shown = data.filter(a => a.agent !== 'main').slice(0, 8);
  if (!shown.length) {
    el.innerHTML = '<p class="muted" style="font-size:13px">' +
      'Nothing yet. Every action LeadGen takes shows up here.</p>';
    return;
  }
  el.innerHTML = '<div class="timeline">' + shown.map(a =>
    '<div class="tl-item">' +
      '<span class="tl-time">' + relTime(a.created_at) + '</span>' +
      '<span class="tl-icon">' + icon(own(AGENT_ICONS, a.agent) || 'activity') + '</span>' +
      '<span class="tl-text">' + actionText(a) + '</span>' +
      '<span class="tl-agent">' + escHtml(a.agent) + '</span>' +
    '</div>').join('') + '</div>';
}

function renderTodayWorkflowGuide(stats, items) {
  const guide = document.getElementById('today-workflow-guide');
  if (!guide) return;
  const st = stats || {};
  const needsSetup = (items || []).some(it => String(it.title || '').toLowerCase().includes('placeholder') || String(it.title || '').toLowerCase().includes('company'));
  const cos = Number(st.companies || 0);
  const pros = Number(st.prospects || 0);
  const camps = Number(st.campaigns || 0);
  const pending = Number(st.outbox_pending || 0);
  const approved = Number(st.outbox_approved || 0);
  const pill = (n, tab, title, meta, state) => {
    const isDone = state === true || state === 'done';
    const isAttn = state === 'attention';
    const cls = isDone ? ' done' : (isAttn ? ' attention' : '');
    return '<button type="button" class="fg-pill' + cls + '" onclick="goTab(' + jsq(tab) + ')">' +
      '<span class="step-n">' + (isDone ? '&#10003;' : n) + '</span>' +
      '<span>' + title + '</span>' +
      (meta ? '<span class="fg-meta">' + escHtml(meta) + '</span>' : '') +
    '</button>';
  };
  guide.innerHTML =
    '<span><b>Outreach Workflow:</b></span>' +
    pill(1, 'company', 'Offer &amp; ICP', needsSetup ? 'Setup' : 'Ready', !needsSetup) +
    pill(2, 'discover', 'Discover Leads', cos + ' co', cos > 0) +
    pill(3, 'prospects', 'Tag &amp; Edit Contacts', pros + ' contacts', pros > 0) +
    pill(4, 'campaigns', 'A/B Campaigns', camps + ' seq', camps > 0) +
    pill(5, 'outbox', 'Preview &amp; Approve', pending + ' waiting', pending > 0 ? 'attention' : (camps > 0 && approved > 0));
}

function navCount(id, n) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = n > 0 ? n : '';
  el.className = 'nav-count' + (n > 0 ? ' on' : '');
}

// Jump to a tab from a link that isn't itself a nav button.
function goTab(id, skipLoad) {
  const btns = [...document.querySelectorAll('nav .nav-items button')];
  const btn = btns.find(b => (b.getAttribute('onclick') || '').includes("'" + id + "'"));
  showTab(id, btn, skipLoad);
}

async function loadRuns() {
  const el = document.getElementById('today-runs');
  const block = document.getElementById('today-runs-block');
  if (!el) return;
  const runs = await api('/api/runs');
  if (!Array.isArray(runs) || !runs.length) {
    if (block) block.style.display = 'none';
    el.innerHTML = '';
    return;
  }
  if (block) block.style.display = '';
  el.innerHTML = '<div class="runs">' + runs.slice(0, 5).map(r =>
    '<div class="run">' +
      '<span class="name">' + escHtml(r.stage) + '</span>' + badge(r.status) +
      '<span class="when">' + relTime(r.started_at) + '</span>' +
      '<span class="stats">' + (r.records || 0) + ' records · ' +
        (r.cost_usd ? '$' + Number(r.cost_usd).toFixed(4) : 'free') + '</span>' +
    '</div>').join('') + '</div>';
}

// ── Setup checklist (lives on Today, and disappears once it's done) ──

// Shown once after an upgrade from Harvey moved this install's files.
async function loadRenameNotice() {
  const el = document.getElementById('today-renamed');
  if (!el) return;
  const data = await api('/api/rename-notice');
  if (!data || !data.show) { el.innerHTML = ''; return; }
  el.innerHTML =
    '<div class="card rename-card">' +
      '<div><h3>Workspace Upgraded to LeadGen</h3>' +
        '<p class="muted">Your settings, database, and credentials migrated cleanly. ' +
        'Use the <code>leadgen</code> CLI or this workspace from here on.</p></div>' +
      '<div class="rename-actions">' +
        '<button class="btn btn-secondary" onclick="dismissRenameNotice()">Got it</button>' +
      '</div></div>';
}

async function dismissRenameNotice() {
  const el = document.getElementById('today-renamed');
  const prev = el ? el.innerHTML : '';
  if (el) el.innerHTML = '';
  const data = await api('/api/rename-notice/dismiss', {method: 'POST'});
  if (!data || !data.success) {
    if (el) el.innerHTML = prev;
    showToast(failMsg(data, 'Could not dismiss notice.'), 'error');
  }
}

let _todaySetupManual = false;
function toggleTodaySetupDrawer(forceOpen) {
  const lp = document.getElementById('today-launchpad');
  const btn = document.getElementById('today-setup-toggle');
  if (!lp || !btn) return;
  const open = typeof forceOpen === 'boolean' ? forceOpen : lp.classList.contains('subview-hidden');
  if (typeof forceOpen !== 'boolean') _todaySetupManual = true;
  lp.classList.toggle('subview-hidden', !open);
  if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-expanded', open ? 'true' : 'false');
}

function updateTodaySetupSummary() {
  const sum = document.getElementById('today-setup-summary');
  const badge = document.getElementById('dash-resend-badge');
  const pctEl = document.querySelector('#today-setup .setup-pct');
  if (!sum) return;
  const parts = [];
  if (badge && badge.textContent) parts.push(badge.textContent.trim());
  if (pctEl && pctEl.textContent) parts.push(pctEl.textContent.trim());
  else if (document.querySelector('#today-setup .t-good')) parts.push('Setup 100% Ready');
  if (parts.length) sum.textContent = parts.join(' — ');
}

async function loadTodayResendCard() {
  const badgeEl = document.getElementById('dash-resend-badge');
  const topPill = document.getElementById('topbar-mailer-pill');
  const keyEl = document.getElementById('dash-resend-key');
  const fromEl = document.getElementById('dash-resend-from');
  if (!badgeEl && !topPill) return;
  try {
    const data = await api('/api/settings');
    if (!data) {
      if (badgeEl) { badgeEl.className = 'badge t-waiting'; badgeEl.textContent = 'Unavailable'; }
      if (topPill) { topPill.className = 'badge t-waiting'; topPill.textContent = 'Mailer: Offline'; }
      return;
    }
    const isSmtp = data.provider === 'smtp';
    const hasResend = isSmtp && (data.smtp_host || '').toLowerCase().includes('resend.com') && data.smtp_password_set;
    if (hasResend) {
      if (badgeEl) { badgeEl.className = 'badge t-good'; badgeEl.textContent = 'Resend Ready (' + (data.smtp_from || 'verified domain') + ')'; }
      if (topPill) { topPill.className = 'badge t-good'; topPill.textContent = 'Mailer: Resend SMTP'; }
    } else if (isSmtp && data.smtp_password_set) {
      if (badgeEl) { badgeEl.className = 'badge t-good'; badgeEl.textContent = 'SMTP Active (' + (data.smtp_host || 'configured') + ')'; }
      if (topPill) { topPill.className = 'badge t-good'; topPill.textContent = 'Mailer: SMTP Active'; }
    } else {
      if (badgeEl) { badgeEl.className = 'badge t-waiting'; badgeEl.textContent = 'Active: ' + (data.provider || 'gmail') + ' · Needs Setup'; }
      if (topPill) { topPill.className = 'badge t-waiting'; topPill.textContent = 'Mailer: ' + (data.provider || 'gmail') + ' (Setup)'; }
    }
    if (fromEl && !fromEl.value) {
      fromEl.value = data.smtp_from || 'onboarding@resend.dev';
    }
    if (keyEl) {
      keyEl.placeholder = data.smtp_password_set ? 'Saved in .env — enter new key to replace' : 're_... (paste your Resend API key)';
    }
    updateTodaySetupSummary();
  } catch (_) {
    if (badgeEl) { badgeEl.className = 'badge t-waiting'; badgeEl.textContent = 'Unavailable'; }
    if (topPill) { topPill.className = 'badge t-waiting'; topPill.textContent = 'Mailer: Offline'; }
  }
}

function fillDashboardResendSandbox() {
  const fromEl = document.getElementById('dash-resend-from');
  const keyEl = document.getElementById('dash-resend-key');
  if (fromEl) fromEl.value = 'onboarding@resend.dev';
  if (keyEl && !keyEl.value) keyEl.focus();
  showToast('Sandbox sender set to onboarding@resend.dev.', 'info');
}

async function connectResendFromDashboard(btn) {
  const keyEl = document.getElementById('dash-resend-key');
  const fromEl = document.getElementById('dash-resend-from');
  const resEl = document.getElementById('dash-resend-result');
  const apiKey = (keyEl?.value || '').trim();
  const fromAddr = (fromEl?.value || '').trim() || 'onboarding@resend.dev';

  if (btn) btn.disabled = true;
  if (resEl) resEl.innerHTML = '<span class="muted">Saving Resend SMTP, activating provider &amp; testing connection…</span>';
  try {
    const envPayload = {
      SMTP_HOST: 'smtp.resend.com',
      SMTP_PORT: '587',
      SMTP_USERNAME: 'resend',
      SMTP_FROM: fromAddr,
    };
    if (apiKey) envPayload.SMTP_PASSWORD = apiKey;

    const saved = await api('/api/settings/env', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(envPayload),
    });
    if (!saved || !saved.success) {
      const err = failMsg(saved, 'Could not save Resend settings.');
      if (resEl) resEl.innerHTML = '<span class="email-tag invalid">' + escHtml(err) + '</span>';
      showToast(err, 'error');
      return;
    }

    const provRes = await api('/api/settings/email-provider', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'smtp' }),
    });
    if (provRes && provRes.success === false) {
      showToast(failMsg(provRes, 'Could not switch email provider to SMTP.'), 'error');
      return;
    }

    const testRes = await api('/api/settings/test-smtp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        smtp_host: 'smtp.resend.com',
        smtp_port: '587',
        smtp_username: 'resend',
        smtp_password: apiKey,
      }),
    });
    const ok = !!(testRes && testRes.success);
    const msg = (testRes && testRes.message) || (ok ? 'Resend SMTP connected!' : 'Enter a valid Resend API key first.');
    if (resEl) {
      resEl.innerHTML = '<span class="email-tag ' + (ok ? 'verified' : 'invalid') + '">' +
        (ok ? 'Connected' : 'Check Key') + '</span> ' + escHtml(msg);
    }
    showToast(msg, ok ? 'success' : 'error');
    if (ok && keyEl) keyEl.value = '';
    loadTodayResendCard();
    loadSetupStatus();
    if (typeof loadSettings === 'function') loadSettings();
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function loadSetupStatus() {
  const el = document.getElementById('today-setup');
  if (!el) return;
  const data = await api('/api/setup-status');
  if (!data || !data.checks) { el.innerHTML = ''; return; }

  const pct = data.percent || 0;
  if (pct === 100) {
    el.innerHTML =
      '<div class="card setup-card">' +
        '<div class="setup-head"><div><h2>System Ready</h2>' +
        '<p class="muted">All required pipeline &amp; email checks passed.</p></div>' +
        '<span class="badge t-good">100% Ready</span></div>' +
      '</div>';
    if (!_todaySetupManual) toggleTodaySetupDrawer(false);
    updateTodaySetupSummary();
    return;
  }
  if (!_todaySetupManual) toggleTodaySetupDrawer(true);

  const next = data.checks.find(c => c.required && !c.done);
  const renderCheck = (c, optional) =>
    '<div class="check-item' + (c === next ? ' current' : '') + '">' +
      (c.done ? '<span class="check-icon done">' + icon('check') + '</span>'
              : '<span class="check-icon pending"></span>') +
      '<div class="check-info">' +
        '<div class="check-label ' + (c.done ? 'done' : '') + '">' + escHtml(c.label) +
          (optional ? '<span class="optional-tag">optional</span>' : '') + '</div>' +
        (!c.done ? '<div class="check-help">' + escHtml(c.help) + '</div>' : '') +
        (!c.done && c.id === 'warmup_service' ? warmupServiceActions(c) : '') +
      '</div></div>';

  const required = data.checks.filter(c => c.required);
  const done = required.filter(c => c.done).length;
  const remaining = data.checks.filter(c => c !== next);

  el.innerHTML =
    '<div class="card setup-card" style="margin-bottom:0;height:100%">' +
      '<div class="setup-head"><div><h2>Setup Checklist</h2>' +
        '<p class="muted">Next recommended action highlighted below.</p></div>' +
        '<span class="setup-pct">' + done + ' / ' + required.length + ' ready</span></div>' +
      '<div class="bar thick" style="margin-bottom:12px"><span style="width:' + pct + '%;background:var(--accent)"></span></div>' +
      (next ? renderCheck(next, false) : '') +
      (remaining.length
        ? '<details style="margin-top:10px"><summary class="muted" style="font-size:12px">View all ' + data.checks.length + ' checks (' + done + ' complete)</summary>' +
          '<div style="margin-top:6px">' + remaining.map(c => renderCheck(c, !c.required)).join('') + '</div></details>'
        : '') +
    '</div>';
}

// The warmup step: get TrulyInbox, paste its key, or say you use another service.
function warmupServiceActions(c) {
  return '<div class="btn-group warmup-actions">' +
      '<a class="btn btn-primary btn-sm" href="' + safeHref(c.link) + '" target="_blank" ' +
        'rel="noopener sponsored">Get TrulyInbox</a>' +
      '<input class="form-input" id="trulyinbox-key" type="password" autocomplete="off" ' +
        'placeholder="Paste your TrulyInbox API key" aria-label="TrulyInbox API key" ' +
        'onkeydown="if (event.key === \'Enter\') connectTrulyInbox()">' +
      '<button class="btn btn-secondary btn-sm" id="trulyinbox-go" onclick="connectTrulyInbox()">Connect</button>' +
      '<button class="btn btn-ghost btn-sm" onclick="useOtherWarmup()">I use another service</button>' +
    '</div>';
}

async function connectTrulyInbox() {
  const input = document.getElementById('trulyinbox-key');
  const go = document.getElementById('trulyinbox-go');
  if (!input || !input.value.trim()) return;
  if (go) go.disabled = true;
  const data = await api('/api/trulyinbox/connect', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({key: input.value.trim()}),
  });
  if (go) go.disabled = false;
  if (data && data.success) {
    input.value = '';
    showToast(data.message || 'TrulyInbox connected', 'success');
    loadSetupStatus();
  } else {
    showToast((data && data.message) || 'Could not connect TrulyInbox', 'error');
  }
}

async function useOtherWarmup() {
  const data = await api('/api/trulyinbox/other', {method: 'POST'});
  if (data && data.success) loadSetupStatus();
  else showToast(failMsg(data, 'Could not save warmup preference.'), 'error');
}

// ── Signals: LeadGen proposes, you confirm ──

let _signalsSubtab = 'catalog';
let _signalsFilter = 'all';
let _signalsQuery = '';

function setSignalsSubtab(tab, btn) {
  _signalsSubtab = tab === 'cohort' ? 'cohort' : 'catalog';
  const tabs = document.querySelectorAll('#signals-subtabs .subtab-btn');
  tabs.forEach(b => {
    const active = (typeof b.getAttribute === 'function' ? b.getAttribute('data-signals-tab') : '') === _signalsSubtab || b === btn;
    b.classList.toggle('active', active);
    if (typeof b.setAttribute === 'function') b.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  const cat = document.getElementById('signals-catalog-pane');
  const coh = document.getElementById('signals-cohort-pane');
  if (cat) cat.classList.toggle('subview-hidden', _signalsSubtab !== 'catalog');
  if (coh) coh.classList.toggle('subview-hidden', _signalsSubtab !== 'cohort');
}

function setSignalsFilter(f) {
  _signalsFilter = f || 'all';
  renderSignalsCatalog();
}

async function loadSignals() {
  const data = await api('/api/signals');
  const sumEl = document.getElementById('signals-summary');
  const grpEl = document.getElementById('signals-groups');
  if (!data || data.error) { grpEl.innerHTML = offlineState(); sumEl.innerHTML = ''; return; }
  _signals = data;

  const s = data.summary || {};
  navCount('nav-signals', s.proposed || 0);
  const parts = [['Confirmed', s.confirmed || 0, 'c-good'], ['Waiting on you', s.proposed || 0, 'c-wait'],
                 ['Turned off', s.rejected || 0, 'c-idle']];
  const all = parts.reduce((x, p) => x + p[1], 0) || 1;
  sumEl.innerHTML = '<div class="card sig-summary"><div class="funnel-bar">' +
    parts.filter(p => p[1]).map(p => '<span class="seg ' + p[2] + '" style="flex:' + p[1] + '"></span>').join('') +
    '</div><div class="funnel-legend">' + parts.map(p =>
      '<div class="legend-item"><span class="legend-key"><i class="' + p[2] + '"></i>' + p[0] + '</span>' +
      '<span class="legend-val">' + p[1] + '<small>' + Math.round(100 * p[1] / all) + '%</small></span></div>'
    ).join('') + '</div></div>';

  renderSignalsCatalog();
  renderCohortBuilder();
}

function renderSignalsCatalog() {
  const grpEl = document.getElementById('signals-groups');
  const data = _signals;
  if (!grpEl || !data) return;
  const sigFree = s => /free|included/i.test(s.cost_note || '');
  const sigMatches = (s, mode) => {
    if (mode === 'confirmed') return s.status === 'confirmed';
    if (mode === 'proposed') return s.status === 'proposed';
    if (mode === 'free') return sigFree(s);
    if (mode === 'rejected') return s.status === 'rejected';
    return true;
  };
  const q = _signalsQuery.trim().toLowerCase();
  const sigSearch = s => !q || (String(s.label || '') + ' ' + String(s.code || '') + ' ' + String(s.description || '')).toLowerCase().includes(q);
  const allSigs = (data.groups || []).flatMap(g => g.signals || []);
  const segHtml =
    [['all', 'All'], ['proposed', 'Waiting'], ['confirmed', 'Confirmed'], ['free', 'Free only'], ['rejected', 'Off']].map(([k, lbl]) => {
      const n = allSigs.filter(s => sigMatches(s, k) && sigSearch(s)).length;
      return '<button type="button" class="' + (k === _signalsFilter ? 'on' : '') + '" aria-pressed="' + (k === _signalsFilter) +
        '" onclick="setSignalsFilter(' + jsq(k) + ')">' + lbl + ' <span class="n">' + n + '</span></button>';
    }).join('');

  const groupsHtml = (data.groups || []).map(g => {
    const visible = g.signals.filter(x => sigMatches(x, _signalsFilter) && sigSearch(x));
    if (!visible.length && (_signalsFilter !== 'all' || q)) return '';
    const pending = escHtml(JSON.stringify(g.signals.filter(x => x.status === 'proposed').map(x => x.code)));
    const undecided = g.signals.filter(x => x.status === 'proposed').length;
    return '<div class="sig-group">' +
      '<div class="sig-group-head"><div>' +
        '<h3>' + escHtml(g.label) + '</h3><p>' + escHtml(g.blurb) + '</p>' +
      '</div>' +
      (undecided
        ? '<div class="inline-action-row">' +
            '<button class="btn btn-primary btn-sm" onclick="setSignals(' + pending +
              ', \'confirmed\')">Confirm all ' + undecided + '</button>' +
            '<button class="btn btn-secondary btn-sm" onclick="setSignals(' + pending +
              ', \'rejected\')">Skip all ' + undecided + '</button>' +
          '</div>'
        : '') +
      '</div>' +
      '<div class="card flush">' + (visible.map(sigRow).join('') || '<div class="loading">No signals in this group.</div>') + '</div>' +
    '</div>';
  }).join('');

  const bodyHtml = groupsHtml || '<div class="card">' + emptyState(icon('signals'), 'No matching signals', 'Try clearing your search or filter.') + '</div>';
  if (grpEl.nodeType === 1) {
    if (!document.getElementById('signals-toolbar') || !document.getElementById('signals-body')) {
      grpEl.innerHTML =
        '<div id="signals-toolbar" class="toolbar">' +
          '<div class="search"><svg class="icon" aria-hidden="true"><use href="#i-discover"/></svg>' +
            '<input type="search" id="signals-search" class="form-input" value="' + escHtml(_signalsQuery) + '" placeholder="Search signals…" aria-label="Search signals" oninput="_signalsQuery=this.value;renderSignalsCatalog()"></div>' +
          '<div class="segmented" id="signals-segments" role="group" aria-label="Filter signals"></div>' +
        '</div>' +
        '<div id="signals-body"></div>';
    }
    const sigSearchEl = document.getElementById('signals-search');
    if (sigSearchEl && document.activeElement !== sigSearchEl && sigSearchEl.value !== _signalsQuery) {
      sigSearchEl.value = _signalsQuery;
    }
    const sigSegEl = document.getElementById('signals-segments');
    if (sigSegEl) sigSegEl.innerHTML = segHtml;
    const sigBodyEl = document.getElementById('signals-body');
    if (sigBodyEl) sigBodyEl.innerHTML = bodyHtml;
  } else {
    grpEl.innerHTML =
      '<div id="signals-toolbar" class="toolbar">' +
        '<div class="search"><svg class="icon" aria-hidden="true"><use href="#i-discover"/></svg>' +
          '<input type="search" id="signals-search" class="form-input" value="' + escHtml(_signalsQuery) + '" placeholder="Search signals…" aria-label="Search signals" oninput="_signalsQuery=this.value;renderSignalsCatalog()"></div>' +
        '<div class="segmented" id="signals-segments" role="group" aria-label="Filter signals">' + segHtml + '</div>' +
      '</div>' +
      '<div id="signals-body">' + bodyHtml + '</div>';
  }
}

function sigRow(sig) {
  const free = /free|included/i.test(sig.cost_note || '');
  const costCls = free ? 'free' : (/\$/.test(sig.cost_note || '') ? 'paid' : '');
  const seen = sig.companies
    ? '<span class="cost-chip">seen on ' + sig.companies +
      (sig.companies === 1 ? ' company' : ' companies') + ' so far</span>' : '';
  const floor = sig.confidence_floor > 0
    ? '<span class="cost-chip">only recorded above ' +
      Math.round(sig.confidence_floor * 100) + '% confidence</span>' : '';

  const decide = sig.status === 'confirmed'
    ? '<button class="btn btn-secondary btn-sm" onclick="setSignals([' + jsq(sig.code) +
        '],\'rejected\')">Turn off</button>'
    : sig.status === 'rejected'
      ? '<button class="btn btn-secondary btn-sm" onclick="setSignals([' + jsq(sig.code) +
          '],\'confirmed\')">Turn on</button>'
      : '<button class="btn btn-primary btn-sm" onclick="setSignals([' + jsq(sig.code) +
          '],\'confirmed\')">Confirm</button>' +
        '<button class="btn btn-secondary btn-sm" onclick="setSignals([' + jsq(sig.code) +
          '],\'rejected\')">Skip</button>';

  return '<div class="sig-row ' + (sig.status === 'rejected' ? 'rejected' : '') + '">' +
    '<div class="sig-main">' +
      '<div class="sig-label">' + escHtml(sig.label || sig.code) +
        '<span class="sig-code">' + escHtml(sig.code) + '</span></div>' +
      '<div class="sig-desc">' + escHtml(sig.description) + '</div>' +
      '<div class="sig-meta">' +
        '<span class="cost-chip ' + costCls + '">' + escHtml(sig.cost_note || 'cost unknown') + '</span>' +
        floor + seen + badge(sig.status) +
      '</div>' +
    '</div>' +
    '<div class="sig-decide">' + decide + '</div>' +
  '</div>';
}

async function setSignals(codes, status) {
  const data = await api('/api/signals/status', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({codes: codes, status: status}),
  });
  if (data && data.success) {
    showToast(
      status === 'confirmed'
        ? 'Confirmed ' + data.changed + ' signal' + (data.changed === 1 ? '' : 's') +
          ' — LeadGen will collect ' + (data.changed === 1 ? 'it' : 'them') + ' from now on.'
        : data.changed + ' signal' + (data.changed === 1 ? '' : 's') + ' turned off.',
      'success');
  } else {
    showToast(failMsg(data, 'Could not update that signal.'), 'error');
  }
  loadSignals();
}

// ── Discover: pick a source, price it, then run it ──

let _provider = null;
let _discoverPoll = null;
let _discoverFilter = 'all';

function setDiscoverFilter(mode) {
  _discoverFilter = mode === 'free' ? 'free' : 'all';
  const a = document.getElementById('disc-filter-all');
  const f = document.getElementById('disc-filter-free');
  if (a) a.classList.toggle('on', _discoverFilter === 'all');
  if (f) f.classList.toggle('on', _discoverFilter === 'free');
  loadDiscoverProviders();
}

async function loadDiscoverProviders() {
  const el = document.getElementById('discover-providers');
  const [data, cfg] = await Promise.all([api('/api/discover/providers'), api('/api/settings')]);
  if (!data || !data.providers) { el.innerHTML = offlineState(); return; }

  const badgesEl = document.getElementById('discover-stack-badges');
  if (badgesEl) {
    const sx = (data.providers || []).find(p => p.key === 'searxng');
    const sxOn = !!(sx && sx.configured);
    const reacherOn = !!(cfg && cfg.reacher_url_set);
    const backendLabel = (cfg && cfg.fetch_backend) || 'auto';
    badgesEl.innerHTML =
      '<span class="bandit-pill">Stealth: ' + escHtml(backendLabel) + ' (Scrapling + Patchright)</span>' +
      '<span class="bandit-pill">OSINT: crt.sh + Wayback</span>' +
      '<button type="button" class="bandit-pill" style="cursor:pointer" onclick="goTab(\'settings\')">' +
        'SearXNG $0: ' + (sxOn ? 'Active' : 'Not set') + '</button>' +
      '<button type="button" class="bandit-pill" style="cursor:pointer" onclick="goTab(\'settings\')">' +
        'Reacher $0 Verifier: ' + (reacherOn ? 'Active' : 'Not set') + '</button>';
  }

  const list = _discoverFilter === 'free'
    ? data.providers.filter(p => !p.needs_key)
    : data.providers;
  if (!_provider || (_discoverFilter === 'free' && !list.some(p => p.key === _provider))) {
    _provider = list.some(p => p.key === (data.selected || data.default))
      ? (data.selected || data.default)
      : (list[0]?.key || data.selected || data.default);
  }
  const activeProv = list.find(p => p.key === _provider) || list[0];
  const setupNote = activeProv
    ? '<div class="status-strip">' +
        '<b>Selected: ' + escHtml(activeProv.label) + '</b>' +
        '<span class="hint">' + escHtml(activeProv.cost_note || '') + (activeProv.free_tier ? ' · Free: ' + escHtml(activeProv.free_tier) : '') + '</span>' +
        (activeProv.caveat ? '<span class="hint">' + escHtml(activeProv.caveat) + '</span>' : '') +
        (activeProv.needs_key && !activeProv.configured
          ? '<span class="hint">Requires <code>' + escHtml(activeProv.env_keys.join(', ')) + '</code> in <a href="#settings" onclick="goTab(\'settings\');return false">Settings</a>' +
            (activeProv.signup_url ? ' · <a href="' + safeHref(activeProv.signup_url) + '" target="_blank" rel="noopener noreferrer">Get key</a>' : '') + '</span>'
          : '') +
      '</div>'
    : '';
  el.innerHTML = setupNote + '<div class="prov-grid">' + list.map(p => {
    const ready = !p.needs_key
      ? '<span class="badge t-good">$0 Free Keyless</span>'
      : (p.configured
        ? '<span class="badge t-good">Ready</span>'
        : '<span class="badge t-waiting">Needs API key</span>');
    return '<button type="button" class="prov-card ' + (p.key === _provider ? 'selected' : '') +
      '" onclick="pickProvider(' + jsq(p.key) + ')">' +
      '<div class="prov-head"><h3>' + escHtml(p.label) + '</h3>' + ready + '</div>' +
      '<div class="blurb">' + escHtml(p.blurb) + '</div>' +
      '<div class="row"><span class="k">Cost</span><span class="v">' +
        escHtml(p.free_tier || p.cost_note || 'Free') + '</span></div>' +
    '</button>';
  }).join('') + '</div>';

  const running = data.running;
  // Reading sites can't be stopped part-way; only a discovery run can.
  document.getElementById('disc-stop').style.display = running && data.running_kind !== 'profile' ? '' : 'none';
  renderProfileCard(data.unprofiled || 0, running);
  if (running && !_discoverPoll) {
    _discoverPoll = setInterval(loadDiscoverProviders, 2000);
  } else if (!running && _discoverPoll) {
    clearInterval(_discoverPoll);
    _discoverPoll = null;
    // A finished run leaves the button stuck on "Running…" otherwise.
    const btn = document.getElementById('disc-run');
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Find New Leads';
    }
    const rep = data.last_report || {};
    showToast(
      data.running_kind === 'profile'
        ? 'Finished reading websites.'
        : ('Discovery finished — ' + (rep.new_companies || 0) + ' new companies, ' + (rep.contacts_added || 0) + ' contacts added.'),
      'success'
    );
    if (typeof loadToday === 'function') loadToday().catch(() => {});
  }
  renderDiscoverResult(data.last_report, running, data.progress);
}

function pickProvider(key) {
  _provider = key;
  const btn = document.getElementById('disc-run');
  if (btn) {
    btn.disabled = false;
    btn.textContent = 'Find New Leads';
  }
  document.getElementById('discover-estimate').innerHTML = '';
  loadDiscoverProviders();
}

function pickDiscoverChip(term) {
  const el = document.getElementById('disc-query');
  if (!el) return;
  const cur = el.value.split(/[,;\n]/).map(s => s.trim()).filter(Boolean);
  const low = term.trim().toLowerCase();
  const idx = cur.findIndex(x => x.toLowerCase() === low);
  if (idx >= 0) cur.splice(idx, 1);
  else cur.push(term.trim());
  el.value = cur.join(', ');
  el.focus();
}

function discoverBody() {
  const rawCities = (document.getElementById('disc-cities')?.value || '').trim();
  const rawQuery = (document.getElementById('disc-query')?.value || '').trim();
  const rawDepth = document.getElementById('disc-depth')?.value;
  const rawLimit = document.getElementById('disc-limit')?.value;
  const rawCap = document.getElementById('disc-cap')?.value;
  const parsedCap = rawCap !== undefined && rawCap !== null && String(rawCap).trim() !== '' ? Number(rawCap) : 1;
  const terms = rawQuery ? rawQuery.split(/[,;\n]/).map(t => t.trim()).filter(Boolean) : [];
  return {
    provider: _provider,
    query: rawQuery,
    terms,
    // Semicolons or newlines, never commas: "Denver, CO" is one city.
    cities: rawCities ? rawCities.split(/[;\n]/).map(c => c.trim()).filter(Boolean) : [],
    depth: Number(rawDepth) || 30,
    limit: Number(rawLimit) || 50,
    max_spend: Number.isFinite(parsedCap) ? parsedCap : 1,
    preset: (document.getElementById('disc-preset') || {}).value || '',
  };
}

async function estimateDiscovery() {
  const el = document.getElementById('discover-estimate');
  el.innerHTML = '<p class="muted" style="font-size:13px">Pricing it…</p>';
  const data = await api('/api/discover/estimate', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(discoverBody()),
  });
  if (!data || data.error) {
    el.innerHTML = '<div class="test-result error">' +
      escHtml((data && data.error) || 'Could not estimate.') + '</div>';
    return;
  }

  const cap = discoverBody().max_spend;
  const over = data.estimated_cost > cap;
  el.innerHTML = '<div class="estimate-box">' +
    '<div class="amount ' + (data.free ? 'free' : 'paid') + '">' +
      (data.free ? 'Free' : '$' + data.estimated_cost.toFixed(4)) + '</div>' +
    '<div class="muted" style="font-size:13px;margin-top:2px">' +
      data.query_count + ' quer' + (data.query_count === 1 ? 'y' : 'ies') +
      (data.free ? '' : ' &middot; cap is $' + cap.toFixed(2)) + '</div>' +
    (over ? '<div class="test-result error" style="margin-top:12px">' +
      'Over your cap. Raise the cap or narrow the search.</div>' : '') +
    '<div class="query-list">' +
      data.queries.slice(0, 40).map(escHtml).join('<br>') +
      (data.queries.length > 40 ? '<br>… and ' + (data.queries.length - 40) + ' more' : '') +
    '</div></div>';

  const btn = document.getElementById('disc-run');
  btn.disabled = over;
  btn.textContent = over ? 'Over cap'
    : (data.free ? 'Run — free' : 'Run — spend up to $' + data.estimated_cost.toFixed(2));
}

async function runDiscovery() {
  const btn = document.getElementById('disc-run');
  const body = discoverBody();
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Checking cost…';
  }
  const est = await api('/api/discover/estimate', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body),
  });
  if (!est || est.error) {
    showToast((est && est.error) || 'Enter a valid business query or city first.', 'error');
    if (btn) { btn.disabled = false; btn.textContent = 'Find New Leads'; }
    return;
  }
  if (est.estimated_cost > body.max_spend) {
    await estimateDiscovery();
    showToast('Estimated cost exceeds spend cap ($' + body.max_spend.toFixed(2) + ').', 'error');
    if (btn) { btn.disabled = false; btn.textContent = 'Find New Leads'; }
    return;
  }
  if (btn) btn.textContent = 'Running…';
  const data = await api('/api/discover/run', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body),
  });
  if (data && data.success) {
    showToast('Discovery started — ' + data.queries + ' queries.', 'success');
  } else {
    showToast((data && data.message) || 'Could not start.', 'error');
    if (btn) { btn.disabled = false; btn.textContent = 'Find New Leads'; }
  }
  loadDiscoverProviders();
}

async function stopDiscovery() {
  const data = await api('/api/discover/stop', {method: 'POST'});
  showToast(data && data.success ? 'Stopping after the current query.'
                                 : failMsg(data, 'Could not stop.'), data && data.success ? 'success' : 'error');
  loadDiscoverProviders();
}

// Companies found but not looked at: reading their sites is free and
// model-free, and it is what makes an email specific.
function renderProfileCard(pending, running) {
  const el = document.getElementById('discover-profile');
  if (!el) return;
  if (!pending) { el.innerHTML = ''; return; }
  el.innerHTML = '<div class="subhead">Read websites</div><div class="card"><div class="queue-item good" style="padding:0;border:0;box-shadow:none">' +
    '<div class="qtext"><div class="qtitle">' + pending + ' compan' + (pending === 1 ? 'y' : 'ies') +
    ' not looked at yet</div><div class="qdetail">Free, no account needed. LeadGen reads each site for ' +
    'who their agency is, what they are missing, and whether they run ads. Up to 200 per run.</div></div>' +
    '<button class="btn btn-primary btn-sm" onclick="runProfile(this)"' + (running ? ' disabled' : '') + '>' +
    (running ? 'Busy…' : 'Read their sites') + '</button></div></div>';
}

async function runProfile(btn) {
  if (btn) { btn.disabled = true; btn.textContent = 'Starting…'; }
  try {
    const data = await api('/api/profile/run', {method: 'POST'});
    if (data && data.success) {
      showToast(data.pending ? 'Reading ' + Math.min(data.pending, 200) + ' websites.' : 'Every site is already read.', 'success');
      if (data.pending && !_discoverPoll) _discoverPoll = setInterval(loadDiscoverProviders, 4000);
    } else {
      showToast(failMsg(data, 'Could not start.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
    loadDiscoverProviders();
  }
}

function renderDiscoverResult(report, running, progress) {
  const el = document.getElementById('discover-result');
  if (running) {
    const p = progress || {};
    const stepText = p.step ? ('Step ' + p.step + '/' + (p.total_steps || 3) + ' · ') : '';
    const msg = p.message || 'LeadGen is working through discovery, website research, and contact extraction…';
    const meta = (p.companies_found || p.profiled || p.contacts_added)
      ? '<div class="muted" style="font-size:12.5px;margin-top:8px">Companies: <b>' + (p.companies_found || 0) +
        '</b> · Websites read: <b>' + (p.profiled || 0) +
        '</b> · Contacts extracted: <b>' + (p.contacts_added || 0) + '</b></div>'
      : '';
    el.innerHTML = '<div class="card"><h2>' + escHtml(stepText + 'Running deep lead research…') + '</h2>' +
      '<p class="muted" style="font-size:13px">' + escHtml(msg) + '</p>' + meta + '</div>';
    return;
  }
  if (!report) { el.innerHTML = ''; return; }

  const stat = (label, value, tone, sub) =>
    '<div class="stat-card"><div class="label">' + label + '</div>' +
    '<div class="value"' + (tone ? ' style="color:var(--' + tone + ')"' : '') + '>' +
    value + '</div>' + (sub ? '<div class="stat-sub">' + escHtml(sub) + '</div>' : '') + '</div>';

  if (report.profiled_companies !== undefined && report.new_companies === undefined) {
    el.innerHTML = '<div class="subhead">Last run</div><div class="stats-grid">' +
      stat('Websites read', report.profiled_companies || 0, 'accent') +
      stat('Facts recorded', report.profile_observations || 0) +
      stat('Cost', 'Free') + '</div>' +
      (report.stopped ? '<div class="test-result error" style="margin-top:14px">Stopped early: ' + escHtml(report.stopped) + '</div>' : '');
    return;
  }
  el.innerHTML = '<div class="subhead" style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">' +
      '<span>Last run</span>' +
      '<span class="btn-group">' +
        '<button type="button" class="btn btn-secondary btn-sm" onclick="runDiscoverFollowupResearch(this)">Deep Research Leads</button>' +
        '<button type="button" class="btn btn-secondary btn-sm" onclick="goTab(\'companies\')">View Companies</button>' +
        '<button type="button" class="btn btn-secondary btn-sm" onclick="goTab(\'prospects\')">View Contacts</button>' +
      '</span>' +
    '</div>' +
    '<div class="stats-grid">' +
      stat('New companies', report.new_companies || 0, 'accent') +
      stat('Already known', report.known_companies || 0, '', (report.junk || 0) ? (report.junk + ' junk filtered') : 'Unique domains matched') +
      stat('Websites read', report.profiled_companies || 0) +
      stat('Contacts added', report.contacts_added || 0, (report.contacts_added || 0) ? 'good' : '') +
      stat('Observations', (report.observations || 0) + (report.profile_observations || 0)) +
      stat('Cost', report.actual_cost ? '$' + report.actual_cost.toFixed(4) : 'Free') +
    '</div>' +
    (report.stopped ? '<div class="test-result error" style="margin-top:14px">' +
      'Stopped early: ' + escHtml(report.stopped) + '</div>' : '') +
    ((report.errors || []).length
      ? '<div class="card" style="margin-top:14px"><h2>Problems</h2>' +
        (report.errors || []).slice(0, 8).map(e =>
          '<div class="check-help">' + escHtml(e) + '</div>').join('') + '</div>'
      : '');
}

// ── Cohort builder: a prospect list is a query ──

let _cohort = { require: new Set(), exclude: new Set(), ranges: {} };
let _cohortOffset = 0;
let _cohortGeneration = 0;
const COHORT_PAGE = 50;

function renderCohortBuilder() {
  const el = document.getElementById('cohort-builder');
  if (!el || !_signals) return;

  const confirmed = (_signals.groups || [])
    .flatMap(g => g.signals)
    .filter(s => s.status === 'confirmed');

  if (!confirmed.length) {
    el.innerHTML = '<p class="muted" style="font-size:13px">' +
      'Confirm some signals above and they become the building blocks here.</p>';
    document.getElementById('cohort-result').innerHTML = '';
    return;
  }

  const col = (title, key, hint) =>
    '<div><div class="subhead" style="margin-top:0">' + title +
      ' <span class="muted" style="font-weight:400;text-transform:none;letter-spacing:0">' +
      hint + '</span></div><div class="cohort-grid">' +
    confirmed.map(s =>
      '<label class="cohort-pick"><input type="checkbox" ' +
        (_cohort[key].has(s.code) ? 'checked ' : '') +
        'onchange="toggleCohort(\'' + key + '\',' + jsq(s.code) + ',this.checked)">' +
        '<span>' + escHtml(s.label || s.code) + '</span>' +
        '<span class="n">' + (s.companies || 0) + '</span></label>'
    ).join('') + '</div></div>';

  // Numeric signals (ranks, ratings) take a range: "organic rank 11-30".
  const numeric = confirmed.filter(s => s.value_type === 'num');
  const bound = (code, side) => {
    const v = (_cohort.ranges[code] || {})[side];
    return '<input type="number" class="cohort-bound" aria-label="' + escHtml(code) + ' ' + side + '" placeholder="' + side + '" ' +
      'value="' + (v === undefined || v === null ? '' : escHtml(String(v))) + '" ' +
      'onchange="setCohortRange(' + jsq(code) + ',' + jsq(side) + ',this.value)">';
  };
  const rangeCol = numeric.length ?
    '<div style="height:18px"></div><div><div class="subhead" style="margin-top:0">In range ' +
      '<span class="muted" style="font-weight:400;text-transform:none;letter-spacing:0">' +
      '&mdash; e.g. organic rank 11 to 30; leave a side blank for no limit</span></div>' +
      '<div class="cohort-grid">' +
      numeric.map(s =>
        '<div class="cohort-pick cohort-range"><span>' + escHtml(s.label || s.code) + '</span>' +
          bound(s.code, 'min') + '<span class="muted">to</span>' + bound(s.code, 'max') + '</div>'
      ).join('') + '</div></div>' : '';

  el.innerHTML = col('Must have', 'require', '&mdash; every company in the cohort carries all of these') +
    '<div style="height:18px"></div>' +
    col('Must not have', 'exclude', '&mdash; disqualifiers') + rangeCol;
}

function setCohortRange(code, side, value) {
  const r = _cohort.ranges[code] || {min: null, max: null};
  r[side] = value === '' || isNaN(Number(value)) ? null : Number(value);
  if (r.min === null && r.max === null) delete _cohort.ranges[code];
  else _cohort.ranges[code] = r;
  _cohortOffset = 0;
  runCohort();
}

function toggleCohort(key, code, on) {
  if (on) _cohort[key].add(code); else _cohort[key].delete(code);
  // A company can't be both required and excluded on the same signal.
  const other = key === 'require' ? 'exclude' : 'require';
  if (on) _cohort[other].delete(code);
  _cohortOffset = 0;  // a new cohort starts on its first page
  runCohort();
  renderCohortBuilder();
}

async function runCohort() {
  const generation = ++_cohortGeneration;
  const offset = _cohortOffset;
  const el = document.getElementById('cohort-result');
  if (!el) return;
  const require = [..._cohort.require], exclude = [..._cohort.exclude];
  const ranges = _cohortRanges();
  if (!require.length && !exclude.length && !ranges.length) { el.innerHTML = ''; return; }
  // Remove the prior export button as soon as its criteria become stale.
  el.innerHTML = '<p class="muted">Loading cohort…</p>';

  const data = await api('/api/cohort', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({require: require, exclude: exclude, ranges: ranges,
                          offset: offset, limit: COHORT_PAGE}),
  });
  if (generation !== _cohortGeneration) return;
  if (!data || data.error) {
    el.innerHTML = data ? '<div class="test-result error">' + escHtml(data.error) + '</div>' : '';
    return;
  }

  let html = '<div style="border-top:1px solid var(--line);margin-top:20px;padding-top:20px">' +
    '<div class="cohort-size">' + data.size + '</div>' +
    '<div class="muted" style="font-size:13px;margin-top:2px">compan' +
      (data.size === 1 ? 'y matches' : 'ies match') + ' this cohort right now</div>';

  if (data.companies && data.companies.length) {
    html += '<div class="table-card" style="margin-top:16px"><table><thead><tr>' +
      '<th>Company</th><th>Domain</th><th>Industry</th><th>Location</th>' +
      '</tr></thead><tbody>' +
      data.companies.map(c =>
        '<tr><td><button type="button" class="co-row-btn" onclick="openCohortCompany(' + escHtml(JSON.stringify(String(c.id || ''))) + ',' + escHtml(JSON.stringify(String(c.domain || c.name || ''))) + ')">' + escHtml(c.name) + '</button></td><td class="muted">' + escHtml(c.domain) + '</td>' +
        '<td class="muted">' + escHtml(c.industry) + '</td>' +
        '<td class="muted">' + escHtml(c.location) + '</td></tr>'
      ).join('') + '</tbody></table></div>';

    const first = data.offset + 1, last = data.offset + data.companies.length;
    const hasPrev = data.offset > 0, hasNext = last < data.size;
    html += '<div style="display:flex;align-items:center;gap:8px;margin-top:10px;flex-wrap:wrap">' +
      '<span class="muted" style="font-size:12px">Showing ' + first + '&ndash;' + last +
        ' of ' + data.size + '</span>' +
      '<span style="flex:1"></span>' +
      '<button class="btn btn-secondary btn-sm" onclick="pageCohort(-1)"' +
        (hasPrev ? '' : ' disabled') + '>Prev</button>' +
      '<button class="btn btn-secondary btn-sm" onclick="pageCohort(1)"' +
        (hasNext ? '' : ' disabled') + '>Next</button>' +
      '<button class="btn btn-secondary btn-sm" onclick="tagCohortContacts(this)">Tag Matching Contacts</button>' +
      '<button class="btn btn-secondary btn-sm" onclick="exportCohort(this)">Export CSV</button>' +
      '</div>';
  } else if (data.size === 0) {
    html += '<p class="muted" style="font-size:13px;margin-top:12px">' +
      'No company carries all of those yet. Either loosen the cohort, or run ' +
      'prospecting to collect more.</p>';
  } else if (_cohortOffset > 0) {
    // The cohort shrank under us (a re-profile, a delete): back to page one.
    _cohortOffset = 0;
    return runCohort();
  }
  el.innerHTML = html + '</div>';
}

async function openCohortCompany(id, fallbackQuery) {
  _companiesQuery = '';
  goTab('companies');
  if (!Array.isArray(_companies) || !_companies.length) {
    await loadCompanies();
  }
  const idx = (_companies || []).findIndex(c => (id && c.id === id) || (fallbackQuery && (c.domain === fallbackQuery || c.name === fallbackQuery)));
  if (idx >= 0) {
    showCompanyContacts(idx);
  } else if (fallbackQuery) {
    _companiesQuery = fallbackQuery;
    renderCompaniesPage(0);
  }
}

function _cohortRanges() {
  return Object.entries(_cohort.ranges || {})
    .filter(([, r]) => r.min !== null || r.max !== null)
    .map(([code, r]) => ({code: code, min: r.min, max: r.max}));
}

async function tagCohortContacts(button) {
  const tag = await saasPrompt({
    title: 'Tag Matching Cohort Contacts',
    message: 'Apply a segment tag to all contacts belonging to companies matching your active cohort filters.',
    label: 'Tag name',
    defaultValue: 'cohort',
    placeholder: 'e.g. cohort-tier1',
    confirmLabel: 'Apply Tag',
  });
  if (!tag || !tag.trim()) return;
  const cleanTag = tag.trim().toLowerCase();
  if (button) { button.disabled = true; button.textContent = 'Tagging…'; }
  try {
    const cohortRes = await api('/api/cohort', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        require: [..._cohort.require], exclude: [..._cohort.exclude],
        ranges: _cohortRanges(), limit: 200, offset: 0,
      }),
    });
    const compIds = new Set(((cohortRes && cohortRes.companies) || []).map(c => c.id).filter(Boolean));
    if (!compIds.size) { showToast('No matching cohort companies found.', 'error'); return; }
    const prospects = await api('/api/prospects?company_ids=' + encodeURIComponent([...compIds].join(',')));
    const matchIds = (prospects || []).filter(p => compIds.has(p.company_id)).map(p => p.id);
    if (!matchIds.length) { showToast('Matching companies have no extracted contacts yet — run Scout or Contact Extract first.', 'error'); return; }
    const bulkRes = await api('/api/prospects/bulk', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ ids: matchIds, action: 'tag', tags: cleanTag }),
    });
    if (bulkRes && bulkRes.success) {
      showToast('Tagged ' + (bulkRes.count || matchIds.length) + ' contact(s) with "' + cleanTag + '".', 'success');
    } else {
      showToast(failMsg(bulkRes, 'Could not tag cohort contacts.'), 'error');
    }
  } finally {
    if (button) { button.disabled = false; button.textContent = 'Tag Matching Contacts'; }
  }
}

async function exportCohort(button) {
  const qs = new URLSearchParams({require: [..._cohort.require].join(','),
                                  exclude: [..._cohort.exclude].join(',')});
  // Ranges travel as "CODE:min:max", a blank side meaning no limit.
  const ranges = Object.entries(_cohort.ranges || {})
    .map(([code, r]) => code + ':' + (r.min ?? '') + ':' + (r.max ?? ''));
  if (ranges.length) qs.set('ranges', ranges.join(','));
  button.disabled = true;
  button.textContent = 'Exporting…';
  let url;
  let link;
  try {
    const response = await authFetch('/api/cohort.csv?' + qs, { credentials: 'same-origin' });
    if (await lockIfRefused(response)) throw new Error('Dashboard authorization required');
    if (!response.ok) {
      if (!response.bodyUsed) {
        try {
          if (typeof response.text === 'function') await response.text();
          else if (response.body && typeof response.body.cancel === 'function') await response.body.cancel();
        } catch { /* ignore */ }
      }
      throw new Error('Export failed (HTTP ' + response.status + ')');
    }
    url = URL.createObjectURL(await response.blob());
    link = document.createElement('a');
    link.href = url;
    link.download = 'cohort.csv';
    document.body.appendChild(link);
    link.click();
    button.textContent = 'Export CSV';
  } catch (error) {
    button.textContent = 'Export failed — retry';
  } finally {
    if (link) link.remove();
    // Give the browser time to start consuming the download before revoking.
    if (url) setTimeout(() => URL.revokeObjectURL(url), 1000);
    button.disabled = false;
  }
}

function pageCohort(dir) {
  _cohortOffset = Math.max(0, _cohortOffset + dir * COHORT_PAGE);
  runCohort();
}

// ── Settings ──

let _inspectedEmailProvider = null;

function viewEmailProvider(provider) {
  const chosen = ['smtp', 'gmail', 'microsoft', 'instantly'].includes(provider) ? provider : 'smtp';
  _inspectedEmailProvider = chosen;
  if (typeof document.querySelectorAll === 'function') {
    document.querySelectorAll('.ep-tile[data-ep-card]').forEach(tile => {
      const p = typeof tile.getAttribute === 'function' ? tile.getAttribute('data-ep-card') : '';
      if (tile.classList && typeof tile.classList.toggle === 'function') tile.classList.toggle('is-inspected', p === chosen);
    });
    document.querySelectorAll('.ep-panel[data-ep-panel]').forEach(panel => {
      const p = typeof panel.getAttribute === 'function' ? panel.getAttribute('data-ep-panel') : '';
      if (panel.classList && typeof panel.classList.toggle === 'function') panel.classList.toggle('subview-hidden', p !== chosen);
    });
  }
}

async function loadSettings() {
  const data = await api('/api/settings');
  if (!data) return;

  // Active provider indicator & interactive tiles
  const prov = data.provider || 'instantly';
  const provEl = document.getElementById('active-provider');
  if (provEl) provEl.textContent = prov;
  const provLabels = { smtp: 'SMTP / Resend', gmail: 'Gmail', microsoft: 'Microsoft 365', instantly: 'Instantly' };
  const sumMailer = document.getElementById('settings-sum-mailer');
  if (sumMailer) sumMailer.textContent = provLabels[prov] || prov;
  ['gmail', 'smtp', 'microsoft', 'instantly'].forEach(p => {
    const c = document.getElementById('ep-' + p);
    if (c && c.classList && typeof c.classList.toggle === 'function') c.classList.toggle('on', p === prov);
    if (c && typeof c.textContent !== 'undefined') {
      const defaults = { gmail: 'Use Gmail', smtp: 'Use SMTP / Resend', microsoft: 'Use M365', instantly: 'Use Instantly' };
      c.textContent = p === prov ? 'Active sender' : (defaults[p] || 'Activate');
    }
    if (typeof document.querySelector === 'function') {
      const tile = document.querySelector('.ep-tile[data-ep-card="' + p + '"]');
      if (tile && tile.classList && typeof tile.classList.toggle === 'function') tile.classList.toggle('is-active', p === prov);
    }
  });
  viewEmailProvider(_inspectedEmailProvider || (provLabels[prov] ? prov : 'smtp'));

  // Secret fields never echo a value — show a "saved" placeholder instead.
  const savedPh = (id, isSet, base) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.value = '';
    el.placeholder = isSet ? 'Saved — enter new value to change' : base;
  };
  const tag = (id, ok, okLabel) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.className = 'email-tag ' + (ok ? 'verified' : 'guess');
    el.textContent = ok ? okLabel : 'not set';
    if (typeof el.closest === 'function') {
      const tile = el.closest('.key-tile');
      if (tile && tile.classList && typeof tile.classList.toggle === 'function') tile.classList.toggle('is-set', !!ok);
    }
  };

  // Non-secret values repopulate
  const setValSafe = (id, v) => { const el = document.getElementById(id); if (el) el.value = v || ''; };
  setValSafe('gmail-id', data.gmail_client_id);
  setValSafe('smtp-host', data.smtp_host);
  setValSafe('smtp-port', data.smtp_port);
  setValSafe('smtp-user', data.smtp_username);
  setValSafe('smtp-from', data.smtp_from);
  setValSafe('imap-host', data.imap_host);
  setValSafe('imap-port', data.imap_port);
  setValSafe('imap-user', data.imap_username);
  setValSafe('m365-client', data.m365_client_id);
  setValSafe('m365-tenant', data.m365_tenant_id);
  setValSafe('linkedin-email', data.linkedin_email);
  setValSafe('cf-account-id', data.cloudflare_account_id);

  savedPh('gmail-secret', data.gmail_client_secret_set, 'Enter client secret');
  savedPh('smtp-pass', data.smtp_password_set, 'Enter password / app password');
  savedPh('imap-pass', data.imap_password_set, 'Same as SMTP password');
  const samePassEl = document.getElementById('imap-same-pass');
  if (samePassEl) samePassEl.checked = !data.imap_password_set;
  savedPh('instantly-key', data.instantly_api_key_set, 'Enter your Instantly API key');
  savedPh('reoon-key', data.reoon_api_key_set, '600 free/mo at reoon.com/email-verifier');
  savedPh('zerobounce-key', data.zerobounce_api_key_set, '100 free/mo (best for M365/Workspace)');
  savedPh('millionverifier-key', data.millionverifier_api_key_set, 'High-throughput verifier key');
  savedPh('hunter-key', data.hunter_api_key_set, '50 free/mo + email-pattern lookup');
  savedPh('linkedin-password', data.linkedin_password_set, 'Enter password');
  savedPh('cf-api-token', data.cloudflare_api_token_set, 'Your Cloudflare API Token');

  const smtpOk = Boolean((data.smtp_host || '').trim() && data.smtp_password_set);
  const smtpIsResend = smtpOk && /resend/i.test(data.smtp_host || '');
  tag('smtp-status', smtpOk, smtpIsResend ? 'Resend Ready' : 'configured');
  tag('instantly-status', data.instantly_api_key_set, 'set');

  // Gmail & M365 auth status chips
  const g = document.getElementById('gmail-status');
  if (g) {
    const realId = /^\d+-[0-9a-z]+\.apps\.googleusercontent\.com$/.test((data.gmail_client_id || '').trim());
    if (data.gmail_client_id && !realId) { g.className = 'email-tag invalid'; g.textContent = 'client ID invalid'; }
    else if (data.gmail_authorized) { g.className = 'email-tag verified'; g.textContent = 'authorized'; }
    else if (data.gmail_client_secret_set) { g.className = 'email-tag risky'; g.textContent = 'sign in on Inboxes'; }
    else { g.className = 'email-tag guess'; g.textContent = 'not set'; }
  }
  const m = document.getElementById('m365-status');
  if (m) {
    const realM = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test((data.m365_client_id || '').trim());
    if (data.m365_client_id && !realM) { m.className = 'email-tag invalid'; m.textContent = 'client ID invalid'; }
    else if (data.m365_authorized) { m.className = 'email-tag verified'; m.textContent = 'authorized'; }
    else if (data.m365_client_id) { m.className = 'email-tag risky'; m.textContent = 'sign in on Inboxes'; }
    else { m.className = 'email-tag guess'; m.textContent = 'not set'; }
  }
  tag('reoon-status', data.reoon_api_key_set, 'set');
  tag('zerobounce-status', data.zerobounce_api_key_set, 'set');
  tag('millionverifier-status', data.millionverifier_api_key_set, 'set');
  tag('hunter-status', data.hunter_api_key_set, 'set');
  setValSafe('reacher-url', data.reacher_url);
  tag('reacher-status', Boolean((data.reacher_url || '').trim()), 'connected');
  const verifierCount = [data.reoon_api_key_set, data.zerobounce_api_key_set, data.millionverifier_api_key_set, data.hunter_api_key_set, Boolean((data.reacher_url || '').trim())].filter(Boolean).length;
  const sumVer = document.getElementById('settings-sum-verifiers');
  if (sumVer) sumVer.textContent = verifierCount + ' / 5 ready';

  // AI & Universal endpoints
  setValSafe('openai-base-url', data.openai_base_url);
  setValSafe('openai-model', data.openai_model);
  setValSafe('searxng-url', data.searxng_url);
  setValSafe('fetch-backend-select', data.fetch_backend || 'auto');
  const renderJsEl = document.getElementById('fetch-render-js');
  if (renderJsEl) renderJsEl.checked = data.fetch_render_js !== false;
  setValSafe('calendar-provider', data.calendar_provider || '');
  setValSafe('calcom-api-url', data.calcom_api_url);
  setValSafe('calcom-event-type-id', data.calcom_event_type_id);
  setValSafe('google-calendar-id', data.google_calendar_id);
  setValSafe('twenty-url', data.twenty_base_url);
  setValSafe('telegram-chat', data.telegram_chat_id);
  const webhookBase = (typeof window !== 'undefined' && window.location && window.location.origin) ? window.location.origin : '';
  setValSafe('calcom-webhook-url', webhookBase + '/api/webhooks/calcom');

  savedPh('openai-key', data.openai_api_key_set, 'API key (or sk-none)');
  savedPh('openrouter-key', data.openrouter_api_key_set, 'sk-or-v1-...');
  savedPh('deepseek-key', data.deepseek_api_key_set, 'sk-...');
  savedPh('gemini-key', data.gemini_api_key_set, 'AIzaSy...');
  savedPh('xai-key', data.xai_api_key_set, 'xai-...');
  savedPh('groq-key', data.groq_api_key_set, 'gsk_...');
  savedPh('mistral-key', data.mistral_api_key_set, 'Mistral API key');
  savedPh('together-key', data.together_api_key_set, 'Together API key');
  savedPh('fireworks-key', data.fireworks_api_key_set, 'fw_...');
  savedPh('cerebras-key', data.cerebras_api_key_set, 'csk-...');
  savedPh('anthropic-key', data.anthropic_api_key_set, 'sk-ant-...');

  savedPh('apollo-key', data.apollo_api_key_set, 'B2B companies + people match');
  savedPh('prospeo-key', data.prospeo_api_key_set, 'Verified B2B work emails');
  savedPh('exa-key', data.exa_api_key_set, '$10 free credits (~2k searches)');
  savedPh('brave-key', data.brave_api_key_set, 'BSA...');
  savedPh('google-places-key', data.google_places_api_key_set, 'AIza... ($200/mo free credit)');
  savedPh('tavily-key', data.tavily_api_key_set, 'tvly-...');
  savedPh('firecrawl-key', data.firecrawl_api_key_set, 'fc-...');
  savedPh('serper-key', data.serper_api_key_set, '2,500 free queries');
  savedPh('scavio-key', data.scavio_api_key_set, 'Scavio Search + Maps API key');
  savedPh('tinyfish-key', data.tinyfish_api_key_set, 'TinyFish browser agent key');
  savedPh('calcom-key', data.calcom_api_key_set, 'cal_live_...');
  savedPh('calcom-webhook-secret', data.calcom_webhook_secret_set, 'Enter webhook signing secret');
  savedPh('google-calendar-access-token', data.google_calendar_access_token_set, 'OAuth access token (ya29....)');
  savedPh('m365-calendar-access-token', data.m365_calendar_access_token_set, 'Microsoft Graph access token');
  savedPh('webhook-url', data.webhook_url_set, 'https://hooks.example.com/leadgen');
  savedPh('twenty-key', data.twenty_api_key_set, 'Enter API key');
  savedPh('telegram-token', data.telegram_bot_token_set, 'bot123456:ABC-DEF...');
  savedPh('slack-webhook', data.slack_webhook_url_set, 'https://hooks.slack.com/services/...');

  tag('openai-compat-status', Boolean((data.openai_base_url || '').trim() || data.openai_api_key_set), 'configured');
  tag('openrouter-status', data.openrouter_api_key_set, 'set');
  tag('deepseek-status', data.deepseek_api_key_set, 'set');
  tag('gemini-status', data.gemini_api_key_set, 'set');
  tag('xai-status', data.xai_api_key_set, 'set');
  tag('groq-status', data.groq_api_key_set, 'set');
  tag('mistral-status', data.mistral_api_key_set, 'set');
  tag('together-status', data.together_api_key_set, 'set');
  tag('fireworks-status', data.fireworks_api_key_set, 'set');
  tag('cerebras-status', data.cerebras_api_key_set, 'set');
  tag('anthropic-status', data.anthropic_api_key_set, 'set');

  const aiKeyCount = [
    data.openrouter_api_key_set, data.gemini_api_key_set, data.anthropic_api_key_set,
    data.deepseek_api_key_set, data.xai_api_key_set, data.groq_api_key_set,
    data.mistral_api_key_set, data.together_api_key_set, data.fireworks_api_key_set,
    data.cerebras_api_key_set,
  ].filter(Boolean).length;
  tag('ai-keys-summary', aiKeyCount > 0, aiKeyCount + ' / 10 set');
  const sumAi = document.getElementById('settings-sum-ai');
  if (sumAi) sumAi.textContent = aiKeyCount + ' / 10 set';

  tag('apollo-status', data.apollo_api_key_set, 'set');
  tag('prospeo-status', data.prospeo_api_key_set, 'set');
  tag('exa-status', data.exa_api_key_set, 'set');
  tag('brave-status', data.brave_api_key_set, 'set');
  tag('google-places-status', data.google_places_api_key_set, 'set');
  tag('tavily-status', data.tavily_api_key_set, 'set');
  tag('firecrawl-status', data.firecrawl_api_key_set, 'set');
  tag('serper-status', data.serper_api_key_set, 'set');
  tag('scavio-status', data.scavio_api_key_set, 'set');
  tag('tinyfish-status', data.tinyfish_api_key_set, 'set');
  tag('searxng-status', Boolean((data.searxng_url || '').trim()), 'set');
  tag('calcom-status', data.calcom_api_key_set, 'set');
  tag('calcom-webhook-status', data.calcom_webhook_secret_set, 'set');
  tag('google-calendar-status', data.google_calendar_access_token_set, 'set');
  tag('m365-calendar-status', data.m365_calendar_access_token_set, 'set');
  tag('webhook-url-status', data.webhook_url_set, 'set');
  tag('twenty-status', Boolean(data.twenty_api_key_set || (data.twenty_base_url || '').trim()), 'set');
  tag('telegram-status', Boolean(data.telegram_bot_token_set && (data.telegram_chat_id || '').trim()), 'set');
  tag('slack-status', data.slack_webhook_url_set, 'set');
  tag('linkedin-status', Boolean((data.linkedin_email || '').trim() && data.linkedin_password_set), 'set');
  tag('cloudflare-status', Boolean((data.cloudflare_account_id || '').trim() && data.cloudflare_api_token_set), 'configured');
  await loadComplianceSettings();
}

function setSettingsSubtab(tab, btn) {
  const chosen = tab || 'email';
  document.querySelectorAll('#settings-subtabs .subtab-btn').forEach(b => {
    const active = (typeof b.getAttribute === 'function' ? b.getAttribute('data-settings-tab') : '') === chosen || b === btn;
    b.classList.toggle('active', active);
    if (typeof b.setAttribute === 'function') b.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  document.querySelectorAll('#settings .settings-pane').forEach(p => {
    const pt = typeof p.getAttribute === 'function' ? p.getAttribute('data-settings-tab') : '';
    p.classList.toggle('subview-hidden', pt !== chosen);
  });
  if (chosen === 'account') loadAccountSettings();
}

async function loadComplianceSettings() {
  if (!document.getElementById('compliance-card')) return;
  const data = await api('/api/settings/compliance');
  if (!data || data.error) return;
  const setVal = (id, val) => { const el = document.getElementById(id); if (el) el.value = val == null ? '' : String(val); };
  const setChk = (id, val) => { const el = document.getElementById(id); if (el) el.checked = !!val; };
  setVal('comp-postal', data.postal_address || '');
  setVal('comp-optout', data.opt_out_line || '');
  setVal('comp-from-name', data.from_name || '');
  setVal('comp-daily-limit', data.daily_limit ?? 50);
  setVal('comp-inbox-cap', data.per_inbox_daily_cap ?? 30);
  setChk('comp-require-approval', data.require_approval !== false);
  setChk('comp-send-risky', !!data.send_to_risky);

  const wu = data.warmup || {};
  setVal('comp-wu-start', wu.start_date || '');
  setVal('comp-wu-min', wu.min_days ?? 14);
  setVal('comp-wu-initial', wu.start_sends ?? 5);
  setVal('comp-wu-inc', wu.daily_increase ?? 3);

  const sw = data.send_window || {};
  setChk('comp-sw-enabled', !!sw.enabled);
  setVal('comp-sw-start', sw.start || '08:00');
  setVal('comp-sw-end', sw.end || '17:00');
  setVal('comp-sw-days', sw.days || 'mon-fri');
  setVal('comp-sw-tz', sw.timezone || 'America/New_York');

  const qh = data.quiet_hours || {};
  setChk('comp-qh-enabled', qh.enabled !== false);
  setVal('comp-qh-start', qh.start || '22:00');
  setVal('comp-qh-end', qh.end || '07:00');
  setVal('comp-qh-tz', qh.timezone || 'America/New_York');
}

async function saveComplianceSettings() {
  const val = id => String((document.getElementById(id) || {}).value ?? '').trim();
  const chk = id => !!(document.getElementById(id) || {}).checked;
  const btn = document.getElementById('comp-save-btn');
  const limitRaw = val('comp-daily-limit');
  const dailyLimit = limitRaw === '' ? 50 : Number(limitRaw);
  const inboxCapRaw = val('comp-inbox-cap');
  const inboxCap = inboxCapRaw === '' ? 30 : Number(inboxCapRaw);
  const payload = {
    postal_address: val('comp-postal'),
    opt_out_line: val('comp-optout'),
    from_name: val('comp-from-name'),
    daily_limit: Number.isFinite(dailyLimit) ? Math.trunc(dailyLimit) : -1,
    per_inbox_daily_cap: Number.isFinite(inboxCap) ? Math.trunc(inboxCap) : 30,
    require_approval: chk('comp-require-approval'),
    send_to_risky: chk('comp-send-risky'),
    warmup: {
      start_date: val('comp-wu-start'),
      min_days: Math.max(0, Number(val('comp-wu-min') || 14)),
      start_sends: Math.max(1, Number(val('comp-wu-initial') || 5)),
      daily_increase: Math.max(1, Number(val('comp-wu-inc') || 3)),
    },
    send_window: {
      enabled: chk('comp-sw-enabled'),
      start: val('comp-sw-start') || '08:00',
      end: val('comp-sw-end') || '17:00',
      days: val('comp-sw-days') || 'mon-fri',
      timezone: val('comp-sw-tz') || 'America/New_York',
    },
    quiet_hours: {
      enabled: chk('comp-qh-enabled'),
      start: val('comp-qh-start') || '22:00',
      end: val('comp-qh-end') || '07:00',
      timezone: val('comp-qh-tz') || 'America/New_York',
    },
  };
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/settings/compliance', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload),
    });
    if (res && res.success) {
      showToast('Compliance & schedule saved.', 'success');
      await loadComplianceSettings();
      loadSendingModeCard();
    } else {
      showToast(failMsg(res, 'Could not save compliance settings.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

function saveUniversalBrain() {
  const payload = {
    OPENAI_BASE_URL: (document.getElementById('openai-base-url')?.value || '').trim(),
    OPENAI_MODEL: (document.getElementById('openai-model')?.value || '').trim(),
  };
  const key = (document.getElementById('openai-key')?.value || '');
  if (key) payload.OPENAI_API_KEY = key;
  saveEnv(payload, 'Universal OpenAI-compatible brain saved.').then(loadSettings);
}

function saveCloudModelKeys() {
  const payload = {};
  const map = [
    ['openrouter-key', 'OPENROUTER_API_KEY'],
    ['deepseek-key', 'DEEPSEEK_API_KEY'],
    ['gemini-key', 'GEMINI_API_KEY'],
    ['xai-key', 'XAI_API_KEY'],
    ['groq-key', 'GROQ_API_KEY'],
    ['mistral-key', 'MISTRAL_API_KEY'],
    ['together-key', 'TOGETHER_API_KEY'],
    ['fireworks-key', 'FIREWORKS_API_KEY'],
    ['cerebras-key', 'CEREBRAS_API_KEY'],
    ['anthropic-key', 'ANTHROPIC_API_KEY'],
  ];
  for (const [id, envKey] of map) {
    const val = ((document.getElementById(id) || {}).value || '').trim();
    if (val) payload[envKey] = val;
  }
  if (!Object.keys(payload).length) { showToast('No keys entered. Existing keys preserved.', 'info'); return; }
  saveEnv(payload, 'Cloud model keys updated.').then(loadSettings);
}

async function fetchSettingsOpenAiModels(btn) {
  const baseUrl = ((document.getElementById('openai-base-url') || {}).value || '').trim();
  const menu = document.getElementById('openai-model-menu');
  const inp = document.getElementById('openai-model');
  if (!menu || !inp) return;
  if (btn) { btn.disabled = true; btn.textContent = 'Fetching…'; }
  try {
    const res = await fetchModelsForProvider('custom', baseUrl, 'OPENAI_API_KEY', true);
    const models = (res && Array.isArray(res.models)) ? res.models : [];
    if (!models.length) {
      menu.innerHTML = '';
      menu.classList.remove('open');
      showToast((res && res.warning) || 'No models returned for this endpoint.', 'error');
      return;
    }
    menu.className = 'model-menu open';
    menu.style.position = 'relative';
    menu.style.marginTop = '6px';
    menu.innerHTML = models.slice(0, 60).map(m =>
      '<button type="button" class="model-opt" onclick="pickSettingsOpenAiModel(' + jsq(m.id) + ')">' +
        '<span class="model-opt-main">' + escHtml(m.id) + '</span>' +
        '<span class="model-opt-meta">' + escHtml(formatModelMeta(m)) + '</span>' +
      '</button>'
    ).join('');
    showToast((res.source === 'live' ? 'Loaded ' + models.length + ' live models.' : 'Showing curated fallback models.'), res.ok ? 'success' : 'info');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Fetch Live Models'; }
  }
}

function pickSettingsOpenAiModel(id) {
  const inp = document.getElementById('openai-model');
  const menu = document.getElementById('openai-model-menu');
  if (inp) inp.value = id;
  if (menu) menu.classList.remove('open');
}

function saveSearchTools() {
  const renderJsEl = document.getElementById('fetch-render-js');
  const payload = {
    SEARXNG_URL: ((document.getElementById('searxng-url') || {}).value || '').trim(),
    FETCH_BACKEND: ((document.getElementById('fetch-backend-select') || {}).value || 'auto').trim(),
    FETCH_RENDER_JS: (renderJsEl && !renderJsEl.checked) ? 'false' : 'true',
  };
  const keyMap = [
    ['apollo-key', 'APOLLO_API_KEY'],
    ['prospeo-key', 'PROSPEO_API_KEY'],
    ['exa-key', 'EXA_API_KEY'],
    ['brave-key', 'BRAVE_API_KEY'],
    ['google-places-key', 'GOOGLE_PLACES_API_KEY'],
    ['tavily-key', 'TAVILY_API_KEY'],
    ['firecrawl-key', 'FIRECRAWL_API_KEY'],
    ['serper-key', 'SERPER_API_KEY'],
    ['scavio-key', 'SCAVIO_API_KEY'],
    ['tinyfish-key', 'TINYFISH_API_KEY'],
  ];
  for (const [elId, envName] of keyMap) {
    const val = ((document.getElementById(elId) || {}).value || '').trim();
    if (val) payload[envName] = val;
  }
  saveEnv(payload, 'Lead Gen API & stealth fetch settings updated.').then(loadSettings);
}

async function testLeadGenApi(btn) {
  const svc = ((document.getElementById('lead-api-test-select') || {}).value || '').trim();
  const keyFieldMap = {
    apollo: 'apollo-key', prospeo: 'prospeo-key', serper: 'serper-key',
    exa: 'exa-key', brave: 'brave-key', google_places: 'google-places-key',
    tavily: 'tavily-key', firecrawl: 'firecrawl-key',
  };
  const typedKey = keyFieldMap[svc] ? ((document.getElementById(keyFieldMap[svc]) || {}).value || '').trim() : '';
  const outEl = document.getElementById('searxng-test-result');
  if (btn) btn.disabled = true;
  if (outEl) { outEl.className = 'muted'; outEl.textContent = 'Testing ' + svc + '…'; }
  try {
    const res = await api('/api/settings/test-lead-api', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({service: svc, api_key: typedKey}),
    });
    const ok = !!(res && res.success);
    const msg = (res && res.message) || 'API test failed.';
    if (outEl) { outEl.className = ok ? 'email-tag verified' : 'email-tag invalid'; outEl.textContent = msg; }
    showToast(msg, ok ? 'success' : 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function testSearxngUrl(btn) {
  const url = ((document.getElementById('searxng-url') || {}).value || '').trim();
  const outEl = document.getElementById('searxng-test-result');
  if (btn) btn.disabled = true;
  if (outEl) outEl.textContent = 'Checking SearXNG JSON…';
  try {
    const res = await api('/api/settings/test-searxng', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({searxng_url: url}),
    });
    const ok = !!(res && res.success);
    const msg = (res && res.message) || 'Could not reach SearXNG.';
    if (outEl) { outEl.className = ok ? 'email-tag verified' : 'email-tag invalid'; outEl.textContent = msg; }
    showToast(msg, ok ? 'success' : 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function copyCalcomWebhookUrl() {
  const el = document.getElementById('calcom-webhook-url');
  const url = ((el && el.value) || ((typeof window !== 'undefined' && window.location && window.location.origin) ? window.location.origin : '') + '/api/webhooks/calcom');
  if (navigator && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    navigator.clipboard.writeText(url).then(
      () => showToast('Copied Cal.com webhook URL.', 'success'),
      () => showToast('Could not copy URL — select and copy from the field.', 'error')
    );
  } else {
    showToast('Webhook URL: ' + url, 'info');
  }
}

function saveIntegrations() {
  const val = id => ((document.getElementById(id) || {}).value || '').trim();
  const payload = {
    CALENDAR_PROVIDER: val('calendar-provider'),
    CALCOM_API_URL: val('calcom-api-url'),
    CALCOM_EVENT_TYPE_ID: val('calcom-event-type-id'),
    GOOGLE_CALENDAR_ID: val('google-calendar-id'),
    TWENTY_BASE_URL: val('twenty-url'),
    TELEGRAM_CHAT_ID: val('telegram-chat'),
  };
  const cc = (document.getElementById('calcom-key') || {}).value;
  const cws = (document.getElementById('calcom-webhook-secret') || {}).value;
  const gcalTok = (document.getElementById('google-calendar-access-token') || {}).value;
  const m365Tok = (document.getElementById('m365-calendar-access-token') || {}).value;
  const whUrl = val('webhook-url');
  const tw = (document.getElementById('twenty-key') || {}).value;
  const tg = (document.getElementById('telegram-token') || {}).value;
  const sl = (document.getElementById('slack-webhook') || {}).value;
  if (cc) payload.CALCOM_API_KEY = cc;
  if (cws) payload.CALCOM_WEBHOOK_SECRET = cws;
  if (gcalTok) payload.GOOGLE_CALENDAR_ACCESS_TOKEN = gcalTok;
  if (m365Tok) payload.M365_CALENDAR_ACCESS_TOKEN = m365Tok;
  if (whUrl) payload.WEBHOOK_URL = whUrl;
  if (tw) payload.TWENTY_API_KEY = tw;
  if (tg) payload.TELEGRAM_BOT_TOKEN = tg;
  if (sl) payload.SLACK_WEBHOOK_URL = sl;
  saveEnv(payload, 'Integrations & alerts updated.').then(loadSettings);
}

async function testIntegrationConnection(btn) {
  const service = ((document.getElementById('integration-test-service') || {}).value || 'telegram').trim();
  const resultEl = document.getElementById('integration-test-result');
  const sendPing = !!(document.getElementById('integration-test-ping') || {}).checked;
  const payload = { service };
  const val = id => ((document.getElementById(id) || {}).value || '').trim();
  if (service === 'telegram') {
    const tok = val('telegram-token');
    const cid = val('telegram-chat');
    if (tok) payload.telegram_bot_token = tok;
    if (cid) payload.telegram_chat_id = cid;
  } else if (service === 'slack') {
    const hook = val('slack-webhook');
    if (hook) payload.slack_webhook_url = hook;
    payload.send_test = sendPing;
  } else if (service === 'calcom') {
    const key = val('calcom-key');
    if (key) payload.calcom_api_key = key;
  } else if (service === 'twenty') {
    const url = val('twenty-url');
    const key = val('twenty-key');
    if (url) payload.twenty_base_url = url;
    if (key) payload.twenty_api_key = key;
  }
  if (btn) btn.disabled = true;
  if (resultEl) resultEl.textContent = 'Testing connection…';
  try {
    const res = await api('/api/integrations/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const ok = !!(res && res.success);
    const msg = (res && res.message) || 'Connection test failed.';
    if (resultEl) {
      resultEl.innerHTML = '<span class="email-tag ' + (ok ? 'verified' : 'invalid') + '">' +
        (ok ? 'Connected' : 'Failed') + '</span> ' + escHtml(msg);
    }
    showToast(msg, ok ? 'success' : 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function saveGmail() {
  const payload = {GMAIL_CLIENT_ID: document.getElementById('gmail-id').value.trim()};
  const sec = document.getElementById('gmail-secret').value;
  if (sec) payload.GMAIL_CLIENT_SECRET = sec;
  saveEnv(payload, 'Saved. Now sign in on the Inboxes tab.').then(loadSettings);
}

function jumpSettings(targetId) {
  const el = document.getElementById(targetId);
  if (el && typeof el.closest === 'function') {
    const panel = el.closest('.settings-pane');
    const tab = panel && typeof panel.getAttribute === 'function' ? panel.getAttribute('data-settings-tab') : '';
    if (tab) setSettingsSubtab(tab);
  }
  if (el && el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function switchEmailProvider(provider) {
  viewEmailProvider(provider);
  try {
    const res = await api('/api/settings/email-provider', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider }),
    });
    if (res && res.success) {
      showToast('Active email provider switched to ' + res.provider + '.', 'success');
      loadSettings();
    } else {
      showToast(failMsg(res, 'Could not switch email provider.'), 'error');
    }
  } catch (e) {
    showToast('Could not switch email provider.', 'error');
  }
}

function fillResendPreset() {
  viewEmailProvider('smtp');
  const hostEl = document.getElementById('smtp-host');
  const portEl = document.getElementById('smtp-port');
  const userEl = document.getElementById('smtp-user');
  const fromEl = document.getElementById('smtp-from');
  const passEl = document.getElementById('smtp-pass');
  const imapHostEl = document.getElementById('imap-host');
  if (hostEl) hostEl.value = 'smtp.resend.com';
  if (portEl) portEl.value = '587';
  if (userEl) userEl.value = 'resend';
  if (fromEl && !fromEl.value) fromEl.value = 'onboarding@resend.dev';
  if (imapHostEl) imapHostEl.value = '';
  if (passEl) {
    passEl.placeholder = 'Paste Resend API key (re_...)';
    passEl.focus();
  }
  showToast('Resend Sandbox SMTP preset loaded (From: onboarding@resend.dev). Paste your re_... API key, then click Save & Activate SMTP.', 'info');
}

async function saveSmtp(activateProvider) {
  const payload = {
    SMTP_HOST: document.getElementById('smtp-host').value.trim(),
    SMTP_PORT: document.getElementById('smtp-port').value.trim(),
    SMTP_USERNAME: document.getElementById('smtp-user').value.trim(),
    SMTP_FROM: (document.getElementById('smtp-from')?.value || '').trim(),
  };
  const pass = document.getElementById('smtp-pass').value;
  if (pass) payload.SMTP_PASSWORD = pass;
  // Blank IMAP fields fall back to the SMTP ones. A typed IMAP password wins;
  // otherwise the checkbox clears it back to the SMTP one, and an unticked
  // empty box keeps whatever IMAP password is saved.
  payload.IMAP_HOST = document.getElementById('imap-host').value.trim();
  payload.IMAP_PORT = document.getElementById('imap-port').value.trim();
  payload.IMAP_USERNAME = document.getElementById('imap-user').value.trim();
  const imapPass = document.getElementById('imap-pass').value;
  if (imapPass) payload.IMAP_PASSWORD = imapPass;
  else if (document.getElementById('imap-same-pass').checked) payload.IMAP_PASSWORD = '';
  const envOk = await saveEnv(payload, activateProvider ? 'SMTP settings saved.' : 'SMTP credentials saved.');
  if (!envOk) return;
  if (activateProvider) {
    const provRes = await api('/api/settings/email-provider', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({provider: 'smtp'}),
    });
    if (provRes && provRes.success) {
      showToast('Active email provider switched to SMTP.', 'success');
    } else {
      showToast(failMsg(provRes, 'Credentials saved, but could not switch active provider to SMTP.'), 'error');
    }
  }
  loadSettings();
}

async function testSmtpConnection(btn) {
  const statusEl = document.getElementById('smtp-test-result');
  const payload = {
    smtp_host: (document.getElementById('smtp-host')?.value || '').trim(),
    smtp_port: (document.getElementById('smtp-port')?.value || '').trim(),
    smtp_username: (document.getElementById('smtp-user')?.value || '').trim(),
    smtp_password: document.getElementById('smtp-pass')?.value || '',
    imap_host: (document.getElementById('imap-host')?.value || '').trim(),
    imap_port: (document.getElementById('imap-port')?.value || '').trim(),
    imap_username: (document.getElementById('imap-user')?.value || '').trim(),
    imap_password: document.getElementById('imap-pass')?.value || '',
    imap_same_pass: !!document.getElementById('imap-same-pass')?.checked,
  };
  if (btn) btn.disabled = true;
  if (statusEl) {
    statusEl.className = 'muted';
    statusEl.textContent = 'Testing SMTP + IMAP...';
  }
  try {
    const res = await api('/api/settings/test-smtp', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload),
    });
    const ok = !!(res && res.success);
    const msg = (res && res.message) || 'Could not reach SMTP test endpoint.';
    if (statusEl) {
      statusEl.className = ok ? 'email-tag verified' : 'email-tag invalid';
      statusEl.textContent = msg;
    }
    showToast(msg, ok ? 'success' : 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function saveMicrosoft() {
  const client = document.getElementById('m365-client').value.trim();
  if (!client) { showToast('Paste the Application (client) ID first.', 'error'); return; }
  saveEnv({M365_CLIENT_ID: client, M365_TENANT_ID: document.getElementById('m365-tenant').value.trim()},
          'Saved. Now sign in on the Inboxes tab.').then(loadSettings);
}

function saveVerifiers() {
  const payload = {};
  const reacherEl = document.getElementById('reacher-url');
  if (reacherEl) payload.REACHER_URL = (reacherEl.value || '').trim();
  const r = (document.getElementById('reoon-key') || {}).value;
  const z = (document.getElementById('zerobounce-key') || {}).value;
  const mv = (document.getElementById('millionverifier-key') || {}).value;
  const h = (document.getElementById('hunter-key') || {}).value;
  if (r) payload.REOON_API_KEY = r;
  if (z) payload.ZEROBOUNCE_API_KEY = z;
  if (mv) payload.MILLIONVERIFIER_API_KEY = mv;
  if (h) payload.HUNTER_API_KEY = h;
  if (!Object.keys(payload).length) { showToast('Enter at least one key or URL first.', 'error'); return; }
  saveEnv(payload, 'Verification settings saved.').then(loadSettings);
}

async function testVerifierApi(btn) {
  const svc = ((document.getElementById('verifier-api-test-select') || {}).value || '').trim();
  const map = { reoon: 'reoon-key', zerobounce: 'zerobounce-key', millionverifier: 'millionverifier-key', hunter: 'hunter-key' };
  const typedKey = map[svc] ? ((document.getElementById(map[svc]) || {}).value || '').trim() : '';
  const outEl = document.getElementById('reacher-test-result');
  if (btn) btn.disabled = true;
  if (outEl) { outEl.className = 'muted'; outEl.textContent = 'Checking ' + svc + '…'; }
  try {
    const res = await api('/api/settings/test-lead-api', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({service: svc, api_key: typedKey}),
    });
    const ok = !!(res && res.success);
    const msg = (res && res.message) || 'Verifier check failed.';
    if (outEl) { outEl.className = ok ? 'email-tag verified' : 'email-tag invalid'; outEl.textContent = msg; }
    showToast(msg, ok ? 'success' : 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function testReacherUrl(btn) {
  const url = ((document.getElementById('reacher-url') || {}).value || '').trim();
  const outEl = document.getElementById('reacher-test-result');
  if (btn) btn.disabled = true;
  if (outEl) outEl.textContent = 'Probing Reacher…';
  try {
    const res = await api('/api/settings/test-reacher', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({reacher_url: url}),
    });
    const ok = !!(res && res.success);
    const msg = (res && res.message) || 'Could not reach Reacher.';
    if (outEl) { outEl.className = ok ? 'email-tag verified' : 'email-tag invalid'; outEl.textContent = msg; }
    showToast(msg, ok ? 'success' : 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function runDiscoverFollowupResearch(btn) {
  if (btn) { btn.disabled = true; btn.textContent = 'Researching…'; }
  try {
    const res = await api('/api/research/run', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({limit: 5}),
    });
    if (res && (res.success || res.ok)) {
      showToast('Deep Research & OSINT finished on recent companies.', 'success');
      if (typeof loadToday === 'function') loadToday().catch(() => {});
    } else {
      showToast((res && res.message) || 'Research batch finished.', 'info');
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Deep Research Leads'; }
  }
}

async function saveEnv(payload, okMsg) {
  const data = await api('/api/settings/env', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(payload)
  });
  if (data && data.success) { showToast(okMsg, 'success'); return true; }
  showToast((data && data.message) || 'Save failed — is the dashboard still running?', 'error');
  return false;
}

// Secrets are only sent when typed: an empty box means "keep the saved one".
function saveInstantly() {
  const key = document.getElementById('instantly-key').value.trim();
  if (!key) { showToast('Enter a new key first. The saved one is kept.', 'error'); return; }
  saveEnv({INSTANTLY_API_KEY: key}, 'Instantly API key saved.').then(loadSettings);
}

function saveLinkedIn() {
  const payload = {LINKEDIN_EMAIL: document.getElementById('linkedin-email').value.trim()};
  const pass = document.getElementById('linkedin-password').value;
  if (pass) payload.LINKEDIN_PASSWORD = pass;
  saveEnv(payload, 'LinkedIn credentials saved.').then(loadSettings);
}

function saveCloudflare() {
  const payload = {CLOUDFLARE_ACCOUNT_ID: document.getElementById('cf-account-id').value.trim()};
  const token = document.getElementById('cf-api-token').value.trim();
  if (token) payload.CLOUDFLARE_API_TOKEN = token;
  saveEnv(payload, 'Cloudflare credentials saved.').then(loadSettings);
}

async function testInstantly() {
  const key = document.getElementById('instantly-key').value.trim();
  const el = document.getElementById('instantly-test-result');
  el.innerHTML = '<div class="test-result pending">Testing&hellip;</div>';
  const data = await api('/api/settings/test-instantly', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({api_key: key})
  });
  if (!data) {
    el.innerHTML = '<div class="test-result error">Could not reach the dashboard server.</div>';
    return;
  }
  el.innerHTML = '<div class="test-result ' + (data.success ? 'success' : 'error') + '">' + escHtml(failMsg(data, '')) + '</div>';
}

// ── Controls ──

async function loadLeadGenStatus() {
  const data = await api('/api/leadgen/status');
  const headerDot = document.getElementById('header-dot');
  const headerText = document.getElementById('header-status-text');

  if (_locked) return;  // the header already says "Locked"
  if (!data) {
    headerDot.className = 'status-dot offline';
    headerText.textContent = 'Offline';
    // The Controls tab must not read a dead server as "Stopped".
    document.getElementById('control-dot').className = 'dot offline';
    const label = document.getElementById('control-label');
    label.className = 'label stopped';
    label.textContent = 'Offline';
    document.getElementById('control-meta').textContent = "Can't reach LeadGen right now.";
    return;
  }
  const running = !!data.running;

  headerDot.className = 'status-dot ' + (running ? 'running' : 'stopped');
  headerText.textContent = running ? 'LeadGen is running' : 'LeadGen is stopped';
  document.getElementById('control-dot').className = 'dot ' + (running ? 'running' : 'stopped');
  const label = document.getElementById('control-label');
  label.className = 'label ' + (running ? 'running' : 'stopped');
  label.textContent = running ? 'Running' : 'Stopped';

  const meta = document.getElementById('control-meta');
  if (running && data.pid) {
    let info = 'PID ' + escHtml(String(data.pid));
    if (data.started_at) info += ' &middot; started ' + formatDate(data.started_at);
    meta.innerHTML = info;
  } else {
    meta.innerHTML = 'LeadGen wakes every few minutes, does what needs doing, and sleeps.';
  }

  document.getElementById('btn-start').style.display = running ? 'none' : '';
  document.getElementById('btn-stop').style.display = running ? '' : 'none';
  syncTodayLoopBtn(running);
}

let _todayLoopRunning = false;
let _todayCycleBusy = false;
let _todayAgenticStatusHtml = '';

function syncTodayLoopBtn(running) {
  _todayLoopRunning = !!running;
  updateAsciiTelemetry(_todayLoopRunning);
  const btn = document.getElementById('today-loop-btn');
  if (!btn) return;
  btn.textContent = _todayLoopRunning ? 'Stop Loop' : 'Start Loop';
  btn.className = 'btn btn-sm ' + (_todayLoopRunning ? 'btn-danger' : 'btn-secondary');
}

function setTodayAgenticResult(html) {
  _todayAgenticStatusHtml = html || '';
  const resEl = document.getElementById('today-agentic-result');
  if (!resEl) return;
  if (_todayAgenticStatusHtml) {
    resEl.style.display = 'block';
    resEl.innerHTML = _todayAgenticStatusHtml;
  } else {
    resEl.style.display = 'none';
    resEl.innerHTML = '';
  }
}

function renderTodayAgentic(ag) {
  const el = document.getElementById('today-agentic');
  if (!el) return;
  if (!ag) { el.innerHTML = ''; return; }
  syncTodayLoopBtn(ag.running);

  const brainTxt = ag.brain_ready
    ? 'AI Brain: ' + escHtml(ag.brain_provider || 'ready') + (ag.brain_model ? ' (' + escHtml(ag.brain_model) + ')' : '')
    : (ag.brain_paused ? 'AI Brain paused' : 'AI Brain not ready');
  const brainTag = '<button type="button" class="agentic-chip ' + (ag.brain_ready ? 'good' : 'bad') +
    '" onclick="goTab(\'brain\')"><span class="dot"></span>' + brainTxt + '</button>';

  const spend = Number(ag.spend_today_usd || 0).toFixed(4);
  const maxUsd = Number(ag.max_daily_usd || 5).toFixed(2);
  const spendTag = '<button type="button" class="agentic-chip" onclick="goTab(\'usage\')">Budget: $' +
    spend + ' / $' + maxUsd + '</button>';

  const mailTxt = ag.mailbox_ready
    ? 'Mailbox connected'
    : 'Mailbox deferred (drafts queue safely in Outbox)';
  const mailTag = '<button type="button" class="agentic-chip ' + (ag.mailbox_ready ? 'good' : 'warn') +
    '" onclick="goTab(' + jsq(ag.mailbox_ready ? 'inboxes' : 'settings') + ')">' + escHtml(mailTxt) + '</button>';

  const qhNote = ag.quiet_hours_active
    ? '<div class="agentic-note">Quiet hours active (' + escHtml(ag.quiet_hours_label || 'configured') +
      ') — background loop sleeps until the window opens. Quick actions below run immediately, or adjust in ' +
      '<a href="#" onclick="goTab(\'settings\');return false">Settings</a>.</div>'
    : '';

  el.innerHTML = '<div class="card agentic-card" aria-label="Agentic Workbench">' +
    '<div class="agentic-head">' +
      '<div><h2>Agentic Workbench</h2><p class="desc" style="margin:2px 0 0">Run prospecting, OSINT research, Clay AI, and draft writing anytime — even before connecting a mailbox.</p></div>' +
      '<div class="agentic-chips">' + brainTag + spendTag + mailTag + '</div>' +
    '</div>' +
    qhNote +
    '<div class="agentic-actions">' +
      '<button class="btn btn-secondary btn-sm" id="today-scout-btn" onclick="runTodayStage(\'/api/scout/run\', \'Scout Contacts\', this)">Scout Contacts</button>' +
      '<button class="btn btn-secondary btn-sm" id="today-research-btn" onclick="runTodayStage(\'/api/research/run\', \'Deep Research\', this, {limit: 5})">Deep Research (5)</button>' +
      '<button class="btn btn-secondary btn-sm" id="today-enrich-btn" onclick="runTodayStage(\'/api/enrichment/run\', \'Clay AI\', this, {limit: 10})">Enrich AI Columns</button>' +
      '<button class="btn btn-secondary btn-sm" id="today-writer-btn" onclick="runTodayStage(\'/api/writer/run\', \'Writer + Critic\', this)">Write Drafts</button>' +
    '</div>' +
    '<div id="today-agentic-result" class="agentic-result" style="display:' +
      (_todayAgenticStatusHtml ? 'block' : 'none') + '">' + _todayAgenticStatusHtml + '</div>' +
  '</div>';
}

async function toggleAgentLoopFromToday(btn) {
  const button = btn || document.getElementById('today-loop-btn');
  if (button) button.disabled = true;
  try {
    if (_todayLoopRunning) {
      await stopLeadGen();
    } else {
      await startLeadGen();
    }
    await loadToday();
  } finally {
    if (button) button.disabled = false;
  }
}

async function runAgenticCycleToday(btn) {
  if (_todayCycleBusy) return;
  _todayCycleBusy = true;
  const button = btn || document.getElementById('today-cycle-btn');
  const orig = 'Run Agentic Cycle';
  if (button) { button.disabled = true; button.textContent = 'Running cycle…'; }
  setTodayAgenticResult('Starting Scout &rarr; Deep Research &rarr; Clay Enrich &rarr; Writer + Critic&hellip;');
  let keepPolling = false;
  try {
    const res = await api('/api/agent/cycle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ background: true, research_limit: 3, enrich_limit: 5, include_writer: true }),
    });
    if (res && res.started) {
      keepPolling = true;
      await _pollAgenticCycle(button, orig);
      return;
    }
    if (res && res.success) {
      _showCycleComplete(res);
      await Promise.all([loadToday(), loadLiveStatus(), loadFunnel(), loadTodayActivity()]);
    } else {
      const err = (res && res.message) || 'Agentic cycle failed.';
      showToast(err, 'error');
      setTodayAgenticResult('Error: ' + escHtml(err));
    }
  } finally {
    if (!keepPolling) {
      _todayCycleBusy = false;
      if (button) { button.disabled = false; button.textContent = orig; }
    }
  }
}

function _showCycleComplete(res) {
  const steps = (res.steps_run || []).join(', ') || 'none';
  const summary = 'Cycle complete (' + steps + ') · +' + (res.prospects_added || 0) +
    ' new contact(s) · ' + (res.outbox_pending || 0) + ' draft(s) waiting in Outbox. ' +
    (res.note || '');
  showToast('Agentic cycle finished.', 'success');
  setTodayAgenticResult('<span>' + escHtml(summary) + '</span> ' +
    '<button class="btn btn-ghost btn-sm" onclick="goTab(\'outbox\')">Open Outbox</button>');
}

async function _pollAgenticCycle(button, origLabel) {
  const poll = async () => {
    try {
      const st = await api('/api/agent/cycle/status');
      if (!st) {
        _todayCycleBusy = false;
        if (button) { button.disabled = false; button.textContent = origLabel; }
        return;
      }
      if (st.running) {
        const done = (st.steps_done || []).join(', ');
        const cur = st.current_step ? 'Active: ' + escHtml(st.current_step) : 'Running…';
        setTodayAgenticResult(cur + (done ? ' · Done: ' + escHtml(done) : ''));
        setTimeout(poll, 2000);
        return;
      }
      _todayCycleBusy = false;
      if (button) { button.disabled = false; button.textContent = origLabel; }
      if (st.result && st.result.success) {
        _showCycleComplete(st.result);
        await Promise.all([loadToday(), loadLiveStatus(), loadFunnel(), loadTodayActivity()]);
      } else if (st.error) {
        showToast(st.error, 'error');
        setTodayAgenticResult('Error: ' + escHtml(st.error));
      }
    } catch (e) {
      _todayCycleBusy = false;
      if (button) { button.disabled = false; button.textContent = origLabel; }
    }
  };
  setTimeout(poll, 1000);
}

async function runTodayStage(endpoint, label, btn, payload) {
  const orig = btn ? btn.textContent : label;
  if (btn) { btn.disabled = true; btn.textContent = label + '…'; }
  setTodayAgenticResult('Running ' + escHtml(label) + '&hellip;');
  try {
    const res = await api(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
    if (res && res.success) {
      let detail = label + ' finished.';
      if (endpoint === '/api/scout/run') {
        detail = 'Scout finished · +' + (res.added || 0) + ' contact(s) (' + (res.prospects_after || 0) + ' total).';
      } else if (endpoint === '/api/writer/run') {
        detail = 'Writer finished · ' + (res.pending_outbox || 0) + ' draft(s) waiting in Outbox.';
      } else if (endpoint === '/api/enrichment/run') {
        detail = 'Clay AI finished · ' + (res.enriched_cells ?? res.result ?? 0) + ' cell(s) processed.';
      } else if (endpoint === '/api/research/run') {
        const count = Array.isArray(res.result) ? res.result.length : 1;
        detail = 'Deep Research finished · ' + count + ' company dossier(s) updated.';
      }
      showToast(label + ' complete.', 'success');
      setTodayAgenticResult(escHtml(detail));
      await Promise.all([loadToday(), loadLiveStatus(), loadFunnel(), loadTodayActivity()]);
    } else {
      const err = (res && res.message) || (label + ' failed.');
      showToast(err, 'error');
      setTodayAgenticResult('Error: ' + escHtml(err));
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = orig; }
  }
}

async function startLeadGen() {
  const btn = document.getElementById('btn-start');
  btn.disabled = true;
  try {
    const data = await api('/api/leadgen/start', {method: 'POST'});
    if (data && data.success) showToast('LeadGen started.', 'success');
    else showToast((data && data.message) || 'Failed to start.', 'error');
  } finally {
    btn.disabled = false;
  }
  loadLeadGenStatus();
  loadLogs();
}

async function stopLeadGen() {
  const btn = document.getElementById('btn-stop');
  const origText = btn.textContent || 'Stop LeadGen';
  btn.textContent = 'Stopping…';
  btn.disabled = true;
  try {
    const data = await api('/api/leadgen/stop', {method: 'POST'});
    if (data && data.success) showToast('LeadGen stopped.', 'success');
    else showToast((data && data.message) || 'Failed to stop.', 'error');
  } finally {
    btn.textContent = origText;
    btn.disabled = false;
  }
  loadLeadGenStatus();
  loadLogs();
}

let _rawLogLines = [];

function filterLogs() {
  const el = document.getElementById('log-viewer');
  if (!el || !el.dataset.hasLogs) return;
  const q = ((document.getElementById('log-search') || {}).value || '').trim().toLowerCase();
  const lvl = ((document.getElementById('log-level') || {}).value || '').trim().toUpperCase();
  const stickChk = document.getElementById('log-autoscroll-toggle');
  const autoScroll = stickChk ? !!stickChk.checked : true;
  const lines = _rawLogLines.filter(line => {
    const s = String(line || '');
    if (lvl && !s.toUpperCase().includes(lvl)) return false;
    if (q && !s.toLowerCase().includes(q)) return false;
    return true;
  });
  const stick = autoScroll && (el.scrollTop + el.clientHeight >= el.scrollHeight - 30);
  el.textContent = lines.length ? lines.join('\n') : 'No log lines match the active filter.';
  if (stick) el.scrollTop = el.scrollHeight;
}

async function loadLogs() {
  const data = await api('/api/leadgen/logs');
  const el = document.getElementById('log-viewer');
  if (!el) return;
  if (!data) {
    if (!el.dataset.hasLogs) {
      el.textContent = "Can't reach LeadGen right now — logs unavailable.";
    }
    return;
  }
  if (data.lines && data.lines.length) {
    _rawLogLines = data.lines;
    el.dataset.hasLogs = '1';
    filterLogs();
  } else {
    _rawLogLines = [];
    delete el.dataset.hasLogs;
    el.textContent = 'No logs yet. Start LeadGen to see activity.';
  }
}

// ── Pipeline data ──

// Calls today per subscription — each labelled with the provider it ran on.
function brainCallChips(data) {
  const chip = (label, n) => '<span class="chip">' + label + ' calls today <b>' + escHtml(String(n || 0)) + '</b></span>';
  const codex = data.codex_calls_today || 0;
  const st = data.brain_status || {};
  // A paused brain must not look healthy: say so, and why.
  const paused = st.status === 'paused'
    ? '<span class="chip" title="' + escHtml(st.reason || '') + '">' +
      escHtml(st.provider === 'codex' ? 'Codex' : 'Brain') + ' <b>paused</b>: ' +
      escHtml((st.reason || '').slice(0, 120)) + '</span>'
    : '';
  if (data.brain_provider === 'codex') {
    return paused + chip('Codex', codex) + (data.claude_calls_today ? chip('Claude', data.claude_calls_today) : '');
  }
  return paused + chip('Claude', data.claude_calls_today) + (codex ? chip('Codex', codex) : '');
}

function fmtTokens(n) {
  n = n || 0;
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(n);
}


function emailTag(p) {
  if (!p.email) return '';
  // Fall back to the legacy boolean for rows predating email_status.
  const status = String(p.email_status || (p.email_verified ? 'verified' : 'unknown')).toLowerCase();
  if (!own(STATUS, status)) return '';
  const m = statusMeta(status);
  return ' <span class="mini t-' + m.tone + '" title="Email ' + escHtml(m.label.toLowerCase()) + '">' +
    escHtml(m.label) + '</span>';
}

// Quota gauges for the ACTIVE provider only: Claude's are the numbers
// `/usage` shows in Claude Code; Codex's are the ChatGPT plan's limits.
// When they can't be read, say so rather than hiding the card.
function quotaCardHtml(data) {
  const provider = data && data.quota_provider;
  if (!provider) return '';
  const title = provider === 'codex' ? 'Codex (ChatGPT plan) Quota' : 'Claude Subscription Quota';
  let html = '<h2>' + escHtml(title) + '</h2>';
  if (!data.quota || !Object.keys(data.quota).length) {
    const why = provider === 'codex'
      ? "Quota unavailable: LeadGen couldn't read your ChatGPT plan's limits (check codex login, the Codex CLI version, and network)."
      : "Quota unavailable: LeadGen couldn't read your Claude subscription's limits (check claude login and network).";
    return html + '<p class="muted">' + escHtml(why) + ' Until it can, budgets count LeadGen\'s own calls.</p>';
  }
  const labels = {five_hour: '5-hour window', seven_day: 'Weekly', primary: 'Primary window',
                  secondary: 'Secondary window', limit_reached: 'Usage limit reached'};
  for (const [key, w] of Object.entries(data.quota)) {
    const pct = Math.min(100, Math.max(0, w.utilization || 0));
    const color = pct >= 80 ? 'yellow' : 'green';
    const resets = w.resets_at ? 'resets ' + formatDate(w.resets_at) : '';
    html += '<div class="progress-wrap">' +
      '<div class="progress-label">' +
        '<span class="text">' + escHtml(labels[key] || key) + (resets ? ' &middot; ' + escHtml(resets) : '') + '</span>' +
        '<span class="pct">' + pct.toFixed(0) + '%</span>' +
      '</div>' +
      '<div class="progress-bar"><div class="progress-fill ' + color + '" style="width:' + pct + '%"></div></div>' +
    '</div>';
  }
  return html;
}

async function loadUsage() {
  const data = await api('/api/usage');
  const statsEl = document.getElementById('usage-stats');
  if (!data) {
    statsEl.innerHTML = offlineState();
    document.getElementById('usage-quota').style.display = 'none';
    document.getElementById('usage-daily').style.display = 'none';
    document.getElementById('usage-tables').innerHTML = '';
    return;
  }

  const quotaEl = document.getElementById('usage-quota');
  const qHtml = quotaCardHtml(data);
  quotaEl.innerHTML = qHtml;
  quotaEl.style.display = qHtml ? 'block' : 'none';

  // Totals cards — calls as headline; tokens + USD cost (when > 0) as chips.
  const fmtUsd = v => {
    const n = Number(v || 0);
    return n >= 0.1 ? '$' + n.toFixed(2) : '$' + n.toFixed(4);
  };
  const t = data.totals || {};
  const card = (label, p) => {
    p = p || {};
    const costVal = Number(p.cost_usd || 0);
    const costChip = costVal > 0 ? '<span class="chip">cost <b>' + fmtUsd(costVal) + '</b></span>' : '';
    return '<div class="stat-card"><div class="label">' + label + '</div>' +
      '<div class="value">' + (p.calls || 0) + '</div>' +
      '<div class="breakdown">' +
        '<span class="chip">calls</span>' +
        '<span class="chip">out <b>' + fmtTokens(p.output_tokens) + '</b></span>' +
        '<span class="chip">in <b>' + fmtTokens(p.input_tokens) + '</b></span>' +
        '<span class="chip">cached <b>' + fmtTokens(p.cache_read_tokens) + '</b></span>' +
        costChip +
      '</div></div>';
  };
  statsEl.innerHTML = card('Today', t.today) + card('Last 7 Days', t.week) + card('Last 30 Days', t.month);

  // Daily columns — output tokens per day (the work done)
  const dailyEl = document.getElementById('usage-daily');
  const days = (data.by_day || []).slice(-30);
  if (days.length) {
    const maxOut = Math.max(...days.map(d => d.output_tokens || 0), 1);
    dailyEl.innerHTML = '<div class="settings-card-title-row" style="margin-bottom:10px"><h2>Output tokens per day</h2><span class="hint muted">last ' +
      days.length + ' days · peak ' + fmtTokens(maxOut) + '</span></div>' +
      '<div class="chart-cols" role="img" aria-label="Output tokens per day">' + days.map(d =>
        '<span class="col" title="' + escHtml(d.day || '') + ': ' + fmtTokens(d.output_tokens) + ' out, ' +
          (d.calls || 0) + ' calls' + (Number(d.cost_usd || 0) > 0 ? ', ' + fmtUsd(d.cost_usd) : '') +
          '"><i style="height:' + Math.max(2, (d.output_tokens || 0) / maxOut * 100) + '%"></i></span>'
      ).join('') + '</div>' +
      '<div class="chart-axis"><span>' + escHtml(days[0].day || '') + '</span><span>' +
        escHtml(days[days.length - 1].day || '') + '</span></div>';
    dailyEl.style.display = 'block';
  } else {
    dailyEl.style.display = 'none';
  }

  // Breakdown tables — calls + tokens, plus Cost (USD) when cost_usd > 0
  const tablesEl = document.getElementById('usage-tables');
  const table = (title, rows, keyName) => {
    if (!rows || !rows.length) return '';
    const max = Math.max(...rows.map(r => r.calls || 0), 1);
    const hasCost = rows.some(r => Number(r.cost_usd || 0) > 0);
    let h = '<div class="card flush"><div class="card-head"><h3>' + title + '</h3></div><table><thead><tr>' +
      '<th>' + keyName + '</th><th>Calls</th><th class="num">Input</th><th class="num">Output</th><th class="num">Cache read</th>' +
      (hasCost ? '<th class="num">Cost (USD)</th>' : '') +
      '</tr></thead><tbody>';
    for (const r of rows) {
      const rCost = Number(r.cost_usd || 0);
      h += '<tr><td class="cell-main">' + escHtml(String(r[keyName.toLowerCase()] || '')) + '</td>' +
        '<td><span class="meter-row"><span class="bar" style="width:120px"><span style="width:' +
          (100 * (r.calls || 0) / max) + '%;background:var(--accent)"></span></span><span class="v">' + (r.calls || 0) + '</span></span></td>' +
        '<td class="num muted">' + fmtTokens(r.input_tokens) + '</td>' +
        '<td class="num">' + fmtTokens(r.output_tokens) + '</td>' +
        '<td class="num muted">' + fmtTokens(r.cache_read_tokens) + '</td>' +
        (hasCost ? '<td class="num">' + (rCost > 0 ? fmtUsd(rCost) : '—') + '</td>' : '') +
        '</tr>';
    }
    return h + '</tbody></table></div>';
  };

  const anyRows = (data.by_agent || []).length || (data.by_task || []).length;
  if (!anyRows) {
    tablesEl.innerHTML = emptyState(icon('usage'), 'No usage recorded yet',
      'Once LeadGen starts making model calls (Claude or Codex), every one is logged here with exact calls and tokens by provider, agent and task.');
  } else {
    const providers = data.by_provider || [];
    const showProviders = providers.length > 1 || (providers.length === 1 && providers[0].provider !== 'claude');
    tablesEl.innerHTML =
      (showProviders ? table('By Provider (30 days)', providers, 'Provider') : '') +
      table('By Agent (30 days)', data.by_agent, 'Agent') +
      table('By Task (30 days)', data.by_task, 'Task') +
      table('By Model (30 days)', data.by_model, 'Model');
  }
}

// ── Outbox: a decisions desk, not a wall of drafts ──
//
// Approving mail is a queue of one-at-a-time judgements. Showing all of them
// stacked invites a single "approve all" reflex, which is exactly the review
// the approval ladder exists to prevent. One email fills the pane; the rest
// wait in the rail.

let _outboxSelected = new Set();
let _outboxSenderName = '';

async function loadOutbox() {
  const [data, mode] = await Promise.all([api('/api/outbox'), api('/api/sending-mode')]);
  _sendingMode = mode && !mode.error ? mode : null;
  const banner = document.getElementById('outbox-banner');
  const desk = document.getElementById('outbox-desk');
  const list = document.getElementById('outbox-list');
  const actions = document.getElementById('outbox-actions');
  if (!data) { desk.innerHTML = offlineState(); list.innerHTML = ''; return; }
  if (data.error) {
    // Never let a failed read pass for "Nothing to review".
    desk.innerHTML = emptyState(icon('alert'), 'Couldn\'t read the Outbox', escHtml(data.error));
    list.innerHTML = '';
    return;
  }

  const pending = data.pending || [];
  _desk.items = pending;
  _desk.footer = data.footer || '';
  _outboxSenderName = data.sender_name || '';
  const pendingIds = new Set(pending.map(p => p.id));
  _outboxSelected = new Set([..._outboxSelected].filter(id => pendingIds.has(id)));
  // Keep the desk on the draft being edited even if the list shifted.
  const editingAt = _desk.editing ? pending.findIndex(p => p.id === _desk.editing) : -1;
  if (editingAt >= 0) _desk.i = editingAt;
  else if (_desk.editing) {
    _desk.editing = null;
    _desk.unsaved = null;
  }
  if (_desk.i >= pending.length) _desk.i = Math.max(0, pending.length - 1);
  navCount('nav-outbox', pending.length);

  renderOutboxActions(actions, pending, data.paused);

  // The kill switch gets a banner only when it's actually on — a permanent
  // bar for a thing that isn't happening is just noise.
  const mailboxNote = (!data.mailbox_ready && !data.paused)
    ? '<div class="banner">' + icon('mail') + '<div><b>Mailbox not connected yet</b>' +
        '<p>You can draft, rewrite, and approve emails now — approved drafts stay safely queued' +
        ((data.approved || []).length ? ' (' + (data.approved || []).length + ' approved waiting)' : '') +
        ' until you connect Gmail, Microsoft 365, or SMTP in <a href="#settings" onclick="goToTab(\'settings\');return false">Settings</a>.</p></div></div>'
    : '';
  banner.innerHTML = sendingModeBanner(_sendingMode) + mailboxNote + (data.paused
    ? '<div class="banner bad">' + icon('alert') + '<div><b>Sending is paused</b>' +
        '<p>' + escHtml(data.paused) + '. Approved mail stays queued until you resume.</p></div></div>'
    : '');
  // Only once there is mail to warn about: a fresh install sends nothing.
  const anyMail = pending.length || (data.approved || []).length || (data.sent || []).length;
  if (data.compliance_notice && anyMail) {
    banner.innerHTML +=
      '<div class="banner wait">' + icon('alert') + '<div><b>Add your postal address</b>' +
        '<p>' + escHtml(data.compliance_notice) + '</p></div></div>';
  }

  desk.innerHTML = pending.length ? renderDesk(pending, _desk.i) :
    '<div class="card">' + emptyState(icon('check'), 'Nothing to review',
      _sendingMode && _sendingMode.mode === 'autopilot'
        ? 'Autopilot is on, so LeadGen sends on its own. Anything it holds for you shows up here.'
        : 'Every draft LeadGen writes lands here first. Approve one and it sends on schedule.') +
    '</div>';

  const table = (title, rows, cols) => {
    if (!rows || !rows.length) return '';
    let h = '<div class="subhead">' + title + ' <span class="hint">' + rows.length + '</span></div>' +
      '<div class="table-card"><table class="nowrap clip"><thead><tr>' +
      cols.map(c => '<th>' + c[0] + '</th>').join('') + '</tr></thead><tbody>';
    for (const r of rows) {
      h += '<tr>' + cols.map(c => '<td' + (c[2] ? ' class="muted"' : '') + '>' +
        (c[3] ? c[1](r) : escHtml(String(c[1](r) ?? ''))) + '</td>').join('') + '</tr>';
    }
    return h + '</tbody></table></div>';
  };

  list.innerHTML =
    '<div data-outbox-section="scheduled">' + table('Approved &amp; scheduled', data.approved, [
      ['To', r => r.to_email], ['Step', r => r.step], ['Subject', r => r.subject],
      ['Sends', r => r.status === 'sending' ? badge(r.status) : escHtml(formatDate(r.send_at)), true, true],
      ['Action', r => r.status === 'approved'
        ? '<button type="button" class="btn btn-ghost btn-sm" onclick="requeueOutboxItem(' + jsq(r.id) + ', this)">Hold to Review</button>'
        : '', false, true],
    ]) + '</div>' +
    '<div data-outbox-section="sent">' + table('Recently sent', data.sent, [
      ['To', r => r.to_email], ['Step', r => r.step], ['Subject', r => r.subject],
      ['Sent', r => formatDate(r.sent_at), true],
    ]) + '</div>' +
    '<div data-outbox-section="failed">' + table('Didn\'t send', data.failed, [
      ['To', r => r.to_email], ['Status', r => badge(r.status), false, true],
      ['Reason', r => r.error, true], ['Updated', r => formatDate(r.updated_at), true],
      ['Action', r => (r.status === 'failed' || r.status === 'rejected')
        ? '<button type="button" class="btn btn-secondary btn-sm" onclick="requeueOutboxItem(' + jsq(r.id) + ', this)">Retry / Review</button>'
        : '', false, true],
    ]) + '</div>';
  const counts = {
    review: pending.length,
    scheduled: (data.approved || []).length,
    sent: (data.sent || []).length,
    failed: (data.failed || []).length,
  };
  document.querySelectorAll('#outbox-subtabs .subtab-btn').forEach(b => {
    const k = typeof b.getAttribute === 'function' ? b.getAttribute('data-outbox-tab') : '';
    const base = { review: 'Review Queue', scheduled: 'Scheduled', sent: 'Sent', failed: 'Failed' }[k];
    if (base) b.innerHTML = base + ' <span class="n">' + (counts[k] || 0) + '</span>';
  });
  setOutboxSubtab(_outboxSubtab);
}

const CONTACT_SOURCES = {
  known_company_backfill: 'team page on their site',
  company_website: 'team page on their site',
  scraped_mailto: 'address published on their site',
  linkedin_search: 'LinkedIn search',
  hunter_domain_search: 'Hunter domain search',
  job_board: 'job board',
  web_search: 'web search',
};

// What the draft is built on, so every claim can be checked against it.
function renderDeskContext(ctx) {
  if (!ctx) return '';
  const row = (k, v) => v ? '<div class="k">' + k + '</div><div class="v">' + v + '</div>' : '';
  const href = safeHref(ctx.website);
  const site = href
    ? '<a href="' + href + '" target="_blank" rel="noopener noreferrer">' +
        escHtml(ctx.website.replace(/^https?:\/\//i, '')) + ' &#8599;</a>'
    : '';
  const who = [ctx.contact, ctx.contact_title].filter(Boolean).map(escHtml).join(' &middot; ');
  const email = [ctx.email_status, ctx.score ? 'score ' + ctx.score : '']
    .filter(Boolean).map(escHtml).join(' &middot; ');
  const signals = Object.entries(ctx.signals || {})
    .map(([k, v]) => escHtml(k) + ': <b>' + escHtml(v) + '</b>').join('<br>');
  return '<div class="desk-context">' +
    row('Company', escHtml(ctx.company)) +
    row('Website', site) +
    row('About', escHtml(ctx.description)) +
    row('Contact', who) +
    row('Found via', escHtml(Object.prototype.hasOwnProperty.call(CONTACT_SOURCES, ctx.contact_source)
      ? CONTACT_SOURCES[ctx.contact_source] : ctx.contact_source)) +
    row('Email', email) +
    row('Signals', signals) +
    row('Campaign', ctx.campaign ? escHtml(ctx.campaign) +
      ' <span class="muted">(how they were found, not a fact about them)</span>' : '') +
    row('Writer notes', escHtml(ctx.notes)) +
  '</div>';
}

// ── Approval or autopilot ──
// Approval (the default): every email waits in the Outbox for you.
// Autopilot (channels.email.require_approval: false): LeadGen sends on its
// own, and still holds what gate.autopilot_review flags. Turning autopilot
// on takes typing the word; turning it off is one click and works at once.
let _sendingMode = null, _autopilotArmed = false, _modeBusy = false;

function sendingModeBanner(m) {
  if (!m) return '';
  if (m.mode === 'autopilot') {
    return '<div class="banner wait mode-banner">' + icon('alert') + '<div><b>Autopilot is on</b>' +
      '<p>LeadGen sends email on its own. It holds anything that links to a site that isn’t yours or ' +
      'quotes its own instructions; those wait here' + (m.held ? ' (' + m.held + ' now)' : '') + '.</p></div>' +
      '<button class="btn btn-secondary btn-sm" onclick="setSendingMode(\'approval\')"' +
        (_modeBusy ? ' disabled' : '') + '>Turn off autopilot</button></div>';
  }
  const instantly = m.provider === 'instantly';
  return '<div class="banner mode-banner">' + icon('check') + '<div><b>Approval mode</b>' +
    '<p>' + (instantly
      ? 'Instantly can’t hold single emails, so campaigns aren’t sent to Instantly until you turn on autopilot.'
      : 'Every email LeadGen writes waits here until you approve it.') +
    ' <a href="#" onclick="goTab(\'settings\');return false">About autopilot</a></p></div></div>';
}

function sendingModeCard(m) {
  if (!m) return '<div class="card">' + offlineState() + '</div>';
  const auto = m.mode === 'autopilot';
  const instantly = m.provider === 'instantly';
  const domains = (m.your_domains || []).map(escHtml).join(', ') || 'none yet';
  let html = '<div class="card mode-card"><h3>Sending mode: ' + (auto ? 'Autopilot' : 'Approval') + '</h3>' +
    '<p><b>Approval</b> (the default): every email LeadGen writes, first emails, follow-ups and replies, ' +
      'waits in the Outbox until you approve it.' +
      (instantly ? ' On Instantly, which can’t hold single emails, that means campaigns aren’t deployed.' : '') + '</p>' +
    '<p><b>Autopilot</b>: LeadGen sends on its own, on schedule, within your daily limit and quiet hours. ' +
      'Opt-outs, bounces and Pause all sending work the same. It still holds an email for you when it links ' +
      'to, or gives an address at, a site that isn’t yours, or quotes LeadGen’s own instructions: text from ' +
      'websites and replies can try to steer what it writes. The first reply after you undo an opt-out waits too.</p>' +
    '<p class="muted">Counted as yours: ' + domains + (m.booking_page ? '; your booking page ' + escHtml(m.booking_page) : '') +
      '. Add others under <code>channels.email.link_domains</code> in <code>' + escHtml(m.file) + '</code>.</p>';
  if (auto) {
    html += '<div class="convo-actions"><span class="muted">Turning it off works at once: emails autopilot ' +
      'approved that haven’t gone out come back to the Outbox.' +
      (instantly ? ' Campaigns already on Instantly keep running until you pause them there.' : '') + '</span>' +
      '<button class="btn btn-primary btn-sm" onclick="setSendingMode(\'approval\')"' +
        (_modeBusy ? ' disabled' : '') + '>Turn off autopilot</button></div>';
  } else if (_autopilotArmed) {
    html += '<div class="convo-actions mode-confirm"><span class="muted">Approve a batch or two by hand first ' +
      'and read what LeadGen writes. Type <b>autopilot</b> to turn it on. It starts from LeadGen’s next cycle.</span>' +
      '<input class="form-input" id="autopilot-confirm" autocomplete="off" aria-label="Type autopilot to confirm" ' +
        'oninput="document.getElementById(\'autopilot-go\').disabled = this.value.trim().toLowerCase() !== \'autopilot\'" ' +
        'onkeydown="if (event.key === \'Enter\' && this.value.trim().toLowerCase() === \'autopilot\') setSendingMode(\'autopilot\')">' +
      '<button class="btn btn-primary btn-sm" id="autopilot-go" disabled onclick="setSendingMode(\'autopilot\')">Turn on autopilot</button>' +
      '<button class="btn btn-ghost btn-sm" onclick="_autopilotArmed=false;renderSendingModeCard()">Cancel</button></div>';
  } else {
    html += '<div class="convo-actions"><button class="btn btn-secondary btn-sm" ' +
      'onclick="_autopilotArmed=true;renderSendingModeCard()">Turn on autopilot…</button></div>';
  }
  return html + '</div>';
}

function renderSendingModeCard() {
  const el = document.getElementById('sending-mode-card');
  if (el) el.innerHTML = sendingModeCard(_sendingMode);
  const sumMode = document.getElementById('settings-sum-mode');
  if (sumMode) {
    sumMode.textContent = _sendingMode
      ? (_sendingMode.mode === 'autopilot' ? 'Autopilot' : 'Approval')
      : 'Setup needed';
  }
  const input = document.getElementById('autopilot-confirm');
  if (input) input.focus();
}

async function loadSendingModeCard() {
  const m = await api('/api/sending-mode');
  _sendingMode = m && !m.error ? m : null;
  renderSendingModeCard();
}

async function setSendingMode(mode) {
  if (_modeBusy) return;
  const body = {mode};
  if (mode === 'autopilot') {
    const input = document.getElementById('autopilot-confirm');
    body.confirm = input ? input.value.trim().toLowerCase() : '';
  }
  _modeBusy = true;
  document.querySelectorAll('.mode-banner button, .mode-card button').forEach(b => { b.disabled = true; });
  try {
    const res = await api('/api/sending-mode', {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
    });
    if (res && res.success) {
      _autopilotArmed = false;
      showToast(mode === 'autopilot'
        ? 'Autopilot is on from LeadGen’s next cycle. Held emails still wait for you.'
        : 'Autopilot is off. Every email waits for you' +
          (res.requeued ? '; ' + res.requeued + ' queued by autopilot came back to the Outbox.' : '.') +
          (_sendingMode && _sendingMode.provider === 'instantly'
            ? ' Campaigns already on Instantly keep running: pause them in Instantly.' : ''), 'success');
    } else {
      showToast(failMsg(res, 'Couldn’t change the sending mode.'), 'error');
    }
  } finally {
    _modeBusy = false;
  }
  loadSendingModeCard();
  loadOutbox();
}

// Why autopilot sent this back for a human (sender: gate.autopilot_review).
const HELD_PREFIX = 'held for your review: ';   // state.HELD_FOR_REVIEW
let _outboxSubtab = 'review';

function setOutboxSubtab(tab, btn) {
  _outboxSubtab = tab || 'review';
  document.querySelectorAll('#outbox-subtabs .subtab-btn').forEach(b => {
    const active = (typeof b.getAttribute === 'function' ? b.getAttribute('data-outbox-tab') : '') === _outboxSubtab || b === btn;
    b.classList.toggle('active', active);
    if (typeof b.setAttribute === 'function') b.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  const deskEl = document.getElementById('outbox-desk');
  const listEl = document.getElementById('outbox-list');
  const isReview = _outboxSubtab === 'review';
  if (deskEl) deskEl.classList.toggle('subview-hidden', !isReview);
  if (listEl) {
    listEl.classList.toggle('subview-hidden', isReview);
    if (typeof listEl.querySelectorAll === 'function') {
      listEl.querySelectorAll('[data-outbox-section]').forEach(card => {
        const k = typeof card.getAttribute === 'function' ? card.getAttribute('data-outbox-section') : '';
        card.classList.toggle('subview-hidden', k !== _outboxSubtab);
      });
    }
  }
}

function heldReason(item) {
  const e = String((item && item.error) || '');
  const why = e.startsWith(HELD_PREFIX) ? e.slice(HELD_PREFIX.length) : '';
  return why.charAt(0).toUpperCase() + why.slice(1);
}

function renderOutboxActions(actionsEl, pending, paused) {
  if (!actionsEl) return;
  const selCount = _outboxSelected.size;
  const unheld = pending.filter(p => !heldReason(p)).length;
  actionsEl.innerHTML =
    (pending.length
      ? '<button class="btn btn-ghost btn-sm" id="outbox-select-all-btn" onclick="outboxToggleSelectAll()">' +
          (selCount === pending.length && pending.length ? 'Clear selected (' + selCount + ')' : 'Select all (' + pending.length + ')') +
        '</button>'
      : '') +
    (selCount && !paused
      ? '<button class="btn btn-primary btn-sm" id="outbox-bulk-approve-btn" onclick="outboxBulk(\'approve\', this)">Approve selected ' + selCount + '</button>'
      : '') +
    (selCount
      ? '<button class="btn btn-secondary btn-sm" id="outbox-bulk-reject-btn" onclick="outboxBulk(\'reject\', this)">Reject selected ' + selCount + '</button>'
      : '') +
    (!selCount && pending.length && !paused && unheld
      ? '<button class="btn btn-primary btn-sm" onclick="outboxApproveAll()" ' +
        'title="Emails LeadGen held are left for you to approve one by one">Approve all ' + unheld + '</button>'
      : '') +
    (paused
      ? '<button class="btn btn-secondary btn-sm" onclick="sendingToggle(\'resume\')">Resume sending</button>'
      : '<button class="btn btn-secondary btn-sm" onclick="sendingToggle(\'pause\')">Pause all sending</button>');
  actionsEl.dataset.paused = paused ? '1' : '';
}

function renderDesk(items, i) {
  const cur = items[i];
  const rail = items.map((it, n) => {
    const who = it.context && it.context.contact ? it.context.contact : it.to_email;
    const parts = String(who || '').split(/[\s@.]+/);
    const checked = _outboxSelected.has(it.id) ? ' checked' : '';
    const hasTags = Array.isArray(it.unrendered_tags) && it.unrendered_tags.length > 0;
    return '<div class="desk-item ' + (n === i ? 'active' : '') + '">' +
      '<input type="checkbox" class="desk-check" aria-label="Select email to ' + escHtml(who) + '"' + checked +
        ' onclick="event.stopPropagation();toggleOutboxSelect(' + jsq(it.id) + ',this.checked)">' +
      '<button type="button" class="desk-go-btn" onclick="deskGo(' + n + ')">' +
        '<span class="avatar">' + initials(parts[0], parts[1]) + '</span>' +
        '<div class="di-text"><div class="to"><span class="to-name">' + escHtml(who) + '</span>' +
          (it.kind === 'sequence' ? '<span class="tag">S' + escHtml(String(it.step || 1)) + '</span>' : '') +
          (heldReason(it) ? '<span class="tag t-bad" title="LeadGen held this instead of sending it">Held</span>' : '') +
          (hasTags ? '<span class="tag t-warn" title="Email still contains an unrendered {{placeholder}}">Merge</span>' : '') +
          '</div>' +
        '<div class="sub">' + escHtml(it.subject || '(no subject)') + '</div></div>' +
      '</button>' +
    '</div>';
  }).join('');

  const editing = _desk.editing === cur.id;
  const unsaved = (editing && _desk.unsaved) || {subject: cur.subject || '', body: cur.body || ''};
  // A reply keeps its subject: Gmail threads by it.
  const fixedSubject = cur.kind === 'reply'
    ? ' readonly title="A reply keeps its subject so it stays in the thread"' : '';
  const draft = editing
    ? '<input id="desk-subject" class="desk-edit-subject" value="' + escHtml(unsaved.subject) + '"' +
        fixedSubject + ' oninput="deskKeep()">' +
      '<div class="chip-row" style="margin:6px 0">' +
        '<span class="muted" style="font-size:12px">Insert field:</span>' +
        '{{first_name}},{{company}},{{title}}'.split(',').map(tok =>
          '<button type="button" class="chip-btn" onclick="deskInsertVar(' + jsq(tok) + ')">' + escHtml(tok) + '</button>'
        ).join('') +
        '<span id="desk-live-tag-warn" class="mini t-waiting"></span>' +
      '</div>' +
      '<textarea id="desk-body" class="desk-edit-body" rows="14" oninput="deskKeep()">' +
        escHtml(unsaved.body) + '</textarea>'
    : '<div class="subject">' + escHtml(cur.subject || '(no subject)') + '</div>' +
      '<div class="body">' + escHtml(cur.body) + '</div>';
  const unrendered = Array.isArray(cur.unrendered_tags) ? cur.unrendered_tags : [];
  const tagWarn = unrendered.length
    ? '<div class="banner bad desk-held" id="desk-tag-warning">' + icon('alert') +
        '<div><b>Unrendered merge tag' + (unrendered.length > 1 ? 's' : '') + ' detected</b>' +
        '<p>Replace ' + unrendered.map(t => '<code>' + escHtml(String(t).startsWith('{{') ? t : '{{' + t + '}}') + '</code>').join(', ') +
        ' with real details via Edit or Rewrite with AI before approving.</p></div></div>'
    : '';
  const hasSignoff = _outboxSenderName && (cur.body || '').toLowerCase().includes(_outboxSenderName.toLowerCase());
  const signoffPreview = !editing && cur.kind === 'sequence' && _outboxSenderName && !hasSignoff
    ? '<div class="desk-signoff" title="Added when sent (sender.from_name in workspace config)">Best regards,<br>' +
        escHtml(_outboxSenderName) + '</div>'
    : '';
  // Cold email leaves with the footer underneath; show it as it will go out.
  // Not added again when the body already ends with it, as in the Sender.
  const added = cur.kind === 'sequence' && !(cur.body || '').trimEnd().endsWith(_desk.footer)
    ? _desk.footer : '';
  const footer = added
    ? '<div class="desk-footer" title="Added when it sends (compliance in workspace config)">' +
        escHtml(added) + '</div>' : '';
  const actions = editing
    ? '<button class="btn btn-primary" onclick="deskSave(' + jsq(cur.id) + ')">Save</button>' +
      '<button class="btn btn-secondary" onclick="deskEdit(null)">Cancel</button>'
    : '<button class="btn btn-primary"' + (unrendered.length ? ' disabled title="Resolve {{...}} merge tags before approving"' : '') +
        ' onclick="outboxAct(' + jsq(cur.id) + ',\'approve\')">Approve <kbd>A</kbd></button>' +
      '<button class="btn btn-secondary" onclick="deskEdit(' + jsq(cur.id) + ')">' +
        'Edit <kbd>E</kbd></button>' +
      '<button class="btn btn-secondary" id="desk-rewrite-btn" onclick="deskRegenerate(' + jsq(cur.id) + ', this)">' +
        'Rewrite with AI</button>' +
      '<button class="btn btn-secondary" id="desk-test-btn" onclick="openTestSendModal(' + jsq(cur.id) + ')">' +
        'Test Preview</button>' +
      '<button class="btn btn-secondary" onclick="outboxAct(' + jsq(cur.id) + ',\'reject\')">' +
        'Reject <kbd>R</kbd></button>';

  const rewriteBar = editing ? '' : (
    '<div class="inline-edit" style="margin-top:var(--sp-3);gap:6px;flex-wrap:wrap">' +
      '<input type="text" class="form-input form-input-sm" id="desk-rewrite-instr" ' +
        'value="' + escHtml(_desk.rewriteInstr || '') + '" oninput="_desk.rewriteInstr=this.value" ' +
        'placeholder="Optional rewrite instruction (e.g. shorter, softer CTA, mention hiring)…">' +
      '<button type="button" class="chip-btn" onclick="setDeskRewritePreset(\'Make it tighter and under 60 words.\')">Shorter</button>' +
      '<button type="button" class="chip-btn" onclick="setDeskRewritePreset(\'Use a softer yes/no question CTA.\')">Softer CTA</button>' +
      '<button type="button" class="chip-btn" onclick="setDeskRewritePreset(\'Anchor the opening sentence on their concrete company signal.\')">Use Signal</button>' +
    '</div>'
  );

  const wordCount = String(cur.body || '').trim().split(/\s+/).filter(Boolean).length;
  const tagSafety = unrendered.length
    ? '<span class="mini t-bad" title="Resolve merge tags before sending">Tag leak</span>'
    : '<span class="mini t-good" title="All merge tags resolved">Tags clean</span>';
  return '<div class="desk">' +
    '<div class="desk-list">' + rail + '</div>' +
    '<div class="desk-pane">' +
      '<div class="to-line">To <b>' + escHtml(cur.to_email) + '</b>' +
        '<span class="tag">' + (cur.kind === 'reply' ? 'Reply' : 'Email ' + escHtml(String(cur.step))) + '</span>' +
        (cur.variant === 'B' ? '<span class="mini t-accent">Variant B</span>' : '') +
        tagSafety +
        '<span class="muted">' + wordCount + ' words · sends ' + formatDate(cur.send_at) + '</span></div>' +
      tagWarn +
      (heldReason(cur)
        ? '<div class="banner wait desk-held">' + icon('alert') + '<div><b>LeadGen held this instead of sending it</b>' +
          '<div>' + escHtml(heldReason(cur)) + '. Read it before approving: text from a website or an ' +
          'email can try to steer what LeadGen writes.</div></div></div>'
        : '') +
      draft + signoffPreview + footer +
      '<div class="desk-actions">' + actions +
        '<div class="desk-pager">' +
          '<button type="button" class="btn btn-ghost btn-sm" ' + (i <= 0 ? 'disabled ' : '') + 'onclick="deskGo(' + (i - 1) + ')" title="Previous (K)">Previous</button>' +
          '<span class="muted" style="font-size:12px">' + (i + 1) + ' of ' + items.length + '</span>' +
          '<button type="button" class="btn btn-ghost btn-sm" ' + (i >= items.length - 1 ? 'disabled ' : '') + 'onclick="deskGo(' + (i + 1) + ')" title="Next (J)">Next</button>' +
        '</div>' +
      '</div>' +
      rewriteBar +
      '<details class="more-fields desk-context-wrap" style="margin-top:var(--sp-3)"><summary>Lead context &amp; signals</summary>' +
        renderDeskContext(cur.context) +
      '</details>' +
    '</div></div>';
}

function deskEdit(id) {
  _desk.editing = id;
  _desk.unsaved = null;
  document.getElementById('outbox-desk').innerHTML = renderDesk(_desk.items, _desk.i);
  if (id) document.getElementById('desk-body').focus();
}

// What's typed survives a re-render (switching tabs and back reloads the desk).
function deskKeep() {
  const sEl = document.getElementById('desk-subject');
  const bEl = document.getElementById('desk-body');
  const s = sEl ? sEl.value : '';
  const b = bEl ? bEl.value : '';
  _desk.unsaved = { subject: s, body: b };
  const warn = document.getElementById('desk-live-tag-warn');
  if (warn) {
    const left = ((s + ' ' + b).match(/\{\{[^}]+\}\}/g) || []).slice(0, 3);
    warn.textContent = left.length ? 'Unresolved: ' + left.join(', ') : '';
  }
}

function deskInsertVar(tok) {
  const el = document.getElementById('desk-body') || document.getElementById('desk-subject');
  if (!el) return;
  const start = typeof el.selectionStart === 'number' ? el.selectionStart : el.value.length;
  const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : el.value.length;
  el.value = el.value.slice(0, start) + tok + el.value.slice(end);
  el.focus();
  if (typeof el.setSelectionRange === 'function') el.setSelectionRange(start + tok.length, start + tok.length);
  deskKeep();
}

// While a draft is being edited, nothing else on the desk may act on the
// stored version of it: Save or Cancel first.
function deskBusy() {
  if (!_desk.editing) return false;
  showToast('Save or cancel your edit first.', 'error');
  return true;
}

let _outboxBusy = false;

async function deskSave(id) {
  if (_outboxBusy) return;
  const subject = document.getElementById('desk-subject').value.trim();
  const body = document.getElementById('desk-body').value.trim();
  if (!subject || !body) { showToast('Subject and body are both required.', 'error'); return; }
  _outboxBusy = true;
  try {
    let data = null;
    let httpStatus = 0;
    try {
      const r = await authFetch('/api/outbox/' + encodeURIComponent(id) + '/edit', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({subject: subject, body: body}),
      });
      if (await lockIfRefused(r)) return;
      httpStatus = r.status;
      data = await r.json();
    } catch {}
    if (data && data.success) {
      _desk.editing = null;
      _desk.unsaved = null;
      showToast('Saved. Still waiting for your approval.', 'success');
      await loadOutbox();
    } else {
      showToast((data && data.message) || (httpStatus >= 400 ? 'Save failed (HTTP ' + httpStatus + ').' : 'Save failed.'), 'error');
    }
  } finally {
    _outboxBusy = false;
  }
}

function deskGo(n) {
  if (n < 0 || n >= _desk.items.length || deskBusy()) return;
  _desk.i = n;
  document.getElementById('outbox-desk').innerHTML = renderDesk(_desk.items, n);
}

// Keyboard review. Ignored while typing into a field or inside another modal/subtab.
document.addEventListener('keydown', e => {
  if (currentTab !== 'outbox' || e.metaKey || e.ctrlKey || e.altKey) return;
  if (typeof _outboxSubtab !== 'undefined' && _outboxSubtab !== 'review') return;
  if (document.querySelector('dialog[open]') || document.querySelector('#copilot-drawer.open')) return;
  // Mid-edit, A would approve the stored draft, not what's typed. Only
  // Escape (cancel) works until the edit is saved or cancelled.
  if (_desk.editing) {
    const typing = /^(input|textarea)$/i.test(e.target.tagName || '');
    if (e.key === 'Escape') { e.preventDefault(); deskEdit(null); }
    else if (!typing && 'jkare'.includes(e.key.toLowerCase())) { e.preventDefault(); deskBusy(); }
    return;
  }
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || e.target.isContentEditable) return;
  const cur = _desk.items[_desk.i];
  const k = e.key.toLowerCase();
  if (k === 'j') { e.preventDefault(); deskGo(_desk.i + 1); }
  else if (k === 'k') { e.preventDefault(); deskGo(_desk.i - 1); }
  else if (k === 'a' && cur) { e.preventDefault(); outboxAct(cur.id, 'approve'); }
  else if (k === 'r' && cur) { e.preventDefault(); outboxAct(cur.id, 'reject'); }
  else if (k === 'e' && cur) { e.preventDefault(); deskEdit(cur.id); }
});

function setDeskRewritePreset(text) {
  const el = document.getElementById('desk-rewrite-instr');
  if (el) { el.value = text; el.focus(); }
}

async function deskRegenerate(id, btn) {
  if (deskBusy() || _outboxBusy) return;
  const instr = (document.getElementById('desk-rewrite-instr')?.value || '').trim();
  _outboxBusy = true;
  const orig = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Rewriting...'; }
  try {
    const data = await api('/api/outbox/' + encodeURIComponent(id) + '/regenerate', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(instr ? {instruction: instr} : {}),
    });
    if (data && data.success) {
      showToast('Draft rewritten with AI.', 'success');
      await loadOutbox();
    } else {
      showToast(failMsg(data, 'Could not rewrite draft.'), 'error');
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = orig || 'Rewrite with AI'; }
    _outboxBusy = false;
  }
}

async function requeueOutboxItem(id, btn) {
  if (deskBusy() || _outboxBusy) return;
  _outboxBusy = true;
  if (btn) btn.disabled = true;
  try {
    const data = await api('/api/outbox/' + encodeURIComponent(id) + '/requeue', { method: 'POST' });
    if (data && data.success) {
      showToast('Moved back to Pending Review.', 'success');
      await loadOutbox();
    } else {
      showToast(failMsg(data, 'Could not move item to review.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
    _outboxBusy = false;
  }
}

async function outboxAct(id, action) {
  if (deskBusy() || _outboxBusy) return;
  if (action === 'approve') {
    const item = (_desk.items || []).find(it => it.id === id);
    if (item && Array.isArray(item.unrendered_tags) && item.unrendered_tags.length) {
      showToast('Resolve unrendered {{...}} merge tags before approving.', 'error');
      return;
    }
  }
  _outboxBusy = true;
  try {
    const data = await api('/api/outbox/' + encodeURIComponent(id) + '/' + action, {method: 'POST'});
    if (data && data.success) showToast(action === 'approve' ? 'Approved — will send on schedule.' : 'Rejected.', 'success');
    else showToast(failMsg(data, 'Action failed.'), 'error');
    await loadOutbox();
  } finally {
    _outboxBusy = false;
  }
}

async function outboxApproveAll() {
  if (deskBusy() || _outboxBusy) return;
  const unheld = (_desk.items || []).filter(p => !heldReason(p) && !(Array.isArray(p.unrendered_tags) && p.unrendered_tags.length)).length;
  const ok = await saasConfirm({
    title: 'Approve All Eligible Emails?',
    message: 'Queue all ' + unheld + ' eligible draft(s) for scheduled sending? Held emails will remain for individual review.',
    confirmLabel: 'Approve ' + unheld,
  });
  if (!ok) return;
  _outboxBusy = true;
  try {
    const data = await api('/api/outbox/approve-all', {method: 'POST'});
    if (data && data.success) showToast('Approved ' + data.approved + ' email(s).' + (data.held
      ? ' ' + data.held + ' LeadGen held ' + (data.held === 1 ? 'is' : 'are') + ' left for you to read and approve one by one.'
      : ''), 'success');
    else showToast(failMsg(data, 'Approve-all failed.'), 'error');
    await loadOutbox();
  } finally {
    _outboxBusy = false;
  }
}

function toggleOutboxSelect(id, checked) {
  if (checked) _outboxSelected.add(id);
  else _outboxSelected.delete(id);
  const actions = document.getElementById('outbox-actions');
  const paused = !!(actions && actions.dataset.paused);
  renderOutboxActions(actions, _desk.items, paused);
}

function outboxToggleSelectAll() {
  if (_outboxSelected.size === _desk.items.length && _desk.items.length) {
    _outboxSelected.clear();
  } else {
    _outboxSelected = new Set(_desk.items.map(it => it.id));
  }
  const actions = document.getElementById('outbox-actions');
  const paused = !!(actions && actions.dataset.paused);
  renderOutboxActions(actions, _desk.items, paused);
  const desk = document.getElementById('outbox-desk');
  if (desk && _desk.items.length) desk.innerHTML = renderDesk(_desk.items, _desk.i);
}

async function outboxBulk(action, btn) {
  if (deskBusy() || _outboxBusy) return;
  const ids = [..._outboxSelected];
  if (!ids.length) return;
  _outboxBusy = true;
  if (btn) btn.disabled = true;
  try {
    const data = await api('/api/outbox/bulk', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ids, action}),
    });
    if (data && data.success) {
      _outboxSelected.clear();
      showToast((action === 'approve' ? 'Approved ' : 'Rejected ') + (data.count || 0) + ' email(s).', 'success');
      await loadOutbox();
    } else {
      showToast(failMsg(data, 'Bulk outbox action failed.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
    _outboxBusy = false;
  }
}

let _testSendItemId = null;
let _testSendCampaignId = null;

function _syncTestSendStandaloneUi() {
  const wrap = document.getElementById('ts-standalone-fields');
  if (wrap) wrap.classList.toggle('subview-hidden', !!(_testSendItemId || _testSendCampaignId));
}

function openTestSendModal(itemId) {
  _testSendItemId = itemId || null;
  _testSendCampaignId = null;
  _syncTestSendStandaloneUi();
  const p = document.getElementById('ts-preview');
  if (!itemId) {
    const subjEl = document.getElementById('ts-subject');
    const bodyEl = document.getElementById('ts-body');
    if (subjEl && !subjEl.value.trim()) subjEl.value = 'LeadGen deliverability & rendering check';
    if (bodyEl && !bodyEl.value.trim()) {
      bodyEl.value = 'Quick test email from your LeadGen workspace to verify SMTP/Resend delivery and reply routing.';
    }
    if (p) {
      p.innerHTML = '<div class="hint muted">Customize the subject/message or recipient above, then click <b>Send Test Email</b> to preview or deliver.</div>';
    }
    const d = document.getElementById('test-send-dialog');
    if (d && d.showModal) d.showModal();
    return Promise.resolve();
  }
  if (p) p.innerHTML = '<div class="hint muted">Rendering preview…</div>';
  const d = document.getElementById('test-send-dialog');
  if (d && d.showModal) d.showModal();
  return runTestSendPreview();
}
function openCampaignTestSend(campaignId) {
  _testSendItemId = null;
  _testSendCampaignId = campaignId || null;
  _syncTestSendStandaloneUi();
  const p = document.getElementById('ts-preview');
  if (p) p.innerHTML = '<div class="hint muted">Rendering campaign preview…</div>';
  const d = document.getElementById('test-send-dialog');
  if (d && d.showModal) d.showModal();
  return runTestSendPreview();
}
function pickTestEmail(addr) {
  const el = document.getElementById('ts-email');
  if (el) {
    el.value = addr;
    el.focus();
  }
}
function closeTestSendModal() {
  const d = document.getElementById('test-send-dialog');
  if (d && d.close) d.close();
}
(function wireTestSendDialog() {
  const d = document.getElementById('test-send-dialog');
  if (!d) return;
  d.addEventListener('click', e => { if (e.target === d) closeTestSendModal(); });
})();
async function runTestSendPreview(btn) {
  const toEl = document.getElementById('ts-email');
  const prevEl = document.getElementById('ts-preview');
  const to_email = (toEl?.value || '').trim();
  const payload = {
    item_id: _testSendItemId,
    campaign_id: _testSendCampaignId,
    to_email,
  };
  if (!_testSendItemId && !_testSendCampaignId) {
    const subj = (document.getElementById('ts-subject')?.value || '').trim();
    const body = (document.getElementById('ts-body')?.value || '').trim();
    if (subj) payload.subject = subj;
    if (body) payload.body = body;
  }
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/outbox/test-send', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload),
    });
    if (res && res.success && prevEl) {
      const pr = res.preview || {};
      const fromAddr = pr.from || res.from_email || '';
      const provName = res.provider_name || '';
      const previewContent = pr.html
        ? '<iframe class="ts-frame-iframe" sandbox="" title="Rendered email preview" srcdoc="' + escHtml(pr.html) + '"></iframe>'
        : '<pre>' + escHtml(pr.text || '') + '</pre>';
      prevEl.innerHTML =
        '<div class="banner ' + (res.sent ? 'good' : '') + '" style="margin:8px 0">' +
          icon(res.sent ? 'check' : 'mail') +
          '<div><b>' + (res.sent ? 'Sent test email' : 'Rendered inbox preview') + '</b>' +
          '<p>' + escHtml(res.message || '') + '</p></div></div>' +
        '<div class="ts-frame">' +
          '<div class="ts-frame-bar">' +
            (fromAddr ? '<b>From:</b> ' + escHtml(fromAddr) + ' &middot; ' : '') +
            '<b>To:</b> ' + escHtml(pr.to || res.to_email || '') +
            (provName ? ' &middot; <b>Via:</b> ' + escHtml(provName) : '') +
            '<br><b>Subject:</b> ' + escHtml(pr.subject || res.subject || '') +
          '</div>' +
          '<div class="ts-frame-body">' + previewContent + '</div>' +
        '</div>';
    } else if (prevEl) {
      prevEl.innerHTML = '<div class="banner bad">' + escHtml(failMsg(res, 'Could not render preview.')) + '</div>';
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function sendingToggle(action) {
  if (_outboxBusy) return;
  _outboxBusy = true;
  try {
    const data = await api('/api/sending/' + action, {method: 'POST'});
    if (data && data.success) showToast(action === 'pause' ? 'Sending paused.' : 'Sending resumed.', 'success');
    else showToast(failMsg(data, action === 'pause' ? 'Could not pause sending.' : 'Could not resume sending.'), 'error');
    await loadOutbox();
  } finally {
    _outboxBusy = false;
  }
}

const COMPANIES_PER_PAGE = 50;
let _companiesPage = 0;
let _companiesQuery = '';
let _companiesStatus = 'all';
let _companiesSort = 'fit';

function setCompaniesStatusFilter(mode) {
  _companiesStatus = mode || 'all';
  _companiesPage = 0;
  renderCompaniesPage(0);
}

async function loadCompanies() {
  companyDrill = false;
  const el = document.getElementById('companies-list');
  const data = await api('/api/companies');
  if (!data) { el.innerHTML = offlineState(); return; }
  _companies = data;
  if (!data.length) {
    el.innerHTML = emptyState(icon('companies'), 'No companies yet',
      'Confirm your <b>Signals</b>, then find businesses on the <b>Discover</b> tab. ' +
      'OpenStreetMap is free and needs no account.');
    return;
  }
  renderCompaniesPage(_companiesPage);
}

function renderCompaniesPage(page) {
  const el = document.getElementById('companies-list');
  const all = _companies || [];
  const q = _companiesQuery.trim().toLowerCase();
  const statusMatch = (c, mode) => {
    const st = String(c.register_status || '').trim().toLowerCase();
    if (mode === 'ready') return st === 'ready';
    if (mode === 'in_progress') return ['draft waiting', 'approved', 'queued', 'emailed', 'replied'].includes(st);
    if (mode === 'excluded') return ['excluded', 'opted out', 'not contacted'].includes(st) || /exclude|reject|skip/.test(st);
    if (mode === 'unprocessed') return !st || st === 'not processed yet' || /new|pending|unprocess/.test(st);
    return true;
  };
  let data = all.filter(c => {
    if (!statusMatch(c, _companiesStatus)) return false;
    if (!q) return true;
    return [c.name, c.domain, c.industry, c.location, c.register_status].join(' ').toLowerCase().includes(q);
  });
  if (_companiesSort === 'contacts') {
    data = data.slice().sort((a, b) => (b.contact_count || 0) - (a.contact_count || 0));
  } else if (_companiesSort === 'newest') {
    data = data.slice().sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  } else {
    data = data.slice().sort((a, b) => (Number(b.fit) || 0) - (Number(a.fit) || 0));
  }
  const pages = Math.max(1, Math.ceil(data.length / COMPANIES_PER_PAGE));
  _companiesPage = Math.min(Math.max(0, page), pages - 1);
  const start = _companiesPage * COMPANIES_PER_PAGE;
  const segHtml =
    [['all', 'All'], ['ready', 'Ready'], ['in_progress', 'Active'], ['unprocessed', 'Pending'], ['excluded', 'Excluded']].map(([k, lbl]) => {
      const n = all.filter(c => statusMatch(c, k)).length;
      return '<button type="button" class="' + (k === _companiesStatus ? 'on' : '') + '" aria-pressed="' + (k === _companiesStatus) +
        '" onclick="setCompaniesStatusFilter(' + jsq(k) + ')">' + lbl + ' <span class="n">' + n + '</span></button>';
    }).join('');
  let bodyEl = el;
  if (el.nodeType === 1) {
    if (!document.getElementById('companies-toolbar') || !document.getElementById('companies-body')) {
      el.innerHTML =
        '<div id="companies-toolbar" class="toolbar">' +
          '<div class="search"><svg class="icon" aria-hidden="true"><use href="#i-discover"/></svg>' +
            '<input type="search" id="companies-search" class="form-input" value="' + escHtml(_companiesQuery) + '" placeholder="Filter companies, domains, cities…" aria-label="Filter companies" oninput="_companiesQuery=this.value;_companiesPage=0;renderCompaniesPage(0)"></div>' +
          '<div class="segmented" id="companies-segments" role="group" aria-label="Filter companies by status"></div>' +
          '<select class="form-input toolbar-select" id="companies-sort" aria-label="Sort companies" onchange="_companiesSort=this.value;renderCompaniesPage(0)">' +
            '<option value="fit">Sort: Highest Fit</option>' +
            '<option value="contacts">Sort: Most Contacts</option>' +
            '<option value="newest">Sort: Newest</option>' +
          '</select>' +
        '</div>' +
        '<div id="companies-body"></div>';
    }
    const coSearchEl = document.getElementById('companies-search');
    if (coSearchEl && document.activeElement !== coSearchEl && coSearchEl.value !== _companiesQuery) {
      coSearchEl.value = _companiesQuery;
    }
    const coSegEl = document.getElementById('companies-segments');
    if (coSegEl) coSegEl.innerHTML = segHtml;
    const coSortEl = document.getElementById('companies-sort');
    if (coSortEl) coSortEl.value = _companiesSort || 'fit';
    bodyEl = document.getElementById('companies-body') || el;
  }
  const tbPrefix = el.nodeType === 1 ? '' : (
    '<div id="companies-toolbar" class="toolbar">' +
      '<div class="search"><svg class="icon" aria-hidden="true"><use href="#i-discover"/></svg>' +
        '<input type="search" id="companies-search" class="form-input" value="' + escHtml(_companiesQuery) + '" placeholder="Filter companies, domains, cities…" aria-label="Filter companies" oninput="_companiesQuery=this.value;_companiesPage=0;renderCompaniesPage(0)"></div>' +
      '<div class="segmented" id="companies-segments" role="group" aria-label="Filter companies by status">' + segHtml + '</div>' +
      '<select class="form-input toolbar-select" id="companies-sort" aria-label="Sort companies" onchange="_companiesSort=this.value;renderCompaniesPage(0)">' +
        '<option value="fit"' + (_companiesSort === 'fit' ? ' selected' : '') + '>Sort: Highest Fit</option>' +
        '<option value="contacts"' + (_companiesSort === 'contacts' ? ' selected' : '') + '>Sort: Most Contacts</option>' +
        '<option value="newest"' + (_companiesSort === 'newest' ? ' selected' : '') + '>Sort: Newest</option>' +
      '</select>' +
    '</div>'
  );
  if (!data.length) {
    bodyEl.innerHTML = tbPrefix + '<div class="table-card">' + emptyState(icon('companies'), 'No matching companies', 'Try clearing the search or status filter.') + '</div>';
    return;
  }
  let html = tbPrefix + '<div class="table-card"><table><thead><tr><th>Company</th>' +
    '<th title="Company fit, 0-100: sector, decision maker, reachability, buying signal. Hover a score for why.">Fit</th>' +
    '<th title="Hover a status for why the company was or wasn\'t contacted">Status</th>' +
    '<th>Industry</th><th>Location</th><th class="num">Contacts</th><th>Added</th></tr></thead><tbody>';
  data.slice(start, start + COMPANIES_PER_PAGE).forEach((c) => {
    const i = all.indexOf(c);
    const website = c.website || (c.domain ? 'https://' + c.domain : '');
    const domain = safeHref(website)
      ? '<a href="' + safeHref(website) + '" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">' +
        escHtml(c.domain || website.replace(/^https?:\/\//i, '')) + '</a>'
      : escHtml(c.domain);
    const st = c.register_status || 'pending';
    html += '<tr class="clickable" data-co-idx="' + i + '">' +
      '<td><div class="cell-stack"><button type="button" class="co-row-btn cell-main" onclick="showCompanyContacts(' + i + ')">' + escHtml(c.name) + '</button>' +
        '<span class="cell-sub">' + domain + '</span></div></td>' +
      '<td title="' + escHtml((c.fit_reasons || []).join(' · ')) + '">' +
        (typeof c.fit === 'number' ? meterHtml(c.fit) : '') + '</td>' +
      '<td title="' + escHtml(c.register_why || '') + '">' + badge(st) + '</td>' +
      '<td>' + (c.industry ? '<span class="tag">' + escHtml(c.industry) + '</span>' : '') + '</td>' +
      '<td>' + escHtml(c.location) + '</td>' +
      '<td class="num">' + (c.contact_count || 0) + '</td>' +
      '<td class="muted">' + relTime(c.created_at) + '</td></tr>';
  });
  const pager = pages > 1
    ? ' &nbsp; <button class="btn btn-ghost btn-sm" ' + (_companiesPage === 0 ? 'disabled ' : '') +
        'onclick="renderCompaniesPage(' + (_companiesPage - 1) + ')">Previous</button> ' +
      'Page ' + (_companiesPage + 1) + ' of ' + pages +
      ' <button class="btn btn-ghost btn-sm" ' + (_companiesPage >= pages - 1 ? 'disabled ' : '') +
        'onclick="renderCompaniesPage(' + (_companiesPage + 1) + ')">Next</button>'
    : '';
  bodyEl.innerHTML = html + '</tbody></table></div>' +
    '<div class="table-foot">' + (start + 1) + '–' + Math.min(start + COMPANIES_PER_PAGE, data.length) +
    ' of ' + data.length + ' compan' + (data.length === 1 ? 'y' : 'ies') + pager + '</div>';
  const tb = bodyEl.querySelector && bodyEl.querySelector('tbody');
  if (tb && tb.addEventListener) {
    tb.addEventListener('click', (e) => {
      if (e.target && e.target.closest && e.target.closest('a, button, input, select')) return;
      const tr = e.target && e.target.closest && e.target.closest('tr[data-co-idx]');
      if (tr) showCompanyContacts(Number(tr.getAttribute('data-co-idx')));
    });
  }
}

let _currentCompanyIndex = -1;

// Basic facts about one company, above its contacts: where it came from,
// why it fits, what's been done, and what LeadGen saw on its own site.
function companyInfoCard(company, profile) {
  const c = (profile && profile.company) || company;
  const reg = (profile && profile.register) || {};
  const obs = (profile && profile.observations) || [];
  const link = (url, text) => safeHref(url)
    ? '<a href="' + safeHref(url) + '" target="_blank" rel="noopener noreferrer">' + escHtml(text || url) + '</a>'
    : escHtml(text || url || '');
  const website = c.website || (c.domain ? 'https://' + c.domain : '');
  const row = (k, v) => v ? '<tr><td class="muted" style="vertical-align:top">' + k +
    '</td><td style="white-space:normal">' + v + '</td></tr>' : '';
  const latest = {};
  for (const o of obs) {
    const key = o.signal_code + '|' + (o.value_text || o.value_num);
    if (!latest[key] && (o.value_text || o.value_num !== null)) latest[key] = o;
  }
  const by = code => Object.values(latest).filter(o => o.signal_code === code);
  const list = (items, max) => items.slice(0, max).map(o =>
    (o.evidence_url ? link(o.evidence_url, o.value_text || String(o.value_num)) : escHtml(o.value_text || String(o.value_num)))
  ).join('<br>');
  const people = by('DECISION_MAKER_TITLE').length ? by('DECISION_MAKER_TITLE') : by('CONTACT_FOUND');
  const form = by('CONTACT_FORM_URL')[0];
  const dossier = by('REGISTRY_VERIFIED');
  const dossierHtml = dossier.slice(0, 12).map(o => {
    const val = escHtml(o.value_text || String(o.value_num || ''));
    const src = (o.evidence_url && safeHref(o.evidence_url))
      ? ' <span class="muted">(' + link(o.evidence_url, 'source') + ')</span>'
      : '';
    return val + src;
  }).join('<br>');
  const shown = new Set(['DECISION_MAKER_TITLE', 'CONTACT_FOUND', 'CONTACT_FORM_URL', 'HIRING_ROLE', 'FOUND_IN_SERP', 'TECH_STACK', 'REGISTRY_VERIFIED']);
  const other = Object.values(latest).filter(o => !shown.has(o.signal_code));
  const companyId = c.id || company.id || '';
  const companyDomain = c.domain || company.domain || '';
  const prop = (k, v, wide) => v ? '<div class="prop-item' + (wide ? ' wide' : '') + '"><div class="prop-k">' + k + '</div><div class="prop-v">' + v + '</div></div>' : '';
  return '<div class="account-hero">' +
    '<div class="account-hero-head">' +
      '<div>' +
        '<h3>' + escHtml(c.name || c.domain) + '</h3>' +
        '<div class="account-hero-sub">' +
          (website ? '<span>' + link(website, c.domain || website) + '</span>' : '') +
          (c.industry ? '<span class="tag">' + escHtml(c.industry) + '</span>' : '') +
          (c.location ? '<span>' + escHtml(c.location) + '</span>' : '') +
          (typeof company.fit === 'number' ? '<span class="tag accent">Fit ' + company.fit + ' / 100</span>' : '') +
          badge(reg.status || company.register_status || 'pending') +
        '</div>' +
      '</div>' +
      '<div class="page-actions">' +
        '<button class="btn btn-primary btn-sm" onclick="runCompanyResearch(' + jsq(companyDomain) + ', ' + jsq(companyId) + ', this)">Deep Research</button>' +
        '<button class="btn btn-secondary btn-sm" onclick="runCompanyEnrichment(' + jsq(companyId) + ', this)">Run AI Columns</button>' +
      '</div>' +
    '</div>' +
    '<div class="prop-grid">' +
      prop('Why selected', escHtml(reg.why_selected || (company.fit_reasons || []).join(' · '))) +
      prop('Status detail', escHtml(reg.why_not_contacted || company.register_why || '')) +
      prop('Found via', (c.source_url ? link(c.source_url, 'search result') + ' · ' : '') + escHtml(c.source || '')) +
      prop('First found', escHtml((c.created_at || '').slice(0, 10))) +
      prop('People named on site', list(people, 8)) +
      prop('Hiring', list(by('HIRING_ROLE'), 6)) +
      prop('Contact form', form ? link(form.value_text, form.value_text) : '') +
      prop('Tech on website', escHtml(by('TECH_STACK').map(o => o.value_text).slice(0, 1).join(''))) +
      prop('Deep Research Dossier', dossierHtml, true) +
      prop('Other signals', other.slice(0, 8).map(o => escHtml(o.label) + ': ' + escHtml(o.value_text || String(o.value_num))).join('<br>'), true) +
    '</div>' +
  '</div>';
}

async function runBatchResearch(btn) {
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/research/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ limit: 5 }),
    });
    if (res && res.success) {
      showToast('Deep research completed for top companies.', 'success');
      loadCompanies();
    } else {
      showToast((res && res.message) || 'Deep research failed.', 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function runCompanyResearch(domain, companyId, btn) {
  if (btn) btn.disabled = true;
  try {
    const payload = {};
    if (domain) payload.domain = domain;
    if (companyId) payload.company_id = companyId;
    const res = await api('/api/research/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res && res.success) {
      showToast('Deep research completed.', 'success');
      if (companyDrill && _currentCompanyIndex >= 0) {
        showCompanyContacts(_currentCompanyIndex);
      } else {
        loadCompanies();
      }
    } else {
      showToast((res && res.message) || 'Deep research failed.', 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function runCompanyEnrichment(companyId, btn) {
  if (!companyId) return;
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/enrichment/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ company_ids: [companyId], limit: 1 }),
    });
    if (res && res.success) {
      showToast('AI column enrichment completed.', 'success');
      const enrEl = document.getElementById('enrichment');
      if (enrEl && enrEl.classList.contains('active')) loadEnrichment();
    } else {
      showToast((res && res.message) || 'AI column enrichment failed.', 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function showCompanyContacts(index) {
  const company = _companies[index];
  if (!company) return;
  _currentCompanyIndex = index;
  companyDrill = true;
  const el = document.getElementById('companies-list');
  el.innerHTML = loadingState();
  const needCamps = !_campaigns || !_campaigns.length;
  const [data, profile, campList] = await Promise.all([
    api('/api/companies/' + encodeURIComponent(company.id) + '/contacts'),
    api('/api/companies/' + encodeURIComponent(company.id) + '/profile'),
    needCamps ? api('/api/campaigns') : Promise.resolve(null),
  ]);
  if (Array.isArray(campList)) _campaigns = campList;
  if (!data) {
    el.innerHTML = '<button class="btn btn-ghost btn-sm" onclick="loadCompanies()" style="margin-bottom:12px">' +
      '&larr; All companies</button>' + offlineState();
    return;
  }
  const pids = (data || []).map(p => p.id).filter(Boolean);
  const campOpts = (_campaigns || []).map(c =>
    '<option value="' + escHtml(c.id) + '">' + escHtml(c.name || 'Untitled') + ' (' + escHtml(c.status || 'draft') + ')</option>'
  ).join('');
  const contactActionsHtml = pids.length
    ? '<div class="co-contacts-toolbar">' +
        '<button type="button" class="btn btn-secondary btn-sm" onclick="enrichCompanyContacts(' + jsq(pids) + ', this)">Verify &amp; Enrich (' + pids.length + ')</button>' +
        (campOpts
          ? '<select id="co-enroll-camp" class="form-input toolbar-select" aria-label="Target campaign for company contacts" style="height:30px;font-size:12px">' +
              '<option value="">Enroll in campaign…</option>' + campOpts +
            '</select>' +
            '<button type="button" class="btn btn-primary btn-sm" onclick="enrollCompanyContacts(' + jsq(pids) + ', this)">Enroll All</button>'
          : '') +
      '</div>'
    : '';
  let html = '<button class="btn btn-ghost btn-sm" onclick="loadCompanies()" style="margin-bottom:12px">' +
    '&larr; All companies</button>' + companyInfoCard(company, profile) +
    '<div class="card flush"><div class="card-head"><div><h3>Contacts</h3>' +
    '<span class="meta">' + escHtml([company.industry, company.location].filter(Boolean).join(' · ')) + '</span></div>' +
    contactActionsHtml + '</div>';
  if (!data || !data.length) {
    html += emptyState(icon('contacts'), 'No contacts here yet',
      'LeadGen hasn\'t found a person at this company. It reads the team and about ' +
      'pages of each site it profiles — try <b>Read websites</b> on the Discover tab.') + '</div>';
  } else {
    html += '<table><thead><tr><th>Name</th><th>Email</th><th>Phone</th><th>LinkedIn</th><th>Status</th><th>Source</th></tr></thead><tbody>';
    for (const p of data) {
      const phoneIcon = p.phone_verified ? ' <span class="muted">&#10003;</span>' : '';
      html += '<tr><td><div class="cell-row"><span class="avatar">' + initials(p.first_name, p.last_name) + '</span>' +
          '<div class="cell-stack"><span class="cell-main">' +
            (p.id ? '<a href="#" onclick="openContactDetailModal(' + jsq(p.id) + ');return false">' + escHtml(p.first_name) + ' ' + escHtml(p.last_name) + '</a>'
                  : escHtml(p.first_name) + ' ' + escHtml(p.last_name)) + '</span>' +
          '<span class="cell-sub">' + escHtml(p.title) + '</span></div></div></td>' +
        '<td>' + escHtml(p.email) + emailTag(p) + '</td>' +
        '<td>' + escHtml(p.phone) + phoneIcon + '</td>' +
        '<td>' + (safeHref(p.linkedin_url) ? '<a href="' + safeHref(p.linkedin_url) + '" target="_blank" rel="noopener noreferrer">Profile</a>' : '') + '</td>' +
        '<td>' + badge(p.status) + '</td><td class="muted">' + sourceLabel(p.source) + '</td></tr>';
    }
    html += '</tbody></table></div>';
  }
  el.innerHTML = html;
}

async function enrichCompanyContacts(pids, btn) {
  if (!Array.isArray(pids) || !pids.length) return;
  const orig = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Enriching…'; }
  try {
    const res = await api('/api/apollo/enrich', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prospect_ids: pids, verify_emails: true, profile_sites: true }),
    });
    if (res && res.success) {
      showToast('Enriched ' + (res.processed || 0) + ' contact(s): ' + (res.verified || 0) + ' verified, ' + (res.risky || 0) + ' risky.', 'success');
      if (companyDrill && _currentCompanyIndex >= 0) showCompanyContacts(_currentCompanyIndex);
    } else {
      showToast(failMsg(res, 'Company contact enrichment failed.'), 'error');
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = orig; }
  }
}

async function enrollCompanyContacts(pids, btn) {
  const sel = document.getElementById('co-enroll-camp');
  const cid = sel ? sel.value : '';
  if (!cid) { showToast('Pick a target campaign first.', 'error'); return; }
  if (!Array.isArray(pids) || !pids.length) return;
  const orig = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Enrolling…'; }
  try {
    const res = await api('/api/campaigns/' + encodeURIComponent(cid) + '/launch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prospect_ids: pids }),
    });
    if (res && res.success) {
      showToast('Staged ' + (res.queued_emails || 0) + ' email(s) for ' + (res.queued_prospects || 0) + ' contact(s) into Outbox.', (res.queued_emails || 0) > 0 ? 'success' : 'info');
      await Promise.all([loadOutbox(), loadFunnel()]);
      if (companyDrill && _currentCompanyIndex >= 0) showCompanyContacts(_currentCompanyIndex);
    } else {
      showToast(failMsg(res, 'Could not enroll company contacts.'), 'error');
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = orig || 'Enroll All'; }
  }
}

async function submitFeedback(entityType, entityId, promptText) {
  const comment = prompt(promptText || 'Add your feedback:');
  if (!comment) return;
  const data = await api('/api/feedback', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({entity_type: entityType, entity_id: entityId, comment: comment})
  });
  if (data && data.success) {
    showToast(entityType === 'campaign'
      ? 'Saved. LeadGen follows it in the emails it writes from now on.'
      : 'Saved. LeadGen uses it if it writes this person\'s first email (Gmail, SMTP or Microsoft 365).', 'success');
    if (entityType === 'contact' && _editingContactId === entityId) loadEntityFeedback('contact', entityId, 'cd-feedback-box');
    if (entityType === 'campaign' && _campaignBuilder && _campaignBuilder.id === entityId) loadEntityFeedback('campaign', entityId, 'cb-feedback-box');
  } else showToast((data && data.message) || 'Could not save feedback.', 'error');
}

async function loadEntityFeedback(entityType, entityId, containerId) {
  const el = document.getElementById(containerId);
  if (!el) return;
  if (!entityId) {
    el.innerHTML = '';
    if (containerId === 'cb-feedback-box') el.style.display = 'none';
    return;
  }
  if (containerId === 'cb-feedback-box') el.style.display = '';
  const rows = await api('/api/feedback/' + encodeURIComponent(entityType) + '/' + encodeURIComponent(entityId));
  const list = Array.isArray(rows) ? rows : [];
  const inputId = containerId + '-input';
  el.innerHTML =
    '<div class="cd-feedback-head"><span>Saved Writer Feedback (' + list.length + ')</span></div>' +
    '<div class="lms-inline-composer" style="margin-bottom:0;padding:8px">' +
      '<input type="text" class="form-input" id="' + escHtml(inputId) + '" aria-label="Writer feedback note" placeholder="Add guidance for LeadGen writer…" style="flex:1;min-width:180px;height:30px;font-size:12.5px">' +
      '<button type="button" class="btn btn-secondary btn-sm" onclick="submitInlineFeedback(' + jsq(entityType) + ',' + jsq(entityId) + ',' + jsq(inputId) + ',' + jsq(containerId) + ', this)">Save Feedback</button>' +
    '</div>' +
    (list.length
      ? list.map(f =>
          '<div class="fb-entry"><div style="display:flex;justify-content:space-between;gap:8px"><span>' + escHtml(f.comment || '') + '</span>' +
          '<span class="muted" style="flex:none">' + relTime(f.created_at) + '</span></div></div>'
        ).join('')
      : '<div class="hint muted">No saved feedback notes yet.</div>');
}

async function submitInlineFeedback(entityType, entityId, inputId, containerId, btn) {
  const inp = document.getElementById(inputId);
  const comment = ((inp && inp.value) || '').trim();
  if (!comment) { showToast('Enter a feedback note first.', 'error'); return; }
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/feedback', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ entity_type: entityType, entity_id: entityId, comment }),
    });
    if (res && res.success) {
      showToast('Feedback saved for LeadGen writer.', 'success');
      await loadEntityFeedback(entityType, entityId, containerId);
    } else {
      showToast(failMsg(res, 'Could not save feedback.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

function fbProspect(i) {
  const p = _prospects[i];
  if (p) submitFeedback('contact', p.id, 'Anything LeadGen should know before writing to this person?');
}

function fbCampaign(i) {
  const c = _campaigns[i];
  if (c) submitFeedback('campaign', c.id, 'What should LeadGen do differently in the emails it writes next? (e.g. "shorter; don\'t mention reviews")');
}

// Search and status filter live outside the table, so the 15-second refresh
// re-renders rows without losing what you typed.
let _contactQuery = '', _contactFilter = 'all', _contactTag = '';
let _contactSelected = new Set();
let _armedBulkDelete = false;
let _prospectsView = 'table'; // 'table' | 'board' | 'tasks' | 'lists'
let _apolloFacets = { seniority: '', email_status: '', min_score: 0, tech: '', location: '', industry: '', list_id: '', lead_quality: '', sort: 'score', page: 1, per_page: 50 };
let _apolloFacetsData = null;
let _apolloMeta = { total: 0, page: 1, per_page: 50, pages: 1, active: false };
let _apolloSegments = [];
let _apolloActiveSegId = '';
let _apolloSaveOpen = false;
let _lmsSummary = null;
let _lmsLists = [];
let _lmsTasks = [];
let _lmsTasksFilter = 'open';
let _lmsDuplicates = [];
const CONTACT_FILTERS = [
  ['all', 'All', null],
  ['todo', 'To write', ['new', 'queued']],
  ['contacted', 'Contacted', ['contacted']],
  ['replied', 'Replied', ['replied', 'accepted_offer', 'interested', 'meeting']],
  ['closed', 'Closed out', null],
];
const CONTACT_FILTER_STATUS = {
  todo: 'new,queued',
  contacted: 'contacted',
  replied: 'replied,accepted_offer,interested,meeting',
  closed: 'lost,no_tip,write_failed,bounced,closed,opted_out',
};

let _suppressions = [];
let _suppressionsOpen = false;
let _armedDeleteContactId = null;
let _armedDeleteListId = null;
let _editingLmsTaskId = null;
let _editingCdTaskId = null;
let _lmsNewTaskOpen = false;
let _kanbanDragId = null;

function parseTags(str) {
  return String(str || '').split(',').map(t => t.trim().toLowerCase()).filter(Boolean);
}

function lmsGradeOf(p) {
  const g = String((p && p.lead_quality) || '').trim().toUpperCase();
  if (g === 'A' || g === 'B' || g === 'C' || g === 'D') return g;
  const sc = Number((p && p.score) || 0);
  return sc >= 75 ? 'A' : (sc >= 50 ? 'B' : (sc >= 30 ? 'C' : 'D'));
}

function fmtUsd(val) {
  const n = Number(val || 0);
  if (!Number.isFinite(n) || n <= 0) return '$0';
  return '$' + Math.round(n).toLocaleString();
}

function hasApolloServerFilters() {
  return Boolean(
    _apolloFacets.seniority ||
    _apolloFacets.email_status ||
    CONTACT_FILTER_STATUS[_contactFilter] ||
    Number(_apolloFacets.min_score || 0) > 0 ||
    (_apolloFacets.tech || '').trim() ||
    (_apolloFacets.location || '').trim() ||
    (_apolloFacets.industry || '').trim() ||
    (_apolloFacets.list_id || '').trim() ||
    (_apolloFacets.lead_quality || '').trim() ||
    (_apolloFacets.sort && _apolloFacets.sort !== 'score') ||
    Number(_apolloFacets.page || 1) > 1
  );
}

function buildApolloQueryParams() {
  const params = new URLSearchParams();
  if (_contactQuery.trim()) params.set('q', _contactQuery.trim());
  if (_contactTag) params.set('tag', _contactTag);
  if (CONTACT_FILTER_STATUS[_contactFilter]) params.set('status', CONTACT_FILTER_STATUS[_contactFilter]);
  if (_apolloFacets.seniority) params.set('seniority', _apolloFacets.seniority);
  if (_apolloFacets.email_status) params.set('email_status', _apolloFacets.email_status);
  if (Number(_apolloFacets.min_score || 0) > 0) params.set('min_score', String(_apolloFacets.min_score));
  if ((_apolloFacets.tech || '').trim()) params.set('tech', _apolloFacets.tech.trim());
  if ((_apolloFacets.location || '').trim()) params.set('location', _apolloFacets.location.trim());
  if ((_apolloFacets.industry || '').trim()) params.set('industry', _apolloFacets.industry.trim());
  if ((_apolloFacets.list_id || '').trim()) params.set('list_id', _apolloFacets.list_id.trim());
  if ((_apolloFacets.lead_quality || '').trim()) params.set('lead_quality', _apolloFacets.lead_quality.trim());
  if (_apolloFacets.sort) params.set('sort', _apolloFacets.sort);
  params.set('page', String(_apolloFacets.page || 1));
  params.set('per_page', String(_apolloFacets.per_page || 50));
  return params.toString();
}

function setProspectsView(mode, btn) {
  const allowed = ['table', 'board', 'tasks', 'lists'];
  _prospectsView = allowed.includes(mode) ? mode : 'table';
  document.querySelectorAll('#prospects-subtabs .subtab-btn').forEach(b => {
    const active = b.getAttribute('data-prospects-view') === _prospectsView || b === btn;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  const tblWrap = document.getElementById('prospects-table');
  const tasksEl = document.getElementById('prospects-tasks-view');
  const listsEl = document.getElementById('prospects-lists-view');
  const isExplore = _prospectsView === 'table' || _prospectsView === 'board';
  if (tblWrap) tblWrap.style.display = isExplore ? '' : 'none';
  if (tasksEl) tasksEl.style.display = _prospectsView === 'tasks' ? '' : 'none';
  if (listsEl) listsEl.style.display = _prospectsView === 'lists' ? '' : 'none';
  const split = document.getElementById('apollo-split-shell');
  if (split) split.classList.toggle('board-mode', _prospectsView === 'board');
  if (_prospectsView === 'tasks') {
    loadLmsTasksView();
    return;
  }
  if (_prospectsView === 'lists') {
    loadLmsListsAndDedupView();
    return;
  }
  renderContacts();
}

function renderApolloSegmentsBar() {
  const bar = document.getElementById('apollo-segments-bar');
  if (!bar) return;
  let html = '<span class="apollo-segments-label">Smart Lists</span>';
  for (const s of _apolloSegments) {
    const active = _apolloActiveSegId === s.id;
    html += '<span class="seg-pill' + (active ? ' active' : '') + '">' +
      '<button type="button" style="all:inherit;border:0;padding:0;background:none;cursor:pointer" onclick="applyApolloSegment(' + jsq(s.id) + ')">' + escHtml(s.name) + '</button>' +
      '<button type="button" class="seg-pill-del" title="Delete saved list" aria-label="Delete ' + escHtml(s.name) + '" onclick="deleteApolloSegment(' + jsq(s.id) + ')">&times;</button>' +
      '</span>';
  }
  if (_apolloSaveOpen) {
    html += '<form onsubmit="submitApolloSegment(event)" style="display:inline-flex;align-items:center;gap:6px">' +
      '<input type="text" class="form-input form-input-sm" id="apollo-seg-name" aria-label="Smart list name" placeholder="Segment name" required style="width:170px;height:28px;font-size:12px">' +
      '<button type="submit" class="btn btn-primary btn-sm">Save</button>' +
      '<button type="button" class="btn btn-ghost btn-sm" onclick="_apolloSaveOpen=false;renderApolloSegmentsBar()">Cancel</button>' +
    '</form>';
  } else {
    html += '<button type="button" class="btn btn-ghost btn-sm" onclick="_apolloSaveOpen=true;renderApolloSegmentsBar();setTimeout(()=>document.getElementById(\'apollo-seg-name\')?.focus(),20)">+ Save Smart List</button>';
  }
  bar.innerHTML = html;
}

function renderApolloFacetRail() {
  const rail = document.getElementById('apollo-facet-rail');
  if (!rail) return;
  const fdata = _apolloFacetsData || {};
  const senMap = fdata.seniority || {};
  const estMap = fdata.email_status || {};
  const sb = fdata.score_buckets || {};
  const topTechs = Array.isArray(fdata.top_techs) ? fdata.top_techs.slice(0, 6) : [];
  const topLocs = Array.isArray(fdata.top_locations) ? fdata.top_locations.slice(0, 4) : [];

  const senOpts = [
    ['founder', 'Founder / Owner'],
    ['c_suite', 'C-Suite'],
    ['vp', 'VP'],
    ['director', 'Director'],
    ['manager', 'Manager'],
    ['individual', 'Individual'],
  ];
  const estOpts = [
    ['verified', 'Verified'],
    ['risky', 'Catch-all'],
    ['guess', 'Pattern Guess'],
    ['unknown', 'Unverified'],
  ];
  const scoreOpts = [
    [0, 'All Scores', fdata.total || _prospects.length],
    [50, 'Score 50+', sb['50'] ?? ''],
    [70, 'Score 70+', sb['70'] ?? ''],
    [85, 'Score 85+', sb['85'] ?? ''],
  ];

  rail.innerHTML =
    '<div class="facet-group">' +
      '<div class="facet-title"><span>People Filters</span>' +
        '<button type="button" class="btn btn-ghost btn-sm" style="padding:2px 6px;height:22px;font-size:11px" onclick="resetApolloFilters()">Reset</button></div>' +
    '</div>' +
    '<div class="facet-group">' +
      '<div class="facet-title"><span>Seniority</span></div>' +
      senOpts.map(([k, lbl]) => {
        const on = _apolloFacets.seniority === k;
        const n = senMap[k] || 0;
        return '<button type="button" class="facet-opt' + (on ? ' on' : '') + '" onclick="updateApolloFacet(\'seniority\',' + jsq(on ? '' : k) + ')">' +
          '<span>' + escHtml(lbl) + '</span><span class="facet-count">' + n + '</span></button>';
      }).join('') +
    '</div>' +
    '<div class="facet-group">' +
      '<div class="facet-title"><span>Email Verification</span></div>' +
      estOpts.map(([k, lbl]) => {
        const on = _apolloFacets.email_status === k;
        const n = estMap[k] || 0;
        return '<button type="button" class="facet-opt' + (on ? ' on' : '') + '" onclick="updateApolloFacet(\'email_status\',' + jsq(on ? '' : k) + ')">' +
          '<span>' + escHtml(lbl) + '</span><span class="facet-count">' + n + '</span></button>';
      }).join('') +
    '</div>' +
    '<div class="facet-group">' +
      '<div class="facet-title"><span>ICP Score Threshold</span></div>' +
      scoreOpts.map(([val, lbl, cnt]) => {
        const on = Number(_apolloFacets.min_score || 0) === val;
        return '<button type="button" class="facet-opt' + (on ? ' on' : '') + '" onclick="updateApolloFacet(\'min_score\',' + val + ')">' +
          '<span>' + escHtml(lbl) + '</span>' + (cnt !== '' ? '<span class="facet-count">' + cnt + '</span>' : '') + '</button>';
      }).join('') +
    '</div>' +
    '<div class="facet-group">' +
      '<div class="facet-title"><span>Company &amp; Tech Signals</span></div>' +
      '<input type="search" class="form-input" id="apollo-location" aria-label="Filter by location" placeholder="Location (e.g. Austin)" value="' + escHtml(_apolloFacets.location || '') + '" ' +
        'style="height:30px;font-size:12px" onchange="updateApolloFacet(\'location\', this.value)">' +
      '<input type="search" class="form-input" id="apollo-industry" aria-label="Filter by industry" placeholder="Industry (e.g. dental)" value="' + escHtml(_apolloFacets.industry || '') + '" ' +
        'style="height:30px;font-size:12px" onchange="updateApolloFacet(\'industry\', this.value)">' +
      '<input type="search" class="form-input" id="apollo-tech" aria-label="Filter by tech stack" placeholder="Tech stack (e.g. react)" value="' + escHtml(_apolloFacets.tech || '') + '" ' +
        'style="height:30px;font-size:12px" onchange="updateApolloFacet(\'tech\', this.value)">' +
      (topTechs.length
        ? '<div class="tag-pills" style="margin-top:4px">' + topTechs.map(t =>
            '<button type="button" class="tag-pill' + (_apolloFacets.tech === t.value ? ' active' : '') + '" onclick="updateApolloFacet(\'tech\',' + jsq(_apolloFacets.tech === t.value ? '' : t.value) + ')">' + escHtml(t.value) + ' (' + t.count + ')</button>'
          ).join('') + '</div>'
        : '') +
      (topLocs.length
        ? '<div class="tag-pills" style="margin-top:2px">' + topLocs.map(l =>
            '<button type="button" class="tag-pill' + (_apolloFacets.location === l.value ? ' active' : '') + '" onclick="updateApolloFacet(\'location\',' + jsq(_apolloFacets.location === l.value ? '' : l.value) + ')">' + escHtml(l.value) + '</button>'
          ).join('') + '</div>'
        : '') +
    '</div>' +
    '<div class="facet-group">' +
      '<div class="facet-title"><span>Lead Grade &amp; Lists</span></div>' +
      '<div class="tag-pills" style="margin-bottom:6px">' +
        ['A', 'B', 'C', 'D'].map(gr => {
          const on = _apolloFacets.lead_quality === gr;
          return '<button type="button" class="tag-pill' + (on ? ' active' : '') + '" onclick="updateApolloFacet(\'lead_quality\',' + jsq(on ? '' : gr) + ')">Grade ' + gr + '</button>';
        }).join('') +
      '</div>' +
      '<select class="form-input" id="apollo-list-filter" aria-label="Filter by lead list" style="height:30px;font-size:12px" onchange="updateApolloFacet(\'list_id\', this.value)">' +
        '<option value="">All lead lists</option>' +
        (_lmsLists || []).map(l =>
          '<option value="' + escHtml(l.id) + '"' + (_apolloFacets.list_id === l.id ? ' selected' : '') + '>' + escHtml(l.name) + ' (' + Number(l.member_count || 0) + ')</option>'
        ).join('') +
      '</select>' +
    '</div>';
}

async function applyApolloSegment(id) {
  const seg = _apolloSegments.find(s => s.id === id);
  if (!seg) return;
  if (_apolloActiveSegId === id) {
    resetApolloFilters();
    return;
  }
  _apolloActiveSegId = id;
  const f = seg.filters || {};
  _contactQuery = String(f.q || '');
  _contactTag = String(f.tag || '');
  _contactFilter = String(f.filter || 'all');
  _apolloFacets = {
    seniority: String(f.seniority || ''),
    email_status: String(f.email_status || ''),
    min_score: Number(f.min_score || 0),
    tech: String(f.tech || ''),
    location: String(f.location || ''),
    industry: String(f.industry || ''),
    list_id: String(f.list_id || ''),
    lead_quality: String(f.lead_quality || ''),
    sort: String(f.sort || 'score'),
    page: 1,
    per_page: 50,
  };
  syncApolloInputs();
  await loadProspects();
}

function resetApolloFilters() {
  _apolloActiveSegId = '';
  _contactQuery = '';
  _contactTag = '';
  _contactFilter = 'all';
  _apolloFacets = { seniority: '', email_status: '', min_score: 0, tech: '', location: '', industry: '', list_id: '', lead_quality: '', sort: 'score', page: 1, per_page: 50 };
  syncApolloInputs();
  loadProspects();
}

function syncApolloInputs() {
  const qs = id => document.getElementById(id);
  if (qs('contact-search')) qs('contact-search').value = _contactQuery;
  if (qs('apollo-seniority')) qs('apollo-seniority').value = _apolloFacets.seniority;
  if (qs('apollo-email-status')) qs('apollo-email-status').value = _apolloFacets.email_status;
  if (qs('apollo-min-score')) qs('apollo-min-score').value = String(_apolloFacets.min_score || 0);
  if (qs('apollo-tech')) qs('apollo-tech').value = _apolloFacets.tech || '';
  if (qs('apollo-location')) qs('apollo-location').value = _apolloFacets.location || '';
  if (qs('apollo-industry')) qs('apollo-industry').value = _apolloFacets.industry || '';
  if (qs('apollo-list-filter')) qs('apollo-list-filter').value = _apolloFacets.list_id || '';
  if (qs('apollo-sort')) qs('apollo-sort').value = _apolloFacets.sort || 'score';
}

function updateApolloFacet(key, val) {
  _apolloActiveSegId = '';
  _apolloFacets[key] = val;
  if (key !== 'page') _apolloFacets.page = 1;
  loadProspects();
}

async function submitApolloSegment(ev) {
  if (ev) ev.preventDefault();
  const inp = document.getElementById('apollo-seg-name');
  const name = (inp && inp.value || '').trim();
  if (!name) return;
  const filters = {
    q: _contactQuery.trim(),
    tag: _contactTag,
    filter: _contactFilter,
    seniority: _apolloFacets.seniority,
    email_status: _apolloFacets.email_status,
    min_score: Number(_apolloFacets.min_score || 0),
    tech: (_apolloFacets.tech || '').trim(),
    location: (_apolloFacets.location || '').trim(),
    industry: (_apolloFacets.industry || '').trim(),
    list_id: (_apolloFacets.list_id || '').trim(),
    lead_quality: (_apolloFacets.lead_quality || '').trim(),
    sort: _apolloFacets.sort || 'score',
  };
  const res = await api('/api/segments', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({ name, entity_type: 'prospect', filters }),
  });
  if (res && res.success) {
    _apolloSaveOpen = false;
    _apolloActiveSegId = res.id || '';
    showToast('Saved smart list "' + name + '".', 'success');
    await loadProspects();
  } else {
    showToast(failMsg(res, 'Could not save smart list.'), 'error');
  }
}

async function deleteApolloSegment(id) {
  const res = await api('/api/segments/' + encodeURIComponent(id), { method: 'DELETE' });
  if (res && res.success) {
    if (_apolloActiveSegId === id) _apolloActiveSegId = '';
    _apolloSegments = _apolloSegments.filter(s => s.id !== id);
    renderApolloSegmentsBar();
    showToast('Removed smart list.', 'success');
  } else {
    showToast(failMsg(res, 'Could not remove smart list.'), 'error');
  }
}

async function moveProspectStage(prospectId, nextStatus) {
  const res = await api('/api/prospects/' + encodeURIComponent(prospectId), {
    method: 'PATCH',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({ status: nextStatus }),
  });
  if (res && res.success) {
    showToast('Updated stage to ' + nextStatus.replace('_', ' ') + '.', 'success');
    await Promise.all([loadProspects(), loadToday()]);
  } else {
    showToast(failMsg(res, 'Could not update pipeline stage.'), 'error');
  }
}

function renderLmsKpiStrip() {
  const strip = document.getElementById('lms-kpi-strip');
  const s = _lmsSummary;
  const tasksBadge = document.getElementById('nav-lms-tasks');
  if (tasksBadge) tasksBadge.textContent = (s && s.open_tasks) ? String(s.open_tasks) : '';
  if (!strip) return;
  if (!s) { strip.innerHTML = ''; return; }
  const grades = s.grades || {};
  const overdueNote = s.overdue_tasks ? (s.overdue_tasks + ' overdue') : 'all on track';
  const dupNote = s.duplicate_clusters ? (s.duplicate_clusters + ' duplicate cluster(s)') : '0 duplicates';
  strip.innerHTML =
    '<div class="lms-kpi-pill"><span class="k">Active Pipeline</span><span class="v">' + fmtUsd(s.total_pipeline_value) + '</span><span class="s">Won / Booked: ' + fmtUsd(s.won_value) + '</span></div>' +
    '<div class="lms-kpi-pill"><span class="k">Grade A Priority</span><span class="v">' + Number(grades.A || 0) + '</span><span class="s">B: ' + Number(grades.B || 0) + ' · C: ' + Number(grades.C || 0) + ' · ' + Number(s.verified_leads || 0) + ' verified</span></div>' +
    '<button type="button" class="lms-kpi-pill" onclick="setProspectsView(\'tasks\')"><span class="k">Follow-Up Tasks</span><span class="v">' + Number(s.open_tasks || 0) + '</span><span class="s">' + escHtml(overdueNote) + '</span></button>' +
    '<button type="button" class="lms-kpi-pill" onclick="setProspectsView(\'lists\')"><span class="k">Lead Lists &amp; Hygiene</span><span class="v">' +
      Number(s.lists_count || 0) + (Number(s.lists_count || 0) === 1 ? ' list' : ' lists') + '</span><span class="s">' + escHtml(dupNote) + '</span></button>';
}

async function recomputeLmsScores(btn) {
  const orig = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Scoring…'; }
  try {
    const res = await api('/api/lms/score-recompute', { method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}' });
    if (res && res.success) {
      const g = res.grades || {};
      showToast('Graded ' + (res.updated || 0) + ' leads (A: ' + (g.A || 0) + ', B: ' + (g.B || 0) + ').', 'success');
      await loadProspects();
    } else {
      showToast(failMsg(res, 'Could not recompute scores.'), 'error');
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = orig || 'Re-Score Leads'; }
  }
}

const _reloadContactsDebounced = debounceFn(() => loadProspects(), 220);

function onContactSearchInput(val) {
  _contactQuery = val || '';
  if (_apolloFacets) _apolloFacets.page = 1;
  renderContacts();
  _reloadContactsDebounced();
}

function onContactTagChange(val) {
  _contactTag = val || '';
  if (_apolloFacets) _apolloFacets.page = 1;
  renderContacts();
  loadProspects();
}

async function loadProspects(ensureId) {
  _armedDeleteContactId = null;
  _armedBulkDelete = false;
  const el = document.getElementById('prospects-table');
  const useApollo = !ensureId;
  const qs = ensureId ? '?prospect_id=' + encodeURIComponent(ensureId) : '';
  const [apolloOrProspectsData, segRes, facetRes, lmsSumRes, lmsListsRes] = await Promise.all([
    useApollo ? api('/api/apollo/search?' + buildApolloQueryParams()) : api('/api/prospects' + qs),
    api('/api/segments?entity_type=prospect'),
    api('/api/apollo/facets'),
    api('/api/lms/summary'),
    api('/api/lms/lists'),
    loadSuppressions(_suppressionsOpen),
  ]);
  let data = apolloOrProspectsData;
  if (useApollo && data && !Array.isArray(data) && !Array.isArray(data.items)) {
    // Graceful fallback if an isolated test harness only mocks /api/prospects
    data = await api('/api/prospects' + qs);
  }
  if (lmsSumRes && typeof lmsSumRes.total_leads === 'number') _lmsSummary = lmsSumRes;
  if (lmsListsRes && Array.isArray(lmsListsRes.items)) _lmsLists = lmsListsRes.items;
  renderLmsKpiStrip();
  if (!data) { el.innerHTML = offlineState(); return; }
  if (!(_campaigns && _campaigns.length)) {
    api('/api/campaigns').then(c => { if (Array.isArray(c)) { _campaigns = c; renderContactsBulkBar(); } }).catch(() => {});
  }
  if (segRes && Array.isArray(segRes.items)) _apolloSegments = segRes.items;
  if (facetRes && typeof facetRes.total === 'number') _apolloFacetsData = facetRes;
  let rowsList = [];
  if (useApollo && Array.isArray(data.items)) {
    rowsList = data.items;
    _apolloMeta = {
      total: Number(data.total || 0),
      page: Number(data.page || 1),
      per_page: Number(data.per_page || 50),
      pages: Math.max(1, Number(data.pages || 1)),
      active: true,
    };
    if (!rowsList.length && _apolloMeta.total > 0 && _apolloFacets.page > _apolloMeta.pages) {
      _apolloFacets.page = _apolloMeta.pages;
      return loadProspects();
    }
  } else {
    rowsList = Array.isArray(data) ? data : (data.items || []);
    _apolloMeta = { total: rowsList.length, page: 1, per_page: rowsList.length || 50, pages: 1, active: false };
  }
  _prospects = rowsList;
  const hasApolloFacets = Boolean(
    (_apolloFacets.seniority || '').trim() || (_apolloFacets.email_status || '').trim() ||
    Number(_apolloFacets.min_score || 0) > 0 || (_apolloFacets.tech || '').trim() ||
    (_apolloFacets.location || '').trim() || (_apolloFacets.industry || '').trim() ||
    (_apolloFacets.list_id || '').trim() || (_apolloFacets.lead_quality || '').trim()
  );
  if (!rowsList.length && Number(_apolloMeta.total || 0) === 0 && !_contactQuery.trim() && !_contactTag && _contactFilter === 'all' && !hasApolloFacets) {
    el.innerHTML = emptyState(icon('contacts'), 'No contacts yet',
      'Add a contact manually with <b>+ Add Contact</b>, upload a list with <b>+ Import CSV</b>, or run <b>Scout</b> from Today.');
    return;
  }
  if (!document.getElementById('contact-rows')) {
    el.innerHTML =
      '<div id="apollo-segments-bar" class="apollo-segments-bar"></div>' +
      '<div id="apollo-split-shell" class="apollo-split' + (_prospectsView === 'board' ? ' board-mode' : '') + '">' +
        '<aside id="apollo-facet-rail" class="apollo-facet-rail" aria-label="Apollo facet filters"></aside>' +
        '<div class="apollo-main">' +
          '<div class="toolbar">' +
            '<label class="search">' + icon('discover') +
              '<input class="form-input" id="contact-search" type="search" placeholder="Search name, company, email, tags" ' +
              'aria-label="Search contacts" oninput="onContactSearchInput(this.value)"></label>' +
            '<select class="form-input toolbar-select" id="contact-tag-filter" aria-label="Filter by tag" ' +
              'onchange="onContactTagChange(this.value)"><option value="">All tags</option></select>' +
            '<select class="form-input toolbar-select" id="apollo-sort" aria-label="Sort contacts" onchange="updateApolloFacet(\'sort\', this.value)">' +
              '<option value="score">Sort: Best Score</option><option value="deal_value">Sort: Deal Value ($)</option><option value="newest">Sort: Newest</option><option value="company">Sort: Company</option><option value="name">Sort: Name</option>' +
            '</select>' +
            '<div class="toolbar-break"></div>' +
            '<div class="segmented" id="contact-filters" role="group" aria-label="Filter by status"></div>' +
          '</div>' +
          '<div id="contacts-bulk-bar"></div><div id="contact-rows"></div>' +
        '</div>' +
      '</div>';
    syncApolloInputs();
  } else {
    const cs = document.getElementById('contact-search');
    if (cs && document.activeElement !== cs && cs.value !== _contactQuery) cs.value = _contactQuery;
  }
  renderApolloSegmentsBar();
  renderApolloFacetRail();
  renderContacts();
}

function openAddContactModal() {
  ['ac-first', 'ac-last', 'ac-email', 'ac-title', 'ac-company', 'ac-domain', 'ac-phone', 'ac-tags'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
  const st = document.getElementById('ac-status');
  if (st) st.value = 'verified';
  const d = document.getElementById('add-contact-dialog');
  if (d && d.showModal) d.showModal();
}

function closeAddContactModal() {
  const d = document.getElementById('add-contact-dialog');
  if (d && d.close) d.close();
}

(function wireAddContactDialog() {
  const d = document.getElementById('add-contact-dialog');
  if (!d) return;
  d.addEventListener('click', e => { if (e.target === d) closeAddContactModal(); });
})();

const FREEMAIL_DOMAINS = new Set(['gmail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'icloud.com', 'aol.com', 'proton.me', 'protonmail.com']);

function loadSampleImportCsv() {
  const el = document.getElementById('import-csv-text');
  if (!el) return;
  el.value = 'first_name,last_name,email,title,company,domain\nJane,Doe,jane@acmesaas.io,VP Sales,Acme SaaS,acmesaas.io\nAli,Khan,ali@brightdental.com,Practice Owner,Bright Dental,brightdental.com';
  el.focus();
}

async function submitAddContact(btn) {
  const email = (document.getElementById('ac-email')?.value || '').trim();
  if (!email) { showToast('Work email is required.', 'error'); return; }
  let domain = (document.getElementById('ac-domain')?.value || '').trim();
  if (!domain && email.includes('@')) {
    const dom = email.split('@').pop().toLowerCase();
    if (dom && !FREEMAIL_DOMAINS.has(dom)) domain = dom;
  }
  const payload = {
    first_name: (document.getElementById('ac-first')?.value || '').trim(),
    last_name: (document.getElementById('ac-last')?.value || '').trim(),
    email,
    title: (document.getElementById('ac-title')?.value || '').trim(),
    company: (document.getElementById('ac-company')?.value || '').trim(),
    domain,
    email_status: (document.getElementById('ac-status')?.value || 'verified').trim(),
    phone: (document.getElementById('ac-phone')?.value || '').trim(),
    tags: (document.getElementById('ac-tags')?.value || '').trim(),
  };
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/prospects', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload),
    });
    if (res && res.success) {
      showToast('Contact saved.', 'success');
      closeAddContactModal();
      await loadProspects(res.id);
    } else {
      showToast(failMsg(res, 'Could not save contact.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

function toggleSuppressionsPanel() {
  _suppressionsOpen = !_suppressionsOpen;
  const panel = document.getElementById('suppressions-panel');
  if (!panel) return;
  panel.style.display = _suppressionsOpen ? 'block' : 'none';
  if (_suppressionsOpen) loadSuppressions(true);
}

async function loadSuppressions(renderPanel) {
  const data = await api('/api/suppressions');
  if (!data || !Array.isArray(data.items)) return;
  _suppressions = data.items;
  const btn = document.getElementById('suppressions-toggle-btn');
  if (btn) btn.textContent = 'Suppressions (' + _suppressions.length + ')';
  if (renderPanel) renderSuppressionsPanel();
}

function renderSuppressionsPanel() {
  const panel = document.getElementById('suppressions-panel');
  if (!panel) return;
  const rowsHtml = _suppressions.length
    ? '<div class="table-card" style="margin-top:10px;"><table class="nowrap"><thead><tr>' +
      '<th>Type</th><th>Address or Domain</th><th>Reason</th><th>Source</th><th>Added</th><th></th>' +
      '</tr></thead><tbody>' +
      _suppressions.map(s =>
        '<tr><td><span class="tag">' + escHtml(s.kind) + '</span></td>' +
        '<td><code>' + escHtml(s.value) + '</code></td>' +
        '<td>' + escHtml(s.reason || 'manual') + '</td>' +
        '<td class="muted">' + escHtml(s.source || '—') + '</td>' +
        '<td class="muted">' + relTime(s.created_at) + '</td>' +
        '<td><button class="btn btn-ghost btn-sm" onclick="removeSuppressionEntry(' + jsq(s.id) + ', this)">Remove</button></td></tr>'
      ).join('') + '</tbody></table></div>'
    : '<p class="muted" style="margin-top:8px;">No suppressed addresses or domains yet.</p>';

  panel.innerHTML = '<div class="card">' +
    '<div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">' +
      '<div><h3 style="margin:0;">Do-Not-Contact &amp; Suppression List</h3>' +
      '<p class="muted" style="margin:4px 0 0;font-size:12px;">Emails and domains here are skipped by Scout and blocked at the send gate.</p></div>' +
      '<button class="btn btn-ghost btn-sm" onclick="toggleSuppressionsPanel()">Hide</button>' +
    '</div>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px;align-items:center;">' +
      '<input type="text" class="form-input" id="sup-value" aria-label="Email or domain to suppress" placeholder="user@company.com or competitor.com" style="flex:1;min-width:220px;">' +
      '<select class="form-input" id="sup-reason" aria-label="Suppression reason" style="width:auto;">' +
        '<option value="manual">Manual DNC</option>' +
        '<option value="opted_out">Opted out</option>' +
        '<option value="bounced">Bounced</option>' +
        '<option value="complaint">Complaint</option>' +
      '</select>' +
      '<button class="btn btn-primary btn-sm" onclick="addSuppressionEntry(this)">Block</button>' +
    '</div>' +
    rowsHtml + '</div>';
}

async function addSuppressionEntry(btn) {
  const valEl = document.getElementById('sup-value');
  const reasonEl = document.getElementById('sup-reason');
  const value = (valEl?.value || '').trim();
  if (!value) { showToast('Enter an email address or domain first.', 'error'); return; }
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/suppressions', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({value, reason: reasonEl?.value || 'manual'}),
    });
    if (res && res.success) {
      if (valEl) valEl.value = '';
      showToast('Blocked ' + res.value + (res.matched_prospects ? ' (' + res.matched_prospects + ' contact updated)' : '') + '.', 'success');
      await Promise.all([loadSuppressions(true), loadProspects()]);
    } else {
      showToast(failMsg(res, 'Could not add suppression.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function removeSuppressionEntry(id, btn) {
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/suppressions/' + encodeURIComponent(id), {method: 'DELETE'});
    if (res && res.success) {
      showToast('Removed from suppression list.', 'success');
      await loadSuppressions(true);
    } else {
      showToast(failMsg(res, 'Could not remove suppression.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function suppressContact(i) {
  const p = _prospects[i];
  if (!p || !p.email) { showToast('Contact has no email to suppress.', 'error'); return; }
  const res = await api('/api/suppressions', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({kind: 'address', value: p.email, reason: 'manual'}),
  });
  if (res && res.success) {
    showToast('Added ' + p.email + ' to suppression list.', 'success');
    await Promise.all([loadSuppressions(_suppressionsOpen), loadProspects()]);
  } else {
    showToast(failMsg(res, 'Could not suppress contact.'), 'error');
  }
}

async function deleteContact(i) {
  const p = _prospects[i];
  if (!p) return;
  if (_armedDeleteContactId !== p.id) {
    _armedDeleteContactId = p.id;
    renderContacts();
    return;
  }
  _armedDeleteContactId = null;
  const res = await api('/api/prospects/' + encodeURIComponent(p.id), {method: 'DELETE'});
  if (res && res.success) {
    showToast('Deleted contact.', 'success');
    await loadProspects();
  } else {
    showToast(failMsg(res, 'Could not delete contact.'), 'error');
  }
}

function openImportCsvModal() {
  const fileEl = document.getElementById('import-csv-file');
  const textEl = document.getElementById('import-csv-text');
  if (fileEl) fileEl.value = '';
  if (textEl) textEl.value = '';
  const d = document.getElementById('import-csv-dialog');
  if (d && d.showModal) d.showModal();
}

function closeImportCsvModal() {
  const d = document.getElementById('import-csv-dialog');
  if (d && d.close) d.close();
}

(function wireImportCsvDialog() {
  const d = document.getElementById('import-csv-dialog');
  if (!d) return;
  d.addEventListener('click', e => { if (e.target === d) closeImportCsvModal(); });
})();

function handleImportCsvFile(input) {
  const file = input && input.files && input.files[0];
  if (!file || typeof FileReader === 'undefined') return;
  const reader = new FileReader();
  reader.onload = () => {
    const textEl = document.getElementById('import-csv-text');
    if (textEl) textEl.value = String(reader.result || '');
  };
  reader.readAsText(file);
}

async function submitImportCsv(btn) {
  const textEl = document.getElementById('import-csv-text');
  const csvText = ((textEl && textEl.value) || '').trim();
  if (!csvText) {
    showToast('Select a CSV file or paste CSV rows first.', 'error');
    return;
  }
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/prospects/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ csv_text: csvText }),
    });
    if (res && res.success) {
      showToast(
        'Imported ' + (res.imported || 0) + ' contacts (' +
        (res.skipped_duplicate || 0) + ' duplicates, ' +
        (res.skipped_suppressed || 0) + ' suppressed, ' +
        (res.skipped_invalid || 0) + ' invalid skipped).',
        'success'
      );
      closeImportCsvModal();
      loadProspects();
    } else {
      showToast((res && res.message) || 'CSV import failed.', 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

function contactMatches(p, f) {
  const known = ['new', 'queued', 'contacted', 'replied', 'accepted_offer', 'interested', 'meeting'];
  if (f === 'all') return true;
  if (f === 'closed') return !known.includes(p.status);
  const hit = CONTACT_FILTERS.find(x => x[0] === f);
  return !!(hit && hit[2] && hit[2].includes(p.status));
}

function setContactFilter(f) {
  _contactFilter = f;
  if (_apolloFacets) _apolloFacets.page = 1;
  renderContacts();
  loadProspects();
}

function exportFilteredProspectsCsv(btn) {
  const params = new URLSearchParams(buildApolloQueryParams());
  params.delete('page');
  params.delete('per_page');
  params.delete('sort');
  if (!params.get('email_status')) params.set('email_status', 'any');
  return downloadCsv('/api/export/prospects.csv?' + params.toString(), 'prospects-filtered.csv', btn);
}

function exportSelectedContactsCsv() {
  const sel = (_prospects || []).filter(p => _contactSelected.has(p.id));
  if (!sel.length) return;
  const cols = ['first_name', 'last_name', 'email', 'email_status', 'title', 'company', 'domain', 'phone', 'status', 'score', 'lead_quality', 'deal_value', 'owner', 'next_follow_up', 'tags', 'linkedin_url'];
  const esc = v => {
    let s = String(v == null ? '' : v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  };
  const valFor = (p, c) => (c === 'domain' ? (p.company_domain || p.domain || '') : p[c]);
  const csv = [cols.join(',')].concat(sel.map(p => cols.map(c => esc(valFor(p, c))).join(','))).join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'selected-contacts.csv';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 200);
}

function renderContactsBulkBar() {
  const bar = document.getElementById('contacts-bulk-bar');
  if (!bar) return;
  if (!_contactSelected.size) { bar.innerHTML = ''; return; }
  const count = _contactSelected.size;
  const campOpts = (_campaigns || []).map(c =>
    '<option value="' + escHtml(c.id) + '">' + escHtml(c.name || 'Untitled') + ' (' + escHtml(c.status || 'draft') + ')</option>'
  ).join('');
  const listOpts = (_lmsLists || []).map(l =>
    '<option value="' + escHtml(l.id) + '">' + escHtml(l.name) + '</option>'
  ).join('');
  bar.innerHTML = '<div class="contacts-bulk-bar">' +
    '<span class="bulk-count">' + count + ' selected</span>' +
    '<button class="btn btn-primary btn-sm" onclick="enrichSelectedContacts(this)" title="Verify emails &amp; inspect company website tech stack">Waterfall Enrich</button>' +
    (campOpts
      ? '<span class="bulk-enroll-group">' +
          '<select class="form-input form-input-sm" id="bulk-campaign-select" aria-label="Target campaign">' + campOpts + '</select>' +
          '<button type="button" class="btn btn-secondary btn-sm" onclick="bulkEnrollSelectedContacts(this)">Enroll in Campaign</button>' +
        '</span>'
      : '') +
    (listOpts
      ? '<span class="bulk-enroll-group">' +
          '<select class="form-input form-input-sm" id="bulk-list-select" aria-label="Target lead list">' + listOpts + '</select>' +
          '<button type="button" class="btn btn-secondary btn-sm" onclick="bulkAddToLeadList(this)">Add to List</button>' +
          (_apolloFacets.list_id
            ? '<button type="button" class="btn btn-secondary btn-sm" onclick="bulkRemoveFromLeadList(this)">Remove from List</button>'
            : '') +
        '</span>'
      : '') +
    '<select class="form-input form-input-sm" id="bulk-stage-select" aria-label="Target pipeline stage">' +
      '<option value="">Stage…</option>' +
      '<option value="new">New</option>' +
      '<option value="contacted">Contacted</option>' +
      '<option value="replied">Replied</option>' +
      '<option value="interested">Interested</option>' +
      '<option value="meeting">Meeting</option>' +
      '<option value="closed">Closed Won</option>' +
      '<option value="lost">Lost</option>' +
    '</select>' +
    '<button type="button" class="btn btn-secondary btn-sm" onclick="bulkContactAction(\'status\', this)">Set Stage</button>' +
    '<input type="text" class="form-input form-input-sm" id="bulk-tag-input" aria-label="Tag name to add or remove" placeholder="tag (e.g. saas, vip)" autocomplete="off">' +
    '<button class="btn btn-secondary btn-sm" onclick="bulkContactAction(\'tag\', this)">Add Tag</button>' +
    '<button class="btn btn-ghost btn-sm" onclick="bulkContactAction(\'untag\', this)">Remove Tag</button>' +
    '<button class="btn btn-secondary btn-sm" onclick="exportSelectedContactsCsv()">Export Selected CSV</button>' +
    '<button class="btn btn-secondary btn-sm" onclick="bulkContactAction(\'suppress\', this)">Suppress</button>' +
    '<button class="btn btn-secondary btn-sm" onclick="bulkContactAction(\'delete\', this)">' +
      (_armedBulkDelete ? 'Confirm Delete ' + count + '?' : 'Delete') + '</button>' +
    '<button class="btn btn-ghost btn-sm" onclick="_contactSelected.clear();_armedBulkDelete=false;renderContacts()">Clear</button>' +
  '</div>';
}

async function bulkAddToLeadList(btn) {
  const ids = [..._contactSelected];
  const sel = document.getElementById('bulk-list-select');
  const lid = sel ? sel.value : '';
  if (!ids.length || !lid) {
    showToast('Select contacts and a lead list first.', 'error');
    return;
  }
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/lms/lists/' + encodeURIComponent(lid) + '/members', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({prospect_ids: ids, action: 'add'}),
    });
    if (res && res.success) {
      showToast('Added ' + (res.count || ids.length) + ' contact(s) to list.', 'success');
      await loadProspects();
    } else {
      showToast(failMsg(res, 'Could not add contacts to list.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function bulkRemoveFromLeadList(btn) {
  const ids = [..._contactSelected];
  const lid = (_apolloFacets.list_id || '').trim();
  if (!ids.length || !lid) {
    showToast('Select contacts inside an active list filter first.', 'error');
    return;
  }
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/lms/lists/' + encodeURIComponent(lid) + '/members', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({prospect_ids: ids, action: 'remove'}),
    });
    if (res && res.success) {
      _contactSelected.clear();
      showToast('Removed ' + (res.count || ids.length) + ' contact(s) from list.', 'success');
      await loadProspects();
    } else {
      showToast(failMsg(res, 'Could not remove contacts from list.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function bulkEnrollSelectedContacts(btn) {
  const ids = [..._contactSelected];
  const sel = document.getElementById('bulk-campaign-select');
  const cid = sel ? sel.value : '';
  if (!ids.length || !cid) {
    showToast('Select contacts and a target campaign first.', 'error');
    return;
  }
  const orig = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Enrolling…'; }
  try {
    const res = await api('/api/campaigns/' + encodeURIComponent(cid) + '/launch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prospect_ids: ids }),
    });
    if (res && res.success) {
      const msg = 'Staged ' + (res.queued_emails || 0) + ' email(s) across ' + (res.queued_prospects || 0) + ' contact(s) into Outbox' +
        (res.skipped ? ' (' + res.skipped + ' skipped — verify email first).' : '.');
      showToast(msg, (res.queued_emails || 0) > 0 ? 'success' : 'info');
      await Promise.all([loadProspects(), loadCampaigns(), loadOutbox(), loadFunnel()]);
    } else {
      showToast(failMsg(res, 'Could not enroll contacts in campaign.'), 'error');
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = orig || 'Enroll in Campaign'; }
  }
}

async function enrichSelectedContacts(btn) {
  const ids = [..._contactSelected].slice(0, 50);
  if (!ids.length) return;
  const orig = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Enriching…'; }
  try {
    const res = await api('/api/apollo/enrich', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prospect_ids: ids, verify_emails: true, profile_sites: true }),
    });
    if (res && res.success) {
      showToast(
        'Enriched ' + (res.processed || 0) + ' contact(s): ' +
        (res.verified || 0) + ' verified, ' + (res.risky || 0) + ' risky, ' +
        (res.profiled_companies || 0) + ' site(s) profiled.',
        'success'
      );
      await loadProspects();
    } else {
      showToast(failMsg(res, 'Waterfall enrichment failed.'), 'error');
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = orig || 'Waterfall Enrich'; }
  }
}

function toggleContactSelect(id, checked) {
  _armedBulkDelete = false;
  if (checked) _contactSelected.add(id);
  else _contactSelected.delete(id);
  renderContacts();
}

function toggleSelectAllVisibleContacts(checked) {
  _armedBulkDelete = false;
  const q = _contactQuery.trim().toLowerCase();
  const tagOk = p => !_contactTag || parseTags(p.tags).includes(_contactTag);
  const found = p => !q || [p.first_name, p.last_name, p.company, p.email, p.title, p.tags].join(' ').toLowerCase().includes(q);
  const visible = _prospects.filter(p => contactMatches(p, _contactFilter) && tagOk(p) && found(p));
  for (const p of visible) {
    if (checked) _contactSelected.add(p.id);
    else _contactSelected.delete(p.id);
  }
  renderContacts();
}

async function bulkContactAction(action, btn) {
  const ids = [..._contactSelected];
  if (!ids.length) return;
  if (action === 'delete' && !_armedBulkDelete) {
    _armedBulkDelete = true;
    renderContactsBulkBar();
    return;
  }
  const tagVal = (document.getElementById('bulk-tag-input')?.value || '').trim();
  if ((action === 'tag' || action === 'untag') && !tagVal) {
    showToast('Enter a tag name first.', 'error');
    return;
  }
  const stageVal = (document.getElementById('bulk-stage-select')?.value || '').trim();
  if (action === 'status' && !stageVal) {
    showToast('Choose a pipeline stage first.', 'error');
    return;
  }
  _armedBulkDelete = false;
  if (btn) btn.disabled = true;
  try {
    const payload = {ids, action};
    if (action === 'tag' || action === 'untag') payload.tags = tagVal;
    if (action === 'status') payload.status = stageVal;
    const res = await api('/api/prospects/bulk', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload),
    });
    if (res && res.success) {
      if (action === 'delete') _contactSelected.clear();
      showToast('Updated ' + (res.count || 0) + ' contact(s) (' + action + ').', 'success');
      await loadProspects();
    } else {
      showToast(failMsg(res, 'Bulk contact action failed.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

function filterByContactTag(tag) {
  _contactTag = (_contactTag === tag ? '' : tag);
  if (_apolloFacets) _apolloFacets.page = 1;
  renderContacts();
  loadProspects();
}

function onKanbanDragStart(ev, prospectId) {
  _kanbanDragId = prospectId;
  if (ev && ev.dataTransfer) {
    ev.dataTransfer.effectAllowed = 'move';
    try { ev.dataTransfer.setData('text/plain', String(prospectId)); } catch {}
  }
  if (ev && ev.currentTarget && ev.currentTarget.classList) {
    ev.currentTarget.classList.add('is-dragging');
  }
}

function onKanbanDragEnd(ev) {
  _kanbanDragId = null;
  if (ev && ev.currentTarget && ev.currentTarget.classList) {
    ev.currentTarget.classList.remove('is-dragging');
  }
  if (typeof document.querySelectorAll === 'function') {
    document.querySelectorAll('.kanban-col.drag-over').forEach(el => el.classList.remove('drag-over'));
  }
}

function onKanbanDragOver(ev) {
  if (ev) ev.preventDefault();
  if (ev && ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
  if (ev && ev.currentTarget && ev.currentTarget.classList) {
    ev.currentTarget.classList.add('drag-over');
  }
}

function onKanbanDragLeave(ev) {
  const col = ev && ev.currentTarget;
  if (!col || !col.classList) return;
  if (ev.relatedTarget && typeof col.contains === 'function' && col.contains(ev.relatedTarget)) return;
  col.classList.remove('drag-over');
}

function onKanbanDrop(ev, nextStage) {
  if (ev) ev.preventDefault();
  if (ev && ev.currentTarget && ev.currentTarget.classList) {
    ev.currentTarget.classList.remove('drag-over');
  }
  let pid = _kanbanDragId;
  if (!pid && ev && ev.dataTransfer) {
    try { pid = ev.dataTransfer.getData('text/plain'); } catch {}
  }
  _kanbanDragId = null;
  if (!pid || !nextStage) return;
  const p = (_prospects || []).find(x => x.id === pid);
  if (!p) return;
  if (p.status === 'opted_out') {
    showToast('Opted-out contacts require Undo Opt-Out before moving stages.', 'error');
    return;
  }
  const cur = String(p.status || 'new').toLowerCase();
  const stageBuckets = {
    new: ['new'],
    queued: ['queued'],
    contacted: ['contacted'],
    replied: ['replied'],
    interested: ['interested', 'meeting', 'accepted_offer', 'closed'],
    lost: ['lost'],
  };
  if ((stageBuckets[nextStage] || [nextStage]).includes(cur)) return;
  moveProspectStage(pid, nextStage);
}

function renderContacts() {
  const rowsEl = document.getElementById('contact-rows');
  const filtersEl = document.getElementById('contact-filters');
  const tagSel = document.getElementById('contact-tag-filter');
  if (!rowsEl) return;
  if (tagSel) {
    const facetTags = (_apolloFacetsData && _apolloFacetsData.tags) ? Object.keys(_apolloFacetsData.tags) : [];
    const allTags = [...new Set([..._prospects.flatMap(p => parseTags(p.tags)), ...facetTags])].sort();
    if (_contactTag && !allTags.includes(_contactTag)) allTags.push(_contactTag);
    tagSel.innerHTML = '<option value="">All tags</option>' +
      allTags.map(t => '<option value="' + escHtml(t) + '"' + (t === _contactTag ? ' selected' : '') + '>' + escHtml(t) + '</option>').join('');
  }
  const q = _contactQuery.trim().toLowerCase();
  const tagOk = p => !_contactTag || parseTags(p.tags).includes(_contactTag);
  const found = p => !q || [p.first_name, p.last_name, p.company, p.email, p.title, p.tags].join(' ').toLowerCase().includes(q);
  const stCounts = (_apolloFacetsData && _apolloFacetsData.status) ? _apolloFacetsData.status : null;
  const countStatusBucket = fKey => {
    if (stCounts && !q && !_contactTag) {
      if (fKey === 'all') return Number(_apolloFacetsData.total || 0);
      if (fKey === 'closed') {
        const known = new Set(['new', 'queued', 'contacted', 'replied', 'accepted_offer', 'interested', 'meeting']);
        return Object.entries(stCounts).filter(([st]) => !known.has(st)).reduce((a, [, v]) => a + Number(v || 0), 0);
      }
      const hit = CONTACT_FILTERS.find(x => x[0] === fKey);
      return hit && hit[2] ? hit[2].reduce((a, st) => a + Number(stCounts[st] || 0), 0) : 0;
    }
    return _prospects.filter(p => contactMatches(p, fKey) && tagOk(p) && found(p)).length;
  };
  filtersEl.innerHTML = CONTACT_FILTERS.map(f =>
    '<button class="' + (f[0] === _contactFilter ? 'on' : '') + '" aria-pressed="' + (f[0] === _contactFilter) + '" onclick="setContactFilter(\'' + f[0] + '\')">' +
      f[1] + ' <span class="n">' + countStatusBucket(f[0]) + '</span></button>'
  ).join('');

  renderContactsBulkBar();

  const rows = _prospects.map((p, i) => [p, i]).filter(([p]) => contactMatches(p, _contactFilter) && tagOk(p) && found(p));
  if (_prospectsView === 'board') {
    const stages = [
      ['new', 'New Leads', ['new']],
      ['queued', 'In Sequence', ['queued']],
      ['contacted', 'Contacted', ['contacted']],
      ['replied', 'Replied', ['replied']],
      ['interested', 'Interested / Meeting', ['interested', 'meeting', 'accepted_offer', 'closed']],
      ['lost', 'Lost', ['lost']],
    ];
    const stageOptions = [
      ['new', 'New'], ['queued', 'Queued'], ['contacted', 'Contacted'], ['replied', 'Replied'],
      ['accepted_offer', 'Accepted offer'], ['interested', 'Interested'], ['meeting', 'Meeting'],
      ['closed', 'Closed'], ['lost', 'Lost'],
    ];
    rowsEl.innerHTML = '<div class="kanban-board">' +
      stages.map(([stKey, stLbl, stList]) => {
        const cards = rows.filter(([p]) => stList.includes(String(p.status || 'new').toLowerCase()));
        const colUsd = cards.reduce((acc, [p]) => acc + Number(p.deal_value || 0), 0);
        return '<div class="kanban-col" data-stage="' + escHtml(stKey) + '" ondragover="onKanbanDragOver(event)" ondragleave="onKanbanDragLeave(event)" ondrop="onKanbanDrop(event,' + jsq(stKey) + ')">' +
          '<div class="kanban-col-head"><div><span>' + escHtml(stLbl) + '</span>' +
            (colUsd > 0 ? '<div class="kanban-col-val">' + fmtUsd(colUsd) + '</div>' : '') +
          '</div><span class="facet-count">' + cards.length + '</span></div>' +
          (cards.length
            ? cards.map(([p]) => {
                const nm = [p.first_name, p.last_name].filter(Boolean).join(' ') || p.email || 'Unnamed';
                const gr = lmsGradeOf(p);
                const dv = Number(p.deal_value || 0);
                const canDrag = p.status !== 'opted_out';
                const optsHtml = stageOptions.map(([v, l]) =>
                  '<option value="' + v + '"' + (p.status === v ? ' selected' : '') + '>' + l + '</option>'
                ).join('') + (p.status === 'opted_out' ? '<option value="opted_out" selected>Opted out</option>' : '');
                return '<div class="kanban-card" draggable="' + (canDrag ? 'true' : 'false') + '"' +
                  (canDrag ? ' ondragstart="onKanbanDragStart(event,' + jsq(p.id) + ')" ondragend="onKanbanDragEnd(event)"' : '') + '>' +
                  '<button type="button" class="kanban-name" onclick="openContactDetailModal(' + jsq(p.id) + ')">' + escHtml(nm) + '</button>' +
                  '<div class="kanban-sub">' + escHtml(p.company || p.email || '') + (dv > 0 ? ' &middot; ' + fmtUsd(dv) : '') + '</div>' +
                  '<div class="kanban-foot">' +
                    '<span class="lms-grade g-' + gr + '">' + gr + '</span>' +
                    '<span class="facet-count">' + Number(p.score || 0) + '</span>' +
                    '<select class="kanban-stage-sel" aria-label="Change pipeline stage"' + (canDrag ? '' : ' disabled') + ' onchange="moveProspectStage(' + jsq(p.id) + ', this.value)">' +
                      optsHtml +
                    '</select>' +
                  '</div>' +
                '</div>';
              }).join('')
            : '<div class="muted" style="font-size:12px;padding:12px 4px">Empty stage</div>') +
        '</div>';
      }).join('') +
    '</div>';
    return;
  }
  if (!rows.length) {
    rowsEl.innerHTML = '<div class="table-card">' + emptyState(icon('discover'), 'No matches',
      'Nothing matches that search and filter.') + '</div>';
    return;
  }
  const allVisibleSelected = rows.length > 0 && rows.every(([p]) => _contactSelected.has(p.id));
  let html = '<div class="table-card"><table class="contacts-table-fit"><thead><tr>' +
    '<th class="col-check"><input type="checkbox" aria-label="Select all visible contacts"' +
      (allVisibleSelected ? ' checked' : '') + ' onchange="toggleSelectAllVisibleContacts(this.checked)"></th>' +
    '<th class="col-name">Name</th><th class="col-company">Company &amp; Tags</th><th class="col-email">Email</th>' +
    '<th>Grade / Score</th><th>Status &amp; Source</th><th></th></tr></thead><tbody>';

  for (const [p, i] of rows) {
    const tags = parseTags(p.tags);
    const techs = Array.isArray(p.company_tech_stack) ? p.company_tech_stack : [];
    const senLabel = p.seniority ? String(p.seniority).replace(/_/g, ' ') : '';
    const chipItems = [];
    tags.forEach(t => chipItems.push({ kind: 'tag', text: t }));
    if (senLabel) chipItems.push({ kind: 'tech', text: senLabel });
    techs.forEach(tk => chipItems.push({ kind: 'tech', text: tk }));
    const visChips = chipItems.slice(0, 2);
    const extraCount = chipItems.length > 2 ? chipItems.length - 2 : 0;
    const allChipTip = chipItems.map(c => c.text).join(', ');
    const combinedPills = visChips.length
      ? '<div class="tag-pills">' + visChips.map(c => c.kind === 'tag'
          ? '<button type="button" class="tag-pill' + (c.text === _contactTag ? ' active' : '') +
            '" onclick="filterByContactTag(' + jsq(c.text) + ')" title="Filter by #' + escHtml(c.text) + '">' + escHtml(c.text) + '</button>'
          : '<span class="tech-pill">' + escHtml(c.text) + '</span>'
        ).join('') + (extraCount ? '<span class="tech-pill chip-more" title="' + escHtml(allChipTip) + '">+' + extraCount + '</span>' : '') + '</div>'
      : '';
    const gr = lmsGradeOf(p);
    const dv = Number(p.deal_value || 0);
    const openTasks = Number(p.open_tasks_count || 0);
    const taskNoteParts = [
      p.next_follow_up ? 'Due ' + escHtml(String(p.next_follow_up).slice(0, 10)) : '',
      openTasks > 0 ? openTasks + ' open task' + (openTasks === 1 ? '' : 's') : '',
    ].filter(Boolean);
    const taskNote = taskNoteParts.length ? '<span class="cell-sub">' + taskNoteParts.join(' · ') + '</span>' : '';
    const nameInfo = contactDisplayName(p);
    const cleanTitle = formatRoleTitle(p.title);
    const srcMeta = [sourceLabel(p.source), relTime(p.created_at)].filter(Boolean).join(' · ');
    html += '<tr>' +
      '<td class="col-check"><input type="checkbox" aria-label="Select ' + escHtml(p.email || 'contact') + '"' +
        (_contactSelected.has(p.id) ? ' checked' : '') + ' onchange="toggleContactSelect(' + jsq(p.id) + ',this.checked)"></td>' +
      '<td class="col-name"><div class="cell-row"><span class="avatar">' + initials(p.first_name, p.last_name, p.company || p.email) + '</span>' +
        '<div class="cell-stack"><span class="cell-main"><a href="#" onclick="openContactDetailModal(' + jsq(p.id) + ');return false"' +
          (nameInfo.roleFallback ? ' class="muted"' : '') + '>' +
          escHtml(nameInfo.text) + '</a></span>' +
        (cleanTitle ? '<span class="cell-sub cell-title-truncate" title="' + escHtml(p.title) + '">' + escHtml(cleanTitle) + '</span>' : '') + '</div></div></td>' +
      '<td class="col-company"><span>' + escHtml(p.company) + '</span>' + combinedPills + '</td>' +
      '<td class="col-email"><div class="cell-stack"><span>' + escHtml(p.email) + '</span>' +
        '<span class="cell-sub">' + [emailTag(p).trim(), p.phone ? escHtml(p.phone) +
          (p.phone_verified ? ' <span class="verified" title="Phone verified">&#10003;</span>' : '') : '']
          .filter(Boolean).join(' · ') + '</span>' +
        '</div></td>' +
      '<td><div class="cell-row"><span class="lms-grade g-' + gr + '" title="Lead Quality Grade ' + gr + '">' + gr + '</span>' +
        (p.score || p.score === 0 ? meterHtml(p.score) : '') + '</div></td>' +
      '<td><div class="cell-stack"><span>' + badge(p.status) + '</span>' +
        (dv > 0 ? '<span class="cell-sub">' + fmtUsd(dv) + (p.owner ? ' · ' + escHtml(p.owner) : '') + '</span>' : (p.owner ? '<span class="cell-sub">' + escHtml(p.owner) + '</span>' : '')) +
        (srcMeta ? '<span class="cell-sub muted">' + srcMeta + '</span>' : '') +
        taskNote + '</div></td>' +
      '<td class="actions-td"><div class="cell-row">' +
        '<button type="button" class="btn btn-ghost btn-sm row-action" onclick="openContactDetailModal(' + jsq(p.id) + ')" title="Edit contact &amp; view email timeline">Edit</button>' +
        '<details class="more-wrap" ontoggle="this.classList.toggle(\'open\', this.open)">' +
          '<summary class="more-btn" aria-label="More actions for ' + escHtml(p.email || 'contact') + '">&hellip;</summary>' +
          '<div class="more-menu" role="menu">' +
            (p.status === 'opted_out' || p.opt_out_undone || _optOut.id === p.id
              ? '<button type="button" class="more-item" role="menuitem" onclick="toggleOptOut(' + i + ')">' +
                  (p.status === 'opted_out' ? 'Why opted out?' : 'Opt-out history') + '</button>' : '') +
            (p.email && p.status !== 'opted_out'
              ? '<button type="button" class="more-item" role="menuitem" onclick="suppressContact(' + i + ')">Suppress</button>' : '') +
            '<button type="button" class="more-item" role="menuitem" onclick="fbProspect(' + i + ')">Feedback</button>' +
            '<button type="button" class="more-item danger" role="menuitem" onclick="deleteContact(' + i + ')">' +
              (_armedDeleteContactId === p.id ? 'Confirm delete?' : 'Delete') + '</button>' +
          '</div>' +
        '</details>' +
      '</div></td></tr>';
    if (_optOut.id === p.id) html += '<tr class="detail-row"><td colspan="7">' + optOutPanel(p) + '</td></tr>';
  }
  rowsEl.innerHTML = html + '</tbody></table></div>' +
    '<div class="apollo-pager">' +
      '<span>' + rows.length + ' shown' +
      (_apolloMeta.active ? ' · ' + _apolloMeta.total + ' total matched' : ' of ' + _prospects.length + ' contacts') + '</span>' +
      (_apolloMeta.pages > 1
        ? '<span class="apollo-pager-btns">' +
            '<button type="button" class="btn btn-secondary btn-sm" ' + (_apolloMeta.page <= 1 ? 'disabled ' : '') +
              'onclick="updateApolloFacet(\'page\', ' + Math.max(1, _apolloMeta.page - 1) + ')">Prev</button>' +
            '<span>Page ' + _apolloMeta.page + ' / ' + _apolloMeta.pages + '</span>' +
            '<button type="button" class="btn btn-secondary btn-sm" ' + (_apolloMeta.page >= _apolloMeta.pages ? 'disabled ' : '') +
              'onclick="updateApolloFacet(\'page\', ' + Math.min(_apolloMeta.pages, _apolloMeta.page + 1) + ')">Next</button>' +
          '</span>'
        : '') +
    '</div>';
}

let _editingContactId = null;
let _cdTab = 'emails';

function setContactDetailTab(tab, btn) {
  const allowed = ['emails', 'timeline', 'notes', 'tasks', 'lists'];
  _cdTab = allowed.includes(tab) ? tab : 'emails';
  document.querySelectorAll('#cd-tabs .subtab-btn').forEach(b => {
    const active = (typeof b.getAttribute === 'function' ? b.getAttribute('data-cd-tab') : '') === _cdTab || b === btn;
    b.classList.toggle('active', active);
    if (typeof b.setAttribute === 'function') b.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  const map = {
    emails: 'cd-history',
    timeline: 'cd-timeline-pane',
    notes: 'cd-notes-pane',
    tasks: 'cd-tasks-pane',
    lists: 'cd-lists-pane',
  };
  Object.entries(map).forEach(([k, id]) => {
    const el = document.getElementById(id);
    if (el) el.style.display = k === _cdTab ? '' : 'none';
  });
  if (_cdTab === 'timeline' && _editingContactId) loadCdTimeline(_editingContactId);
}

async function loadCdTimeline(prospectId) {
  const tlEl = document.getElementById('cd-timeline-pane');
  if (!tlEl) return;
  tlEl.innerHTML = '<div class="hint muted">Loading 360° timeline…</div>';
  const res = await api('/api/lms/leads/' + encodeURIComponent(prospectId) + '/timeline');
  if (!res || !res.success) {
    tlEl.innerHTML = '<div class="hint muted">Could not load activity timeline.</div>';
    return;
  }
  const sb = res.score_breakdown || {};
  const factorsHtml = Array.isArray(sb.factors) && sb.factors.length
    ? '<div class="tag-pills" style="margin-bottom:8px"><span class="lms-grade g-' + escHtml(sb.grade || 'D') + '">Grade ' + escHtml(sb.grade || 'D') + ' (' + Number(sb.score || 0) + ')</span>' +
        sb.factors.map(f => '<span class="tag-pill">' + escHtml(f.label) + ' (' + (f.points >= 0 ? '+' : '') + Number(f.points) + ')</span>').join('') +
      '</div>'
    : '';
  const evs = res.events || [];
  tlEl.innerHTML = factorsHtml + (evs.length
    ? evs.map(e =>
        '<div class="lms-timeline-item">' +
          '<span class="lms-tl-badge t-' + escHtml(e.type || 'note') + '">' + escHtml(e.type || 'event') + '</span>' +
          '<div style="flex:1;min-width:0">' +
            '<div style="display:flex;justify-content:space-between;gap:8px"><b>' + escHtml(e.title || '') + '</b><span class="muted">' + relTime(e.at) + '</span></div>' +
            (e.detail ? '<div class="muted">' + escHtml(String(e.detail).slice(0, 180)) + '</div>' : '') +
          '</div>' +
        '</div>'
      ).join('')
    : '<div class="hint muted">No timeline events recorded yet.</div>');
}

function renderCdNotesPane(notes) {
  const el = document.getElementById('cd-notes-pane');
  if (!el) return;
  const formHtml =
    '<div class="lms-inline-composer">' +
      '<select id="cd-note-kind" class="form-input" aria-label="Note entry kind" style="width:auto;height:30px;font-size:12px">' +
        '<option value="note">Note</option><option value="call">Call Log</option><option value="meeting">Meeting</option>' +
      '</select>' +
      '<input type="text" id="cd-note-input" class="form-input" aria-label="CRM note or call log" placeholder="Log call outcome, objection, or context…" style="flex:1;min-width:180px;height:30px;font-size:12.5px">' +
      '<button type="button" class="btn btn-primary btn-sm" onclick="submitCdNote(this)">Add Note</button>' +
    '</div>';
  const rows = (notes || []).map(n =>
    '<div class="cd-hist-item"><div class="cd-hist-head"><b>' + escHtml(String(n.kind || 'note').toUpperCase()) + ' · ' + escHtml(n.author || 'Operator') + '</b>' +
      '<span style="display:inline-flex;align-items:center;gap:6px"><span class="muted">' + relTime(n.created_at) + '</span>' +
      '<button type="button" class="btn btn-ghost btn-sm" onclick="deleteCdNote(' + jsq(n.id) + ')">Delete</button></span></div>' +
      '<div>' + escHtml(n.content || '') + '</div></div>'
  ).join('');
  el.innerHTML = formHtml + (rows || '<div class="hint muted">No CRM notes yet. Add a note or call log above.</div>');
}

function renderCdTasksPane(tasks) {
  const el = document.getElementById('cd-tasks-pane');
  if (!el) return;
  const formHtml =
    '<div class="lms-inline-composer">' +
      '<input type="text" id="cd-task-title" class="form-input" aria-label="Follow-up task title" placeholder="Follow up on pricing / call…" style="flex:1;min-width:160px;height:30px;font-size:12.5px">' +
      '<input type="date" id="cd-task-due" class="form-input" aria-label="Task due date" style="width:auto;height:30px;font-size:12px">' +
      '<select id="cd-task-prio" class="form-input" aria-label="Task priority" style="width:auto;height:30px;font-size:12px">' +
        '<option value="medium">Medium</option><option value="high">High</option><option value="low">Low</option>' +
      '</select>' +
      '<input type="text" id="cd-task-assigned" class="form-input" aria-label="Assigned to" placeholder="Owner" style="width:110px;height:30px;font-size:12px">' +
      '<button type="button" class="btn btn-primary btn-sm" onclick="submitCdTask(this)">Add Task</button>' +
    '</div>';
  const rows = (tasks || []).map(t => {
    const editing = _editingCdTaskId === t.id;
    return '<div class="lms-task-row' + (t.status === 'done' ? ' is-done' : '') + '">' +
      '<input type="checkbox" ' + (t.status === 'done' ? 'checked ' : '') + 'onchange="toggleCdTask(' + jsq(t.id) + ', this.checked)">' +
      '<div class="lms-task-main"><div class="lms-task-title">' + escHtml(t.title) + '</div>' +
        '<div class="lms-task-sub">' + escHtml(t.priority || 'medium') +
          (t.due_at ? ' · Due ' + escHtml(t.due_at) : '') +
          (t.assigned_to ? ' · Assigned: ' + escHtml(t.assigned_to) : '') +
          (t.overdue ? ' · OVERDUE' : '') + '</div></div>' +
      '<button type="button" class="btn btn-ghost btn-sm" onclick="_editingCdTaskId=' + (editing ? 'null' : jsq(t.id)) + ';refreshContactDetailPanes(' + jsq(_editingContactId) + ',\'tasks\')">' + (editing ? 'Cancel' : 'Edit') + '</button>' +
      '<button type="button" class="btn btn-ghost btn-sm" onclick="deleteCdTask(' + jsq(t.id) + ')">Delete</button>' +
      (editing
        ? '<div class="lms-task-edit">' +
            '<input type="text" id="cd-edit-title-' + escHtml(t.id) + '" class="form-input" aria-label="Edit task title" value="' + escHtml(t.title || '') + '" style="flex:1;min-width:150px;height:30px;font-size:12px">' +
            '<input type="date" id="cd-edit-due-' + escHtml(t.id) + '" class="form-input" aria-label="Edit due date" value="' + escHtml(String(t.due_at || '').slice(0, 10)) + '" style="width:auto;height:30px;font-size:12px">' +
            '<select id="cd-edit-prio-' + escHtml(t.id) + '" class="form-input" aria-label="Edit priority" style="width:auto;height:30px;font-size:12px">' +
              ['medium', 'high', 'low'].map(pr => '<option value="' + pr + '"' + ((t.priority || 'medium') === pr ? ' selected' : '') + '>' + pr + '</option>').join('') +
            '</select>' +
            '<input type="text" id="cd-edit-assigned-' + escHtml(t.id) + '" class="form-input" aria-label="Edit assigned to" placeholder="Owner" value="' + escHtml(t.assigned_to || '') + '" style="width:110px;height:30px;font-size:12px">' +
            '<button type="button" class="btn btn-primary btn-sm" onclick="saveCdTaskEdit(' + jsq(t.id) + ', this)">Save</button>' +
          '</div>'
        : '') +
    '</div>';
  }).join('');
  el.innerHTML = formHtml + (rows || '<div class="hint muted">No follow-up tasks scheduled for this lead.</div>');
}

function renderCdListsPane(memberLists) {
  const el = document.getElementById('cd-lists-pane');
  if (!el) return;
  const memberIds = new Set((memberLists || []).map(l => l.id));
  if (!_lmsLists || !_lmsLists.length) {
    el.innerHTML = '<div class="hint muted">No Lead Lists created yet. Create static lists under Contacts &rarr; Lists &amp; Dedup.</div>';
    return;
  }
  el.innerHTML = '<div class="chip-row">' +
    _lmsLists.map(l => {
      const on = memberIds.has(l.id);
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" onclick="toggleCdListMember(' + jsq(l.id) + ',' + (on ? 'false' : 'true') + ')">' +
        escHtml(l.name) + (on ? ' ✓' : ' +') + '</button>';
    }).join('') +
  '</div>';
}

async function submitCdNote(btn) {
  const content = (document.getElementById('cd-note-input')?.value || '').trim();
  const kind = (document.getElementById('cd-note-kind')?.value || 'note').trim();
  if (!_editingContactId || !content) { showToast('Enter a note first.', 'error'); return; }
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/lms/leads/' + encodeURIComponent(_editingContactId) + '/notes', {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({content, kind}),
    });
    if (res && res.success) {
      showToast('Note logged.', 'success');
      await refreshContactDetailPanes(_editingContactId, 'notes');
    } else showToast(failMsg(res, 'Could not add note.'), 'error');
  } finally { if (btn) btn.disabled = false; }
}

async function deleteCdNote(noteId) {
  const res = await api('/api/lms/notes/' + encodeURIComponent(noteId), { method: 'DELETE' });
  if (res && res.success && _editingContactId) {
    await refreshContactDetailPanes(_editingContactId, 'notes');
  } else {
    showToast(failMsg(res, 'Could not delete note.'), 'error');
  }
}

async function submitCdTask(btn) {
  const title = (document.getElementById('cd-task-title')?.value || '').trim();
  const due_at = (document.getElementById('cd-task-due')?.value || '').trim();
  const priority = (document.getElementById('cd-task-prio')?.value || 'medium').trim();
  const assigned_to = (document.getElementById('cd-task-assigned')?.value || '').trim();
  if (!_editingContactId || !title) { showToast('Enter a task title first.', 'error'); return; }
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/lms/leads/' + encodeURIComponent(_editingContactId) + '/tasks', {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({title, due_at, priority, assigned_to}),
    });
    if (res && res.success) {
      showToast('Task added.', 'success');
      await Promise.all([refreshContactDetailPanes(_editingContactId, 'tasks'), loadProspects()]);
    } else showToast(failMsg(res, 'Could not add task.'), 'error');
  } finally { if (btn) btn.disabled = false; }
}

async function saveCdTaskEdit(taskId, btn) {
  const title = (document.getElementById('cd-edit-title-' + taskId)?.value || '').trim();
  const due_at = (document.getElementById('cd-edit-due-' + taskId)?.value || '').trim();
  const priority = (document.getElementById('cd-edit-prio-' + taskId)?.value || 'medium').trim();
  const assigned_to = (document.getElementById('cd-edit-assigned-' + taskId)?.value || '').trim();
  if (!title) { showToast('Task title cannot be empty.', 'error'); return; }
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/lms/tasks/' + encodeURIComponent(taskId), {
      method: 'PATCH', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ title, due_at, priority, assigned_to }),
    });
    if (res && res.success) {
      _editingCdTaskId = null;
      showToast('Task updated.', 'success');
      if (_editingContactId) await refreshContactDetailPanes(_editingContactId, 'tasks');
      loadProspects();
    } else {
      showToast(failMsg(res, 'Could not update task.'), 'error');
    }
  } finally { if (btn) btn.disabled = false; }
}

async function toggleCdTask(taskId, done) {
  const res = await api('/api/lms/tasks/' + encodeURIComponent(taskId), {
    method: 'PATCH', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({status: done ? 'done' : 'open'}),
  });
  if (res && res.success) {
    if (_editingContactId) await refreshContactDetailPanes(_editingContactId, 'tasks');
    loadProspects();
  } else {
    showToast(failMsg(res, 'Could not update task.'), 'error');
    if (_editingContactId) await refreshContactDetailPanes(_editingContactId, 'tasks');
  }
}

async function deleteCdTask(taskId) {
  const res = await api('/api/lms/tasks/' + encodeURIComponent(taskId), { method: 'DELETE' });
  if (res && res.success) {
    if (_editingContactId) await refreshContactDetailPanes(_editingContactId, 'tasks');
    loadProspects();
  } else {
    showToast(failMsg(res, 'Could not delete task.'), 'error');
  }
}

async function toggleCdListMember(listId, add) {
  if (!_editingContactId) return;
  const res = await api('/api/lms/lists/' + encodeURIComponent(listId) + '/members', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({prospect_ids: [_editingContactId], action: add ? 'add' : 'remove'}),
  });
  if (res && res.success) {
    await Promise.all([refreshContactDetailPanes(_editingContactId, 'lists'), loadProspects()]);
  } else {
    showToast(failMsg(res, 'Could not update list membership.'), 'error');
    if (_editingContactId) await refreshContactDetailPanes(_editingContactId, 'lists');
  }
}

function renderContactDetailPanes(data, prospectId) {
  const p = data.prospect || {};
  const metaEl = document.getElementById('cd-meta-note');
  if (metaEl) {
    const sb = data.score_breakdown || {};
    metaEl.textContent = 'Score: ' + (p.score ?? 0) + (sb.grade ? ' (Grade ' + sb.grade + ')' : '') +
      (p.status === 'opted_out' ? ' · Opted out (use Undo Opt-Out to reactivate)' : '') +
      (p.personalization_notes ? ' · Notes: ' + String(p.personalization_notes).slice(0, 140) : '');
  }
  const histEl = document.getElementById('cd-history');
  if (histEl) {
    const out = (data.outbox || []).map(o =>
      '<div class="cd-hist-item"><div class="cd-hist-head"><b>' + escHtml(o.subject || '(no subject)') + '</b>' +
        '<span>' + badge(o.status) + (o.variant === 'B' ? ' <span class="mini">Var B</span>' : '') + '</span></div>' +
        '<div class="muted">' + escHtml(String(o.body || '').slice(0, 140)) + '</div></div>'
    );
    const convs = (data.conversations || []).map(c =>
      '<div class="cd-hist-item"><div class="cd-hist-head"><b>Reply thread (' + escHtml(c.stage || c.status) + ')</b>' +
        badge(c.status) + '</div><div class="muted">' + (c.messages || []).length + ' message(s)</div></div>'
    );
    histEl.innerHTML = (out.length || convs.length)
      ? out.concat(convs).join('')
      : '<div class="hint muted">No emails or replies recorded for this contact yet.</div>';
  }
  renderCdNotesPane(data.notes || []);
  renderCdTasksPane(data.tasks || []);
  renderCdListsPane(data.lists || []);
  loadEntityFeedback('contact', prospectId, 'cd-feedback-box');
}

async function refreshContactDetailPanes(prospectId, targetTab) {
  if (!prospectId) return;
  const data = await api('/api/prospects/' + encodeURIComponent(prospectId));
  if (data && data.prospect) renderContactDetailPanes(data, prospectId);
  if (targetTab) setContactDetailTab(targetTab);
}

async function openContactDetailModal(prospectId) {
  _editingContactId = prospectId;
  _editingCdTaskId = null;
  setContactDetailTab('emails');
  const histEl = document.getElementById('cd-history');
  if (histEl) histEl.innerHTML = '<div class="hint muted">Loading profile &amp; activity…</div>';
  const d = document.getElementById('contact-detail-dialog');
  if (d && d.showModal) d.showModal();
  const data = await api('/api/prospects/' + encodeURIComponent(prospectId));
  if (!data || !data.prospect) {
    if (histEl) histEl.innerHTML = '<div class="hint muted">Could not load contact details.</div>';
    return;
  }
  const p = data.prospect;
  const setV = (id, v) => { const el = document.getElementById(id); if (el) el.value = v == null ? '' : String(v); };
  setV('cd-first', p.first_name || '');
  setV('cd-last', p.last_name || '');
  setV('cd-email', p.email || '');
  setV('cd-phone', p.phone || '');
  setV('cd-title', p.title || '');
  setV('cd-company', p.company || '');
  setV('cd-email-status', p.email_status || 'verified');
  setV('cd-status', p.status || 'new');
  setV('cd-tags', p.tags || '');
  setV('cd-linkedin', p.linkedin_url || '');
  setV('cd-deal-value', p.deal_value ? Number(p.deal_value) : '');
  setV('cd-owner', p.owner || '');
  setV('cd-lead-quality', p.lead_quality || '');
  setV('cd-next-follow-up', p.next_follow_up ? String(p.next_follow_up).slice(0, 10) : '');
  setV('cd-lost-reason', p.lost_reason || '');
  const stEl = document.getElementById('cd-status');
  if (stEl) stEl.disabled = (p.status === 'opted_out');
  const undoBtn = document.getElementById('cd-undo-optout-btn');
  if (undoBtn) undoBtn.style.display = p.status === 'opted_out' ? 'inline-flex' : 'none';
  renderContactDetailPanes(data, prospectId);
}

async function undoOptOutFromDetail(btn) {
  if (!_editingContactId) return;
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/prospects/' + encodeURIComponent(_editingContactId) + '/opt-out/undo', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({confirm: true}),
    });
    if (res && res.success) {
      showToast('Opt-out undone — status updated to Replied.', 'success');
      await Promise.all([openContactDetailModal(_editingContactId), loadProspects()]);
    } else {
      showToast(failMsg(res, 'Could not undo opt-out.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}
function closeContactDetailModal() {
  _editingContactId = null;
  const d = document.getElementById('contact-detail-dialog');
  if (d && d.close) d.close();
}
(function wireContactDetailDialog() {
  const d = document.getElementById('contact-detail-dialog');
  if (!d) return;
  d.addEventListener('click', e => { if (e.target === d) closeContactDetailModal(); });
})();
async function enrichEditingContact(btn) {
  if (!_editingContactId) return;
  const orig = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Enriching…'; }
  try {
    const res = await api('/api/apollo/enrich', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prospect_ids: [_editingContactId], verify_emails: true, profile_sites: true }),
    });
    if (res && res.success) {
      showToast('Enrichment finished (' + (res.verified || 0) + ' verified, ' + (res.profiled_companies || 0) + ' site profiled).', 'success');
      await Promise.all([openContactDetailModal(_editingContactId), loadProspects()]);
    } else {
      showToast(failMsg(res, 'Could not enrich contact.'), 'error');
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = orig || 'Waterfall Enrich'; }
  }
}

async function saveContactDetail(btn) {
  if (!_editingContactId) return;
  const val = id => (document.getElementById(id)?.value || '').trim();
  if (!val('cd-email')) { showToast('Work email is required.', 'error'); return; }
  if (btn) btn.disabled = true;
  try {
    const dvRaw = val('cd-deal-value');
    const res = await api('/api/prospects/' + encodeURIComponent(_editingContactId), {
      method: 'PATCH',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        first_name: val('cd-first'),
        last_name: val('cd-last'),
        email: val('cd-email'),
        phone: val('cd-phone'),
        title: val('cd-title'),
        company: val('cd-company'),
        email_status: val('cd-email-status') || 'verified',
        status: val('cd-status') || 'new',
        tags: val('cd-tags'),
        linkedin_url: val('cd-linkedin'),
        deal_value: dvRaw ? Number(dvRaw) : 0,
        owner: val('cd-owner'),
        lead_quality: val('cd-lead-quality'),
        next_follow_up: val('cd-next-follow-up'),
        lost_reason: val('cd-lost-reason'),
      }),
    });
    if (res && res.success) {
      showToast('Contact updated.', 'success');
      closeContactDetailModal();
      await loadProspects();
    } else {
      showToast(failMsg(res, 'Could not update contact.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function loadLmsTasksView() {
  const el = document.getElementById('prospects-tasks-view');
  if (!el) return;
  el.innerHTML = loadingState();
  const data = await api('/api/lms/tasks?status=' + encodeURIComponent(_lmsTasksFilter));
  if (!data) { el.innerHTML = offlineState(); return; }
  _lmsTasks = data.items || [];
  renderLmsTasksView();
}

function renderLmsTasksView() {
  const el = document.getElementById('prospects-tasks-view');
  if (!el) return;
  const filters = [['open', 'Open'], ['overdue', 'Overdue'], ['done', 'Completed'], ['all', 'All Tasks']];
  const prospectOpts = (_prospects || []).map(p => {
    const nm = [p.first_name, p.last_name].filter(Boolean).join(' ') || p.email || p.id;
    return '<option value="' + escHtml(p.id) + '">' + escHtml(nm + (p.company ? ' (' + p.company + ')' : '')) + '</option>';
  }).join('');
  const bar = '<div class="toolbar" style="justify-content:space-between">' +
    '<div class="segmented" role="group" aria-label="Filter follow-up tasks">' +
      filters.map(([k, lbl]) => '<button type="button" class="' + (_lmsTasksFilter === k ? 'on' : '') + '" onclick="_lmsTasksFilter=' + jsq(k) + ';loadLmsTasksView()">' + lbl + '</button>').join('') +
    '</div>' +
    '<button type="button" class="btn btn-primary btn-sm" onclick="_lmsNewTaskOpen=!_lmsNewTaskOpen;renderLmsTasksView()">' + (_lmsNewTaskOpen ? 'Cancel' : '+ Add Task') + '</button>' +
  '</div>' +
  (_lmsNewTaskOpen
    ? '<form class="lms-inline-composer" onsubmit="submitLmsMainTask(event, this)">' +
        '<select id="lms-new-task-prospect" class="form-input" aria-label="Contact for task" style="min-width:190px;height:30px;font-size:12px">' +
          (prospectOpts || '<option value="">Load Contacts tab first…</option>') +
        '</select>' +
        '<input type="text" id="lms-new-task-title" class="form-input" aria-label="New task title" placeholder="Follow up on proposal / call…" required style="flex:1;min-width:180px;height:30px;font-size:12.5px">' +
        '<input type="date" id="lms-new-task-due" class="form-input" aria-label="Task due date" style="width:auto;height:30px;font-size:12px">' +
        '<select id="lms-new-task-prio" class="form-input" aria-label="Task priority" style="width:auto;height:30px;font-size:12px">' +
          '<option value="medium">Medium</option><option value="high">High</option><option value="low">Low</option>' +
        '</select>' +
        '<input type="text" id="lms-new-task-assigned" class="form-input" aria-label="Assigned to" placeholder="Owner (optional)" style="width:130px;height:30px;font-size:12px">' +
        '<button type="submit" class="btn btn-primary btn-sm">Save Task</button>' +
      '</form>'
    : '');
  if (!_lmsTasks.length) {
    el.innerHTML = bar + '<div class="card">' + emptyState(icon('check'), 'No tasks in this view',
      'Click <b>+ Add Task</b> above or open any contact profile to schedule follow-up calls, reminders, or proposals.') + '</div>';
    return;
  }
  el.innerHTML = bar + '<div class="card flush">' + _lmsTasks.map(t => {
    const nm = [t.first_name, t.last_name].filter(Boolean).join(' ') || t.email || 'Lead';
    const editing = _editingLmsTaskId === t.id;
    return '<div class="lms-task-row' + (t.status === 'done' ? ' is-done' : '') + '">' +
      '<input type="checkbox" aria-label="Complete task" ' + (t.status === 'done' ? 'checked ' : '') + 'onchange="toggleLmsMainTask(' + jsq(t.id) + ', this.checked)">' +
      '<div class="lms-task-main">' +
        '<div class="lms-task-title">' + escHtml(t.title) + '</div>' +
        '<div class="lms-task-sub"><a href="#" onclick="openContactDetailModal(' + jsq(t.prospect_id) + ');return false">' + escHtml(nm) + '</a>' +
          (t.company ? ' (' + escHtml(t.company) + ')' : '') +
          (t.due_at ? ' &middot; Due ' + escHtml(t.due_at) : '') +
          (t.assigned_to ? ' &middot; Assigned: ' + escHtml(t.assigned_to) : '') +
          (t.overdue ? ' &middot; <span style="color:var(--bad);font-weight:600">Overdue</span>' : '') +
        '</div>' +
      '</div>' +
      '<span class="tag">' + escHtml(t.priority || 'medium') + '</span>' +
      '<button type="button" class="btn btn-ghost btn-sm" onclick="startEditLmsTask(' + jsq(t.id) + ')">' + (editing ? 'Cancel' : 'Edit') + '</button>' +
      '<button type="button" class="btn btn-ghost btn-sm" onclick="deleteLmsMainTask(' + jsq(t.id) + ')">Delete</button>' +
      (editing
        ? '<div class="lms-task-edit">' +
            '<input type="text" id="lms-edit-title-' + escHtml(t.id) + '" class="form-input" aria-label="Edit task title" value="' + escHtml(t.title || '') + '" style="flex:1;min-width:170px;height:30px;font-size:12px">' +
            '<input type="date" id="lms-edit-due-' + escHtml(t.id) + '" class="form-input" aria-label="Reschedule due date" value="' + escHtml(String(t.due_at || '').slice(0, 10)) + '" style="width:auto;height:30px;font-size:12px">' +
            '<select id="lms-edit-prio-' + escHtml(t.id) + '" class="form-input" aria-label="Edit priority" style="width:auto;height:30px;font-size:12px">' +
              ['medium', 'high', 'low'].map(pr => '<option value="' + pr + '"' + ((t.priority || 'medium') === pr ? ' selected' : '') + '>' + pr + '</option>').join('') +
            '</select>' +
            '<input type="text" id="lms-edit-assigned-' + escHtml(t.id) + '" class="form-input" aria-label="Edit assigned owner" placeholder="Assigned to" value="' + escHtml(t.assigned_to || '') + '" style="width:130px;height:30px;font-size:12px">' +
            '<button type="button" class="btn btn-primary btn-sm" onclick="saveLmsMainTask(' + jsq(t.id) + ', this)">Save</button>' +
          '</div>'
        : '') +
    '</div>';
  }).join('') + '</div>';
}

function startEditLmsTask(taskId) {
  _editingLmsTaskId = (_editingLmsTaskId === taskId) ? null : taskId;
  renderLmsTasksView();
}

async function submitLmsMainTask(ev, form) {
  if (ev) ev.preventDefault();
  const pid = (document.getElementById('lms-new-task-prospect')?.value || '').trim();
  const title = (document.getElementById('lms-new-task-title')?.value || '').trim();
  const due_at = (document.getElementById('lms-new-task-due')?.value || '').trim();
  const priority = (document.getElementById('lms-new-task-prio')?.value || 'medium').trim();
  const assigned_to = (document.getElementById('lms-new-task-assigned')?.value || '').trim();
  if (!pid) { showToast('Pick a contact for this task first.', 'error'); return; }
  if (!title) { showToast('Enter a task title.', 'error'); return; }
  const btn = form && typeof form.querySelector === 'function' ? form.querySelector('button[type="submit"]') : null;
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/lms/leads/' + encodeURIComponent(pid) + '/tasks', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ title, due_at, priority, assigned_to }),
    });
    if (res && res.success) {
      _lmsNewTaskOpen = false;
      showToast('Follow-up task added.', 'success');
      await Promise.all([loadLmsTasksView(), loadProspects()]);
    } else {
      showToast(failMsg(res, 'Could not add task.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function saveLmsMainTask(taskId, btn) {
  const title = (document.getElementById('lms-edit-title-' + taskId)?.value || '').trim();
  const due_at = (document.getElementById('lms-edit-due-' + taskId)?.value || '').trim();
  const priority = (document.getElementById('lms-edit-prio-' + taskId)?.value || 'medium').trim();
  const assigned_to = (document.getElementById('lms-edit-assigned-' + taskId)?.value || '').trim();
  if (!title) { showToast('Task title cannot be empty.', 'error'); return; }
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/lms/tasks/' + encodeURIComponent(taskId), {
      method: 'PATCH', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ title, due_at, priority, assigned_to }),
    });
    if (res && res.success) {
      _editingLmsTaskId = null;
      showToast('Task updated.', 'success');
      await Promise.all([loadLmsTasksView(), loadProspects()]);
    } else {
      showToast(failMsg(res, 'Could not update task.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function toggleLmsMainTask(taskId, done) {
  const res = await api('/api/lms/tasks/' + encodeURIComponent(taskId), {
    method: 'PATCH', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({status: done ? 'done' : 'open'}),
  });
  if (res && res.success) {
    await Promise.all([loadLmsTasksView(), loadProspects()]);
  } else {
    showToast(failMsg(res, 'Could not update task.'), 'error');
    await loadLmsTasksView();
  }
}

async function deleteLmsMainTask(taskId) {
  const res = await api('/api/lms/tasks/' + encodeURIComponent(taskId), { method: 'DELETE' });
  if (res && res.success) {
    await Promise.all([loadLmsTasksView(), loadProspects()]);
  } else {
    showToast(failMsg(res, 'Could not delete task.'), 'error');
  }
}

async function loadLmsListsAndDedupView() {
  const el = document.getElementById('prospects-lists-view');
  if (!el) return;
  el.innerHTML = loadingState();
  const [listsRes, dupsRes] = await Promise.all([api('/api/lms/lists'), api('/api/lms/duplicates')]);
  if (!listsRes || !dupsRes) { el.innerHTML = offlineState(); return; }
  _lmsLists = listsRes.items || [];
  _lmsDuplicates = dupsRes.clusters || [];
  renderLmsListsAndDedupView();
}

function renderLmsListsAndDedupView() {
  const el = document.getElementById('prospects-lists-view');
  if (!el) return;
  const listColorOpts = [
    ['#0d9488', 'Teal'],
    ['#0284c7', 'Ocean'],
    ['#d97706', 'Amber'],
    ['#dc2626', 'Crimson'],
    ['#4f46e5', 'Indigo'],
    ['#475569', 'Slate'],
  ];
  const listsCard = '<div class="card">' +
    '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px">' +
      '<h3 style="margin:0">Static Lead Lists</h3><span class="hint">' + _lmsLists.length + ' total</span>' +
    '</div>' +
    '<form class="lms-inline-composer" onsubmit="createLmsList(event)">' +
      '<input type="text" id="new-lms-list-name" class="form-input" aria-label="New lead list name" placeholder="e.g. Q4 Enterprise Priority" required style="flex:1;min-width:150px;height:30px">' +
      '<input type="text" id="new-lms-list-desc" class="form-input" aria-label="List description" placeholder="Description (optional)" style="flex:1;min-width:140px;height:30px">' +
      '<select id="new-lms-list-color" class="form-input" aria-label="List color" style="width:auto;height:30px;font-size:12px">' +
        listColorOpts.map(([hex, lbl]) => '<option value="' + hex + '">' + lbl + '</option>').join('') +
      '</select>' +
      '<button type="submit" class="btn btn-primary btn-sm">+ Create List</button>' +
    '</form>' +
    (_lmsLists.length
      ? _lmsLists.map(l => {
          const safeCol = /^#[0-9a-fA-F]{6}$/.test(String(l.color || '')) ? l.color : '#0d9488';
          const armed = _armedDeleteListId === l.id;
          return '<div class="lms-dup-row">' +
            '<div style="display:flex;align-items:flex-start;gap:8px;min-width:0">' +
              '<span class="lms-list-bar" style="background:' + escHtml(safeCol) + ';margin-top:4px" aria-hidden="true"></span>' +
              '<div><b>' + escHtml(l.name) + '</b> <span class="facet-count">' + Number(l.member_count || 0) + ' contacts</span>' +
                (l.description ? '<div class="lms-list-desc">' + escHtml(l.description) + '</div>' : '') +
              '</div>' +
            '</div>' +
            '<div style="display:flex;gap:6px;flex-shrink:0">' +
              '<button type="button" class="btn btn-secondary btn-sm" onclick="filterByLmsList(' + jsq(l.id) + ')">View Leads</button>' +
              '<button type="button" class="btn btn-ghost btn-sm" onclick="deleteLmsList(' + jsq(l.id) + ')">' + (armed ? 'Confirm delete?' : 'Delete') + '</button>' +
            '</div>' +
          '</div>';
        }).join('')
      : '<div class="hint muted">No static lists yet. Create a list to organize target accounts &amp; contacts.</div>') +
  '</div>';

  const dupsCard = '<div class="card">' +
    '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px">' +
      '<h3 style="margin:0">Duplicate Detection &amp; Merge</h3><span class="hint">' + _lmsDuplicates.length + ' cluster(s)</span>' +
    '</div>' +
    (_lmsDuplicates.length
      ? _lmsDuplicates.map(c => {
          const secIds = (c.members || []).filter(m => m.id !== c.primary_id).map(m => m.id);
          return '<div class="lms-dup-cluster">' +
            '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px">' +
              '<div><b>' + escHtml(c.key) + '</b> <span class="tag">' + escHtml(c.reason) + '</span></div>' +
              '<button type="button" class="btn btn-primary btn-sm" onclick="mergeDuplicateCluster(' + jsq(c.primary_id) + ',' + jsq(secIds) + ', this)">Merge (' + (c.members || []).length + ')</button>' +
            '</div>' +
            (c.members || []).map(m =>
              '<div class="lms-dup-row">' +
                '<span>' + escHtml([m.first_name, m.last_name].filter(Boolean).join(' ') || m.email) + ' &middot; <span class="muted">' + escHtml(m.title || m.company || '') + '</span></span>' +
                '<span class="tag' + (m.id === c.primary_id ? ' accent' : '') + '">' + (m.id === c.primary_id ? 'Keep Primary' : 'Merge into Primary') + ' (Score ' + Number(m.score || 0) + ')</span>' +
              '</div>'
            ).join('') +
          '</div>';
        }).join('')
      : '<div class="hint muted">Zero duplicate contacts detected across emails or name + company pairs.</div>') +
  '</div>';

  el.innerHTML = '<div class="lms-split-2">' + listsCard + dupsCard + '</div>';
}

async function createLmsList(ev) {
  if (ev) ev.preventDefault();
  const inp = document.getElementById('new-lms-list-name');
  const descEl = document.getElementById('new-lms-list-desc');
  const colorEl = document.getElementById('new-lms-list-color');
  const name = ((inp && inp.value) || '').trim();
  const description = ((descEl && descEl.value) || '').trim();
  const color = ((colorEl && colorEl.value) || '#0d9488').trim();
  if (!name) return;
  const res = await api('/api/lms/lists', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({ name, description, color }),
  });
  if (res && res.success) {
    showToast('Created list "' + name + '".', 'success');
    await Promise.all([loadLmsListsAndDedupView(), loadProspects()]);
  } else showToast(failMsg(res, 'Could not create list.'), 'error');
}

async function deleteLmsList(listId) {
  if (_armedDeleteListId !== listId) {
    _armedDeleteListId = listId;
    renderLmsListsAndDedupView();
    return;
  }
  _armedDeleteListId = null;
  const res = await api('/api/lms/lists/' + encodeURIComponent(listId), { method: 'DELETE' });
  if (res && res.success) {
    if (_apolloFacets.list_id === listId) _apolloFacets.list_id = '';
    showToast('Deleted lead list.', 'success');
    await Promise.all([loadLmsListsAndDedupView(), loadProspects()]);
  } else {
    showToast(failMsg(res, 'Could not delete list.'), 'error');
  }
}

function filterByLmsList(listId) {
  _apolloFacets.list_id = listId || '';
  _apolloFacets.page = 1;
  setProspectsView('table');
  loadProspects();
}

async function mergeDuplicateCluster(primaryId, mergeIds, btn) {
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/lms/merge', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({primary_id: primaryId, merge_ids: mergeIds}),
    });
    if (res && res.success) {
      showToast('Merged ' + (res.merged_count || 1) + ' duplicate contact(s) cleanly.', 'success');
      await Promise.all([loadLmsListsAndDedupView(), loadProspects()]);
    } else showToast(failMsg(res, 'Merge failed.'), 'error');
  } finally { if (btn) btn.disabled = false; }
}

// Why someone is opted out, and undoing it. LeadGen never moves anyone off
// "opted out" on its own, so a mistaken one (a bare "stop" that meant
// something else) needs you: see what triggered it, then undo it here.
let _optOut = {id: null, data: null, armed: false, busy: false};
const OPT_OUT_RULES = {
  phrase: 'Matched an opt-out phrase',
  no_thanks: 'Matched “no thanks”',
  only_words: 'Their reply was only an opt-out word',
  model: 'The model’s judgement (no phrase matched)',
};

async function toggleOptOut(i) {
  const p = _prospects[i];
  if (!p) return;
  if (_optOut.id === p.id) { _optOut = {id: null, data: null, armed: false, busy: false}; renderContacts(); return; }
  _optOut = {id: p.id, data: null, armed: false, busy: false};
  renderContacts();
  const data = await api('/api/prospects/' + encodeURIComponent(p.id) + '/opt-out');
  if (_optOut.id !== p.id) return;   // closed or switched meanwhile
  _optOut.data = data || {error: true};
  renderContacts();
}

function optOutPanel(p) {
  const d = _optOut.data;
  const name = escHtml([p.first_name, p.last_name].filter(Boolean).join(' ') || p.email);
  if (!d) return '<div class="optout-panel muted">Loading…</div>';
  if (d.error) return '<div class="optout-panel muted">Couldn’t load the opt-out record. Try again.</div>';
  let html = '<div class="optout-panel"><h4>' + (d.opted_out ? 'Why LeadGen stopped emailing ' : 'Opt-out history for ') +
    name + '</h4>';
  if (d.recorded) {
    html += '<p>' + escHtml(d.why) + '</p><div class="optout-meta">' +
      escHtml(own(OPT_OUT_RULES, d.rule) || d.rule || '') + (d.at ? ' · ' + relTime(d.at) : '') + '</div>';
  } else if (d.opted_out || (d.history || []).length) {
    html += '<p>They opted out before LeadGen kept a record of why.' +
      (d.message ? ' The last thing they wrote:' : ' There’s no reply from them on file.') + '</p>';
  }
  if (d.message) {
    html += '<div class="thread-msg received"><div class="sender">' + escHtml(p.first_name || 'They') +
      (d.at ? ' &middot; ' + relTime(d.at) : '') + '</div>' + escHtml(d.message) + '</div>';
  }
  const undone = (d.history || []).filter(h => h.action === 'opt_out_undone');
  if (undone.length) {
    html += '<div class="optout-meta">' + undone.map(h => 'You undid an opt-out ' + relTime(h.at)).join(' · ') + '</div>';
  }
  if (!d.opted_out) {
    html += '<div class="convo-actions"><span class="muted">Not opted out now (' +
      escHtml(statusMeta(d.status).label) + ').</span></div>';
  } else if (_optOut.armed) {
    html += '<div class="convo-actions"><span class="muted">LeadGen will treat them as having replied. Nothing is ' +
      'sent automatically, emails the opt-out cancelled stay cancelled, and LeadGen’s answer to their next ' +
      'reply waits for your approval, even on autopilot. Only undo it if they didn’t mean to opt out.</span>' +
      '<button class="btn btn-primary btn-sm" onclick="undoOptOut()"' + (_optOut.busy ? ' disabled' : '') +
        '>Confirm undo</button>' +
      '<button class="btn btn-ghost btn-sm" onclick="_optOut.armed=false;renderContacts()">Cancel</button></div>';
  } else {
    html += '<div class="convo-actions"><button class="btn btn-secondary btn-sm" ' +
      'onclick="_optOut.armed=true;renderContacts()">Undo opt-out</button></div>';
  }
  return html + '</div>';
}

async function undoOptOut() {
  const id = _optOut.id;
  if (!id || _optOut.busy) return;
  _optOut.busy = true;
  renderContacts();
  const res = await api('/api/prospects/' + encodeURIComponent(id) + '/opt-out/undo', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({confirm: true}),
  });
  if (res && res.success) showToast('Opt-out undone. They’re marked as replied; LeadGen sends nothing on its own.', 'success');
  else showToast(failMsg(res, 'Could not undo the opt-out. Try again.'), 'error');
  if (_optOut.id !== id) return;
  _optOut.armed = false;
  _optOut.busy = false;
  _optOut.data = await api('/api/prospects/' + encodeURIComponent(id) + '/opt-out') || {error: true};
  loadProspects();
}

// From a conversation: the contact, with the opt-out record open.
async function showOptOut(prospectId, email) {
  _contactFilter = 'all';
  _contactQuery = email || '';
  goTab('prospects', true);
  showTabLoading('prospects');
  await loadProspects(prospectId);
  const search = document.getElementById('contact-search');
  if (search) search.value = _contactQuery;
  const i = _prospects.findIndex(p => p.id === prospectId);
  if (i >= 0 && _optOut.id !== prospectId) toggleOptOut(i);
}

// Opens a filled-in compose window in whatever Gmail account the browser is
// logged into. Nothing is sent from here — the user reads it and presses Send.
// Same values as the Sender's _render, so a hand-sent email reads the same.
function fillMergeVars(text, r) {
  const inbox = r.source === 'company_inbox';
  const vals = {
    first_name: r.first_name || (inbox ? 'there' : ''), last_name: r.last_name || '',
    company: r.company || '', title: r.title || '',
    personalization: r.personalization_notes || '',
  };
  return String(text || '').replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) => {
    k = k.toLowerCase();
    return Object.prototype.hasOwnProperty.call(vals, k) ? vals[k] : m;
  });
}

let _gmailBusy = false;  // one compose window per click, never two

async function openInGmail(ci, si, ri) {
  if (_gmailBusy) return;
  const c = _campaigns[ci];
  const step = c && (c.sequence || [])[si];
  const r = c && (c.recipients || [])[ri];
  if (!step || !r) return;
  // Cold email carries the postal address and opt-out line, sent by hand too.
  const filled = fillMergeVars(step.body, r).trimEnd();
  const body = filled + (c.footer && !filled.endsWith(c.footer) ? '\n\n' + c.footer : '');
  // authuser picks the Google account LeadGen sends as, not just whichever
  // one the browser happens to be signed into.
  const url = 'https://mail.google.com/mail/?view=cm&fs=1' +
    (c.send_as ? '&authuser=' + encodeURIComponent(c.send_as) : '') +
    '&to=' + encodeURIComponent(r.email) +
    '&su=' + encodeURIComponent(fillMergeVars(step.subject, r)) +
    '&body=' + encodeURIComponent(body);
  const left = /\{\{\s*\w+\s*\}\}/.test(fillMergeVars(step.subject, r) + fillMergeVars(step.body, r));
  // No 'noopener' feature string: with it window.open always returns null,
  // so a blocked pop-up could not be told apart from a successful one. The
  // tab opens blank right away (inside the click, so it isn't blocked) and
  // only gets the draft once the send is recorded.
  const w = window.open('', '_blank');
  if (!w) {
    showToast('Your browser blocked the Gmail tab. Allow pop-ups for this page and click again.', 'error');
    return;
  }
  w.opener = null;
  // Record the send BEFORE the user can press Send in Gmail, so LeadGen can
  // never email them as well — not even if they forget to tick the box.
  _gmailBusy = true;
  let claimed = r.sent_by_hand;
  try { if (!claimed) claimed = await markSent(ci, ri, true); } finally { _gmailBusy = false; }
  if (!claimed) { w.close(); return; }
  w.location.href = url;
  if (left) showToast('This draft still has a {{placeholder}} in it. Fix it in Gmail before sending.', 'error');
}

async function markSent(ci, ri, sent) {
  const r = (_campaigns[ci] && _campaigns[ci].recipients || [])[ri];
  if (!r) return;
  let res = null;
  try {
    const resp = await authFetch('/api/prospects/' + encodeURIComponent(r.id) + '/sent', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({sent}),
    });
    if (await lockIfRefused(resp)) return;
    res = await resp.json();
  } catch {}
  const ok = !!(res && res.success);
  if (!ok) showToast((res && res.message) || 'Could not save that. Try again.', 'error');
  else if (!sent && res.sent) showToast('They already replied, so this stays marked as sent.');
  else showToast(sent ? 'Marked as sent by you.' : 'Unmarked.', 'success');
  loadCampaigns();
  // True only when this call changed it: a status means they replied or
  // opted out, 'already' means another click or tab got there first.
  return ok && sent === !!res.sent && !res.status && !res.already;
}

// Where a campaign's people stand, as one stacked bar.
function campaignProgress(c) {
  const rs = c.recipients || [];
  if (!rs.length) return '';
  const count = st => rs.filter(r => st.includes(r.status)).length;
  const parts = [
    ['Contacted', count(['contacted']), 'c-accent'],
    ['Replied', count(['replied']), 'c-active'],
    ['Interested', count(['interested', 'meeting', 'accepted_offer']), 'c-good'],
    ['Waiting', count(['new', 'queued']), 'camp-wait'],
  ];
  const closed = rs.length - parts.reduce((x, p) => x + p[1], 0);
  if (closed > 0) parts.push(['Closed out', closed, 'c-idle']);
  return '<div class="campaign-progress"><div class="bar" role="img" aria-label="Where this campaign\'s people stand">' +
    parts.filter(p => p[1]).map(p => '<span class="' + p[2] + '" style="width:' + (100 * p[1] / rs.length) +
      '%" title="' + p[0] + ': ' + p[1] + '"></span>').join('') + '</div>' +
    '<div class="campaign-legend">' + parts.filter(p => p[1]).map(p =>
      '<span><i class="' + p[2] + '"></i>' + p[0] + ' <b>' + p[1] + '</b></span>').join('') + '</div></div>';
}

// ── Framework experiment: which email shape earns replies ──

const FRAMEWORK_LABELS = {
  pas: 'PAS — Problem, Agitate, Solve',
  bab: 'BAB — Before, After, Bridge',
  direct_offer: 'Direct Offer',
  question_lead: 'Question Lead',
  problem_agitate_solve: 'Problem, Agitate, Solve',
  signal_observation: 'Signal Observation',
  before_after_bridge: 'Before, After, Bridge',
  question_hook: 'Question Hook',
  case_study_proof: 'Case Study Proof',
};

function renderFrameworks(data) {
  const el = document.getElementById('frameworks-card');
  if (!el) return;
  const configured = (data && data.configured) || [];
  const rows = (data && data.rows) || [];
  if (!configured.length && !rows.length) {
    el.innerHTML = '<section class="card frameworks-card" aria-labelledby="frameworks-h">' +
      '<h3 id="frameworks-h">Framework experiment</h3>' +
      '<p class="lede">No framework arms are active yet. Configure <code>writer.frameworks</code> in workspace config (<code>pas</code>, <code>bab</code>, <code>direct_offer</code>, <code>question_lead</code>) or assign a framework in <b>+ New Campaign</b> to compare reply rates via Thompson sampling.</p>' +
      '<div class="empty-inline muted">Once campaigns run with named frameworks, finished sequences, replies, and posterior win rates appear here automatically.</div>' +
    '</section>';
    return;
  }
  const stats = {};
  rows.forEach(r => { stats[r.framework] = r; });
  const arms = [...new Set([...configured, ...rows.map(r => r.framework)])];
  const body = arms.map(fw => {
    const s = own(stats, fw) || {replies: 0, finished: 0};
    const rate = s.finished ? (100 * s.replies / s.finished).toFixed(1) + '%' : '—';
    return '<tr><td>' + escHtml(own(FRAMEWORK_LABELS, String(fw).toLowerCase()) || fw) + '</td>' +
      '<td class="num">' + s.finished + '</td><td class="num">' + s.replies + '</td>' +
      '<td class="num">' + rate + '</td></tr>';
  }).join('');
  el.innerHTML = '<section class="card frameworks-card" aria-labelledby="frameworks-h">' +
    '<h3 id="frameworks-h">Framework experiment</h3>' +
    '<p class="lede">Each campaign tests one email shape. LeadGen gives the next campaign to a shape by Thompson sampling over these real replies, so winners gradually get more traffic. “Finished” means a person replied or their sequence ran its course.</p>' +
    '<div class="table-card"><table><thead><tr><th>Framework</th><th class="num">Finished</th>' +
    '<th class="num">Replies</th><th class="num">Reply rate</th></tr></thead><tbody>' + body +
    '</tbody></table></div></section>';
}

// ── Settings: DNS and competitor watch ──

async function runDnsCheck() {
  const btn = document.getElementById('dns-run');
  const out = document.getElementById('dns-results');
  const domain = document.getElementById('dns-domain').value.trim();
  btn.disabled = true;
  out.innerHTML = '<p class="hint">Checking DNS…</p>';
  const data = await api('/api/dns-check', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({domain}),
  });
  btn.disabled = false;
  if (!data || data.success === false) {
    out.innerHTML = '<p class="hint">' + escHtml(failMsg(data, 'The DNS check could not run.')) + '</p>';
    return;
  }
  const statusClasses = {ok: 't-good', warn: 't-waiting', fail: 't-bad', info: 't-idle'};
  const checks = (data.checks || []).map(c => {
    const status = String(c.status || 'info').toLowerCase();
    return '<div class="dns-check"><span class="mini ' + (own(statusClasses, status) || 't-idle') + '">' +
      escHtml(status.toUpperCase()) + '</span><div><b>' + escHtml(c.name) + '</b>' +
      '<div class="muted">' + escHtml(c.detail) + '</div></div></div>';
  }).join('');
  out.innerHTML = '<div class="dns-summary"><b>' + escHtml(data.domain) + '</b> — ' +
    (data.failed ? data.failed + ' FAIL item(s): fix these before cold email.' : 'No FAIL items.') +
    '</div><div class="dns-checks">' + checks + '</div>';
}

let _cwWatches = [];
let _cwLoaded = false;
let _cwEnabled = false;

async function loadCompetitorWatch() {
  const data = await api('/api/competitor-watch');
  if (!data) { document.getElementById('cw-watches').innerHTML = offlineState(); return; }
  _cwWatches = (data.watches || []).map(w => ({name: w.name, url: w.url, kind: w.kind}));
  _cwLoaded = true;
  _cwEnabled = !!data.enabled;
  document.getElementById('cw-enabled').checked = _cwEnabled;
  renderCompetitorWatches();
  const changes = data.changes || [];
  document.getElementById('cw-changes').innerHTML = changes.length
    ? '<h4 class="cw-changes-title">Recent changes</h4>' + changes.map(c => {
        const href = safeHref(c.url);
        const link = href
          ? ' <a href="' + href + '" target="_blank" rel="noopener noreferrer">' + escHtml(c.url) + '</a>'
          : ' ' + escHtml(c.url);
        return '<div class="cw-change"><div><b>' + escHtml(c.watch) + '</b>' +
          ' <span class="mini t-note">' + escHtml(c.kind || 'page') + '</span></div>' +
          '<div class="muted">' + link + '</div><div class="muted">' + relTime(c.at) + '</div></div>';
      }).join('')
    : '';
}

function renderCompetitorWatches() {
  document.getElementById('cw-watches').innerHTML = _cwWatches.length
    ? _cwWatches.map((w, i) =>
        '<div class="cw-watch"><div><b>' + escHtml(w.name) + '</b> <span class="mini t-idle">' +
        escHtml(w.kind) + '</span><div class="muted">' + escHtml(w.url) + '</div></div>' +
        '<button class="btn btn-ghost btn-sm" onclick="removeCompetitorWatch(' + i + ')">Remove</button></div>'
      ).join('')
    : '<p class="hint">No watches yet — add a page below.</p>';
}

function addCompetitorWatch() {
  if (!_cwLoaded) return;
  const name = document.getElementById('cw-name').value.trim();
  const url = document.getElementById('cw-url').value.trim();
  const kind = document.getElementById('cw-kind').value;
  const status = document.getElementById('cw-status');
  if (!name || !url) { status.textContent = 'Enter both a name and a URL.'; return; }
  if (!isHttpUrl(url)) { status.textContent = 'The URL must start with https:// or http://.'; return; }
  if (_cwWatches.some(w => w.name.toLowerCase() === name.toLowerCase())) {
    status.textContent = 'Watch names must be unique.'; return;
  }
  _cwWatches.push({name, url, kind});
  document.getElementById('cw-name').value = '';
  document.getElementById('cw-url').value = '';
  status.textContent = 'Unsaved — click Save watches.';
  renderCompetitorWatches();
}

function removeCompetitorWatch(i) {
  _cwWatches.splice(i, 1);
  document.getElementById('cw-status').textContent = 'Unsaved — click Save watches.';
  renderCompetitorWatches();
}

async function saveCompetitorWatch() {
  const status = document.getElementById('cw-status');
  if (!_cwLoaded) { status.textContent = 'Still loading — try again in a moment.'; return; }
  const btn = document.getElementById('cw-save');
  btn.disabled = true;
  const data = await api('/api/competitor-watch', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({enabled: document.getElementById('cw-enabled').checked, watches: _cwWatches}),
  });
  btn.disabled = false;
  if (!data || data.success === false) {
    const chk = document.getElementById('cw-enabled');
    if (chk) chk.checked = _cwEnabled;
    status.textContent = failMsg(data, 'Could not save the watches.');
    return;
  }
  status.textContent = data.message || 'Saved.';
  await loadCompetitorWatch();
}

function renderCampaignsFunnel(stats) {
  const el = document.getElementById('campaigns-funnel');
  if (!el) return;
  const f = (stats && stats.funnel) || null;
  if (!f) { el.innerHTML = ''; return; }
  const steps = [
    ['Companies', Number(f.companies || 0)],
    ['Contacts', Number(f.contacts || 0)],
    ['Researched', Number(f.researched || 0)],
    ['Drafted', Number(f.drafted || 0)],
    ['Sent', Number(f.sent || 0)],
    ['Replied', Number(f.replied || 0)],
    ['Meetings', Number(f.booked || 0)],
  ];
  const maxVal = Math.max(...steps.map(s => s[1]), 1);
  el.innerHTML = '<div class="card funnel-card" aria-label="Outreach conversion pipeline"><div class="pipeline-funnel-bar">' +
    steps.map((s, idx) => {
      const val = s[1];
      const barPct = val > 0 ? Math.max(4, Math.round((val / maxVal) * 100)) : 0;
      let convHtml = '';
      if (idx > 0) {
        const prev = steps[idx - 1][1];
        const convPct = prev > 0 ? Math.min(100, Math.round((val / prev) * 100)) + '%' : '—';
        convHtml = '<div class="funnel-conv" title="Step conversion from ' + escHtml(steps[idx - 1][0]) + '"><span>' + convPct + '</span><span class="funnel-arrow" aria-hidden="true">&rarr;</span></div>';
      }
      return convHtml +
        '<div class="funnel-step">' +
          '<div class="funnel-val">' + escHtml(String(val)) + '</div>' +
          '<div class="funnel-lbl">' + escHtml(s[0]) + '</div>' +
          '<div class="funnel-step-bar" aria-hidden="true"><span style="width:' + barPct + '%"></span></div>' +
        '</div>';
    }).join('') + '</div></div>';
}

async function triggerWriterRun(btn) {
  const button = btn || document.getElementById('writer-run-btn');
  const orig = button ? button.textContent : 'Write Emails Now';
  if (button) { button.disabled = true; button.textContent = 'Writing…'; }
  try {
    const res = await api('/api/writer/run', { method: 'POST' });
    if (res && res.success) {
      showToast('Writer finished — ' + (res.pending_outbox ?? 0) + ' draft(s) in Outbox.', 'success');
      await loadCampaigns();
      loadToday();
      if (typeof loadOutbox === 'function') loadOutbox();
    } else {
      showToast(failMsg(res, 'Writer run failed.'), 'error');
    }
  } finally {
    if (button) { button.disabled = false; button.textContent = orig; }
  }
}

let _armedDeleteCampaignId = null;
let _campaignBuilder = { id: null, steps: [] };
let _templates = [];
let _editingTemplateId = null;
let _armedDeleteTemplateId = null;
let _openCampaignAnalytics = new Set();

async function ensureTemplatesLoaded(force) {
  if (_templates.length && !force) return _templates;
  const data = await api('/api/templates');
  if (data && Array.isArray(data.items)) _templates = data.items;
  return _templates;
}

function templatePickerOptions(placeholder) {
  return '<option value="">' + escHtml(placeholder || 'Insert template…') + '</option>' +
    _templates.map(t => '<option value="' + escHtml(t.id) + '">' + escHtml(t.name) +
      (t.category ? ' (' + escHtml(t.category) + ')' : '') + '</option>').join('');
}

async function openTemplatesModal() {
  resetTemplateForm();
  const d = document.getElementById('templates-dialog');
  if (d && d.showModal) d.showModal();
  await ensureTemplatesLoaded(true);
  renderTemplatesList();
}
function closeTemplatesModal() {
  const d = document.getElementById('templates-dialog');
  if (d && d.close) d.close();
}
(function wireTemplatesDialog() {
  const d = document.getElementById('templates-dialog');
  if (!d) return;
  d.addEventListener('click', e => { if (e.target === d) closeTemplatesModal(); });
})();

function renderTemplatesList() {
  const el = document.getElementById('templates-list');
  if (!el) return;
  if (!_templates.length) {
    el.innerHTML = emptyState(icon('campaigns'), 'No saved templates yet',
      'Click <b>Load Starter Pack</b> above for ready-made SaaS &amp; local templates, or create your own.');
    return;
  }
  el.innerHTML = _templates.map(t => {
    const delTxt = _armedDeleteTemplateId === t.id ? 'Confirm delete?' : 'Delete';
    return '<div class="tpl-card">' +
      '<div class="tpl-card-head">' +
        '<div><b>' + escHtml(t.name) + '</b> <span class="tag">' + escHtml(t.category || 'general') + '</span>' +
          (t.tags ? ' <span class="muted" style="font-size:12px">#' + escHtml(t.tags) + '</span>' : '') + '</div>' +
        '<div class="inline-action-row">' +
          '<button type="button" class="btn btn-primary btn-sm" onclick="useTemplateInNewCampaign(' + jsq(t.id) + ')">Use in Campaign</button>' +
          '<button type="button" class="btn btn-ghost btn-sm" onclick="editTemplate(' + jsq(t.id) + ')">Edit</button>' +
          '<button type="button" class="btn btn-ghost btn-sm" onclick="deleteTemplate(' + jsq(t.id) + ', this)">' + delTxt + '</button>' +
        '</div>' +
      '</div>' +
      '<div class="subject" style="margin-top:6px;font-weight:600">' + escHtml(t.subject) + '</div>' +
      '<div class="muted" style="font-size:12px;margin-top:4px;white-space:pre-wrap">' + escHtml(t.body) + '</div>' +
    '</div>';
  }).join('');
}

function toggleTplEditor(show) {
  const wrap = document.getElementById('tpl-editor-wrap');
  if (!wrap) return;
  const open = typeof show === 'boolean' ? show : wrap.classList.contains('subview-hidden');
  wrap.classList.toggle('subview-hidden', !open);
}

function resetTemplateForm() {
  _editingTemplateId = null;
  ['tpl-name', 'tpl-subject', 'tpl-tags', 'tpl-body'].forEach(id => {
    const el = document.getElementById(id); if (el) el.value = '';
  });
  const cat = document.getElementById('tpl-category'); if (cat) cat.value = 'cold';
  const t = document.getElementById('tpl-form-title'); if (t) t.textContent = 'Save New Template';
  const b = document.getElementById('tpl-save-btn'); if (b) b.textContent = 'Save Template';
  const c = document.getElementById('tpl-cancel-edit-btn'); if (c) c.style.display = 'none';
  toggleTplEditor(false);
}

function editTemplate(id) {
  const tpl = _templates.find(x => x.id === id);
  if (!tpl) return;
  _editingTemplateId = id;
  toggleTplEditor(true);
  const setV = (k, v) => { const el = document.getElementById(k); if (el) el.value = v || ''; };
  setV('tpl-name', tpl.name);
  setV('tpl-category', tpl.category || 'cold');
  setV('tpl-subject', tpl.subject);
  setV('tpl-tags', tpl.tags || '');
  setV('tpl-body', tpl.body);
  const t = document.getElementById('tpl-form-title'); if (t) t.textContent = 'Edit Template';
  const b = document.getElementById('tpl-save-btn'); if (b) b.textContent = 'Update Template';
  const c = document.getElementById('tpl-cancel-edit-btn'); if (c) c.style.display = 'inline-flex';
}

async function saveTemplateForm(btn) {
  const val = id => (document.getElementById(id)?.value || '').trim();
  const payload = {
    name: val('tpl-name'),
    category: val('tpl-category') || 'cold',
    subject: val('tpl-subject'),
    tags: val('tpl-tags'),
    body: val('tpl-body'),
  };
  if (!payload.name || !payload.subject || !payload.body) {
    showToast('Template name, subject, and body are required.', 'error');
    return;
  }
  if (btn) btn.disabled = true;
  try {
    const url = _editingTemplateId ? '/api/templates/' + encodeURIComponent(_editingTemplateId) : '/api/templates';
    const res = await api(url, {
      method: _editingTemplateId ? 'PATCH' : 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload),
    });
    if (res && res.success) {
      showToast(_editingTemplateId ? 'Template updated.' : 'Template saved.', 'success');
      resetTemplateForm();
      await ensureTemplatesLoaded(true);
      renderTemplatesList();
    } else {
      showToast(failMsg(res, 'Could not save template.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function deleteTemplate(id, btn) {
  if (_armedDeleteTemplateId !== id) {
    _armedDeleteTemplateId = id;
    renderTemplatesList();
    return;
  }
  _armedDeleteTemplateId = null;
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/templates/' + encodeURIComponent(id), {method: 'DELETE'});
    if (res && res.success) {
      showToast('Template deleted.', 'success');
      await ensureTemplatesLoaded(true);
      renderTemplatesList();
    } else {
      showToast(failMsg(res, 'Could not delete template.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function seedStarterTemplates(btn) {
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/templates/seed', {method: 'POST'});
    if (res && res.success) {
      _templates = res.items || [];
      renderTemplatesList();
      showToast('Loaded ' + (res.added || 0) + ' starter template(s).', 'success');
    } else {
      showToast(failMsg(res, 'Could not load starter templates.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

function useTemplateInNewCampaign(id) {
  const tpl = _templates.find(x => x.id === id);
  if (!tpl) return;
  closeTemplatesModal();
  openCampaignBuilderModal();
  const nameEl = document.getElementById('cb-name');
  const tagsEl = document.getElementById('cb-tags');
  if (nameEl && !nameEl.value) nameEl.value = tpl.name || '';
  if (tagsEl && !tagsEl.value && tpl.tags) tagsEl.value = tpl.tags;
  if (_campaignBuilder.steps[0]) {
    _campaignBuilder.steps[0].subject = tpl.subject || '';
    _campaignBuilder.steps[0].body = tpl.body || '';
    renderBuilderSteps();
  }
}

function insertTemplateIntoStep(idx, selectEl) {
  const id = selectEl?.value;
  if (!id) return;
  const tpl = _templates.find(x => x.id === id);
  if (tpl && _campaignBuilder.steps[idx]) {
    _campaignBuilder.steps[idx].subject = tpl.subject || '';
    _campaignBuilder.steps[idx].body = tpl.body || '';
    renderBuilderSteps();
  }
  if (selectEl) selectEl.value = '';
}

function insertTemplateIntoConvo(convoId, selectEl) {
  const id = selectEl?.value;
  if (!id) return;
  const tpl = _templates.find(x => x.id === id);
  const convo = (_convos || []).find(x => x.id === convoId) || {};
  const ctx = {
    first_name: (convo.first_name || '').trim() || 'there',
    last_name: (convo.last_name || '').trim(),
    title: (convo.title || '').trim(),
    email: (convo.prospect_email || '').trim(),
    company: (convo.company || '').trim() || 'your team',
  };
  const ta = document.getElementById('convo-reply-text-' + convoId);
  if (tpl && ta) {
    let text = String(tpl.body || '')
      .replace(/\{\{\s*([a-z0-9_]+)(?:\|([^}]+))?\s*\}\}/gi, (_, key, fallback) => {
        const k = String(key).toLowerCase();
        return ctx[k] || (fallback != null ? fallback.trim() : '');
      })
      .replace(/\{([^{}|]+\|[^{}]+)\}/g, (_, alts) => String(alts).split('|')[0].trim());
    ta.value = text;
    ta.focus();
  }
  if (selectEl) selectEl.value = '';
}

function copyVariantAToB(idx) {
  const st = _campaignBuilder.steps[idx];
  if (!st) return;
  st.subject_b = st.subject || '';
  st.body_b = st.body || '';
  st._showB = true;
  renderBuilderSteps();
}

function toggleStepAbFields(idx) {
  if (!_campaignBuilder.steps[idx]) return;
  _campaignBuilder.steps[idx]._showB = !_campaignBuilder.steps[idx]._showB;
  renderBuilderSteps();
}

const PRESET_FRAMEWORKS = new Set([
  'pas', 'bab', 'direct_offer', 'question_lead',
  'problem_agitate_solve', 'signal_observation', 'before_after_bridge', 'question_hook', 'case_study_proof',
]);

function toggleCustomFrameworkInput(val) {
  const customEl = document.getElementById('cb-framework-custom');
  if (customEl) customEl.style.display = val === '__custom__' ? 'block' : 'none';
}

function renderCampaignBuilderInboxes(selectedIds) {
  const box = document.getElementById('cb-inboxes');
  if (!box) return;
  const selSet = new Set(Array.isArray(selectedIds) ? selectedIds : []);
  const list = (_inboxes && Array.isArray(_inboxes.inboxes)) ? _inboxes.inboxes : [];
  if (!list.length) {
    box.innerHTML = '<span class="hint muted">Using default configured sender mailbox (connect additional inboxes on the Inboxes tab to split pools).</span>';
    return;
  }
  box.innerHTML = list.map(ib => {
    const id = String(ib.id || '');
    const lbl = (ib.address || (ib.main ? 'Main mailbox' : id)) + (ib.state === 'paused' ? ' (paused)' : '');
    return '<label class="cb-inbox-chip">' +
      '<input type="checkbox" value="' + escHtml(id) + '"' + (selSet.has(id) ? ' checked' : '') + '>' +
      '<span>' + escHtml(lbl) + '</span>' +
    '</label>';
  }).join('');
}

function formatCampaignLaunchToast(res) {
  const queued = Number((res && res.queued_emails) || 0);
  const prospects = Number((res && res.queued_prospects) || 0);
  const skipped = Number((res && res.skipped) || 0);
  const unverified = Number((res && res.skipped_unverified) || 0);
  let msg = 'Queued ' + queued + ' email' + (queued === 1 ? '' : 's') +
    (prospects ? ' for ' + prospects + ' contact' + (prospects === 1 ? '' : 's') : '');
  if (skipped > 0 || unverified > 0) {
    const parts = [];
    if (skipped > 0) parts.push(skipped + ' skipped');
    if (unverified > 0) parts.push(unverified + ' unverified; enable Include Unverified to send');
    msg += ' (' + parts.join(' — ') + ')';
  }
  return msg;
}

function openCampaignBuilderModal(campaignId) {
  const existing = campaignId ? (_campaigns || []).find(c => c.id === campaignId) : null;
  _campaignBuilder = {
    id: existing ? existing.id : null,
    steps: existing && Array.isArray(existing.sequence) && existing.sequence.length
      ? existing.sequence.map((s, idx) => ({
          step: s.step || idx + 1,
          delay_days: Number(s.delay_days ?? (idx === 0 ? 0 : 3)),
          subject: s.subject || '',
          body: s.body || '',
          subject_b: s.subject_b || '',
          body_b: s.body_b || '',
          _showB: !!(s.subject_b || s.body_b),
        }))
      : [
          { step: 1, delay_days: 0, subject: '{Idea|Note} for {{company}}', body: '{{company}} stands out locally.\n\n{Hi|Hello} {{first_name|there}}, noticed a booking gap on your site.\n', subject_b: '', body_b: '', _showB: false },
          { step: 2, delay_days: 3, subject: 'Re: Note for {{company}}', body: '{{first_name|Hi}},\n\nSharing the short benchmark note mentioned earlier for {{company}} — happy to send the 2-minute summary if timing makes sense.\n', subject_b: '', body_b: '', _showB: false },
        ],
  };
  const title = document.getElementById('campaign-builder-title');
  if (title) title.textContent = existing ? 'Edit Campaign Sequence' : 'New Campaign Sequence';
  const nameEl = document.getElementById('cb-name');
  const tagsEl = document.getElementById('cb-tags');
  const fwEl = document.getElementById('cb-framework');
  const fwCustomEl = document.getElementById('cb-framework-custom');
  const goalEl = document.getElementById('cb-goal');
  const incUnvEl = document.getElementById('cb-include-unverified');
  if (nameEl) nameEl.value = existing ? (existing.name || '') : '';
  if (tagsEl) tagsEl.value = existing ? (existing.target_tags || '') : '';
  if (incUnvEl) incUnvEl.checked = false;
  const rawFw = existing ? String(existing.framework || '').trim() : '';
  const lowerFw = rawFw.toLowerCase();
  if (fwEl) {
    if (!rawFw) {
      fwEl.value = '';
      if (fwCustomEl) { fwCustomEl.value = ''; fwCustomEl.style.display = 'none'; }
    } else if (PRESET_FRAMEWORKS.has(lowerFw)) {
      fwEl.value = lowerFw;
      if (fwCustomEl) { fwCustomEl.value = ''; fwCustomEl.style.display = 'none'; }
    } else {
      fwEl.value = '__custom__';
      if (fwCustomEl) { fwCustomEl.value = rawFw; fwCustomEl.style.display = 'block'; }
    }
  }
  if (goalEl) goalEl.value = '';
  const sched = (existing && existing.schedule) || { days: ['mon', 'tue', 'wed', 'thu', 'fri'], start_hour: '08:00', end_hour: '18:00', timezone: 'America/New_York', daily_limit: 40, stop_on_reply: true, text_only: false };
  const activeDays = new Set(Array.isArray(sched.days) ? sched.days.map(x => String(x).toLowerCase()) : ['mon', 'tue', 'wed', 'thu', 'fri']);
  document.querySelectorAll('#cb-sched-days input[type="checkbox"]').forEach(cb => {
    cb.checked = activeDays.has(cb.value);
  });
  const setS = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
  setS('cb-sched-start', sched.start_hour || '08:00');
  setS('cb-sched-end', sched.end_hour || '18:00');
  setS('cb-sched-limit', String(sched.daily_limit || 40));
  setS('cb-sched-tz', sched.timezone || 'America/New_York');
  const sr = document.getElementById('cb-sched-stop-reply');
  if (sr) sr.checked = sched.stop_on_reply !== false;
  const to = document.getElementById('cb-sched-text-only');
  if (to) to.checked = !!sched.text_only;
  _cbPreviewSeed = 1;
  const pbox = document.getElementById('cb-preview-box');
  if (pbox) pbox.innerHTML = '';
  const existingPool = existing
    ? (Array.isArray(existing.inbox_ids) ? existing.inbox_ids : ((_inboxes && _inboxes.pools && _inboxes.pools[existing.id]) || []))
    : [];
  renderCampaignBuilderInboxes(existingPool);
  api('/api/inboxes').then(ibData => {
    if (ibData && Array.isArray(ibData.inboxes)) {
      _inboxes = ibData;
      const pool = existing
        ? (Array.isArray(existing.inbox_ids) ? existing.inbox_ids : ((ibData.pools && ibData.pools[existing.id]) || []))
        : [];
      renderCampaignBuilderInboxes(pool);
    }
  }).catch(() => {});
  loadEntityFeedback('campaign', existing ? existing.id : '', 'cb-feedback-box');
  renderBuilderSteps();
  const d = document.getElementById('campaign-builder-dialog');
  if (d && d.showModal) d.showModal();
  if (!_templates.length) {
    ensureTemplatesLoaded(false).then(items => { if (items && items.length) renderBuilderSteps(); });
  }
}

function closeCampaignBuilderModal() {
  const d = document.getElementById('campaign-builder-dialog');
  if (d && d.close) d.close();
}

(function wireCampaignBuilderDialog() {
  const d = document.getElementById('campaign-builder-dialog');
  if (!d) return;
  d.addEventListener('click', e => { if (e.target === d) closeCampaignBuilderModal(); });
})();

let _cbDragIdx = null;
function onBuilderDragStart(idx) { _cbDragIdx = idx; }
function onBuilderDragOver(e, idx) {
  e.preventDefault();
  if (e.currentTarget && e.currentTarget.classList) e.currentTarget.classList.add('drag-over');
}
function onBuilderDragLeave(e) {
  if (e.currentTarget && e.currentTarget.classList) e.currentTarget.classList.remove('drag-over');
}
function onBuilderDrop(e, targetIdx) {
  e.preventDefault();
  if (e.currentTarget && e.currentTarget.classList) e.currentTarget.classList.remove('drag-over');
  if (_cbDragIdx === null || _cbDragIdx === targetIdx) { _cbDragIdx = null; return; }
  const steps = _campaignBuilder.steps;
  if (!steps[_cbDragIdx] || !steps[targetIdx]) { _cbDragIdx = null; return; }
  const [moved] = steps.splice(_cbDragIdx, 1);
  steps.splice(targetIdx, 0, moved);
  steps.forEach((s, i) => { s.step = i + 1; });
  _cbDragIdx = null;
  renderBuilderSteps();
}
function moveBuilderStep(idx, dir) {
  const steps = _campaignBuilder.steps;
  const target = idx + dir;
  if (target < 0 || target >= steps.length) return;
  const tmp = steps[idx];
  steps[idx] = steps[target];
  steps[target] = tmp;
  steps.forEach((s, i) => { s.step = i + 1; });
  renderBuilderSteps();
}

function renderBuilderSteps() {
  const wrap = document.getElementById('cb-steps');
  if (!wrap) return;
  const total = _campaignBuilder.steps.length;
  wrap.innerHTML = _campaignBuilder.steps.map((s, idx) =>
    '<div class="cb-step-card" ' +
      'ondragover="onBuilderDragOver(event,' + idx + ')" ondragleave="onBuilderDragLeave(event)" ondrop="onBuilderDrop(event,' + idx + ')">' +
      '<div class="cb-step-bar">' +
        '<span class="cb-step-title">' +
          (total > 1 ? '<span class="cb-drag-handle" draggable="true" ondragstart="onBuilderDragStart(' + idx + ')" aria-hidden="true" title="Drag to reorder">::</span>' : '') +
          '<span class="cb-step-label">Step ' + (idx + 1) + (idx === 0 ? ' (Initial)' : ' (Follow-up)') + '</span>' +
        '</span>' +
        '<div class="inline-action-row">' +
          (_templates.length
            ? '<select class="form-input tpl-picker" aria-label="Insert template" onchange="insertTemplateIntoStep(' + idx + ',this)">' +
                templatePickerOptions('Insert template…') + '</select>'
            : '') +
          '<button type="button" class="btn btn-ghost btn-sm" onclick="previewBuilderStep(' + idx + ', this)">Preview</button>' +
          '<button type="button" class="btn btn-ghost btn-sm" onclick="toggleStepAbFields(' + idx + ')">' +
            (s._showB ? 'Hide A/B' : '+ A/B Test') + '</button>' +
          (idx === 0
            ? '<span class="tag" title="Initial step sends at Day 0">Day 0</span>'
            : '<label class="hint muted" style="font-size:12px">Delay (days): ' +
                '<input type="number" min="0" class="form-input cb-delay-input" value="' + escHtml(String(s.delay_days ?? 0)) + '" ' +
                  'onchange="updateBuilderStepField(' + idx + ',\'delay_days\',Math.max(0,Number(this.value||0)))"></label>') +
          (total > 1 && idx > 0
            ? '<button type="button" class="btn btn-ghost btn-sm" aria-label="Move step ' + (idx + 1) + ' up" onclick="moveBuilderStep(' + idx + ',-1)">&#8593;</button>'
            : '') +
          (total > 1 && idx < total - 1
            ? '<button type="button" class="btn btn-ghost btn-sm" aria-label="Move step ' + (idx + 1) + ' down" onclick="moveBuilderStep(' + idx + ',1)">&#8595;</button>'
            : '') +
          (total > 1
            ? '<button type="button" class="btn btn-ghost btn-sm" onclick="removeBuilderStep(' + idx + ')">Remove</button>'
            : '') +
        '</div>' +
      '</div>' +
      '<div class="form-group" style="margin-bottom:8px">' +
        '<input type="text" class="form-input" aria-label="Step ' + (idx + 1) + ' Variant A subject" placeholder="Subject line Variant A (supports {{company}}, {{first_name}}, {Hi|Hello})" ' +
          'value="' + escHtml(s.subject || '') + '" onfocus="trackBuilderField(this,' + idx + ',\'subject\')" oninput="updateBuilderStepField(' + idx + ',\'subject\',this.value)">' +
      '</div>' +
      '<div class="form-group" style="margin-bottom:0">' +
        '<textarea class="form-input" rows="4" aria-label="Step ' + (idx + 1) + ' Variant A body" placeholder="Email body Variant A..." ' +
          'onfocus="trackBuilderField(this,' + idx + ',\'body\')" oninput="updateBuilderStepField(' + idx + ',\'body\',this.value)">' + escHtml(s.body || '') + '</textarea>' +
      '</div>' +
      (s._showB
        ? '<div class="cb-ab-box">' +
            '<div class="cb-step-bar" style="margin-bottom:6px">' +
              '<span class="form-label" style="margin:0">Variant B (50/50 split on launch)</span>' +
              '<button type="button" class="btn btn-ghost btn-sm" onclick="copyVariantAToB(' + idx + ')">Copy A &rarr; B</button>' +
            '</div>' +
            '<div class="form-group" style="margin-bottom:8px">' +
              '<input type="text" class="form-input" aria-label="Step ' + (idx + 1) + ' Variant B subject" placeholder="Subject line Variant B (optional)" ' +
                'value="' + escHtml(s.subject_b || '') + '" onfocus="trackBuilderField(this,' + idx + ',\'subject_b\')" oninput="updateBuilderStepField(' + idx + ',\'subject_b\',this.value)">' +
            '</div>' +
            '<div class="form-group" style="margin-bottom:0">' +
              '<textarea class="form-input" rows="3" aria-label="Step ' + (idx + 1) + ' Variant B body" placeholder="Body Variant B (blank reuses Variant A body)" ' +
                'onfocus="trackBuilderField(this,' + idx + ',\'body_b\')" oninput="updateBuilderStepField(' + idx + ',\'body_b\',this.value)">' + escHtml(s.body_b || '') + '</textarea>' +
            '</div>' +
          '</div>'
        : '') +
    '</div>'
  ).join('');
}

let _lastBuilderInput = null;
let _lastBuilderMeta = { idx: 0, field: 'body' };
let _cbPreviewSeed = 1;
let _cbPreviewIdx = 0;
let _cbPreviewVariant = 'A';

function trackBuilderField(el, idx, field) {
  _lastBuilderInput = el;
  _lastBuilderMeta = { idx, field };
}

async function previewBuilderStep(idx, btn, variant) {
  const steps = _campaignBuilder.steps || [];
  const s = steps[idx] || steps[0];
  const box = document.getElementById('cb-preview-box');
  if (!s || !box) return;
  _cbPreviewIdx = steps.indexOf(s);
  const hasB = !!(String(s.subject_b || '').trim() || String(s.body_b || '').trim());
  _cbPreviewVariant = (variant === 'B' && hasB) ? 'B' : 'A';
  const subj = _cbPreviewVariant === 'B' ? (s.subject_b || s.subject || '') : (s.subject || '');
  const body = _cbPreviewVariant === 'B' ? (s.body_b || s.body || '') : (s.body || '');
  const orig = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Rendering…'; }
  try {
    const res = await api('/api/campaigns/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: subj,
        body: body,
        step: Number(s.step || (_cbPreviewIdx + 1)),
        seed: String(_cbPreviewSeed),
      }),
    });
    if (!res || !res.success) {
      box.innerHTML = '<div class="cb-preview-box muted">Could not render preview.</div>';
      return;
    }
    const badgeCls = res.passed ? 't-good' : 't-waiting';
    const statusTxt = res.passed ? 'Passes style gate' : (res.issues.length + ' style alert(s)');
    box.innerHTML = '<div class="cb-preview-box">' +
      '<div class="cb-preview-head">' +
        '<span><b>Step ' + (_cbPreviewIdx + 1) + ' (' + _cbPreviewVariant + ') Preview</b> · ' + escHtml(res.prospect_label || '') +
          ' · <span class="mono">' + Number(res.word_count || 0) + ' words</span></span>' +
        '<span class="inline-action-row">' +
          (hasB
            ? '<button type="button" class="btn btn-ghost btn-sm" onclick="previewBuilderStep(' + _cbPreviewIdx + ',this,\'' +
                (_cbPreviewVariant === 'A' ? 'B' : 'A') + '\')">Switch to Variant ' + (_cbPreviewVariant === 'A' ? 'B' : 'A') + '</button>'
            : '') +
          '<span class="badge ' + badgeCls + '">' + escHtml(statusTxt) + '</span>' +
          '<button type="button" class="btn btn-ghost btn-sm" onclick="cycleBuilderPreviewSeed()">Rotate Seed (#' + _cbPreviewSeed + ')</button>' +
          '<button type="button" class="btn btn-ghost btn-sm" onclick="document.getElementById(\'cb-preview-box\').innerHTML=\'\'">Close</button>' +
        '</span>' +
      '</div>' +
      '<div class="cb-preview-subj">Subject: ' + escHtml(res.subject || '(blank)') + '</div>' +
      '<div class="cb-preview-body">' + escHtml(res.body || '') + '</div>' +
      (res.issues && res.issues.length
        ? '<ul class="cb-preview-issues">' + res.issues.map(it => '<li>' + escHtml(it) + '</li>').join('') + '</ul>'
        : '') +
    '</div>';
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = orig; }
  }
}

function cycleBuilderPreviewSeed() {
  _cbPreviewSeed = (_cbPreviewSeed % 3) + 1;
  previewBuilderStep(_cbPreviewIdx, null, _cbPreviewVariant);
}

function insertBuilderToken(token) {
  const steps = _campaignBuilder.steps || [];
  if (!steps.length) return;
  let el = _lastBuilderInput;
  let { idx, field } = _lastBuilderMeta;
  if (!el || !document.body.contains(el)) {
    idx = 0;
    field = 'body';
    el = document.querySelector('#cb-steps textarea');
  }
  if (!steps[idx]) { idx = 0; field = 'body'; }
  if (el) {
    const start = typeof el.selectionStart === 'number' ? el.selectionStart : el.value.length;
    const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : el.value.length;
    const nextVal = el.value.slice(0, start) + token + el.value.slice(end);
    el.value = nextVal;
    steps[idx][field] = nextVal;
    el.focus();
    const pos = start + token.length;
    if (typeof el.setSelectionRange === 'function') el.setSelectionRange(pos, pos);
  } else {
    steps[idx][field] = (steps[idx][field] || '') + (steps[idx][field] ? ' ' : '') + token;
    renderBuilderSteps();
  }
}

function updateBuilderStepField(idx, field, val) {
  if (!_campaignBuilder.steps[idx]) return;
  _campaignBuilder.steps[idx][field] = val;
}

function addBuilderStep() {
  const n = _campaignBuilder.steps.length + 1;
  const lastSubj = (_campaignBuilder.steps[0] && _campaignBuilder.steps[0].subject) || '';
  _campaignBuilder.steps.push({
    step: n,
    delay_days: 3,
    subject: lastSubj ? 'Re: ' + lastSubj.replace(/^Re:\s*/i, '') : '',
    body: '',
  });
  renderBuilderSteps();
}

function removeBuilderStep(idx) {
  if (_campaignBuilder.steps.length <= 1) return;
  _campaignBuilder.steps.splice(idx, 1);
  _campaignBuilder.steps.forEach((s, i) => { s.step = i + 1; });
  renderBuilderSteps();
}

async function aiDraftCampaignSteps(btn) {
  const hasVarB = (_campaignBuilder.steps || []).some(s => (s.subject_b || '').trim() || (s.body_b || '').trim());
  if (hasVarB) {
    const ok = await saasConfirm({
      title: 'Replace Sequence Steps?',
      message: 'Generating fresh AI steps will clear your existing Variant B copy across this sequence.',
      confirmLabel: 'Replace Steps',
      danger: true,
    });
    if (!ok) return;
  }
  const name = (document.getElementById('cb-name')?.value || '').trim();
  const target_tags = (document.getElementById('cb-tags')?.value || '').trim();
  const goal = (document.getElementById('cb-goal')?.value || '').trim();
  const fwSel = (document.getElementById('cb-framework')?.value || '').trim();
  const framework = fwSel === '__custom__'
    ? ((document.getElementById('cb-framework-custom')?.value || '').trim())
    : fwSel;
  const orig = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Drafting…'; }
  try {
    const res = await api('/api/campaigns/draft-steps', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({name, target_tags, goal, framework}),
    });
    if (res && res.success && Array.isArray(res.sequence) && res.sequence.length) {
      _campaignBuilder.steps = res.sequence.map((s, idx) => ({
        step: idx + 1,
        delay_days: idx === 0 ? 0 : Math.max(0, Number(s.delay_days ?? 3)),
        subject: s.subject || '',
        body: s.body || '',
      }));
      renderBuilderSteps();
      showToast('AI drafted 3 sequence steps.', 'success');
    } else {
      showToast(failMsg(res, 'Could not draft campaign steps.'), 'error');
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = orig || 'AI Draft 3 Steps'; }
  }
}

async function submitCampaignBuilder(alsoLaunch, btn) {
  const name = (document.getElementById('cb-name')?.value || '').trim();
  if (!name) { showToast('Campaign name is required.', 'error'); return; }
  const target_tags = (document.getElementById('cb-tags')?.value || '').trim();
  const fwSel = (document.getElementById('cb-framework')?.value || '').trim();
  const framework = fwSel === '__custom__'
    ? ((document.getElementById('cb-framework-custom')?.value || '').trim())
    : fwSel;
  const include_unverified = !!document.getElementById('cb-include-unverified')?.checked;
  const inboxBoxes = [...document.querySelectorAll('#cb-inboxes input[type="checkbox"]')];
  const selectedInboxes = inboxBoxes.filter(cb => cb.checked).map(cb => cb.value);
  const days = [...document.querySelectorAll('#cb-sched-days input[type="checkbox"]:checked')].map(cb => cb.value);
  const schedule = {
    days: days.length ? days : ['mon', 'tue', 'wed', 'thu', 'fri'],
    start_hour: document.getElementById('cb-sched-start')?.value || '08:00',
    end_hour: document.getElementById('cb-sched-end')?.value || '18:00',
    daily_limit: Number(document.getElementById('cb-sched-limit')?.value || 40),
    timezone: document.getElementById('cb-sched-tz')?.value || 'America/New_York',
    stop_on_reply: document.getElementById('cb-sched-stop-reply')?.checked !== false,
    text_only: !!document.getElementById('cb-sched-text-only')?.checked,
  };
  const mappedSteps = _campaignBuilder.steps.map((s, idx) => ({
    step: idx + 1,
    delay_days: idx === 0 ? 0 : Math.max(0, Number(s.delay_days || 0)),
    subject: (s.subject || '').trim(),
    body: (s.body || '').trim(),
    subject_b: (s.subject_b || '').trim(),
    body_b: (s.body_b || '').trim(),
  }));
  const incomplete = mappedSteps.find(s => (s.subject && !s.body) || (!s.subject && s.body));
  if (incomplete) {
    showToast('Step ' + incomplete.step + ' needs both a subject and a body.', 'error');
    return;
  }
  const cleanSteps = mappedSteps.filter(s => s.subject && s.body);
  if (!cleanSteps.length) {
    showToast('Add at least one step with both subject and body.', 'error');
    return;
  }
  if (btn) btn.disabled = true;
  try {
    const isEdit = !!_campaignBuilder.id;
    const url = isEdit ? '/api/campaigns/' + encodeURIComponent(_campaignBuilder.id) : '/api/campaigns';
    const res = await api(url, {
      method: isEdit ? 'PATCH' : 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({name, target_tags, framework, schedule, sequence: cleanSteps}),
    });
    if (!res || !res.success) {
      showToast(failMsg(res, 'Could not save campaign.'), 'error');
      return;
    }
    const cid = res.id || _campaignBuilder.id;
    let poolWarning = '';
    if (cid && inboxBoxes.length) {
      const poolRes = await api('/api/campaigns/' + encodeURIComponent(cid) + '/inboxes', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ inboxes: selectedInboxes }),
      });
      if (!poolRes || poolRes.success === false) {
        poolWarning = ' ' + failMsg(poolRes, 'Sender inbox assignment failed.');
      }
    }
    if (poolWarning) showToast('Campaign saved with warning:' + poolWarning, 'error');
    if (alsoLaunch && cid) {
      const lres = await api('/api/campaigns/' + encodeURIComponent(cid) + '/launch', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({target_tags, include_unverified}),
      });
      if (lres && lres.success) {
        showToast(formatCampaignLaunchToast(lres), (lres.queued_emails || 0) > 0 ? 'success' : 'info');
      } else {
        showToast(failMsg(lres, 'Saved, but launch did not queue drafts.'), 'error');
      }
    } else {
      showToast(isEdit ? 'Campaign updated.' : 'Campaign saved.', 'success');
    }
    closeCampaignBuilderModal();
    await Promise.all([loadCampaigns(), loadOutbox()]);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function launchCampaignById(id, btn) {
  if (btn) btn.disabled = true;
  const incEl = document.getElementById('camp-inc-unv-' + id);
  const include_unverified = !!(incEl && incEl.checked);
  try {
    const res = await api('/api/campaigns/' + encodeURIComponent(id) + '/launch', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ include_unverified }),
    });
    if (res && res.success) {
      showToast(formatCampaignLaunchToast(res), (res.queued_emails || 0) > 0 ? 'success' : 'info');
      await Promise.all([loadCampaigns(), loadOutbox()]);
    } else {
      showToast(failMsg(res, 'Could not launch campaign.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function toggleCampaignStatus(id, nextStatus, btn) {
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/campaigns/' + encodeURIComponent(id) + '/status', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({status: nextStatus}),
    });
    if (res && res.success) {
      showToast('Campaign marked ' + nextStatus + '.', 'success');
      await loadCampaigns();
    } else {
      showToast(failMsg(res, 'Could not update campaign status.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function cloneCampaignById(id, btn) {
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/campaigns/' + encodeURIComponent(id) + '/clone', {method: 'POST'});
    if (res && res.success) {
      showToast('Campaign cloned.', 'success');
      await loadCampaigns();
    } else {
      showToast(failMsg(res, 'Could not clone campaign.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function deleteCampaignById(id, btn) {
  if (_armedDeleteCampaignId !== id) {
    _armedDeleteCampaignId = id;
    await loadCampaigns();
    return;
  }
  _armedDeleteCampaignId = null;
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/campaigns/' + encodeURIComponent(id), {method: 'DELETE'});
    if (res && res.success) {
      showToast('Campaign deleted.', 'success');
      await loadCampaigns();
    } else {
      showToast(failMsg(res, 'Could not delete campaign.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

function toggleCampaignAnalytics(id) {
  if (_openCampaignAnalytics.has(id)) _openCampaignAnalytics.delete(id);
  else _openCampaignAnalytics.add(id);
  loadCampaigns();
}

function renderCampaignAnalyticsPanel(c) {
  if (!_openCampaignAnalytics.has(c.id)) return '';
  const an = c.analytics || {};
  const steps = Array.isArray(an.steps) ? an.steps : [];
  const va = (an.variants && an.variants.A) || {sent: 0, pending: 0, replies: 0, reply_rate_pct: 0};
  const vb = (an.variants && an.variants.B) || {sent: 0, pending: 0, replies: 0, reply_rate_pct: 0};
  const win = an.winning_variant ? '<span class="mini t-good">Winner: Variant ' + escHtml(an.winning_variant) + '</span>' : '';
  const hint = !an.sent
    ? '<div class="muted" style="margin-top:8px">No emails sent yet — stage drafts with <b>Launch to Outbox</b> and approve in <b>Outbox</b> to collect live reply &amp; A/B winner stats.</div>'
    : '';
  const abCard = (label, v, isWin) => {
    const rate = Math.max(0, Math.min(100, Number(v.reply_rate_pct || 0)));
    const barW = rate > 0 ? Math.max(6, rate) : 0;
    return '<div class="ab-compare-card' + (isWin ? ' winner' : '') + '">' +
      '<div class="ab-compare-top"><span>Variant ' + label + (isWin ? ' · Leading' : '') + '</span><span>' + rate + '% reply</span></div>' +
      '<div class="ab-bar-track"><div class="ab-bar-fill" style="transform:scaleX(' + (barW / 100).toFixed(3) + ')"></div></div>' +
      '<div class="muted">' + Number(v.sent || 0) + ' sent &middot; ' + Number(v.pending || 0) + ' pending &middot; ' + Number(v.replies || 0) + ' replies</div>' +
    '</div>';
  };
  return '<div class="ca-panel" id="ca-panel-' + escHtml(c.id) + '">' +
    '<div class="campaign-analytics-grid">' +
      '<div class="ca-stat"><div class="v">' + (an.sent || 0) + '</div><div class="k">Emails sent</div></div>' +
      '<div class="ca-stat"><div class="v">' + (an.replied || 0) + ' (' + (an.reply_rate_pct || 0) + '%)</div><div class="k">Replied</div></div>' +
      '<div class="ca-stat"><div class="v">' + (an.interested || 0) + '</div><div class="k">Interested</div></div>' +
      '<div class="ca-stat"><div class="v">' + (an.meetings || 0) + '</div><div class="k">Meetings</div></div>' +
    '</div>' +
    '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:10px;flex-wrap:wrap">' +
      '<b>A/B Split: Performance</b>' + win +
    '</div>' +
    '<div class="ab-compare-grid">' +
      abCard('A', va, an.winning_variant === 'A') +
      abCard('B', vb, an.winning_variant === 'B') +
    '</div>' +
    (steps.length
      ? '<div style="margin-top:8px"><b>Per-step funnel:</b> ' +
          steps.map(s => 'Step ' + s.step + ': ' + s.sent + ' sent, ' + s.pending + ' pending, ' + s.scheduled + ' scheduled').join(' &middot; ') +
        '</div>'
      : '') +
    hint +
  '</div>';
}

let _campaignFilter = 'all';
let _campaignsSubtab = 'campaigns';

function setCampaignsSubtab(tab, btn) {
  _campaignsSubtab = tab === 'funnel' ? 'funnel' : 'campaigns';
  document.querySelectorAll('#campaigns-subtabs .subtab-btn').forEach(b => {
    const active = (typeof b.getAttribute === 'function' ? b.getAttribute('data-campaigns-tab') : '') === _campaignsSubtab || b === btn;
    b.classList.toggle('active', active);
    if (typeof b.setAttribute === 'function') b.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  const lp = document.getElementById('campaigns-list-pane');
  const fp = document.getElementById('campaigns-funnel-pane');
  if (lp) lp.classList.toggle('subview-hidden', _campaignsSubtab !== 'campaigns');
  if (fp) fp.classList.toggle('subview-hidden', _campaignsSubtab !== 'funnel');
}

function setCampaignFilter(f) {
  _campaignFilter = f || 'all';
  renderCampaignsList();
}

async function loadCampaigns() {
  const el = document.getElementById('campaigns-list');
  const [data, fwData, statsData, ibData] = await Promise.all([
    api('/api/campaigns'),
    api('/api/frameworks'),
    api('/api/stats'),
    api('/api/inboxes'),
    ensureTemplatesLoaded(false),
  ]);
  if (ibData && Array.isArray(ibData.inboxes)) _inboxes = ibData;
  renderCampaignsFunnel(statsData);
  renderFrameworks(fwData);
  if (!data) { if (el) el.innerHTML = offlineState(); return; }
  _campaigns = data;
  renderCampaignsList();
}

function renderCampaignsList() {
  const el = document.getElementById('campaigns-list');
  if (!el) return;
  const data = _campaigns || [];
  if (!data.length) {
    el.innerHTML = emptyState(icon('campaigns'), 'No campaigns yet',
      'Create a sequence with <b>+ New Campaign</b> or click <b>Write Emails Now</b> to let LeadGen draft from your scored prospects.');
    return;
  }
  const filters = ['all', 'active', 'paused', 'draft', 'completed'];
  const shown = _campaignFilter === 'all' ? data : data.filter(c => (c.status || 'draft') === _campaignFilter);
  let html = '<div class="toolbar"><div class="segmented" role="group" aria-label="Filter campaigns by status">' +
    filters.map(f => {
      const n = f === 'all' ? data.length : data.filter(c => (c.status || 'draft') === f).length;
      const lbl = f.charAt(0).toUpperCase() + f.slice(1);
      return '<button class="' + (f === _campaignFilter ? 'on' : '') + '" aria-pressed="' + (f === _campaignFilter) +
        '" onclick="setCampaignFilter(' + jsq(f) + ')">' + lbl + ' <span class="n">' + n + '</span></button>';
    }).join('') +
    '</div></div>';
  if (!shown.length) {
    el.innerHTML = html + emptyState(icon('campaigns'), 'No ' + escHtml(_campaignFilter) + ' campaigns', 'Switch filter or create a new campaign above.');
    return;
  }
  const highlightMergeTags = escText => String(escText || '').replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, '<span class="merge-token">{{$1}}</span>');
  shown.forEach((c, idx) => {
    const i = data.indexOf(c);
    let stepsHtml = '';
    (c.sequence || []).forEach((step, s) => {
      const sendBtnParts = (c.recipients || []).map((r, ri) => {
        if (r.sent_by_hand) {
          const tick = '<label style="display:inline-flex;align-items:center;gap:4px;font-size:13px;cursor:pointer">' +
            '<input type="checkbox" checked onchange="markSent(' + i + ',' + ri + ',this.checked)"> ' +
            '&#10003; Sent by you</label>';
          if (s === 0) return '<span class="rcpt-who">' + escHtml(r.email) + '</span>' + tick;
          return '<span class="rcpt-who">' + escHtml(r.email) + '</span>' +
            '<button class="btn btn-secondary btn-sm" onclick="openInGmail(' + i + ',' + s + ',' + ri + ')">' +
            'Open in Gmail</button>' +
            '<span class="muted" style="font-size:12px">LeadGen won\'t send follow-ups to people you emailed yourself.</span>';
        }
        if (s !== 0) return '';
        if (!r.can_send_by_hand) {
          return r.can_mark_sent
            ? '<label class="muted" style="display:inline-flex;align-items:center;gap:4px;font-size:12px;cursor:pointer">' +
              '<input type="checkbox" onchange="markSent(' + i + ',' + ri + ',this.checked)"> ' +
              'I already emailed ' + escHtml(r.email) + ' myself</label>'
            : '';
        }
        const risky = r.email_status === 'risky'
          ? ' <span class="mini t-waiting">Catch-all, may bounce</span>' : '';
        return '<span class="rcpt-who">' + escHtml(r.email) + risky + '</span>' +
          '<button class="btn btn-secondary btn-sm" onclick="openInGmail(' + i + ',' + s + ',' + ri + ')">' +
          'Open in Gmail</button>' +
          '<label><input type="checkbox" onchange="markSent(' + i + ',' + ri + ',this.checked)"> Mark as sent</label>'
      }).filter(Boolean);
      const sendBtns = sendBtnParts.map(x => '<div class="rcpt">' + x + '</div>').join('');
      const hasB = !!(step.subject_b || step.body_b);
      const stepContentHtml = hasB
        ? '<div class="ab-step-grid">' +
            '<div class="ab-variant-box">' +
              '<div class="ab-variant-head"><span>Variant A</span><span class="tag">50% traffic</span></div>' +
              '<div class="subject">' + highlightMergeTags(escHtml(step.subject)) + '</div>' +
              '<div class="ab-copy">' + highlightMergeTags(escHtml(step.body)) + '</div>' +
            '</div>' +
            '<div class="ab-variant-box">' +
              '<div class="ab-variant-head"><span>Variant B</span><span class="tag accent">50% traffic</span></div>' +
              '<div class="subject">' + highlightMergeTags(escHtml(step.subject_b || step.subject)) + '</div>' +
              '<div class="ab-copy">' + highlightMergeTags(escHtml(step.body_b || step.body)) + '</div>' +
            '</div>' +
          '</div>'
        : '<div class="subject">' + highlightMergeTags(escHtml(step.subject)) + '</div><div class="body">' + highlightMergeTags(escHtml(step.body)) + '</div>';
      const manualWrap = sendBtns
        ? '<details class="rcpt-manual-wrap"><summary>Manual sends &amp; recipients (' + sendBtnParts.length + ')</summary><div class="step-actions">' + sendBtns + '</div></details>'
        : '';
      stepsHtml += '<div class="email-step"><span class="step-dot">' + escHtml(String(step.step || '?')) + '</span>' +
        '<div><div class="step-num">' + (s === 0 ? 'First email' : 'Follow-up') +
        (step.delay_days ? ' · ' + escHtml(String(step.delay_days)) + ' days after the last' : '') +
        (hasB ? ' <span class="tag accent">A/B Split</span>' : '') + '</div>' +
        stepContentHtml +
        manualWrap +
        '</div></div>';
    });
    const pc = (c.prospect_ids || []).length;
    const oc = c.outbox_counts || {};
    const an = c.analytics || {};
    const sched = c.schedule || {};
    const schedLabel = sched.start_hour ? (String(sched.start_hour) + '–' + String(sched.end_hour || '18:00') + ' · Cap ' + Number(sched.daily_limit || 40) + '/d') : '';
    const tagPills = parseTags(c.target_tags).map(t => '<span class="tag-pill">' + escHtml(t) + '</span>').join('');
    const poolIds = Array.isArray(c.inbox_ids) ? c.inbox_ids : ((_inboxes && _inboxes.pools && _inboxes.pools[c.id]) || []);
    const inboxById = {};
    ((_inboxes && _inboxes.inboxes) || []).forEach(ib => { inboxById[ib.id] = ib.address || ib.name || ib.id; });
    const poolPills = poolIds.length
      ? poolIds.map(id => '<span class="tech-pill">' + escHtml(inboxById[id] || (id === 'main' ? 'Main mailbox' : id)) + '</span>').join('')
      : '<span class="tech-pill">All active inboxes</span>';
    const fwLabel = c.framework ? (own(FRAMEWORK_LABELS, String(c.framework).toLowerCase()) || c.framework) : '';
    const nextStatus = c.status === 'active' ? 'paused' : 'active';
    const statusLabel = c.status === 'active' ? 'Pause' : 'Activate';
    const delLabel = _armedDeleteCampaignId === c.id ? 'Confirm delete?' : 'Delete';
    const stepCount = (c.sequence || []).length;
    html += '<div class="campaign-card"><div class="campaign-top">' +
      '<div class="campaign-title"><h3>' + escHtml(c.name || 'Untitled Campaign') + '</h3>' +
        (fwLabel ? '<span class="mini" title="Copywriting framework this campaign tests">' + escHtml(fwLabel) + '</span>' : '') +
        '<div class="campaign-actions">' +
          '<span class="camp-launch-bar">' +
            '<label class="check-line camp-unverified-toggle" title="Include pattern-guess / unverified emails when launching">' +
              '<input type="checkbox" id="camp-inc-unv-' + escHtml(c.id) + '"> Include unverified</label>' +
            '<button class="btn btn-secondary btn-sm" onclick="launchCampaignById(' + jsq(c.id) + ', this)">Launch to Outbox</button>' +
          '</span>' +
          '<button class="btn btn-secondary btn-sm" onclick="openCampaignBuilderModal(' + jsq(c.id) + ')">Edit</button>' +
          '<button class="btn btn-secondary btn-sm" onclick="toggleCampaignAnalytics(' + jsq(c.id) + ')">Analytics</button>' +
          '<details class="more-wrap" ontoggle="this.classList.toggle(\'open\', this.open)">' +
            '<summary class="more-btn" aria-label="More actions for ' + escHtml(c.name || 'campaign') + '">More</summary>' +
            '<div class="more-menu" role="menu">' +
              '<button type="button" class="more-item" role="menuitem" onclick="openCampaignTestSend(' + jsq(c.id) + ')">Test Email</button>' +
              '<button type="button" class="more-item" role="menuitem" onclick="toggleCampaignStatus(' + jsq(c.id) + ',' + jsq(nextStatus) + ', this)">' + statusLabel + '</button>' +
              '<button type="button" class="more-item" role="menuitem" onclick="cloneCampaignById(' + jsq(c.id) + ', this)">Clone</button>' +
              '<button type="button" class="more-item" role="menuitem" onclick="fbCampaign(' + i + ')">Feedback</button>' +
              '<button type="button" class="more-item danger" role="menuitem" onclick="deleteCampaignById(' + jsq(c.id) + ', this)">' + delLabel + '</button>' +
            '</div>' +
          '</details>' +
        '</div></div>' +
      '<div class="meta">' + badge(c.status) + '<span>' + pc + ' prospect' + (pc !== 1 ? 's' : '') + '</span>' +
        '<span>' + stepCount + ' emails</span>' +
        '<span>Outbox: ' + (oc.pending_review || 0) + ' pending · ' + ((oc.approved || 0) + (oc.sending || 0)) + ' scheduled · ' + (oc.sent || 0) + ' sent</span>' +
        (an.replied ? '<span>Reply rate: ' + (an.reply_rate_pct || 0) + '%</span>' : '') +
        (schedLabel ? '<span class="tech-pill">' + escHtml(schedLabel) + '</span>' : '') +
        '<span>Created ' + relTime(c.created_at) + '</span>' +
        '<span class="tag-pills">Pool: ' + poolPills + '</span>' +
        (tagPills ? '<span class="tag-pills">Targets: ' + tagPills + '</span>' : '') + '</div>' +
      renderCampaignAnalyticsPanel(c) +
      campaignProgress(c) + '</div>' +
      '<details class="sequence-wrap"' + (idx === 0 || shown.length === 1 ? ' open' : '') + '>' +
        '<summary style="padding:10px var(--sp-5);font-size:12.5px;font-weight:500;color:var(--text-2);border-top:1px solid var(--line)">Sequence steps (' + stepCount + ')</summary>' +
        '<div class="sequence">' +
          (stepsHtml || '<p class="muted" style="font-size:13px;padding-top:16px">No email steps in this campaign.</p>') +
        '</div>' +
      '</details></div>';
  });
  el.innerHTML = html;
}

// The whole exchange in order: LeadGen's cold emails (from the Outbox), the
// replies, LeadGen's answers, and any answer still waiting for approval.
let _convos = [], _convoFilter = 'needs';
let _acceptedOffers = [];
let _acceptedOffersOpen = false;
let _convoProspectCache = {};
const STAGE_LABELS = {
  initial_outreach: 'Outreach', engaged: 'Engaged', qualifying: 'Qualifying', presenting: 'Presenting',
  negotiating: 'Negotiating', closing: 'Closing', closed_won: 'Won', closed_lost: 'Lost',
};
const CONVO_FILTERS = [
  ['needs', 'Needs you', c => !!c.draft || c.status === 'needs_human'],
  ['open', 'Open', c => c.status !== 'closed' && c.status !== 'awaiting_reply'],
  ['awaiting', 'Awaiting reply', c => c.status === 'awaiting_reply'],
  ['closed', 'Closed', c => c.status === 'closed'],
  ['all', 'All', () => true],
];

async function loadConversations() {
  const el = document.getElementById('conversations-list');
  const [data, offersRes] = await Promise.all([
    api('/api/conversations?awaiting=1'),
    api('/api/offers/accepted'),
    ensureTemplatesLoaded(false),
  ]);
  _acceptedOffers = (offersRes && Array.isArray(offersRes.accepted)) ? offersRes.accepted : [];
  if (!data) { el.innerHTML = offlineState(); return; }
  _convos = data;
  if (!data.length) {
    renderConversations();
    return;
  }
  // Open on "Needs you" only when something needs you.
  if (_convoFilter === 'needs' && !data.some(CONVO_FILTERS[0][2]))
    _convoFilter = data.some(CONVO_FILTERS[1][2]) ? 'open' : 'all';
  renderConversations();
}

let _convoSelectedId = null;
let _convoQuery = '';

function setConvoFilter(f) { _convoFilter = f; _convoSelectedId = null; renderConversations(); }
function selectConvo(id) { _convoSelectedId = id; renderConversations(); }
function toggleAcceptedOffersDrawer() { _acceptedOffersOpen = !_acceptedOffersOpen; renderConversations(); }

async function hydrateConvoProspect(prospectId) {
  if (!prospectId) return;
  const cached = _convoProspectCache[prospectId];
  if (cached && (cached._loading || cached.prospect)) return;
  _convoProspectCache[prospectId] = { _loading: true };
  const res = await api('/api/prospects/' + encodeURIComponent(prospectId));
  if (res && res.prospect) {
    _convoProspectCache[prospectId] = res;
    const ctxEl = document.getElementById('unibox-ctx-panel');
    const active = (_convos || []).find(x => x.id === _convoSelectedId);
    if (ctxEl && active && active.prospect_id === prospectId && currentTab === 'conversations') {
      ctxEl.outerHTML = renderConvoContext(active);
    }
  } else {
    delete _convoProspectCache[prospectId];
  }
}

function renderAcceptedOffersDrawer() {
  if (!_acceptedOffersOpen) return '';
  const rows = _acceptedOffers.length
    ? _acceptedOffers.map(o => {
        const nm = [o.first_name, o.last_name].filter(Boolean).join(' ') || o.email || 'Contact';
        const handoffDone = !!(o.handoff && (o.handoff.delivered || o.handoff.status === 'done' || o.handoff.summary));
        const handoffText = o.handoff && (o.handoff.summary || o.handoff.note || o.handoff.status);
        return '<div class="accepted-offer-row">' +
          '<div style="min-width:0;flex:1">' +
            '<div><b>' + escHtml(nm) + '</b>' + (o.company ? ' <span class="muted">· ' + escHtml(o.company) + '</span>' : '') +
              ' <span class="badge ' + (handoffDone ? 't-good' : 't-waiting') + '">' + (handoffDone ? 'Handoff Logged' : 'Ready to Deliver') + '</span></div>' +
            '<div class="muted" style="font-size:12px">' + escHtml(o.email || '') + (handoffText ? ' · ' + escHtml(String(handoffText).slice(0, 120)) : '') + ' · ' + relTime(o.updated_at) + '</div>' +
          '</div>' +
          '<div style="display:flex;gap:8px;flex-shrink:0">' +
            (o.conversation_id ? '<button type="button" class="btn btn-secondary btn-sm" onclick="selectConvo(' + jsq(o.conversation_id) + ')">Open Thread</button>' : '') +
            (o.prospect_id ? '<button type="button" class="btn btn-ghost btn-sm" onclick="openContactDetailModal(' + jsq(o.prospect_id) + ')">Profile</button>' : '') +
          '</div>' +
        '</div>';
      }).join('')
    : '<div class="accepted-offer-row"><span class="muted" style="font-size:12.5px">No accepted offers logged yet. When a prospect says yes to your offer, they appear here for handoff &amp; delivery.</span></div>';
  return '<div class="card flush accepted-offers-drawer" id="accepted-offers-drawer">' +
    '<div class="card-head"><div><h3>Accepted Offers Queue</h3><span class="meta">' + _acceptedOffers.length + ' ready for delivery / handoff</span></div>' +
      '<button type="button" class="btn btn-ghost btn-sm" onclick="toggleAcceptedOffersDrawer()">Close</button></div>' +
    rows +
  '</div>';
}

function renderConversations() {
  const el = document.getElementById('conversations-list');
  const offersPill = '<button type="button" class="btn btn-secondary btn-sm" id="accepted-offers-pill" onclick="toggleAcceptedOffersDrawer()">Accepted Offers <span class="badge ' + (_acceptedOffers.length ? 't-good' : 't-idle') + '">' + _acceptedOffers.length + '</span></button>';
  if (!_convos.length) {
    el.innerHTML = '<div class="toolbar" style="justify-content:flex-end">' + offersPill + '</div>' +
      renderAcceptedOffersDrawer() +
      emptyState(icon('conversations'), 'No conversations yet',
        'No prospects have replied so far. When they do, LeadGen classifies each reply and drafts a response here.') +
      '<div class="empty-actions"><button type="button" class="btn btn-primary btn-sm" onclick="goTab(\'outbox\')">Open Outbox</button>' +
      '<button type="button" class="btn btn-secondary btn-sm" onclick="goTab(\'settings\')">Configure Mailbox</button></div>';
    return;
  }
  const filter = CONVO_FILTERS.find(f => f[0] === _convoFilter) || CONVO_FILTERS[CONVO_FILTERS.length - 1];
  const segHtml = CONVO_FILTERS.map(f => '<button type="button" class="' + (f[0] === filter[0] ? 'on' : '') + '" aria-pressed="' + (f[0] === filter[0]) +
    '" onclick="setConvoFilter(\'' + f[0] + '\')">' + f[1] + ' <span class="n">' +
    _convos.filter(f[2]).length + '</span></button>').join('');
  let cBodyEl = el;
  const barPrefix = el.nodeType === 1 ? '' : (
    '<div id="conversations-toolbar" class="toolbar">' +
      '<div class="search"><svg class="icon" aria-hidden="true"><use href="#i-discover"/></svg>' +
        '<input type="search" id="convo-search" class="form-input" value="' + escHtml(_convoQuery) + '" placeholder="Search conversations…" aria-label="Search conversations" oninput="_convoQuery=this.value;renderConversations()"></div>' +
      '<div class="segmented" id="conversations-segments" role="group" aria-label="Filter conversations">' + segHtml + '</div>' +
      offersPill +
    '</div>' + renderAcceptedOffersDrawer()
  );
  if (el.nodeType === 1) {
    if (!document.getElementById('conversations-toolbar') || !document.getElementById('conversations-body')) {
      el.innerHTML =
        '<div id="conversations-toolbar" class="toolbar">' +
          '<div class="search"><svg class="icon" aria-hidden="true"><use href="#i-discover"/></svg>' +
            '<input type="search" id="convo-search" class="form-input" value="' + escHtml(_convoQuery) + '" placeholder="Search conversations…" aria-label="Search conversations" oninput="_convoQuery=this.value;renderConversations()"></div>' +
          '<div class="segmented" id="conversations-segments" role="group" aria-label="Filter conversations"></div>' +
          '<span id="conversations-offers-wrap"></span>' +
        '</div>' +
        '<div id="conversations-offers-drawer"></div>' +
        '<div id="conversations-body"></div>';
    }
    const cSearchEl = document.getElementById('convo-search');
    if (cSearchEl && document.activeElement !== cSearchEl && cSearchEl.value !== _convoQuery) {
      cSearchEl.value = _convoQuery;
    }
    const cSegEl = document.getElementById('conversations-segments');
    if (cSegEl) cSegEl.innerHTML = segHtml;
    const cPillWrap = document.getElementById('conversations-offers-wrap');
    if (cPillWrap) cPillWrap.innerHTML = offersPill;
    const cOffersEl = document.getElementById('conversations-offers-drawer');
    if (cOffersEl) cOffersEl.innerHTML = renderAcceptedOffersDrawer();
    cBodyEl = document.getElementById('conversations-body') || el;
  }
  const rank = c => c.status === 'needs_human' ? 0 : c.draft ? 1 : 2;
  const q = _convoQuery.trim().toLowerCase();
  const matchQ = c => !q || [c.first_name, c.last_name, c.company, c.prospect_email, c.status, c.intent].join(' ').toLowerCase().includes(q);
  const shown = _convos.filter(c => filter[2](c) && matchQ(c)).map((c, i) => [c, i])
    .sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(x => x[0]);
  if (!shown.length) {
    cBodyEl.innerHTML = barPrefix + '<div class="card">' + emptyState(icon('check'), 'Nothing here',
      'No conversation matches this filter.') + '</div>';
    return;
  }
  const active = shown.find(c => c.id === _convoSelectedId) || shown[0];
  _convoSelectedId = active.id;
  if (active.prospect_id) hydrateConvoProspect(active.prospect_id);
  const railHtml = shown.map(c => {
    const name = [c.first_name, c.last_name].filter(Boolean).join(' ') || c.company || c.prospect_email || 'Unknown';
    const lastMsg = (c.thread && c.thread.length) ? c.thread[c.thread.length - 1].content : (c.draft ? c.draft.body : c.company || '');
    return '<button type="button" class="unibox-row' + (c.id === active.id ? ' active' : '') + '" onclick="selectConvo(' + jsq(c.id) + ')">' +
      '<span class="avatar">' + initials(c.first_name, c.last_name) + '</span>' +
      '<div class="unibox-row-body">' +
        '<div class="unibox-row-top"><span class="unibox-row-name">' + escHtml(name) + '</span>' +
          '<span class="unibox-row-time">' + relTime(c.updated_at) + '</span></div>' +
        '<div class="unibox-row-sub">' + escHtml(c.company || c.prospect_email || '') + '</div>' +
        '<div class="unibox-row-sub">' + escHtml(String(lastMsg || '').slice(0, 72)) + '</div>' +
        '<div class="unibox-row-tags">' + badge(c.status) + (c.draft ? '<span class="tag accent">Draft ready</span>' : '') + '</div>' +
      '</div></button>';
  }).join('');
  cBodyEl.innerHTML = barPrefix + '<div class="unibox unibox-3pane">' +
    '<div class="unibox-rail"><div class="unibox-list">' + railHtml + '</div></div>' +
    '<div class="unibox-main">' + convoCard(active) + '</div>' +
    renderConvoContext(active) +
    '</div>';
}

function renderConvoContext(c) {
  if (!c) return '';
  const name = [c.first_name, c.last_name].filter(Boolean).join(' ') || c.company || 'Lead Context';
  const curStatus = c.prospect_status || (c.status === 'awaiting_reply' ? 'contacted' : 'replied');
  const cached = (c.prospect_id && _convoProspectCache[c.prospect_id]) || null;
  const p = (cached && cached.prospect) ? cached.prospect : {};
  const notesCount = (cached && Array.isArray(cached.notes)) ? cached.notes.length : 0;
  const openTasksCount = (cached && Array.isArray(cached.tasks)) ? cached.tasks.filter(t => t.status !== 'done').length : 0;
  const isRealConvo = c.id && !String(c.id).startsWith('awaiting-');
  const stageLabel = own(STAGE_LABELS, c.stage) || (c.stage ? String(c.stage).replace(/_/g, ' ') : (c.status === 'awaiting_reply' ? 'Outreach' : 'Engaged'));
  const stageOpts = [
    ['new', 'New'], ['queued', 'Queued'], ['contacted', 'Contacted'], ['replied', 'Replied'],
    ['accepted_offer', 'Accepted offer'], ['interested', 'Interested'], ['meeting', 'Meeting Booked'],
    ['lost', 'Lost'], ['closed', 'Closed'], ['opted_out', 'Opted out'],
  ];
  return '<aside class="unibox-ctx" id="unibox-ctx-panel" aria-label="Lead and deal details">' +
    '<div class="unibox-ctx-title">Lead &amp; Deal CRM</div>' +
    '<div class="unibox-ctx-row"><span class="unibox-ctx-lbl">Prospect</span><b>' + escHtml(name) + '</b></div>' +
    (c.company ? '<div class="unibox-ctx-row"><span class="unibox-ctx-lbl">Company</span><span>' + escHtml(c.company) + '</span></div>' : '') +
    (c.prospect_email ? '<div class="unibox-ctx-row"><span class="unibox-ctx-lbl">Email</span><span class="mono" style="font-size:12px;word-break:break-all">' + escHtml(c.prospect_email) + '</span></div>' : '') +
    (c.intent ? '<div class="unibox-ctx-row"><span class="unibox-ctx-lbl">Detected Intent</span><div>' + badge(c.intent) + '</div></div>' : '') +
    '<div class="unibox-ctx-row"><span class="unibox-ctx-lbl">Conversation Stage</span>' +
      '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">' +
        '<span class="tag">' + escHtml(stageLabel) + '</span>' +
        (isRealConvo && curStatus !== 'opted_out'
          ? '<select class="form-input" id="ctx-convo-status" aria-label="Conversation status" style="width:auto;height:28px;font-size:12px" onchange="setConvoStatus(' + jsq(c.id) + ', this.value)">' +
              '<option value="open"' + (c.status !== 'closed' ? ' selected' : '') + '>Open (AI Active)</option>' +
              '<option value="closed"' + (c.status === 'closed' ? ' selected' : '') + '>Closed</option>' +
            '</select>'
          : '') +
      '</div></div>' +
    (c.prospect_id
      ? '<div class="unibox-ctx-row"><label class="unibox-ctx-lbl" for="ctx-lead-stage">Pipeline Stage</label>' +
          '<select class="form-input" id="ctx-lead-stage" style="height:30px;font-size:12px" ' +
            (curStatus === 'opted_out' ? 'disabled ' : '') +
            'onchange="updateConvoLeadStage(' + jsq(c.prospect_id) + ', this.value)">' +
            stageOpts.map(([v, l]) =>
              '<option value="' + v + '"' + (curStatus === v ? ' selected' : '') + '>' + l + '</option>'
            ).join('') +
          '</select></div>' +
        '<div class="unibox-ctx-grid unibox-ctx-divider">' +
          '<div class="unibox-ctx-row"><label class="unibox-ctx-lbl" for="ctx-deal-value">Deal Value ($USD)</label>' +
            '<input type="number" min="0" step="100" class="form-input" id="ctx-deal-value" style="height:30px;font-size:12px" value="' + (p.deal_value ? Number(p.deal_value) : '') + '" placeholder="0"></div>' +
          '<div class="unibox-ctx-row"><label class="unibox-ctx-lbl" for="ctx-owner">Deal Owner</label>' +
            '<input type="text" class="form-input" id="ctx-owner" style="height:30px;font-size:12px" value="' + escHtml(p.owner || '') + '" placeholder="e.g. Ali"></div>' +
          '<div class="unibox-ctx-row"><label class="unibox-ctx-lbl" for="ctx-lead-quality">Lead Grade</label>' +
            '<select class="form-input" id="ctx-lead-quality" style="height:30px;font-size:12px">' +
              [['', 'Auto'], ['A', 'Grade A'], ['B', 'Grade B'], ['C', 'Grade C'], ['D', 'Grade D']].map(([gv, gl]) =>
                '<option value="' + gv + '"' + (String(p.lead_quality || '').toUpperCase() === gv ? ' selected' : '') + '>' + gl + '</option>'
              ).join('') +
            '</select></div>' +
          '<button type="button" class="btn btn-secondary btn-sm" onclick="saveConvoCrmFields(' + jsq(c.prospect_id) + ', this)">Save Deal Fields</button>' +
        '</div>' +
        '<div class="unibox-ctx-grid unibox-ctx-divider">' +
          '<div class="unibox-ctx-row"><label class="unibox-ctx-lbl" for="ctx-note-input">Quick CRM Note (' + notesCount + ')</label>' +
            '<div class="with-btn">' +
              '<input type="text" class="form-input" id="ctx-note-input" style="height:30px;font-size:12px" placeholder="Log call or context…">' +
              '<button type="button" class="btn btn-secondary btn-sm" onclick="addConvoQuickNote(' + jsq(c.prospect_id) + ', this)">Log</button>' +
            '</div></div>' +
          '<div class="unibox-ctx-row"><label class="unibox-ctx-lbl" for="ctx-task-input">Quick Follow-Up Task (' + openTasksCount + ' open)</label>' +
            '<input type="text" class="form-input" id="ctx-task-input" style="height:30px;font-size:12px" placeholder="Next action…">' +
            '<div class="with-btn" style="margin-top:4px">' +
              '<input type="date" class="form-input" id="ctx-task-due" aria-label="Quick task due date" style="height:30px;font-size:12px">' +
              '<button type="button" class="btn btn-secondary btn-sm" onclick="addConvoQuickTask(' + jsq(c.prospect_id) + ', this)">Add Task</button>' +
            '</div></div>' +
        '</div>'
      : '') +
    '<div class="unibox-ctx-actions unibox-ctx-divider">' +
      (c.prospect_id && curStatus !== 'interested' && curStatus !== 'opted_out'
        ? '<button type="button" class="btn btn-primary btn-sm" onclick="updateConvoLeadStage(' + jsq(c.prospect_id) + ',\'interested\')">Mark Interested</button>'
        : '') +
      (c.prospect_id
        ? '<button type="button" class="btn btn-secondary btn-sm" onclick="openContactDetailModal(' + jsq(c.prospect_id) + ')">Edit Full Profile</button>'
        : '') +
    '</div>' +
  '</aside>';
}

async function saveConvoCrmFields(prospectId, btn) {
  if (!prospectId) return;
  const cached = (_convoProspectCache[prospectId] && _convoProspectCache[prospectId].prospect) || {};
  const dvRaw = (document.getElementById('ctx-deal-value')?.value || '').trim();
  const owner = (document.getElementById('ctx-owner')?.value || '').trim();
  const lead_quality = (document.getElementById('ctx-lead-quality')?.value || '').trim();
  const email = cached.email || ((_convos || []).find(x => x.prospect_id === prospectId)?.prospect_email) || '';
  if (!email) { showToast('Prospect email missing — edit full profile instead.', 'error'); return; }
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/prospects/' + encodeURIComponent(prospectId), {
      method: 'PATCH',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        email,
        deal_value: dvRaw ? Number(dvRaw) : 0,
        owner,
        lead_quality,
      }),
    });
    if (res && res.success) {
      delete _convoProspectCache[prospectId];
      showToast('Saved CRM deal fields.', 'success');
      hydrateConvoProspect(prospectId);
    } else {
      showToast(failMsg(res, 'Could not update CRM fields.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function addConvoQuickNote(prospectId, btn) {
  const inp = document.getElementById('ctx-note-input');
  const content = ((inp && inp.value) || '').trim();
  if (!prospectId || !content) { showToast('Enter a note first.', 'error'); return; }
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/lms/leads/' + encodeURIComponent(prospectId) + '/notes', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ content, kind: 'note' }),
    });
    if (res && res.success) {
      if (inp) inp.value = '';
      delete _convoProspectCache[prospectId];
      showToast('CRM note logged.', 'success');
      hydrateConvoProspect(prospectId);
    } else {
      showToast(failMsg(res, 'Could not log note.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function addConvoQuickTask(prospectId, btn) {
  const inp = document.getElementById('ctx-task-input');
  const dueEl = document.getElementById('ctx-task-due');
  const title = ((inp && inp.value) || '').trim();
  const due_at = ((dueEl && dueEl.value) || '').trim();
  if (!prospectId || !title) { showToast('Enter a task title first.', 'error'); return; }
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/lms/leads/' + encodeURIComponent(prospectId) + '/tasks', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ title, due_at, priority: 'medium' }),
    });
    if (res && res.success) {
      if (inp) inp.value = '';
      delete _convoProspectCache[prospectId];
      showToast('Follow-up task added.', 'success');
      hydrateConvoProspect(prospectId);
    } else {
      showToast(failMsg(res, 'Could not add task.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function updateConvoLeadStage(prospectId, status) {
  const res = await api('/api/prospects/' + encodeURIComponent(prospectId), {
    method: 'PATCH',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({ status }),
  });
  if (res && res.success) {
    delete _convoProspectCache[prospectId];
    showToast('Deal stage updated to ' + status.replace('_', ' ') + '.', 'success');
    await Promise.all([loadConversations(), loadToday()]);
  } else {
    showToast(failMsg(res, 'Could not update lead stage.'), 'error');
  }
}

function convoCard(c) {
  const items = (c.emails || []).map(e => ({ts: e.sent_at, email: e}))
    .concat((c.thread || []).map(m => ({ts: m.timestamp, msg: m})))
    .map(it => ({...it, key: +parseTs(it.ts)}))
    // An item with no time goes last instead of scrambling the order.
    .sort((a, b) => (isNaN(a.key) ? Infinity : a.key) - (isNaN(b.key) ? Infinity : b.key) || 0);
  const first = c.first_name || 'Them';
  const thread = items.map(it => {
    if (it.email) {
      return '<div class="thread-email"><div class="te-head">' + icon('campaigns') +
        '<b>Email ' + escHtml(String(it.email.step)) + '</b><span>' + escHtml(it.email.subject) + '</span>' +
        '<span class="te-when">' + relTime(it.email.sent_at) + '</span></div>' +
        '<div class="te-body">' + escHtml(it.email.body) + '</div></div>';
    }
    const m = it.msg, sent = m.sender !== 'prospect';  // 'harvey' (the old name) is ours too
    return '<div class="thread-msg ' + (sent ? 'sent' : 'received') + '"><div class="sender">' +
      (sent ? 'LeadGen' : escHtml(first)) + ' &middot; ' + relTime(m.timestamp) + '</div>' +
      escHtml(m.content) + '</div>';
  }).join('');
  const draft = c.draft
    ? '<div class="thread-draft"><div class="sender">' + icon('pen') + 'LeadGen drafted a reply · waiting for you</div>' +
      '<div class="td-body">' + escHtml(c.draft.body) + '</div>' +
      '<button class="btn btn-primary btn-sm" onclick="goTab(\'outbox\')">Review in Outbox' + icon('arrow') + '</button></div>'
    : '';
  const name = [c.first_name, c.last_name].filter(Boolean).join(' ') || c.company || 'Unknown';
  const stage = own(STAGE_LABELS, c.stage) ? '<span class="tag">' + STAGE_LABELS[c.stage] + '</span>' : '';
  return '<div class="convo-card"><div class="convo-head">' +
    '<span class="avatar">' + initials(c.first_name, c.last_name) + '</span>' +
    '<div><h3>' + escHtml(name) + '</h3><div class="sub">' +
      escHtml([c.company, c.prospect_email].filter(Boolean).join(' · ')) + ' · ' + relTime(c.updated_at) + '</div></div>' +
    // An escalation's intent badge says the same as its status: show one.
    '<div class="tags">' + (c.intent && !(c.status === 'needs_human' && c.intent === 'escalate') ? badge(c.intent) : '') +
      stage + badge(c.status) + '</div></div>' +
    '<div class="thread">' + (thread || '<p class="muted" style="font-size:13px">No messages in this thread yet.</p>') +
    draft + '</div>' + convoActions(c) + '</div>';
}

let _convoSlots = {};

// LeadGen answers new replies only on open conversations: an escalated one
// waits for you to reply yourself, then close it or hand it back.
function convoActions(c) {
  const canReply = c.prospect_status !== 'opted_out';
  const canBook = (c.status === 'open' || c.status === 'awaiting_reply' || c.status === 'needs_human') && canReply;
  const replyBtn = canReply
    ? '<button class="btn btn-primary btn-sm" onclick="toggleConvoReply(' + jsq(c.id) + ')">Reply</button>'
    : '';
  const bookBtn = canBook
    ? '<button class="btn btn-secondary btn-sm" onclick="toggleConvoBooking(' + jsq(c.id) + ')">Book Meeting</button>'
    : '';
  const contactBtn = c.prospect_id
    ? '<button class="btn btn-ghost btn-sm" onclick="openContactDetailModal(' + jsq(c.prospect_id) + ')">View Contact</button>'
    : '';
  const replyPanel = canReply
    ? '<div id="convo-reply-' + escHtml(c.id) + '" class="convo-reply-panel" style="display:none">' +
        '<textarea id="convo-reply-text-' + escHtml(c.id) + '" class="form-input" rows="3" ' +
          'placeholder="Write your reply to stage in Outbox, or type guidance and click AI Draft Reply..."></textarea>' +
        '<div class="convo-reply-actions">' +
          '<button class="btn btn-primary btn-sm" onclick="submitConvoReply(' + jsq(c.id) + ',\'queue\',this)">Stage Reply to Outbox</button>' +
          '<button class="btn btn-secondary btn-sm" onclick="submitConvoReply(' + jsq(c.id) + ',\'ai_draft\',this)">AI Draft Reply</button>' +
          (typeof _templates !== 'undefined' && _templates.length && typeof templatePickerOptions === 'function'
            ? '<select class="form-input tpl-picker" aria-label="Insert reply template" onchange="insertTemplateIntoConvo(' + jsq(c.id) + ',this)">' +
                templatePickerOptions('Insert template…') + '</select>'
            : '') +
          '<button class="btn btn-ghost btn-sm" onclick="toggleConvoReply(' + jsq(c.id) + ')">Cancel</button>' +
        '</div>' +
      '</div>'
    : '';
  const bookPanel = canBook
    ? '<div id="convo-book-' + escHtml(c.id) + '" class="convo-book-panel" style="display:none"></div>'
    : '';
  if (c.status === 'needs_human' && c.prospect_status === 'opted_out') {
    // A complaint or legal threat from someone who opted out: handing it
    // back wouldn't help, LeadGen never answers them.
    return '<div class="convo-actions"><span class="muted">' + icon('alert') +
      'Opted out, and LeadGen handed this to you. Reply from your inbox if you need to, then:</span>' +
      '<button class="btn btn-secondary btn-sm" onclick="setConvoStatus(' + jsq(c.id) + ',\'closed\')">Close</button>' +
      '<button class="btn btn-secondary btn-sm" onclick="showOptOut(' + jsq(c.prospect_id) + ',' + jsq(c.prospect_email) +
      ')">Why opted out?</button></div>';
  }
  if (c.status === 'needs_human') {
    return '<div class="convo-actions"><span class="muted">' + icon('alert') +
      'LeadGen handed this to you. Stage a reply below or handle directly:</span>' +
      replyBtn + bookBtn + contactBtn +
      '<button class="btn btn-secondary btn-sm" onclick="setConvoStatus(' + jsq(c.id) + ',\'open\')">Hand back to LeadGen</button>' +
      '<button class="btn btn-secondary btn-sm" onclick="setConvoStatus(' + jsq(c.id) + ',\'closed\')">Close</button></div>' +
      replyPanel + bookPanel;
  }
  if (c.status === 'open') {
    return '<div class="convo-actions">' + replyBtn + bookBtn + contactBtn + '<button class="btn btn-ghost btn-sm" onclick="setConvoStatus(' +
      jsq(c.id) + ',\'closed\')">Close conversation</button></div>' + replyPanel + bookPanel;
  }
  if (c.status === 'awaiting_reply' && canBook) {
    return '<div class="convo-actions">' + replyBtn + bookBtn + contactBtn + '</div>' + replyPanel + bookPanel;
  }
  if (c.status === 'closed' && c.prospect_status === 'opted_out') {
    // Reopening wouldn't help: LeadGen never answers someone who opted out.
    return '<div class="convo-actions"><span class="muted">' + icon('alert') + 'Opted out. LeadGen won’t write to them.</span>' +
      '<button class="btn btn-secondary btn-sm" onclick="showOptOut(' + jsq(c.prospect_id) + ',' + jsq(c.prospect_email) +
      ')">Why opted out?</button></div>';
  }
  if (c.status === 'closed') {
    return '<div class="convo-actions">' + replyBtn + contactBtn + '<button class="btn btn-ghost btn-sm" onclick="setConvoStatus(' +
      jsq(c.id) + ',\'open\')">Reopen</button></div>' + replyPanel;
  }
  return replyBtn ? '<div class="convo-actions">' + replyBtn + '</div>' + replyPanel : '';
}

function toggleConvoReply(convoId) {
  const panel = document.getElementById('convo-reply-' + convoId);
  if (!panel) return;
  const open = panel.style.display !== 'none';
  panel.style.display = open ? 'none' : 'block';
  if (!open) {
    const ta = document.getElementById('convo-reply-text-' + convoId);
    if (ta) ta.focus();
  }
}

async function submitConvoReply(convoId, mode, btn) {
  const ta = document.getElementById('convo-reply-text-' + convoId);
  const text = (ta?.value || '').trim();
  if (mode === 'queue' && !text) {
    showToast('Write a reply message first (or click AI Draft Reply).', 'error');
    return;
  }
  if (btn) btn.disabled = true;
  try {
    const payload = mode === 'ai_draft'
      ? {mode: 'ai_draft', instruction: text}
      : {mode: 'queue', body: text};
    const res = await api('/api/conversations/' + encodeURIComponent(convoId) + '/reply', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload),
    });
    if (res && res.success) {
      if (ta) ta.value = '';
      showToast(mode === 'ai_draft'
        ? 'AI reply drafted and staged in Outbox for review.'
        : 'Reply staged in Outbox for review.', 'success');
      await Promise.all([loadConversations(), loadOutbox()]);
    } else {
      showToast(failMsg(res, 'Could not stage reply.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function toggleConvoBooking(convoId) {
  const panel = document.getElementById('convo-book-' + convoId);
  if (!panel) return;
  if (panel.dataset.open === '1') {
    panel.style.display = 'none';
    panel.dataset.open = '0';
    return;
  }
  panel.style.display = 'block';
  panel.dataset.open = '1';
  panel.innerHTML = '<div class="hint">Loading available calendar slots…</div>';
  const data = await api('/api/calendar/slots?days=5');
  if (!data) {
    panel.innerHTML = '<div class="hint">Could not load calendar slots.</div>';
    return;
  }
  if (!data.configured) {
    panel.innerHTML = '<div class="hint">Calendar not configured. <a href="#" onclick="goTab(\'settings\');return false">Configure Cal.com or Google Calendar in Settings</a></div>';
    return;
  }
  const slots = data.slots || [];
  _convoSlots[convoId] = slots;
  if (!slots.length) {
    panel.innerHTML = '<div class="hint">No open slots found in the next 5 days.</div>';
    return;
  }
  panel.innerHTML = '<div class="convo-book-head"><span>Select a slot (' + escHtml(data.provider || 'calendar') + '):</span></div>' +
    '<div class="convo-slot-grid">' +
    slots.slice(0, 12).map((s, idx) =>
      '<button class="btn btn-secondary btn-sm convo-slot-btn" onclick="confirmBookSlot(' + jsq(convoId) + ',' + idx + ',this)">' +
      '<span>' + formatDate(s.start) + '</span> <span class="mini t-good">Confirm Book</span></button>'
    ).join('') + '</div>';
}

async function confirmBookSlot(convoId, idx, btn) {
  const convo = _convos.find(x => x.id === convoId);
  const slot = (_convoSlots[convoId] || [])[idx];
  if (!convo || !slot) return;
  if (btn) { btn.disabled = true; btn.textContent = 'Booking…'; }
  try {
    const res = await api('/api/calendar/book', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        conversation_id: convo.id,
        prospect_id: convo.prospect_id || '',
        prospect_email: convo.prospect_email || '',
        prospect_name: [convo.first_name, convo.last_name].filter(Boolean).join(' '),
        slot: slot,
        notes: 'Booked from LeadGen dashboard',
      }),
    });
    if (res && res.success) {
      showToast('Meeting booked!', 'success');
      loadConversations();
      loadToday();
    } else {
      showToast(failMsg(res, 'Could not book meeting.'), 'error');
      if (btn) { btn.disabled = false; btn.textContent = 'Confirm Book'; }
    }
  } catch (err) {
    showToast('Could not book meeting.', 'error');
    if (btn) { btn.disabled = false; btn.textContent = 'Confirm Book'; }
  }
}

async function setConvoStatus(id, status) {
  const data = await api('/api/conversations/' + encodeURIComponent(id) + '/status', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({status: status}),
  });
  if (data && data.success) showToast(status === 'open' ? 'Open again. LeadGen will answer the next reply.' : 'Closed. A new reply starts a new conversation.', 'success');
  else showToast(failMsg(data, 'Could not update that conversation.'), 'error');
  loadConversations();
  loadToday();
}

// ── Inboxes: the main mailbox and the extra ones you connected ──

const INBOX_STATE = {
  sending: ['Active', 't-good'],
  paused: ['Paused', 't-waiting'],
  not_connected: ['Not connected', 't-bad'],
};
const INBOX_KINDS = {
  gmail: ['Gmail', 'Google Workspace or Gmail. Sign in with Google in your browser.'],
  microsoft: ['Microsoft 365', 'Outlook or Microsoft 365. Sign in with Microsoft in your browser.'],
  smtp: ['Other (SMTP)', 'Any other email host, with its SMTP server and password.'],
};
let _inboxes = null;
let _inboxPoll = null;

function inboxBadge(ib) {
  const [label, tone] = INBOX_STATE[ib.state] || [ib.state, 't-idle'];
  return '<span class="badge ' + tone + '">' + escHtml(label) + '</span>';
}

function inboxMeter(ib) {
  const cap = Math.max(1, Number(ib.cold_cap) || 0);
  const sent = Number(ib.cold_sent_today) || 0;
  const pct = Math.min(100, Math.round(sent / cap * 100));
  return '<div class="inbox-meter"><div class="line"><span>Cold emails today</span><span>' +
    sent + ' / ' + Number(ib.cold_cap) + '</span></div>' +
    '<div class="progress-bar"><div class="progress-fill ' + (pct >= 100 ? 'yellow' : 'green') +
    '" style="width:' + pct + '%"></div></div></div>';
}

function inboxDate(iso) {
  if (!iso) return '';
  const d = new Date(iso.length === 10 ? iso + 'T00:00:00' : iso);
  return isNaN(d) ? iso : d.toLocaleDateString(undefined, {month: 'short', day: 'numeric', year: 'numeric'});
}

let _domainHealthResult = null;
let _domainHealthInput = '';
let _domainAuditMap = {};

function renderDomainHealthCard(defaultDomain) {
  const host = document.getElementById('domain-health-card');
  if (!host) return;
  const domVal = _domainHealthInput || defaultDomain || '';
  const r = _domainHealthResult;
  const tone = !r ? '' : (r.score >= 80 && r.ready_for_cold_email ? 'good' : r.score >= 60 ? 'wait' : 'bad');
  const uniqueDomains = [...new Set(
    ((_inboxes && _inboxes.inboxes) || [])
      .map(ib => String(ib.address || '').split('@')[1] || '')
      .map(d => d.trim().toLowerCase())
      .filter(Boolean)
  )];
  let body = '<div class="health-audit-card">' +
    '<div class="health-audit-head">' +
      '<div>' +
        '<div style="font-weight:600;font-size:14px">Deliverability &amp; DNSBL Health Audit</div>' +
        '<div class="muted" style="font-size:12.5px;margin-top:2px">' +
          (r ? escHtml(r.summary || '') : 'Verify MX, SPF, DKIM, DMARC, DNSBL blocklists &amp; domain age across all sender domains.') +
        '</div>' +
      '</div>' +
      '<form class="health-audit-form" onsubmit="event.preventDefault();runDomainHealthAudit(document.getElementById(\'dh-audit-btn\'))">' +
        (r ? '<span class="health-score-pill ' + tone + '">' + r.score + '/100 · Grade ' + escHtml(r.grade || 'C') + '</span>' : '') +
        '<input type="text" class="form-input" id="dh-domain-input" aria-label="Sending domain" placeholder="sender-domain.com" value="' + escHtml(domVal) + '" ' +
          'style="width:190px;height:34px;font-size:13px" oninput="_domainHealthInput=this.value">' +
        '<button type="submit" class="btn btn-secondary btn-sm" id="dh-audit-btn">Run DNS Audit</button>' +
        '<button type="button" class="btn btn-secondary btn-sm" id="dh-audit-all-btn" onclick="auditAllInboxDomains(this)">Audit All Inboxes</button>' +
      '</form>' +
    '</div>' +
    (uniqueDomains.length
      ? '<div class="dh-domain-chips"><span class="apollo-segments-label">Inbox domains:</span>' +
          uniqueDomains.map(dom => {
            const da = _domainAuditMap[dom];
            const tag = da ? ' · ' + escHtml(da.grade || '') + ' (' + Number(da.score || 0) + ')' : '';
            return '<button type="button" class="spintax-chip" onclick="_domainHealthInput=' + jsq(dom) + ';renderDomainHealthCard(' + jsq(dom) + ');runDomainHealthAudit(document.getElementById(\'dh-audit-btn\'))">@' + escHtml(dom) + tag + '</button>';
          }).join('') +
        '</div>'
      : '');
  if (r && Array.isArray(r.checks) && r.checks.length) {
    body += '<div class="health-audit-grid">' +
      r.checks.map(c => {
        const badgeCls = c.status === 'ok' ? 't-good' : (c.status === 'warn' ? 't-waiting' : (c.status === 'fail' ? 't-bad' : 't-muted'));
        return '<div class="health-check-item">' +
          '<div class="health-check-top"><span>' + escHtml(c.name) + '</span>' +
            '<span class="badge ' + badgeCls + '">' + escHtml((c.status || 'info').toUpperCase()) + '</span></div>' +
          '<div class="health-check-detail">' + escHtml(c.detail || '') + '</div>' +
        '</div>';
      }).join('') +
    '</div>';
  }
  body += '</div>';
  host.innerHTML = body;
}

async function auditAllInboxDomains(btn) {
  const orig = btn ? btn.textContent : 'Audit All Inboxes';
  if (btn) { btn.disabled = true; btn.textContent = 'Auditing…'; }
  try {
    const res = await api('/api/deliverability/audit-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    if (res && res.ok) {
      _domainAuditMap = { ..._domainAuditMap, ...(res.domains || {}) };
      const keys = Object.keys(res.domains || {});
      if (keys.length && res.domains[keys[0]]) {
        _domainHealthResult = res.domains[keys[0]];
        if (!_domainHealthInput) _domainHealthInput = keys[0];
      }
      showToast('Audited ' + (res.total || 0) + ' domain(s) · Avg score ' + (res.avg_score || 0) + '/100.', 'success');
      await loadInboxes();
    } else {
      showToast(failMsg(res, 'Batch audit failed.'), 'error');
    }
  } finally {
    const b2 = document.getElementById('dh-audit-all-btn');
    if (b2) { b2.disabled = false; b2.textContent = orig; }
  }
}

async function runDomainHealthAudit(btn) {
  const inp = document.getElementById('dh-domain-input');
  const domain = ((inp && inp.value) || _domainHealthInput || '').trim();
  _domainHealthInput = domain;
  const orig = btn ? btn.textContent : 'Run DNS Audit';
  if (btn) { btn.disabled = true; btn.textContent = 'Checking DNS…'; }
  try {
    const res = await api('/api/deliverability/audit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain }),
    });
    if (res) {
      _domainHealthResult = res;
      if (res.domain) {
        _domainAuditMap[res.domain] = res;
        if (!_domainHealthInput) _domainHealthInput = res.domain;
      }
      renderDomainHealthCard(_domainHealthInput);
    } else {
      showToast('Could not run deliverability audit.', 'error');
    }
  } finally {
    const b2 = document.getElementById('dh-audit-btn');
    if (b2) { b2.disabled = false; b2.textContent = orig; }
  }
}

async function toggleInboxQuick(id, curState, btn) {
  const endpoint = curState === 'paused' ? 'resume' : 'pause';
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/inboxes/' + encodeURIComponent(id) + '/' + endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    if (res && res.ok !== false && !res.error) {
      showToast(endpoint === 'pause' ? 'Inbox paused.' : 'Inbox resumed.', 'success');
      await loadInboxes();
    } else {
      showToast(failMsg(res, 'Could not update inbox state.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function loadInboxes() {
  const el = document.getElementById('inboxes-list');
  const actions = document.getElementById('inboxes-actions');
  const data = await api('/api/inboxes');
  if (!data) { el.innerHTML = offlineState(); return; }
  _inboxes = data;
  const firstAddr = ((data.inboxes || [])[0] && (data.inboxes || [])[0].address) || '';
  const defaultDom = firstAddr.includes('@') ? firstAddr.split('@')[1] : '';
  renderDomainHealthCard(defaultDom);
  if (!data.native) {
    actions.innerHTML = '';
    el.innerHTML = emptyState(icon('inboxes'), 'Instantly sends for you',
      'Sending through several of your own inboxes works with Gmail, Microsoft 365 or SMTP. ' +
      'Set channels.email.provider in workspace config to one of those to use it.');
    return;
  }
  actions.innerHTML = '<button class="btn btn-primary" onclick="openAddInbox()">' + icon('plus') +
    'Add inbox</button>';

  let html = '';
  if (data.provider !== 'smtp') {
    html += '<div class="card" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;border-color:var(--accent-line);">' +
      '<div><b>Quick Demo / Test Mode: Resend SMTP</b>' +
      '<div class="muted" style="font-size:12.5px;margin-top:2px;">Want to test email delivery right now without Google/M365 OAuth? Configure Resend in 1 click on Today or Settings.</div></div>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap;">' +
        '<button type="button" class="btn btn-primary btn-sm" onclick="goTab(\'today\')">Configure Resend on Today</button>' +
        '<button type="button" class="btn btn-secondary btn-sm" onclick="goTab(\'settings\');setTimeout(() => jumpSettings(\'settings-email-providers\'), 120)">Open Settings</button>' +
      '</div></div>';
  }
  if (data.sending_paused) {
    html += '<div class="notice wait"><b>All sending is paused:</b> ' + escHtml(data.sending_paused) +
      '. Resume it on the Outbox tab.</div>';
  }
  const list = data.inboxes || [];
  const sending = list.filter(i => i.state === 'sending');
  const capToday = sending.reduce((n, i) => n + (Number(i.cold_cap) || 0), 0);
  const sentToday = list.reduce((n, i) => n + (Number(i.cold_sent_today) || 0), 0);
  const waiting = list.reduce((n, i) => n + (Number(i.first_emails_waiting) || 0), 0);
  const auditedVals = Object.values(_domainAuditMap).filter(x => x && x.ok);
  const avgDomScore = auditedVals.length
    ? Math.round(auditedVals.reduce((acc, x) => acc + Number(x.score || 0), 0) / auditedVals.length)
    : null;
  html += '<div class="inbox-fleet-kpis">' +
    '<div class="kpi"><div class="kpi-label">Connected Mailboxes</div><div class="kpi-value">' + list.length + '</div><div class="kpi-note">' + sending.length + ' actively sending</div></div>' +
    '<div class="kpi"><div class="kpi-label">Daily Fleet Capacity</div><div class="kpi-value">' + Math.min(capToday || Number(data.max_daily_sends || 0), Number(data.max_daily_sends || capToday || 0)) + '</div><div class="kpi-note">' + sentToday + ' sent today</div></div>' +
    '<div class="kpi"><div class="kpi-label">Sequence Queue</div><div class="kpi-value">' + waiting + '</div><div class="kpi-note">first emails waiting</div></div>' +
    '<div class="kpi"><div class="kpi-label">Domain Health Avg</div><div class="kpi-value' + (avgDomScore === null ? ' muted-text' : '') + '">' + (avgDomScore !== null ? avgDomScore : 'Not audited') + '</div><div class="kpi-note">' + (auditedVals.length ? auditedVals.length + ' domain(s) audited' : 'Click Audit All above') + '</div></div>' +
  '</div>';

  html += '<div class="inbox-list">';
  list.forEach((ib, i) => {
    const letter = (ib.address || '?').charAt(0).toUpperCase();
    const dom = String(ib.address || '').split('@')[1] || '';
    const domAud = dom ? _domainAuditMap[dom.toLowerCase()] : null;
    const domPill = domAud && domAud.ok
      ? ' <span class="badge ' + (domAud.score >= 80 ? 't-good' : (domAud.score >= 60 ? 't-waiting' : 't-bad')) + '">DNS ' + Number(domAud.score) + '</span>'
      : '';
    const sub = [ib.name, ib.main ? 'Main mailbox' : (INBOX_KINDS[ib.provider === 'google' ? 'gmail' : ib.provider] || [ib.provider])[0]]
      .filter(Boolean).join(' · ');
    const toggleBtn = (!ib.main && (ib.state === 'sending' || ib.state === 'paused'))
      ? '<button type="button" class="btn btn-ghost btn-sm" onclick="event.stopPropagation();toggleInboxQuick(' + jsq(ib.id) + ',' + jsq(ib.state) + ',this)">' + (ib.state === 'paused' ? 'Resume' : 'Pause') + '</button>'
      : '';
    html += '<div class="inbox-row-shell">' +
      '<button class="inbox-row" onclick="openInbox(' + i + ')" aria-label="Open ' + escHtml(ib.address || 'main mailbox') + '">' +
        '<span class="inbox-avatar" aria-hidden="true">' + escHtml(letter) + '</span>' +
        '<span class="inbox-who"><div class="addr">' + escHtml(ib.address || '(main mailbox)') + domPill + '</div>' +
        '<div class="sub">' + escHtml(sub) + '</div></span>' +
        inboxBadge(ib) + inboxMeter(ib) +
        '<span class="inbox-waiting"><b>' + Number(ib.first_emails_waiting) + '</b>waiting</span>' +
        icon('chevron', 'chev') + '</button>' +
      (toggleBtn ? '<div class="inbox-quick-actions">' + toggleBtn + '</div>' : '') +
      '</div>';
  });
  html += '</div>';

  if (!data.several) {
    html += '<details class="card inbox-guide-drawer"' + (!list.length ? ' open' : '') + '>' +
      '<summary class="inbox-guide-summary"><span>Why add another inbox?</span><span class="hint">Daily capacity &amp; domain safety</span></summary>' +
      '<div class="inbox-help">' +
      '<div class="inset"><h4>Scale daily capacity</h4><p>Each connected mailbox adds up to ' + Number(data.per_inbox_daily_cap) +
      ' cold emails/day toward your workspace limit of ' + Number(data.max_daily_sends) + ' total daily sends.</p></div>' +
      '<div class="inset"><h4>Protect your main domain</h4><p>Send cold outreach from dedicated secondary domains so deliverability issues never affect everyday company mail.</p></div>' +
      '<div class="inset"><h4>Route per campaign</h4><p>Assign specific sender pools per sequence. Replies automatically route back to the mailbox that started the thread.</p></div>' +
      '</div><div class="btn-group" style="margin-top:12px"><button class="btn btn-secondary btn-sm" onclick="openAddInbox()">' + icon('plus') + 'Add inbox</button></div></details>';
  }
  el.innerHTML = html;
}

// The dialog: one inbox's detail, or adding one.

function inboxDialog(html) {
  const d = document.getElementById('inbox-dialog');
  d.innerHTML = html;
  if (!d.open) d.showModal();
  return d;
}

function closeInboxDialog() {
  if (_inboxPoll) { clearInterval(_inboxPoll); _inboxPoll = null; }
  const d = document.getElementById('inbox-dialog');
  if (d.open) d.close();
}

function inboxDialogHead(title, sub, extra) {
  return '<div class="modal-head"><div><h3 id="inbox-dialog-title">' + title + '</h3>' +
    (sub ? '<div class="sub">' + sub + '</div>' : '') + '</div>' + (extra || '') +
    '<button class="btn btn-ghost btn-sm btn-icon" onclick="closeInboxDialog()" aria-label="Close">' + icon('close') + '</button></div>';
}

function openInbox(i) {
  const ib = (_inboxes && _inboxes.inboxes || [])[i];
  if (!ib) return;
  const campaigns = (_inboxes.campaigns || []);
  const pools = _inboxes.pools || {};
  const using = campaigns.filter(c => (pools[c.id] || []).includes(ib.id));
  const everyInbox = campaigns.filter(c => !pools[c.id]);
  let body = '';
  if (ib.state === 'not_connected') {
    body += '<div class="notice bad"><b>Not connected.</b> ' +
      escHtml(ib.connect_hint || 'LeadGen can\'t sign in to it from this computer. Check the connection to see why, or remove it and add it again.') + '</div>';
  }
  if (ib.paused_reason) {
    body += '<div class="notice wait"><b>Paused:</b> ' + escHtml(ib.paused_reason) + '</div>';
  }
  body += '<div class="modal-stats">' +
    '<div class="inset"><div class="k">Cold today</div><div class="v">' + Number(ib.cold_sent_today) + ' / ' + Number(ib.cold_cap) + '</div></div>' +
    '<div class="inset"><div class="k">First emails waiting</div><div class="v">' + Number(ib.first_emails_waiting) + '</div></div>' +
    '<div class="inset"><div class="k">Warming up since</div><div class="v">' + (ib.warmup_started_at ? escHtml(inboxDate(ib.warmup_started_at)) : '<span class="muted">Established</span>') + '</div></div>' +
    '</div>';
  body += '<div class="modal-section"><h4>Campaigns sending from it</h4>';
  if (!campaigns.length) body += '<p>No campaigns yet.</p>';
  else {
    const names = using.concat(everyInbox).map(c => escHtml(c.name || 'Untitled'));
    const shown = names.slice(0, 6).join(', ') + (names.length > 6 ? ', and ' + (names.length - 6) + ' more' : '');
    body += names.length ? '<p>' + shown + '</p>' : '<p>None. Every campaign has chosen other inboxes.</p>';
    if (everyInbox.length) body += '<p class="form-hint">Campaigns that haven\'t chosen inboxes send from all of them.</p>';
  }
  body += '</div>';

  if (ib.main) {
    const kind = ib.provider === 'gmail' || ib.provider === 'microsoft' ? ib.provider : '';
    if (ib.state === 'not_connected' && kind) {
      const can = (_inboxes.can_connect || {})[kind];
      body = '<div id="main-status"></div>' + (can
        ? '<div class="notice bad"><b>Not connected.</b> Sign in to the mailbox LeadGen sends from.</div>' +
          '<button class="btn btn-primary" id="main-go" onclick="connectMainMailbox(\'' + kind + '\')">Sign in with ' +
          (kind === 'gmail' ? 'Google' : 'Microsoft') + '</button><div style="height:16px"></div>'
        : connectSetupNotice(kind)) + body.replace(/<div class="notice bad"><b>Not connected.<\/b>[\s\S]*?<\/div>/, '');
    }
    body += '<div class="modal-section"><h4>Settings</h4><p>Your main mailbox comes from workspace config: ' +
      'its address is persona.email, its daily cap is channels.email.per_inbox_daily_cap, and pausing it pauses ' +
      'all sending, on the Outbox tab.</p>' +
      (ib.provider === 'smtp'
        ? '<div class="btn-group" style="margin-top:10px"><button class="btn btn-secondary btn-sm" onclick="closeInboxDialog();goTab(\'settings\');setTimeout(()=>jumpSettings(\'settings-email-providers\'),100)">Check / Test SMTP Settings</button></div>'
        : '') +
      '</div>';
    inboxDialog(inboxDialogHead(escHtml(ib.address || 'Main mailbox'), inboxBadge(ib) + ' Main mailbox') +
      '<div class="modal-body">' + body + '</div>');
    return;
  }
  const id = jsq(ib.id);
  body += '<div class="modal-section"><h4>Daily cold-email cap</h4>' +
    '<div class="inline-edit"><input class="form-input" id="ib-cap" type="number" min="1" max="500" inputmode="numeric" aria-label="Daily cold-email cap" placeholder="Default (' +
    Number(_inboxes.per_inbox_daily_cap) + ')" value="' + (ib.cap_is_yours ? Number(ib.cold_cap) : '') + '">' +
    '<button class="btn btn-secondary" onclick="saveInboxCap(' + id + ')">Save</button></div>' +
    '<div class="form-hint">Leave empty for the default. Warming inboxes start lower on their own.</div></div>';
  body += '<div class="modal-section"><h4>Sender name</h4>' +
    '<div class="inline-edit"><input class="form-input" id="ib-name" maxlength="100" aria-label="Sender display name" placeholder="Your persona name" value="' + escHtml(ib.name || '') + '">' +
    '<button class="btn btn-secondary" onclick="saveInboxName(' + id + ')">Save</button></div>' +
    '<div class="form-hint">The name people see in From.</div></div>';
  body += '<div class="modal-section"><h4>Remove this inbox</h4><p>LeadGen stops sending from it, and threads it started end. Its sign-in stays in your keychain.</p>' +
    '<div class="inline-edit" style="margin-top:8px"><input class="form-input" id="ib-confirm" aria-label="Confirm inbox address to remove" placeholder="Type ' + escHtml(ib.address) + ' to confirm">' +
    '<button class="btn btn-danger" onclick="removeInbox(' + id + ')">Remove</button></div></div>';

  const pauseBtn = ib.paused_reason
    ? '<button class="btn btn-primary" onclick="inboxAction(' + id + ',\'resume\')">Resume sending</button>'
    : '<button class="btn btn-secondary" onclick="inboxAction(' + id + ',\'pause\')"' + (ib.state === 'not_connected' ? ' disabled' : '') + '>Pause</button>';
  inboxDialog(inboxDialogHead(escHtml(ib.address), inboxBadge(ib) + ' ' + escHtml(ib.name || '')) +
    '<div class="modal-body">' + body + '</div>' +
    '<div class="modal-foot"><button class="btn btn-ghost" onclick="testInbox(' + id + ')">Check connection</button>' + pauseBtn + '</div>');
}

async function inboxPost(path, body, done, keepOpen) {
  const r = await api(path, {method: 'POST', headers: {'Content-Type': 'application/json'},
                             body: JSON.stringify(body || {})});
  if (r && r.success) {
    if (done) showToast(done, 'success');
    if (!keepOpen) closeInboxDialog();
    loadInboxes();
  } else showToast((r && r.message) || 'That didn\'t work.', 'error');
  return r;
}

function inboxAction(id, action) {
  inboxPost('/api/inboxes/' + encodeURIComponent(id) + '/' + action, {},
            action === 'pause' ? 'Inbox paused' : 'Inbox sends again');
}

function saveInboxCap(id) {
  const v = document.getElementById('ib-cap').value.trim();
  inboxPost('/api/inboxes/' + encodeURIComponent(id) + '/cap', {cap: v === '' ? null : Number(v)}, 'Cap saved');
}

function saveInboxName(id) {
  inboxPost('/api/inboxes/' + encodeURIComponent(id) + '/name',
            {name: document.getElementById('ib-name').value.trim()}, 'Name saved');
}

function removeInbox(id) {
  inboxPost('/api/inboxes/' + encodeURIComponent(id) + '/remove',
            {confirm: document.getElementById('ib-confirm').value.trim().toLowerCase()}, 'Inbox removed');
}

async function testInbox(id) {
  showToast('Checking the connection...', 'info');
  const r = await api('/api/inboxes/' + encodeURIComponent(id) + '/test', {method: 'POST'});
  if (r && r.success) showToast(r.detail || (r.ok ? 'Connected' : 'Not connected'), r.ok ? 'success' : 'error');
  else showToast((r && r.message) || 'Couldn\'t check it.', 'error');
}

// Adding an inbox

let _addKind = 'gmail';

function openAddInbox(kind) {
  if (kind) _addKind = kind;
  const can = (_inboxes && _inboxes.can_connect) || {};
  const picks = Object.keys(INBOX_KINDS).map(k =>
    '<button class="provider-pick' + (k === _addKind ? ' on' : '') + '" onclick="openAddInbox(\'' + k + '\')" aria-pressed="' + (k === _addKind) + '">' +
    '<b>' + INBOX_KINDS[k][0] + '</b><span>' + INBOX_KINDS[k][1] + '</span></button>').join('');
  let form = '<div class="form-group"><label class="form-label" for="add-address">Email address</label>' +
    '<input class="form-input" id="add-address" type="email" autocomplete="off" placeholder="you@yourdomain.com" oninput="updateAddCommand()"></div>' +
    '<div class="form-row"><div class="form-group"><label class="form-label" for="add-name">Sender name <span class="optional-tag">optional</span></label>' +
    '<input class="form-input" id="add-name" maxlength="100" placeholder="Your persona name"></div>' +
    '<div class="form-group"><label class="form-label" for="add-warmup">Warming up since <span class="optional-tag">optional</span></label>' +
    '<input class="form-input" id="add-warmup" type="date"></div></div>' +
    '<div class="form-hint" style="margin:-8px 0 16px">Leave the date empty if this inbox has been sending normally for a while.</div>';
  let note = '';
  const isCloudMode = (_cloudAuthState && _cloudAuthState.mode === 'cloud') ||
    (typeof document !== 'undefined' && document.body && document.body.dataset && document.body.dataset.cloudMode === '1');
  if (_addKind === 'smtp') {
    form += '<div class="form-row"><div class="form-group"><label class="form-label" for="add-host">SMTP server</label>' +
      '<input class="form-input" id="add-host" placeholder="smtp.yourhost.com"></div>' +
      '<div class="form-group" style="max-width:110px"><label class="form-label" for="add-port">Port</label>' +
      '<input class="form-input" id="add-port" type="number" value="587"></div></div>' +
      '<div class="form-group"><label class="form-label" for="add-password">Password or app password</label>' +
      '<input class="form-input" id="add-password" type="password" autocomplete="new-password"></div>' +
      '<details class="more-fields"><summary>Username and IMAP (for reading replies)</summary>' +
      '<div class="form-group"><label class="form-label" for="add-user">Username</label><input class="form-input" id="add-user" placeholder="Same as the address"></div>' +
      '<div class="form-row"><div class="form-group"><label class="form-label" for="add-imap">IMAP server</label><input class="form-input" id="add-imap" placeholder="Same as the SMTP server"></div>' +
      '<div class="form-group" style="max-width:110px"><label class="form-label" for="add-imap-port">Port</label><input class="form-input" id="add-imap-port" type="number" value="993"></div></div></details>';
    note = '<p class="form-hint">' + (isCloudMode
      ? 'Credentials are encrypted in your LeadGen cloud vault. LeadGen never shows passwords again.'
      : 'The password goes straight to your system keychain. LeadGen never shows it again.') + '</p>';
  } else if (!can[_addKind]) {
    note = connectSetupNotice(_addKind);
  } else {
    note = '<p class="form-hint">A ' + INBOX_KINDS[_addKind][0] + ' sign-in opens in the browser' +
      (isCloudMode ? ' to authorize OAuth access for the address above.' : ' on the computer running LeadGen. Sign in as the address above.') + '</p>';
  }
  if (!isCloudMode) {
    note += '<div class="modal-section"><h4>Or from your terminal</h4><div class="cmd-copy"><code id="add-cmd"></code>' +
      '<button class="btn btn-secondary btn-sm" onclick="copyAddCommand()">Copy</button></div></div>';
  }
  const disabled = _addKind !== 'smtp' && !can[_addKind];
  inboxDialog(inboxDialogHead('Add an inbox', 'Connect an inbox you already own. LeadGen sends from it and reads its replies.') +
    '<div class="modal-body"><div class="provider-picks">' + picks + '</div><div style="height:16px"></div>' +
    '<div id="add-status"></div>' + form + note + '</div>' +
    '<div class="modal-foot"><button class="btn btn-ghost" onclick="closeInboxDialog()">Cancel</button>' +
    '<button class="btn btn-primary" id="add-go" onclick="submitAddInbox()"' + (disabled ? ' disabled' : '') + '>' +
    (_addKind === 'smtp' ? 'Connect' : 'Sign in with ' + (_addKind === 'gmail' ? 'Google' : 'Microsoft')) + '</button></div>');
  updateAddCommand();
}

function updateAddCommand() {
  const el = document.getElementById('add-cmd');
  if (!el) return;
  const addr = (document.getElementById('add-address').value || '').trim() || 'you@yourdomain.com';
  el.textContent = 'leadgen inboxes connect ' + _addKind + ' --address ' + addr +
    (_addKind === 'smtp' ? ' --smtp-host smtp.yourhost.com' : '');
}

function copyAddCommand() {
  const text = document.getElementById('add-cmd').textContent;
  navigator.clipboard.writeText(text).then(() => showToast('Copied', 'success'),
    () => showToast('Couldn\'t copy. Select the command instead.', 'error'));
}

function addStatus(cls, html) {
  const el = document.getElementById('add-status');
  if (el) el.innerHTML = html ? '<div class="notice ' + cls + '">' + html + '</div>' : '';
}

// Where the browser sign-in's own app (Google OAuth client / Microsoft app
// registration) is set up, when it isn't yet or doesn't look real.
const CONNECT_SETUP = {
  gmail: {
    field: 'gmail-id',
    steps: [
      'In <a href="https://console.cloud.google.com/apis/library/gmail.googleapis.com" target="_blank" rel="noopener noreferrer">Google Cloud Console</a>, pick or create a project and enable the Gmail API.',
      'Under <a href="https://console.cloud.google.com/apis/credentials" target="_blank" rel="noopener noreferrer">Credentials</a>, create an OAuth client ID of type <b>Desktop app</b>.',
      'Paste its Client ID and Client secret in Settings, under Gmail, and save.',
      'Come back here and sign in.',
    ],
  },
  microsoft: {
    field: 'm365-client',
    steps: [
      'In <a href="https://entra.microsoft.com" target="_blank" rel="noopener noreferrer">Entra</a>, go to App registrations and register an app for your organization only.',
      'Add the redirect URI <code>http://localhost:8766</code> as "Public client/native".',
      'Paste the Application (client) ID and tenant ID in Settings, under Microsoft 365, and save.',
      'Come back here and sign in.',
    ],
  },
};

function connectSetupNotice(kind) {
  const setup = CONNECT_SETUP[kind];
  const problem = ((_inboxes && _inboxes.connect_problems) || {})[kind] || '';
  return '<div class="notice info"><b>' + escHtml(problem) + '</b>' +
    '<ol class="setup-steps">' + setup.steps.map(t => '<li>' + t + '</li>').join('') + '</ol>' +
    '<button class="btn btn-secondary btn-sm" onclick="openSettingsAt(\'' + setup.field + '\')">Open Settings</button></div>';
}

function openSettingsAt(fieldId) {
  closeInboxDialog();
  const btn = Array.from(document.querySelectorAll('nav button'))
    .find(b => (b.getAttribute('onclick') || '').includes("'settings'"));
  showTab('settings', btn);
  setTimeout(() => {
    const el = document.getElementById(fieldId);
    if (!el) return;
    el.scrollIntoView({behavior: 'smooth', block: 'center'});
    el.focus({preventScroll: true});
  }, 300);
}

async function connectMainMailbox(kind) {
  const go = document.getElementById('main-go');
  if (go) go.disabled = true;
  const status = document.getElementById('main-status');
  const say = (cls, html) => { if (status) status.innerHTML = '<div class="notice ' + cls + '">' + html + '</div>'; };
  say('info', 'Opening the sign-in...');
  const r = await api('/api/inboxes/main/connect', {method: 'POST'});
  if (!r || !r.success) {
    if (go) go.disabled = false;
    say('bad', escHtml((r && r.message) || 'That didn\'t work.'));
    return;
  }
  say('wait', 'A ' + (kind === 'gmail' ? 'Google' : 'Microsoft') + ' sign-in opened in your browser. ' +
    'Sign in as your sending address and allow access. This page updates when you\'re done.');
  if (_inboxPoll) clearInterval(_inboxPoll);
  _inboxPoll = setInterval(async () => {
    const s = await api('/api/inboxes/connect/status');
    if (!s || s.state === 'waiting') return;
    clearInterval(_inboxPoll); _inboxPoll = null;
    if (s.state === 'connected') {
      showToast('Main mailbox connected', 'success');
      closeInboxDialog(); loadInboxes();
    } else {
      if (go) go.disabled = false;
      say('bad', escHtml(s.message || 'The sign-in didn\'t finish.'));
    }
  }, 1500);
}

async function submitAddInbox() {
  const v = id => { const el = document.getElementById(id); return el ? el.value.trim() : ''; };
  const body = {address: v('add-address'), name: v('add-name'), warmup_started: v('add-warmup')};
  const go = document.getElementById('add-go');
  if (_addKind === 'smtp') {
    Object.assign(body, {smtp_host: v('add-host'), smtp_port: Number(v('add-port') || 587),
      password: document.getElementById('add-password').value, username: v('add-user'),
      imap_host: v('add-imap'), imap_port: Number(v('add-imap-port') || 993)});
  }
  go.disabled = true;
  addStatus('info', _addKind === 'smtp' ? 'Connecting and checking the sign-in...' : 'Opening the sign-in...');
  const r = await api('/api/inboxes/connect/' + _addKind, {method: 'POST',
    headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  if (!r || !r.success) {
    go.disabled = false;
    addStatus('bad', escHtml((r && r.message) || 'That didn\'t work.'));
    return;
  }
  if (_addKind === 'smtp') {
    showToast('Connected ' + r.address, 'success');
    if (!r.test_ok) showToast('It\'s connected, but the check failed: ' + (r.test_detail || ''), 'error');
    closeInboxDialog(); loadInboxes();
    return;
  }
  addStatus('wait', 'A ' + (_addKind === 'gmail' ? 'Google' : 'Microsoft') + ' sign-in opened in your browser. ' +
    'Sign in as <b>' + escHtml(body.address.toLowerCase()) + '</b> and allow access. This page updates when you\'re done.');
  if (_inboxPoll) clearInterval(_inboxPoll);
  _inboxPoll = setInterval(async () => {
    const s = await api('/api/inboxes/connect/status');
    if (!s || s.state === 'waiting') return;
    clearInterval(_inboxPoll); _inboxPoll = null;
    if (s.state === 'connected') {
      showToast('Connected ' + s.address, 'success');
      if (s.message) showToast('It\'s connected, but the check failed: ' + s.message, 'error');
      closeInboxDialog(); loadInboxes();
    } else {
      go.disabled = false;
      addStatus('bad', escHtml(s.message || 'The sign-in didn\'t finish.'));
    }
  }, 1500);
}

let _activityData = [];

async function loadActivity() {
  const el = document.getElementById('activity-list');
  const data = await api('/api/activity');
  if (!data) { el.innerHTML = offlineState(); return; }
  _activityData = data;
  renderActivity();
}

function renderActivity() {
  const el = document.getElementById('activity-list');
  if (!el) return;
  const data = _activityData || [];
  if (!data.length) {
    el.innerHTML = emptyState(icon('activity'), 'No activity yet',
      'LeadGen hasn\'t taken any actions. Every prospect found, email written, and reply handled will appear here the moment it happens.');
    return;
  }
  const q = ((document.getElementById('activity-search') || {}).value || '').trim().toLowerCase();
  const agent = ((document.getElementById('activity-agent-filter') || {}).value || '').trim().toLowerCase();
  const shown = data.filter(a => {
    if (agent && String(a.agent || '').toLowerCase() !== agent) return false;
    if (q && !(String(a.agent || '') + ' ' + actionText(a)).toLowerCase().includes(q)) return false;
    return true;
  });
  if (!shown.length) {
    el.innerHTML = '<div class="card">' + emptyState(icon('activity'), 'No matching events', 'Try clearing the activity filter or search.') + '</div>';
    return;
  }
  let html = '<div class="card"><div class="timeline">';
  let day = '';
  for (const a of shown) {
    const label = dayLabel(a.created_at);
    if (label !== day) { day = label; html += '<div class="tl-day">' + escHtml(label) + '</div>'; }
    html += '<div class="tl-item' + (a.agent === 'main' ? ' quiet' : '') + '"><span class="tl-time">' + timeOfDay(a.created_at) + '</span>' +
      '<span class="tl-icon">' + icon(own(AGENT_ICONS, a.agent) || 'activity') + '</span>' +
      '<span class="tl-text">' + actionText(a) + '</span>' +
      '<span class="tl-agent">' + escHtml(a.agent) + '</span></div>';
  }
  el.innerHTML = html + '</div></div>';
}

// ── Cloud account & team management ──

let _armedDeleteMemberId = null;

async function initCloudSession() {
  try {
    let r = await authFetch('/api/auth/status', { credentials: 'same-origin' });
    if (!r || !r.ok) {
      if (r && !r.bodyUsed && typeof r.text === 'function') await r.text().catch(() => {});
      return true;
    }
    let st = await r.json().catch(() => null);
    if (!st || st.mode !== 'cloud') return true;
    // Clear stale/revoked Bearer token if browser still holds a valid HttpOnly cookie session.
    if (!st.authenticated && typeof authToken === 'function' && authToken()) {
      if (typeof clearAuthToken === 'function') clearAuthToken();
      const r2 = await authFetch('/api/auth/status', { credentials: 'same-origin' });
      if (r2 && r2.ok) {
        const st2 = await r2.json().catch(() => null);
        if (st2 && st2.mode === 'cloud') st = st2;
      }
    }
    _cloudAuthState = st;
    if (!st.authenticated) {
      showCloudAuthScreen(st);
      return false;
    }
    if (typeof authToken === 'function' && !authToken()) {
      const ex = await authFetch('/api/auth/exchange', { method: 'POST', credentials: 'same-origin' }).then(x => x.ok ? x.json() : null).catch(() => null);
      if (ex && ex.token && typeof setAuthToken === 'function') setAuthToken(ex.token);
    }
    applyCloudUserUi(st.user, st.permissions);
    return true;
  } catch {
    return true;
  }
}

async function loadAccountSettings() {
  _armedDeleteMemberId = null;
  const sum = document.getElementById('account-profile-summary');
  const teamCard = document.getElementById('settings-team-card');
  const me = await api('/api/auth/me');
  if (!me || !me.user) {
    if (sum) sum.textContent = 'Could not load signed-in account details.';
    if (teamCard) teamCard.style.display = 'none';
    return;
  }
  if (_cloudAuthState) {
    _cloudAuthState.user = me.user;
    if (me.permissions) _cloudAuthState.permissions = me.permissions;
  }
  applyCloudUserUi(me.user, me.permissions);
  if (sum) sum.textContent = (me.user.name || '') + ' (' + (me.user.email || '') + ') · Role: ' + (me.user.role || 'member');
  loadAccountSessions();
  if (teamCard) {
    teamCard.style.display = me.user.role === 'admin' ? '' : 'none';
    if (me.user.role === 'admin') {
      loadTeamMembers();
      loadTeamAuditLog();
    }
  }
}

async function updateAccountProfile(event) {
  event.preventDefault();
  const inp = document.getElementById('acc-display-name');
  const name = (inp?.value || '').trim();
  if (!name) { showToast('Enter a display name first.', 'error'); return; }
  const btn = event.submitter || null;
  return withBtnLock(btn, async () => {
    const res = await api('/api/auth/me', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    if (!res || !res.success || !res.user) {
      showToast(failMsg(res, 'Could not update display name.'), 'error');
      return;
    }
    if (_cloudAuthState) _cloudAuthState.user = res.user;
    applyCloudUserUi(res.user, res.permissions);
    const sum = document.getElementById('account-profile-summary');
    if (sum) sum.textContent = (res.user.name || '') + ' (' + (res.user.email || '') + ') · Role: ' + (res.user.role || 'member');
    showToast('Display name updated.', 'success');
  });
}

function formatUserAgent(rawUa) {
  const ua = String(rawUa || '').trim();
  if (!ua) return 'Browser session';
  let browser = 'Browser';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera';
  else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browser = 'Chrome';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua)) browser = 'Safari';
  else if (/curl/i.test(ua)) return 'CLI (curl)';
  else if (/python|httpx/i.test(ua)) return 'API Client';
  else if (ua.length <= 36) return ua;

  let os = '';
  if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/Windows NT/i.test(ua)) os = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Linux/i.test(ua)) os = 'Linux';
  return os ? (browser + ' on ' + os) : browser;
}

async function loadAccountSessions() {
  const el = document.getElementById('account-sessions-list');
  if (!el) return;
  const data = await api('/api/auth/sessions');
  if (!data || !Array.isArray(data.sessions)) {
    el.innerHTML = '<p class="hint">Could not load active sessions.</p>';
    return;
  }
  if (!data.sessions.length) {
    el.innerHTML = '<p class="hint">No active sessions found.</p>';
    return;
  }
  el.innerHTML = data.sessions.map(s => {
    const rawUa = String(s.user_agent || 'Browser session');
    const uaLabel = formatUserAgent(rawUa);
    return '<div class="team-user-row">' +
      '<div class="team-user-top">' +
        '<div class="team-user-info" title="' + escHtml(rawUa) + '"><b>' + escHtml(uaLabel) + (s.is_current ? ' <span class="tag">Current</span>' : '') + '</b>' +
          '<span>Created ' + formatDate(s.created_at) + ' · Expires ' + formatDate(s.expires_at) + '</span></div>' +
        (s.is_current ? '' : '<button type="button" class="btn btn-ghost btn-sm" onclick="revokeAccountSession(' + jsq(s.id) + ')">Revoke</button>') +
      '</div>' +
      '</div>';
  }).join('');
}

async function revokeAccountSession(sessionId) {
  const res = await api('/api/auth/sessions/' + encodeURIComponent(sessionId), { method: 'DELETE' });
  if (!res || !res.success) {
    showToast(failMsg(res, 'Could not revoke session.'), 'error');
    return;
  }
  showToast(sessionId === 'others' ? 'Signed out other devices.' : 'Session revoked.', 'success');
  loadAccountSessions();
}

async function loadTeamMembers() {
  const list = document.getElementById('team-members-list');
  if (!list) return;
  const data = await api('/api/auth/users');
  if (!data || data.error || data.success === false) {
    list.innerHTML = '<p class="hint">Could not load workspace members.</p>';
    return;
  }
  const users = data.users || [];
  if (!users.length) {
    list.innerHTML = '<p class="hint">No workspace members found.</p>';
    return;
  }
  const meId = _cloudAuthState?.user?.id || '';
  list.innerHTML = users.map(u => {
    const isSelf = u.id === meId;
    const isActive = u.is_active !== false && u.is_active !== 0;
    const curRole = String(u.role || 'member').toLowerCase();
    return '<div class="team-user-row">' +
      '<div class="team-user-top">' +
        '<div class="team-user-info"><b>' + escHtml(u.name || u.email) + (isActive ? '' : ' <span class="badge t-bad">Disabled</span>') + '</b>' +
          '<span title="' + escHtml(u.email) + '">' + escHtml(u.email) + ' · Role: ' + escHtml(curRole) + '</span></div>' +
        (isSelf
          ? '<span class="tag">You</span>'
          : '<select class="form-input team-role-select" style="width:auto;min-width:104px" aria-label="Role for ' + escHtml(u.email) + '" onchange="updateTeamMember(' + jsq(u.id) + ', {role:this.value})">' +
              '<option value="admin"' + (curRole === 'admin' ? ' selected' : '') + '>Admin</option>' +
              '<option value="member"' + (curRole === 'member' ? ' selected' : '') + '>Member</option>' +
              '<option value="viewer"' + (curRole === 'viewer' ? ' selected' : '') + '>Viewer</option>' +
            '</select>') +
      '</div>' +
      (isSelf
        ? ''
        : '<div class="inline-action-row">' +
            '<button type="button" class="btn btn-secondary btn-sm" onclick="updateTeamMember(' + jsq(u.id) + ', {is_active:' + (!isActive ? 'true' : 'false') + '})">' +
              (isActive ? 'Disable' : 'Activate') + '</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" onclick="issueTeamResetLink(' + jsq(u.id) + ',' + jsq(u.email) + ')">Reset Link</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" onclick="resetTeamMemberPassword(' + jsq(u.id) + ',' + jsq(u.email) + ')">Set PW</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" onclick="deleteTeamMember(' + jsq(u.id) + ')">' +
              (_armedDeleteMemberId === u.id ? 'Confirm remove?' : 'Remove') + '</button>' +
          '</div>') +
      '</div>';
  }).join('');
}

async function updateTeamMember(userId, fields) {
  const res = await api('/api/auth/users/' + encodeURIComponent(userId), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(fields || {}),
  });
  if (!res || !res.success) {
    showToast(failMsg(res, 'Could not update member.'), 'error');
    loadTeamMembers();
    return;
  }
  showToast('Workspace member updated.', 'success');
  loadTeamMembers();
}

async function issueTeamResetLink(userId, email) {
  const res = await api('/api/auth/users/' + encodeURIComponent(userId) + '/reset-link', { method: 'POST' });
  if (!res || !res.success || !res.reset_url) {
    showToast(failMsg(res, 'Could not generate reset link.'), 'error');
    return;
  }
  const fullUrl = (typeof window !== 'undefined' && window.location ? window.location.origin : '') + res.reset_url;
  const box = document.getElementById('team-reset-link-box');
  if (box) {
    box.style.display = 'block';
    box.innerHTML = '<b>Single-use reset link for ' + escHtml(email || res.email || 'user') + ' (expires in 30 min):</b>' +
      '<div class="cmd-copy" style="margin-top:6px"><code>' + escHtml(fullUrl) + '</code>' +
      '<button type="button" class="btn btn-secondary btn-sm" onclick="copyTextValue(' + jsq(fullUrl) + ')">Copy</button></div>';
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(fullUrl).then(
      () => showToast('Single-use reset link copied to clipboard.', 'success'),
      () => showToast('Single-use reset link ready below.', 'success'),
    );
  } else {
    showToast('Single-use reset link ready below.', 'success');
  }
  loadTeamAuditLog();
}

function copyTextValue(text) {
  if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(String(text || '')).then(
      () => showToast('Copied to clipboard.', 'success'),
      () => showToast('Select and copy manually.', 'error'),
    );
  }
}

async function loadTeamAuditLog() {
  const el = document.getElementById('team-audit-log');
  if (!el) return;
  const data = await api('/api/auth/audit');
  if (!data || !Array.isArray(data.events)) {
    el.innerHTML = '<p class="hint">Could not load security activity.</p>';
    return;
  }
  if (!data.events.length) {
    el.innerHTML = '<p class="hint">No workspace security events recorded yet.</p>';
    return;
  }
  el.innerHTML = data.events.slice(0, 15).map(ev =>
    '<div class="team-user-row">' +
      '<div class="team-user-info"><b>' + escHtml(String(ev.action || '').replaceAll('_', ' ')) + '</b>' +
        '<span>' + escHtml(ev.actor_email || 'system') +
        (ev.target ? ' &rarr; ' + escHtml(ev.target) : '') +
        (ev.detail ? ' (' + escHtml(ev.detail) + ')' : '') + '</span></div>' +
      '<span class="muted" style="font-size:11.5px">' + formatDate(ev.created_at) + '</span>' +
    '</div>'
  ).join('');
}

async function resetTeamMemberPassword(userId, email) {
  const pw = await saasPrompt({
    title: 'Set Member Password',
    message: 'Enter a temporary password for ' + (email || 'this team member') + ' (minimum 8 characters).',
    label: 'New password',
    inputType: 'password',
    placeholder: 'Minimum 8 characters',
    confirmLabel: 'Update Password',
  });
  if (!pw) return;
  if (pw.length < 8) {
    showToast('Password must be at least 8 characters.', 'error');
    return;
  }
  await updateTeamMember(userId, { new_password: pw });
  loadTeamAuditLog();
}

async function changeAccountPassword(event) {
  event.preventDefault();
  const curEl = document.getElementById('acc-cur-pw');
  const newEl = document.getElementById('acc-new-pw');
  const current_password = curEl?.value || '';
  const new_password = newEl?.value || '';
  try {
    const r = await authFetch('/api/auth/change-password', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ current_password, new_password }),
    });
    if (r.status === 401 || r.status === 503) {
      if (await lockIfRefused(r)) return;
    }
    const data = await r.json().catch(() => null);
    if (!r.ok || !data || !data.success) {
      showToast((data && data.message) || 'Password update failed.', 'error');
      return;
    }
    if (data.token && typeof setAuthToken === 'function') setAuthToken(data.token);
    if (curEl) curEl.value = '';
    if (newEl) newEl.value = '';
    showToast('Password updated.', 'success');
  } catch {
    showToast('Could not reach the server to update password.', 'error');
  }
}

async function createTeamMember(event) {
  event.preventDefault();
  const btn = event && event.submitter ? event.submitter : null;
  const name = (document.getElementById('team-add-name')?.value || '').trim();
  const email = (document.getElementById('team-add-email')?.value || '').trim();
  const password = document.getElementById('team-add-password')?.value || '';
  const role = document.getElementById('team-add-role')?.value || 'member';
  return withBtnLock(btn, async () => {
    const res = await api('/api/auth/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, email, password, role }),
    });
    if (!res || !res.success) {
      showToast((res && res.message) || 'Could not add user.', 'error');
      return;
    }
    document.getElementById('team-add-name').value = '';
    document.getElementById('team-add-email').value = '';
    document.getElementById('team-add-password').value = '';
    showToast('Member added: ' + email, 'success');
    loadTeamMembers();
  });
}

async function deleteTeamMember(userId) {
  if (_armedDeleteMemberId !== userId) {
    _armedDeleteMemberId = userId;
    loadTeamMembers();
    return;
  }
  _armedDeleteMemberId = null;
  const res = await api('/api/auth/users/' + encodeURIComponent(userId), { method: 'DELETE' });
  if (!res || !res.success) {
    showToast((res && res.message) || 'Could not remove member.', 'error');
    return;
  }
  showToast('Member removed.', 'success');
  loadTeamMembers();
}

async function bootWorkspaceData() {
  await loadLeadGenStatus();
  if (_locked) return;
  const hashTab = (typeof window !== 'undefined' && window.location && window.location.hash || '').replace(/^#/, '');
  if (hashTab && hashTab !== 'today' && !hashTab.startsWith('token=') && own(TAB_TITLES, hashTab) && document.getElementById(hashTab)) {
    loadRenameNotice();
    loadToday();
    showTab(hashTab, null, false);
    return;
  }
  loadRenameNotice();
  loadToday();
  loadTrend();
  loadFunnel();
  loadTodayInsights();
  loadSetupStatus();
  loadTodayResendCard();
  loadRuns();
  loadTodayActivity();
  loadLiveStatus();
}

// ── Init & live refresh ──

showTabLoading('today');
if (typeof authToken === 'function') {
  (async function bootDashboard() {
    const canProceed = await initCloudSession();
    if (!canProceed) return;
    await bootWorkspaceData();
  })();
} else {
  loadRenameNotice();
  loadToday();
  loadTrend();
  loadFunnel();
  loadTodayInsights();
  loadSetupStatus();
  loadTodayResendCard();
  loadRuns();
  loadTodayActivity();
  loadLeadGenStatus();
  loadLiveStatus();
}

// Agent status: quick poll (paused while locked or tab hidden)
setInterval(() => { if (!document.hidden && !_locked) loadLeadGenStatus(); }, 8000);

// Live status panel: refreshed while the Today tab is open and visible.
setInterval(() => {
  if (!document.hidden && !_locked && currentTab === 'today') loadLiveStatus();
}, 10000);

// Nav counts stay live wherever you are, so "something needs me" is visible
// from any tab without polling that tab's contents.
setInterval(async () => {
  if (document.hidden || _locked || currentTab === 'today') return;
  const data = await api('/api/today');
  if (!data) return;
  navCount('nav-today', (data.items || []).filter(i => i.tone !== 'good').length);
  navCount('nav-outbox', (data.stats || {}).outbox_pending || 0);
}, 20000);

// Data tabs: auto-refresh live views without clobbering anything in progress.
// Outbox, settings and help are deliberately excluded — re-rendering the desk
// under someone mid-decision loses their place, and settings may be mid-edit.
setInterval(() => {
  if (document.hidden || _locked) return;
  if (document.querySelector('dialog[open]')) return;
  const active = document.activeElement;
  if (active && active.closest && active.closest('.section.active') &&
      (/^(input|textarea|select)$/i.test(active.tagName || '') || active.isContentEditable)) {
    return;
  }
  switch (currentTab) {
    case 'today': if (!_todayCycleBusy) { loadToday(); loadTrend(); loadFunnel(); loadRuns(); loadTodayActivity(); } break;
    case 'companies': if (!companyDrill) loadCompanies(); break;
    case 'prospects':
      if ((_prospectsView === 'table' || _prospectsView === 'board') &&
          !_armedDeleteContactId && !_armedBulkDelete &&
          !document.querySelector('#prospects-table details.more-wrap[open]')) {
        loadProspects();
      }
      break;
    case 'campaigns':
      if (!_armedDeleteCampaignId && !document.querySelector('#campaigns-list details.more-wrap[open]')) loadCampaigns();
      break;
    case 'conversations': {
      const openReply = document.querySelector('.convo-reply-panel[style*="block"], .convo-book-panel[data-open="1"]');
      if (!openReply) loadConversations();
      break;
    }
    case 'activity': loadActivity(); break;
    case 'enrichment': if (!_armedDeleteEnrichColId) loadEnrichment(); break;
    case 'inboxes': loadInboxes(); break;
    case 'usage': loadUsage(); break;
    case 'controls': loadLogs(); break;
  }
}, 15000);


// ── Your company (leadgen.offer): what LeadGen writes from, and the offer ──

let _company = null;
let _offerIdeas = [];

function ce(t) {
  const d = document.createElement('div');
  d.textContent = t == null ? '' : String(t);
  return d.innerHTML;
}

function lines(list) { return (list || []).join('\n'); }
function splitLines(text) { return String(text || '').split('\n').map(x => x.trim()).filter(Boolean); }

const COMPANY_PRESETS = {
  saas_b2b: {
    label: 'Custom B2B SaaS',
    desc: 'Promote your own SaaS product to startups, agencies, and software teams via personalized research & sequences.',
    product: {
      name: 'Your SaaS Name',
      pricing: 'Starting at $99/mo (14-day free trial)',
      description: 'B2B SaaS platform that eliminates manual workflow bottlenecks and saves teams 10+ hours a week.',
      key_benefits: [
        'Deploys in under 15 minutes with zero engineering lift',
        'Cuts manual ops work and speeds up revenue response time',
        'Predictable monthly pricing with clear ROI inside 30 days',
      ],
    },
    offer: 'a 2-minute custom teardown video showing where your current workflow leaks leads',
    icp: {
      industries: ['SaaS', 'Software', 'Digital Agency', 'E-commerce'],
      titles: ['Founder', 'CEO', 'Head of Growth', 'VP Operations'],
      company_size: '10-200 employees',
      geography: ['Austin, TX', 'San Francisco, CA', 'New York, NY'],
    },
  },
  saas_local: {
    label: 'SaaS -> Local Businesses',
    desc: 'Sell SaaS (booking, AI receptionist, SEO, CRM, billing, reviews) to dentists, HVAC, clinics, plumbers, and shops.',
    product: {
      name: 'LocalFlow SaaS',
      pricing: 'Starting at $149/mo per location',
      description: 'Local appointment and call-capture SaaS built for dental, HVAC, plumbing, and home-service businesses.',
      key_benefits: [
        'Replies to missed calls and web leads within 60 seconds',
        'Turns Google Maps traffic into confirmed appointments automatically',
        'Zero complex setup — works alongside existing phone & booking tools',
      ],
    },
    offer: 'a 1-page breakdown of local leads slipping past your website & Google listing this week',
    icp: {
      industries: ['dentist', 'hvac', 'plumber', 'roofer', 'clinic', 'auto repair'],
      titles: ['Owner', 'Practice Owner', 'Managing Partner', 'Office Manager'],
      company_size: '1-50 employees',
      geography: ['Denver, CO', 'Austin, TX'],
    },
  },
  agency: {
    label: 'B2B Service / Agency',
    desc: 'Outreach for dev shops, marketing agencies, or consultancies targeting local SMBs or growing SaaS companies.',
    product: {
      name: 'Growth Partner Studio',
      pricing: 'Retainer or performance-based',
      description: 'Done-for-you web conversion, paid acquisition, and CRM automation partner for service businesses.',
      key_benefits: [
        'Rebuilds slow landing pages into high-converting booking funnels',
        'Transparent weekly pipeline reporting tied directly to booked calls',
        'Launch first campaign inside 7 days',
      ],
    },
    offer: 'a custom 3-point conversion mockup for your homepage before any commitment',
    icp: {
      industries: ['dentist', 'real estate', 'lawyer', 'salon', 'gym'],
      titles: ['Owner', 'Founder', 'Managing Director'],
      company_size: '2-50 employees',
      geography: ['Chicago, IL', 'Miami, FL'],
    },
  },
};

const LOCAL_TRADE_CHIPS = [
  'dentist', 'hvac', 'plumber', 'roofer', 'lawyer', 'contractor',
  'clinic', 'chiro', 'vet', 'auto repair', 'salon', 'gym',
  'real estate', 'accountant', 'restaurant', 'SaaS',
];

function applyCompanyPreset(key) {
  const preset = COMPANY_PRESETS[key];
  if (!preset) return;
  const setV = (id, val) => { const el = document.getElementById(id); if (el) el.value = val; };
  setV('co-p-name', preset.product.name);
  setV('co-p-pricing', preset.product.pricing);
  setV('co-p-desc', preset.product.description);
  setV('co-p-benefits', lines(preset.product.key_benefits));
  setV('offer-entry', preset.offer);
  setV('co-i-industries', lines(preset.icp.industries));
  setV('co-i-titles', lines(preset.icp.titles));
  setV('co-i-size', preset.icp.company_size);
  setV('co-i-geo', lines(preset.icp.geography));
  renderIndustryChipStates();
  showToast('Applied "' + preset.label + '" template — customize fields below and click Save on each card (or Save All Blueprint).', 'info');
}

function readObjectionResponsesFromDom() {
  const out = {};
  if (!document.querySelectorAll) return out;
  document.querySelectorAll('.company-objection').forEach(row => {
    const kEl = row.querySelector('.co-ok');
    const aEl = row.querySelector('.co-ov');
    const k = (kEl && kEl.value || '').trim();
    const a = (aEl && aEl.value || '').trim();
    if (k && a) out[k] = a;
  });
  return out;
}

async function saveCompanyBlueprintAll(btn) {
  const v = id => (document.getElementById(id)?.value || '');
  const orig = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Saving...'; }
  try {
    const productFields = {
      name: v('co-p-name'), pricing: v('co-p-pricing'),
      description: v('co-p-desc'), key_benefits: splitLines(v('co-p-benefits')),
    };
    if (document.getElementById('co-objections')) {
      productFields.objection_responses = readObjectionResponsesFromDom();
    }
    const calls = [
      api('/api/company', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          section: 'product',
          fields: productFields,
        }),
      }),
      api('/api/company', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          section: 'icp',
          fields: {
            industries: splitLines(v('co-i-industries')), titles: splitLines(v('co-i-titles')),
            company_size: v('co-i-size'), geography: splitLines(v('co-i-geo')),
          },
        }),
      }),
      api('/api/company', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          section: 'persona',
          fields: {
            name: v('co-s-name'), role: v('co-s-role'), company: v('co-s-company'),
            email: v('co-s-email'), linkedin: v('co-s-linkedin'), tone: v('co-s-tone'),
          },
        }),
      }),
      api('/api/offer', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          entry: v('offer-entry').trim(),
          booking_url: v('offer-booking-url').trim(),
        }),
      }),
    ];
    const results = await Promise.all(calls);
    const failed = results.find(r => !r || !r.success);
    if (failed) {
      showToast(failMsg(failed, 'Some sections could not be saved — check product name/description.'), 'error');
    } else {
      showToast('All SaaS, Offer, ICP, and Sender settings saved!', 'success');
      await loadCompany();
      loadToday();
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = orig || 'Save All Sections'; }
  }
}

function toggleIndustryChip(term) {
  const el = document.getElementById('co-i-industries');
  if (!el) return;
  const current = splitLines(el.value);
  const idx = current.findIndex(x => x.toLowerCase() === term.toLowerCase());
  if (idx >= 0) current.splice(idx, 1);
  else current.push(term);
  el.value = lines(current);
  renderIndustryChipStates();
}

function renderIndustryChipStates() {
  const el = document.getElementById('co-i-industries');
  const box = document.getElementById('co-industry-chips');
  if (!el || !box) return;
  const active = new Set(splitLines(el.value).map(x => x.toLowerCase()));
  box.querySelectorAll('[data-trade]').forEach(btn => {
    const on = active.has(String(btn.dataset.trade || '').toLowerCase());
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
  });
}

async function loadCompany() {
  const body = document.getElementById('company-body');
  const data = await api('/api/company');
  if (!data) { body.innerHTML = offlineState(); return; }
  if (data.error) { body.innerHTML = emptyState(icon('alert'), 'Couldn\'t read your company config',
    escHtml(data.error) + ' Fix it and reopen this tab, or retrain with <b>leadgen train &lt;url&gt;</b>.'); return; }
  _company = data;
  const o = data.offer || {}, p = data.product || {}, icp = data.icp || {}, s = data.persona || {};
  const objections = Object.entries(p.objection_responses || {});
  const isPlaceholder = /smoke test|placeholder|yourcompany/i.test((p.name || '') + ' ' + (s.company || ''));
  let _companySubtab = 'quick';
  window.setCompanySubtab = window.setCompanySubtab || function(tab, btn) {
    window._companySubtab = tab || 'quick';
    document.querySelectorAll('#company-subtabs .subtab-btn').forEach(b => {
      const active = (typeof b.getAttribute === 'function' ? b.getAttribute('data-company-tab') : '') === window._companySubtab || b === btn;
      b.classList.toggle('active', active);
      if (typeof b.setAttribute === 'function') b.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    document.querySelectorAll('#company-body .company-panel').forEach(p => {
      const pt = typeof p.getAttribute === 'function' ? p.getAttribute('data-company-tab') : '';
      p.classList.toggle('subview-hidden', pt !== window._companySubtab);
    });
  };
  const activeCoTab = window._companySubtab || 'quick';
  const coHidden = t => activeCoTab === t ? '' : ' subview-hidden';
  body.innerHTML = `
  <div class="subtabs" id="company-subtabs" role="tablist" aria-label="Company sections">
    <button type="button" class="subtab-btn${activeCoTab === 'quick' ? ' active' : ''}" role="tab" aria-selected="${activeCoTab === 'quick' ? 'true' : 'false'}" data-company-tab="quick" onclick="setCompanySubtab('quick', this)">Quick Setup &amp; URL</button>
    <button type="button" class="subtab-btn${activeCoTab === 'offer' ? ' active' : ''}" role="tab" aria-selected="${activeCoTab === 'offer' ? 'true' : 'false'}" data-company-tab="offer" onclick="setCompanySubtab('offer', this)">Offer &amp; Messaging</button>
    <button type="button" class="subtab-btn${activeCoTab === 'icp' ? ' active' : ''}" role="tab" aria-selected="${activeCoTab === 'icp' ? 'true' : 'false'}" data-company-tab="icp" onclick="setCompanySubtab('icp', this)">Product &amp; ICP</button>
    <button type="button" class="subtab-btn${activeCoTab === 'sender' ? ' active' : ''}" role="tab" aria-selected="${activeCoTab === 'sender' ? 'true' : 'false'}" data-company-tab="sender" onclick="setCompanySubtab('sender', this)">Sender &amp; Objections</button>
  </div>
  <div class="company-panel${coHidden('quick')}" data-company-tab="quick">
  <section class="card company-card playbook-card" aria-labelledby="co-playbook-h">
    <div class="company-card-head">
      <h3 id="co-playbook-h">Launch Your SaaS or Local Outreach</h3>
      <button class="btn btn-primary btn-sm" onclick="saveCompanyBlueprintAll(this)">Save All Sections</button>
    </div>
    ${isPlaceholder ? '<div class="banner" style="margin-bottom:4px">' + icon('alert') + '<div><b>Currently using Smoke Test placeholder details</b><p>Pick a starter blueprint below or enter your real SaaS website under <b>Train from Website</b> before sending real campaigns.</p></div></div>' : ''}
    <div class="playbook-steps">
      <div class="pb-step"><span class="pb-num">1</span><div><b>Define Offer &amp; SaaS</b><div class="hint">Train from URL or fill product, pricing &amp; CTA below</div></div></div>
      <div class="pb-step"><span class="pb-num">2</span><div><b>Set Target &amp; Cities</b><div class="hint">Pick local niches (dentist, hvac) or SaaS + cities</div></div></div>
      <div class="pb-step"><span class="pb-num">3</span><div><b><a href="#discover" onclick="goToTab('discover');return false">Discover</a> &amp; <a href="#today" onclick="goToTab('today');return false">Agentic Cycle</a></b><div class="hint">Find businesses, scrape websites &amp; verify decision-makers</div></div></div>
      <div class="pb-step"><span class="pb-num">4</span><div><b><a href="#outbox" onclick="goToTab('outbox');return false">Outbox</a> &amp; <a href="#settings" onclick="goToTab('settings');return false">Mailbox</a></b><div class="hint">Review/Rewrite AI drafts, then connect Gmail/SMTP</div></div></div>
    </div>
    <div>
      <div class="form-label" style="margin-bottom:6px">1-Click Starter Blueprints <span class="hint">(fills the form below without saving until you click Save)</span></div>
      <div class="preset-grid">
        ${Object.entries(COMPANY_PRESETS).map(([k, pr]) => `
          <button type="button" class="preset-card" onclick="applyCompanyPreset('${k}')">
            <span class="preset-title">${ce(pr.label)}</span>
            <span class="preset-desc">${ce(pr.desc)}</span>
          </button>`).join('')}
      </div>
    </div>
  </section>

  <section class="card company-card" aria-labelledby="co-brief-h">
    <div class="company-card-head">
      <h3 id="co-brief-h">Quick Setup: Describe What You Want &amp; Who You Need</h3>
      <span class="hint">Type in plain English or Roman Urdu — LeadGen fills your Product, Offer, Target Audience &amp; Cities</span>
    </div>
    <div class="form-group" style="margin-bottom:8px">
      <textarea class="form-input" id="co-brief-input" rows="2" aria-label="Business brief in plain English or Roman Urdu" placeholder="Example: Main apni AI appointment SaaS ($99/mo) dentists aur salons ko Austin, TX aur Denver, CO mein pitch karna chahta hoon. Free 15-min demo offer hai."></textarea>
    </div>
    <div class="offer-actions">
      <button class="btn btn-primary btn-sm" id="co-brief-btn" onclick="setupCompanyFromBrief(this)">Auto-Fill &amp; Save Setup</button>
      <span class="hint">Feeds directly into <b>Discover</b>, <b>Campaigns</b> &amp; <b>Outbox</b></span>
    </div>
  </section>

  <section class="card company-card" aria-labelledby="co-train-h">
    <div class="company-card-head">
      <h3 id="co-train-h">Train from Website</h3>
      <span class="hint">Crawl your SaaS or agency URL and auto-populate product, ICP, and objections</span>
    </div>
    <div class="company-train-row">
      <input type="url" class="form-input" id="co-train-url" aria-label="Company website URL" placeholder="https://your-saas.com" autocomplete="off">
      <button class="btn btn-primary btn-sm" id="co-train-btn" onclick="trainCompanyFromUrl()">Train LeadGen</button>
    </div>
    <div id="co-train-status" class="hint" aria-live="polite" style="margin-top:8px"></div>
  </section>
  </div>

  <div class="company-panel${coHidden('offer')}" data-company-tab="offer">
  <section class="card company-card" aria-labelledby="co-offer-h">
    <div class="company-card-head">
      <h3 id="co-offer-h">Your offer</h3>
      <span class="hint">What every first email ends by offering</span>
    </div>
    ${o.proposed ? `<div class="offer-proposed">
      <div><span class="tag accent">Your agent proposed</span></div>
      <p class="offer-proposed-text">${ce(o.proposed.entry)}</p>
      ${o.proposed.why ? `<p class="desc">${ce(o.proposed.why)}</p>` : ''}
      <div class="offer-actions">
        <button class="btn btn-primary btn-sm" onclick="useProposedOffer()">Use this offer</button>
        <button class="btn btn-secondary btn-sm" onclick="dismissProposedOffer()">Dismiss</button>
      </div>
    </div>` : ''}
    <p class="desc">Each first email names something LeadGen found about the prospect, says what it costs them, and offers this as the fix. Make it free, specific, and deliverable this week. ${o.entry ? '' : '<b>No offer yet</b>, so first emails end with a question instead.'}</p>
    <div class="form-group"><label class="form-label" for="offer-entry">Offer CTA</label>
      <textarea class="form-input" id="offer-entry" rows="2" maxlength="300" placeholder="e.g. a 2-minute breakdown of leads slipping past your homepage &amp; Google listing">${ce(o.entry || '')}</textarea></div>
    <div class="form-group"><label class="form-label" for="offer-booking-url">Calendar / Booking Link <span class="hint">(optional Cal.com or Calendly URL shared when prospects ask to book)</span></label>
      <input type="url" class="form-input" id="offer-booking-url" placeholder="https://cal.com/you/15min" value="${ce(o.booking_url || '')}" autocomplete="off"></div>
    <div class="offer-actions">
      <button class="btn btn-primary btn-sm" onclick="saveOffer()">Save offer</button>
      <button class="btn btn-secondary btn-sm" id="offer-preview-btn" onclick="previewOffer()">Preview an email</button>
      <button class="btn btn-secondary btn-sm" id="offer-suggest-btn" onclick="suggestOffers()">Suggest ideas</button>
    </div>
    <div id="offer-preview" class="offer-preview" hidden></div>
    <div id="offer-ideas" class="offer-ideas"></div>
  </section>
  ${data.knowledge || data.competitors ? `<section class="card company-card" aria-labelledby="co-learned-h">
    <div class="company-card-head"><h3 id="co-learned-h">What LeadGen learned from your site</h3>
      <span class="hint">From training. Retrain with <b>Train from Website</b> or <code>leadgen train &lt;url&gt;</code></span></div>
    ${data.knowledge ? `<details class="company-learned"><summary>Product knowledge</summary><pre>${ce(data.knowledge)}</pre></details>` : ''}
    ${data.competitors ? `<details class="company-learned"><summary>Competitors</summary><pre>${ce(data.competitors)}</pre></details>` : ''}
  </section>` : ''}
  </div>

  <div class="company-panel${coHidden('icp')}" data-company-tab="icp">
  <section class="card company-card" aria-labelledby="co-product-h">
    <div class="company-card-head"><h3 id="co-product-h">What you sell</h3></div>
    <div class="company-grid">
      <div class="form-group"><label class="form-label" for="co-p-name">Product or SaaS name</label>
        <input class="form-input" id="co-p-name" value="${ce(p.name)}"></div>
      <div class="form-group"><label class="form-label" for="co-p-pricing">Pricing</label>
        <input class="form-input" id="co-p-pricing" value="${ce(p.pricing)}"></div>
    </div>
    <div class="form-group"><label class="form-label" for="co-p-desc">What it is and who it's for</label>
      <textarea class="form-input" id="co-p-desc" rows="3">${ce(p.description)}</textarea></div>
    <div class="form-group"><label class="form-label" for="co-p-benefits">Key benefits <span class="hint">one per line</span></label>
      <textarea class="form-input" id="co-p-benefits" rows="4">${ce(lines(p.key_benefits))}</textarea></div>
    <div class="offer-actions"><button class="btn btn-primary btn-sm" onclick="saveCompanySection('product')">Save</button></div>
  </section>

  <section class="card company-card" aria-labelledby="co-icp-h">
    <div class="company-card-head"><h3 id="co-icp-h">Who you sell to (ICP &amp; Local Markets)</h3></div>
    <div>
      <div class="form-label" style="margin-bottom:6px">Quick-toggle OpenStreetMap Local Trades &amp; B2B Niches</div>
      <div class="chip-row" id="co-industry-chips">
        ${LOCAL_TRADE_CHIPS.map(t => `<button type="button" class="chip" data-trade="${ce(t)}" aria-pressed="false" onclick="toggleIndustryChip(${jsq(t)})">${ce(t)}</button>`).join('')}
      </div>
    </div>
    <div class="company-grid">
      <div class="form-group"><label class="form-label" for="co-i-industries">Industries <span class="hint">one per line</span></label>
        <textarea class="form-input" id="co-i-industries" rows="4" oninput="renderIndustryChipStates()">${ce(lines(icp.industries))}</textarea></div>
      <div class="form-group"><label class="form-label" for="co-i-titles">Job titles <span class="hint">one per line</span></label>
        <textarea class="form-input" id="co-i-titles" rows="4">${ce(lines(icp.titles))}</textarea></div>
      <div class="form-group"><label class="form-label" for="co-i-size">Company size</label>
        <input class="form-input" id="co-i-size" value="${ce(icp.company_size)}"></div>
      <div class="form-group"><label class="form-label" for="co-i-geo">Where <span class="hint">one city per line (auto-geocoded on Discover)</span></label>
        <textarea class="form-input" id="co-i-geo" rows="2" placeholder="Denver, CO&#10;Austin, TX">${ce(lines(icp.geography))}</textarea></div>
    </div>
    <div class="offer-actions"><button class="btn btn-primary btn-sm" onclick="saveCompanySection('icp')">Save</button></div>
  </section>
  </div>

  <div class="company-panel${coHidden('sender')}" data-company-tab="sender">
  <section class="card company-card" aria-labelledby="co-sender-h">
    <div class="company-card-head"><h3 id="co-sender-h">Who it's from</h3>
      <span class="hint">Appears in email headers &amp; sign-offs</span></div>
    <div class="company-grid">
      <div class="form-group"><label class="form-label" for="co-s-name">Sender name <span class="hint">signed under every email</span></label>
        <input class="form-input" id="co-s-name" value="${ce(s.name)}"></div>
      <div class="form-group"><label class="form-label" for="co-s-role">Role / Title</label>
        <input class="form-input" id="co-s-role" value="${ce(s.role)}"></div>
      <div class="form-group"><label class="form-label" for="co-s-company">Company name</label>
        <input class="form-input" id="co-s-company" value="${ce(s.company)}"></div>
      <div class="form-group"><label class="form-label" for="co-s-email">Sender email</label>
        <input type="email" class="form-input" id="co-s-email" placeholder="founder@your-saas.com" value="${ce(s.email || '')}"></div>
    </div>
    <div class="company-grid">
      <div class="form-group"><label class="form-label" for="co-s-tone">Tone</label>
        <input class="form-input" id="co-s-tone" value="${ce(s.tone)}"></div>
      <div class="form-group"><label class="form-label" for="co-s-linkedin">LinkedIn URL <span class="hint">(optional)</span></label>
        <input class="form-input" id="co-s-linkedin" placeholder="linkedin.com/in/your-name" value="${ce(s.linkedin || '')}"></div>
    </div>
    <div class="offer-actions"><button class="btn btn-primary btn-sm" onclick="saveCompanySection('persona')">Save</button></div>
  </section>

  <section class="card company-card" aria-labelledby="co-obj-h">
    <div class="company-card-head"><h3 id="co-obj-h">Objections and answers</h3>
      <span class="hint">How replies handle pushback</span></div>
    <div id="co-objections" class="company-objections">
      ${(objections.length ? objections : [['', '']]).map(([k, v], i) => objectionRow(k, v, i)).join('')}
    </div>
    <div class="offer-actions">
      <button class="btn btn-secondary btn-sm" onclick="addObjection()">Add an objection</button>
      <button class="btn btn-primary btn-sm" onclick="saveCompanySection('product', true)">Save</button>
    </div>
  </section>
  </div>

  <div class="sticky-save-bar">
    <span class="hint">Applies Offer, Product, ICP &amp; Sender together cleanly</span>
    <button type="button" class="btn btn-primary btn-sm" onclick="saveCompanyBlueprintAll(this)">Save All Changes</button>
  </div>`;
  renderIndustryChipStates();
  _offerIdeas = (o.entry_ideas || []).map(x => ({offer: x}));
  renderOfferIdeas();
  navCount('nav-company', o.proposed ? 1 : 0);
}

async function setupCompanyFromBrief(btn) {
  const input = document.getElementById('co-brief-input');
  const brief = ((input && input.value) || '').trim();
  if (brief.length < 8) {
    showToast('Write a short sentence describing what you sell and who you want to target.', 'error');
    if (input && input.focus) input.focus();
    return;
  }
  const orig = btn ? btn.textContent : 'Auto-Fill & Save Setup';
  if (btn) { btn.disabled = true; btn.textContent = 'Building setup…'; }
  try {
    const res = await api('/api/company/setup-from-brief', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({brief}),
    });
    if (res && res.success) {
      showToast('Setup updated from your description' + (res.used_ai ? ' (AI).' : '.'), 'success');
      await loadCompany();
      loadToday();
    } else {
      showToast(failMsg(res, 'Could not build setup from description.'), 'error');
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = orig; }
  }
}

async function trainCompanyFromUrl() {
  const input = document.getElementById('co-train-url');
  const btn = document.getElementById('co-train-btn');
  const status = document.getElementById('co-train-status');
  const url = ((input && input.value) || '').trim();
  if (!url) {
    showToast('Enter your website URL first.', 'error');
    if (input && input.focus) input.focus();
    return;
  }
  const origText = btn ? btn.textContent : 'Train LeadGen';
  if (btn) { btn.disabled = true; btn.textContent = 'Training…'; }
  if (status) status.textContent = 'Crawling website and learning about your product…';
  try {
    const res = await api('/api/company/train', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({url}),
    });
    if (res && res.success) {
      const msg = 'Trained from ' + (res.pages_crawled || 0) + ' page(s)' + (res.product ? ' — ' + res.product : '') + '.';
      if (status) status.textContent = msg;
      showToast(msg, 'success');
      await loadCompany();
      loadToday();
    } else {
      const err = failMsg(res, 'Could not train from that website.');
      if (status) status.textContent = err;
      showToast(err, 'error');
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = origText; }
  }
}

function objectionRow(k, v, i) {
  return `<div class="company-objection">
    <div class="form-group"><label class="form-label" for="co-ok-${i}">When they say</label>
      <input class="form-input co-ok" id="co-ok-${i}" value="${ce(k)}"></div>
    <div class="form-group"><label class="form-label" for="co-ov-${i}">Answer with</label>
      <textarea class="form-input co-ov" id="co-ov-${i}" rows="2">${ce(v)}</textarea></div>
  </div>`;
}

function addObjection() {
  const box = document.getElementById('co-objections');
  box.insertAdjacentHTML('beforeend', objectionRow('', '', box.children.length));
}

async function saveCompanySection(section, objectionsOnly) {
  const v = id => document.getElementById(id).value;
  let fields;
  if (section === 'product' && objectionsOnly) {
    fields = {objection_responses: readObjectionResponsesFromDom()};
  } else if (section === 'product') {
    fields = {name: v('co-p-name'), pricing: v('co-p-pricing'), description: v('co-p-desc'),
              key_benefits: splitLines(v('co-p-benefits'))};
  } else if (section === 'icp') {
    fields = {industries: splitLines(v('co-i-industries')), titles: splitLines(v('co-i-titles')),
              company_size: v('co-i-size'), geography: splitLines(v('co-i-geo'))};
  } else if (section === 'persona') {
    fields = {
      name: v('co-s-name'), role: v('co-s-role'),
      company: v('co-s-company'), email: v('co-s-email'),
      linkedin: v('co-s-linkedin'), tone: v('co-s-tone'),
    };
  }
  const r = await api('/api/company', {method: 'POST', headers: {'Content-Type': 'application/json'},
                                       body: JSON.stringify({section, fields})});
  if (r && r.success) showToast(r.message, 'success');
  else showToast((r && r.message) || 'Couldn\'t save.', 'error');
}

function renderOfferIdeas() {
  const box = document.getElementById('offer-ideas');
  if (!box) return;
  if (!_offerIdeas.length) { box.innerHTML = ''; return; }
  box.innerHTML = '<div class="form-label">Ideas to start from (click one to put it in the box, then make it yours)</div>' +
    _offerIdeas.map((idea, i) => `<button type="button" class="offer-idea" onclick="useOfferIdea(${i})">
      <span class="offer-idea-text">${ce(idea.offer)}</span>
      ${idea.finding ? `<span class="offer-idea-meta">Pairs with: ${ce(idea.finding)}</span>` : ''}
      ${idea.why ? `<span class="offer-idea-meta">${ce(idea.why)}</span>` : ''}
    </button>`).join('');
}

function useOfferIdea(i) {
  const el = document.getElementById('offer-entry');
  el.value = _offerIdeas[i].offer;
  el.focus();
}

async function suggestOffers() {
  const btn = document.getElementById('offer-suggest-btn');
  const ideasEl = document.getElementById('offer-ideas');
  if (btn) { btn.disabled = true; btn.textContent = 'Thinking...'; }
  if (ideasEl) ideasEl.innerHTML = '<p class="desc">LeadGen is reading your product and coming up with offers that fit it...</p>';
  try {
    const r = await api('/api/offer/suggest', {method: 'POST'});
    if (!r || r.error || !r.ideas) {
      renderOfferIdeas();
      showToast((r && r.error) || 'LeadGen couldn\'t come up with offers just now. Try again.', 'error');
      return;
    }
    _offerIdeas = r.ideas;
    renderOfferIdeas();
  } finally {
    const curBtn = document.getElementById('offer-suggest-btn');
    if (curBtn) { curBtn.disabled = false; curBtn.textContent = 'Suggest ideas'; }
  }
}

async function previewOffer() {
  const entry = (document.getElementById('offer-entry')?.value || '').trim();
  if (!entry) { showToast('Write an offer first.', 'error'); return; }
  const btn = document.getElementById('offer-preview-btn');
  const box = document.getElementById('offer-preview');
  if (btn) { btn.disabled = true; btn.textContent = 'Writing...'; }
  if (box) {
    box.hidden = false;
    box.innerHTML = '<p class="desc">Writing a sample first email for one of your prospects. Nothing is saved or sent.</p>';
    box.scrollIntoView({block: 'nearest', behavior: 'smooth'});
  }
  try {
    const r = await api('/api/offer/preview', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({entry}),
    });
    const curBox = document.getElementById('offer-preview');
    if (!curBox) return;
    if (!r || !r.ok) {
      curBox.innerHTML = `<p class="desc">${ce((r && r.message) || 'The preview failed. Try again.')}</p>`;
      return;
    }
    curBox.innerHTML = `<div class="form-label">Sample for ${ce(r.to)} (not saved, not sent)</div>
      <div class="offer-mail"><div class="offer-mail-subject">${ce(r.subject)}</div><pre>${ce(r.body)}</pre></div>`;
    curBox.scrollIntoView({block: 'nearest', behavior: 'smooth'});
  } finally {
    const curBtn = document.getElementById('offer-preview-btn');
    if (curBtn) { curBtn.disabled = false; curBtn.textContent = 'Preview an email'; }
  }
}

async function saveOffer(entryOverride) {
  const entry = entryOverride != null ? entryOverride : document.getElementById('offer-entry').value.trim();
  const bookingEl = document.getElementById('offer-booking-url');
  const payload = {entry};
  if (bookingEl && entryOverride == null) payload.booking_url = bookingEl.value.trim();
  const r = await api('/api/offer', {method: 'POST', headers: {'Content-Type': 'application/json'},
                                     body: JSON.stringify(payload)});
  if (r && r.success) { showToast(r.message, 'success'); loadCompany(); }
  else showToast((r && r.message) || 'Couldn\'t save the offer.', 'error');
}

async function useProposedOffer() {
  if (_company && _company.offer && _company.offer.proposed) await saveOffer(_company.offer.proposed.entry);
}

async function dismissProposedOffer() {
  const res = await api('/api/offer/propose', {method: 'DELETE'});
  if (res && res.success === false) {
    showToast(failMsg(res, 'Could not dismiss proposed offer.'), 'error');
    return;
  }
  if (res === null) {
    showToast('Could not reach the server to dismiss the offer.', 'error');
    return;
  }
  loadCompany();
}

(function wireInboxDialog() {
  const d = document.getElementById('inbox-dialog');
  if (!d) return;
  d.addEventListener('close', () => { if (_inboxPoll) { clearInterval(_inboxPoll); _inboxPoll = null; } });
  d.addEventListener('click', e => { if (e.target === d) closeInboxDialog(); });
})();


// ═══════════════════════════════════════════════════════════════════════════
// Brain Studio (Universal Model Router, Chain & Role Management)
// ═══════════════════════════════════════════════════════════════════════════

let _brainConfig = null;
let _brainProviders = [];
let _liveModelsCache = {};

function formatModelMeta(m) {
  if (!m) return '';
  const bits = [];
  if (m.context_length) bits.push(Math.round(m.context_length / 1000) + 'k');
  if (m.input_per_m != null && m.output_per_m != null) {
    if (m.input_per_m === 0 && m.output_per_m === 0) bits.push('free');
    else bits.push('$' + Number(m.input_per_m).toFixed(2) + '/$' + Number(m.output_per_m).toFixed(2));
  }
  if (m.curated) bits.push('curated');
  return bits.join(' · ');
}

function modelCacheKey(provider, baseUrl) {
  return String(provider || '').toLowerCase() + '|' + String(baseUrl || '').trim();
}

async function fetchModelsForProvider(provider, baseUrl, apiKeyEnv, refresh) {
  const payload = {
    provider: provider || 'openrouter',
    base_url: baseUrl || '',
    api_key_env: apiKeyEnv || '',
    refresh: !!refresh,
  };
  const key = modelCacheKey(payload.provider, payload.base_url);
  if (!refresh && _liveModelsCache[key]) return _liveModelsCache[key];
  const res = await api('/api/brain/models', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (res && Array.isArray(res.models)) {
    _liveModelsCache[key] = res;
  }
  return res || { ok: false, source: 'curated', models: [], warning: 'Server unreachable.' };
}

function renderPickerMenuHtml(models, query, inputSelector) {
  const q = String(query || '').trim().toLowerCase();
  const list = (models || []).filter(m => !q || String(m.id || '').toLowerCase().includes(q) || String(m.label || '').toLowerCase().includes(q));
  if (!list.length) return '<div class="cmdk-empty" style="padding:10px">No matching models. Type any custom ID.</div>';
  return list.slice(0, 60).map(m =>
    '<button type="button" class="model-opt" onmousedown="event.preventDefault();pickPickerModel(this,' + jsq(m.id) + ')" onclick="pickPickerModel(this,' + jsq(m.id) + ')">' +
      '<span class="model-opt-main">' + escHtml(m.id) + '</span>' +
      '<span class="model-opt-meta">' + escHtml(formatModelMeta(m)) + '</span>' +
    '</button>'
  ).join('');
}

function pickPickerModel(optBtn, modelId) {
  const picker = optBtn && typeof optBtn.closest === 'function' ? optBtn.closest('.model-picker') : null;
  if (!picker) return;
  const inp = picker.querySelector('input');
  const menu = picker.querySelector('.model-menu');
  if (inp) inp.value = modelId;
  if (menu) menu.classList.remove('open');
}

function _findBrainChainEntry(prov) {
  const chain = readBrainChainFromDom();
  const list = chain.length ? chain : ((_brainConfig && Array.isArray(_brainConfig.chain)) ? _brainConfig.chain : []);
  const target = String(prov || '').toLowerCase();
  return list.find(c => String(c.provider || '').toLowerCase() === target) || list[0] || {};
}

function filterPickerMenu(inp) {
  const picker = inp && typeof inp.closest === 'function' ? inp.closest('.model-picker') : null;
  if (!picker) return;
  const menu = picker.querySelector('.model-menu');
  if (!menu) return;
  const row = picker.closest('.chain-row') || picker.closest('.role-box');
  let prov = picker.getAttribute('data-provider') || 'openrouter';
  let baseUrl = picker.getAttribute('data-base-url') || '';
  if (row && row.classList.contains('chain-row')) {
    prov = (row.querySelector('.chain-prov') || {}).value || prov;
    baseUrl = ((row.querySelector('.chain-url') || {}).value || '').trim();
  } else if (row && row.classList.contains('role-box')) {
    const rawRoleProv = ((row.querySelector('.role-prov') || {}).value || '').trim();
    const match = _findBrainChainEntry(rawRoleProv);
    prov = rawRoleProv || match.provider || prov;
    baseUrl = String(match.provider || '').toLowerCase() === String(prov || '').toLowerCase() ? (match.base_url || '') : '';
  }
  const entry = _liveModelsCache[modelCacheKey(prov, baseUrl)];
  if (!entry || !Array.isArray(entry.models) || !entry.models.length) return;
  menu.innerHTML = renderPickerMenuHtml(entry.models, inp.value);
  menu.classList.add('open');
}

function closeAllModelMenus() {
  if (!document.querySelectorAll) return;
  document.querySelectorAll('.model-menu.open').forEach(m => m.classList.remove('open'));
}

if (typeof document.addEventListener === 'function') {
  document.addEventListener('click', e => {
    if (!e.target || typeof e.target.closest !== 'function' || !e.target.closest('.model-picker')) {
      closeAllModelMenus();
    }
  });
}

async function fetchRowModels(btn, refresh) {
  const picker = btn && typeof btn.closest === 'function' ? btn.closest('.model-picker') : null;
  if (!picker) return;
  const row = picker.closest('.chain-row') || picker.closest('.role-box');
  let prov = '';
  let baseUrl = '';
  let apiKeyEnv = '';
  if (row && row.classList.contains('chain-row')) {
    prov = (row.querySelector('.chain-prov') || {}).value || 'openrouter';
    baseUrl = ((row.querySelector('.chain-url') || {}).value || '').trim();
    apiKeyEnv = ((row.querySelector('.chain-env') || {}).value || '').trim();
  } else if (row && row.classList.contains('role-box')) {
    const rawRoleProv = ((row.querySelector('.role-prov') || {}).value || '').trim();
    const match = _findBrainChainEntry(rawRoleProv);
    prov = rawRoleProv || match.provider || 'openrouter';
    baseUrl = String(match.provider || '').toLowerCase() === String(prov || '').toLowerCase() ? (match.base_url || '') : '';
  }
  picker.setAttribute('data-provider', prov);
  picker.setAttribute('data-base-url', baseUrl);
  const menu = picker.querySelector('.model-menu');
  const inp = picker.querySelector('input');
  if (btn) { btn.disabled = true; btn.textContent = '…'; }
  try {
    const res = await fetchModelsForProvider(prov, baseUrl, apiKeyEnv, refresh !== false);
    if (menu) {
      menu.innerHTML = renderPickerMenuHtml(res.models || [], '');
      menu.classList.add('open');
    }
    if (res.error || (!res.ok && res.message && !res.warning && !(res.models || []).length)) {
      showToast(res.error || res.message || ('Could not fetch models for ' + prov), 'error');
    } else {
      const label = res.source === 'live' ? (res.models || []).length + ' live models for ' + prov : (res.warning || 'Showing curated fallback for ' + prov);
      showToast(label, res.ok ? 'success' : 'info');
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Fetch'; }
  }
}

async function fetchAllBrainModels(btn) {
  const rows = Array.from(document.querySelectorAll('#brain-chain-container .chain-row'));
  const targets = rows.length ? rows.map(r => ({
    prov: (r.querySelector('.chain-prov') || {}).value || 'openrouter',
    url: ((r.querySelector('.chain-url') || {}).value || '').trim(),
    env: ((r.querySelector('.chain-env') || {}).value || '').trim(),
  })) : [{ prov: 'openrouter', url: '', env: 'OPENROUTER_API_KEY' }];
  if (btn) { btn.disabled = true; btn.textContent = 'Fetching…'; }
  try {
    let liveTotal = 0;
    let errCount = 0;
    const seen = new Set();
    for (const t of targets) {
      const k = modelCacheKey(t.prov, t.url);
      if (seen.has(k)) continue;
      seen.add(k);
      const res = await fetchModelsForProvider(t.prov, t.url, t.env, true);
      if (res && res.ok) liveTotal += (res.models || []).length;
      else if (res && res.error) errCount++;
    }
    if (liveTotal) {
      showToast('Fetched ' + liveTotal + ' live models across active chain providers.', 'success');
    } else if (errCount && errCount >= seen.size) {
      showToast('Failed to fetch models — check provider connectivity.', 'error');
    } else {
      showToast('Refreshed curated provider catalogs (add API keys for live catalogs).', 'info');
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Fetch All Active Models'; }
  }
}

const ALL_ROLES = [
  { id: 'scout', name: 'Scout', desc: 'Decision Maker & ICP scoring' },
  { id: 'writer', name: 'Writer', desc: 'Personalized cold copy & sequence generation' },
  { id: 'researcher', name: 'Deep Researcher', desc: 'OSINT web crawler & signal extractor' },
  { id: 'enricher', name: 'Clay Enricher', desc: 'Custom AI columns & structured attributes' },
  { id: 'critic', name: 'Copy Critic', desc: 'Hallucination, spam & deliverability review' },
  { id: 'handler', name: 'Handler', desc: 'Reply categorization & auto-booking' },
  { id: 'analyst', name: 'Analyst', desc: 'Campaign performance & funnel diagnostics' },
  { id: 'trainer', name: 'Trainer', desc: 'Product knowledge & objection playbook' }
];

const KNOWN_PROVIDERS = [
  'openai_compat', 'openrouter', 'openai', 'anthropic', 'deepseek', 'xai', 'gemini', 'groq',
  'together', 'mistral', 'fireworks', 'cerebras', 'ollama', 'lmstudio', 'vllm', 'custom', 'claude_cli', 'codex_cli'
];

const PROVIDER_DEFAULTS = {
  deepseek:      { model: 'deepseek-chat',                                   url: 'https://api.deepseek.com/v1',                           env: 'DEEPSEEK_API_KEY' },
  openrouter:    { model: 'openai/gpt-4o-mini',                              url: 'https://openrouter.ai/api/v1',                          env: 'OPENROUTER_API_KEY' },
  openai:        { model: 'gpt-4o-mini',                                     url: 'https://api.openai.com/v1',                             env: 'OPENAI_API_KEY' },
  anthropic:     { model: 'claude-sonnet-4-5',                               url: 'https://api.anthropic.com/v1',                          env: 'ANTHROPIC_API_KEY' },
  openai_compat: { model: 'gpt-4o-mini',                                     url: '',                                                      env: 'OPENAI_API_KEY' },
  gemini:        { model: 'gemini-2.5-flash',                                url: 'https://generativelanguage.googleapis.com/v1beta/openai', env: 'GEMINI_API_KEY' },
  groq:          { model: 'llama-3.3-70b-versatile',                         url: 'https://api.groq.com/openai/v1',                        env: 'GROQ_API_KEY' },
  xai:           { model: 'grok-3-mini',                                     url: 'https://api.x.ai/v1',                                   env: 'XAI_API_KEY' },
  mistral:       { model: 'mistral-small-latest',                            url: 'https://api.mistral.ai/v1',                             env: 'MISTRAL_API_KEY' },
  together:      { model: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',         url: 'https://api.together.xyz/v1',                           env: 'TOGETHER_API_KEY' },
  fireworks:     { model: 'accounts/fireworks/models/llama-v3p3-70b-instruct', url: 'https://api.fireworks.ai/inference/v1',               env: 'FIREWORKS_API_KEY' },
  cerebras:      { model: 'llama-3.3-70b',                                   url: 'https://api.cerebras.ai/v1',                            env: 'CEREBRAS_API_KEY' },
  ollama:        { model: 'llama3.2',                                        url: 'http://localhost:11434/v1',                             env: '' },
  lmstudio:      { model: 'local-model',                                     url: 'http://localhost:1234/v1',                              env: '' },
  vllm:          { model: 'local-model',                                     url: 'http://localhost:8000/v1',                              env: '' },
  claude_cli:    { model: 'sonnet',                                          url: '',                                                      env: '' },
  codex_cli:     { model: 'gpt-6-luna',                                      url: '',                                                      env: '' },
  custom:        { model: '',                                                url: '',                                                      env: '' },
};

let _brainInlineEnv = '';
function openBrainInlineKey(envVar, label) {
  const box = document.getElementById('brain-inline-key-box');
  if (!box) return;
  if (_brainInlineEnv === envVar && box.style.display !== 'none') {
    closeBrainInlineKey();
    return;
  }
  _brainInlineEnv = envVar;
  box.style.display = 'block';
  box.innerHTML =
    '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">' +
      '<b style="font-size:12.5px">Connect ' + escHtml(label || envVar) + '</b>' +
      '<code style="font-size:11.5px">' + escHtml(envVar) + '</code>' +
      '<input type="password" class="form-input" id="brain-inline-key-input" aria-label="' + escHtml(label || envVar) + ' API key" placeholder="Paste API key…" style="flex:1;min-width:220px;height:32px" autocomplete="off">' +
      '<button type="button" class="btn btn-primary btn-sm" onclick="saveBrainInlineKey(this)">Save &amp; Fetch Models</button>' +
      '<button type="button" class="btn btn-ghost btn-sm" onclick="closeBrainInlineKey()">Cancel</button>' +
    '</div>';
  const inp = document.getElementById('brain-inline-key-input');
  if (inp && inp.focus) inp.focus();
}

function closeBrainInlineKey() {
  _brainInlineEnv = '';
  const box = document.getElementById('brain-inline-key-box');
  if (box) { box.style.display = 'none'; box.innerHTML = ''; }
}

async function saveBrainInlineKey(btn) {
  const inp = document.getElementById('brain-inline-key-input');
  const val = ((inp && inp.value) || '').trim();
  if (!_brainInlineEnv || !val) {
    showToast('Enter an API key first.', 'error');
    return;
  }
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/settings/env', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [_brainInlineEnv]: val }),
    });
    if (res && res.success !== false) {
      const savedEnv = _brainInlineEnv;
      closeBrainInlineKey();
      showToast(savedEnv + ' saved. Refreshing model catalog…', 'success');
      await loadBrainStudio();
      if (typeof fetchAllBrainModels === 'function') fetchAllBrainModels();
    } else {
      showToast(failMsg(res, 'Could not save API key.'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function loadBrainStudio() {
  const data = await api('/api/brain/config');
  if (!data) {
    const chainEl = document.getElementById('brain-chain-container');
    const rolesEl = document.getElementById('brain-roles-grid');
    if (chainEl) chainEl.innerHTML = offlineState();
    if (rolesEl) rolesEl.innerHTML = '';
    return;
  }
  _brainConfig = data;
  window._brainEnvKeys = data.env_keys_set || {};
  if (Array.isArray(data.providers) && data.providers.length) {
    _brainProviders = data.providers;
    data.providers.forEach(p => {
      if (p && p.id) {
        PROVIDER_DEFAULTS[p.id] = {
          model: p.default_model || (PROVIDER_DEFAULTS[p.id] && PROVIDER_DEFAULTS[p.id].model) || '',
          url: p.base_url || (PROVIDER_DEFAULTS[p.id] && PROVIDER_DEFAULTS[p.id].url) || '',
          env: p.api_key_env || (PROVIDER_DEFAULTS[p.id] && PROVIDER_DEFAULTS[p.id].env) || '',
        };
      }
    });
  }

  const keyBar = document.getElementById('brain-key-bar');
  if (keyBar && data.env_keys_set) {
    keyBar.innerHTML = '<span class="chain-key-lbl">Env API keys:</span>' + Object.entries(data.env_keys_set).map(([k, ok]) => {
      const short = k.replace(/_API_KEY$/, '').toLowerCase();
      return '<button type="button" class="chip' + (ok ? ' on' : '') + '" onclick="openBrainInlineKey(' + jsq(k) + ',' + jsq(short) + ')" title="' +
        escHtml(k + (ok ? ' configured — click to update key' : ' not set — click to paste key')) + '">' +
        escHtml(short) + (ok ? ' ✓' : ' +') + '</button>';
    }).join('');
  }

  const routerToggle = document.getElementById('brain-activate-router');
  if (routerToggle) routerToggle.checked = !!data.transport_active;

  // Render budget & spend
  const maxUsd = (data.budget && data.budget.max_usd_per_day != null) ? Number(data.budget.max_usd_per_day) : 5.0;
  const spentUsd = (data.spend && data.spend.spend_today_usd != null) ? Number(data.spend.spend_today_usd) : 0.0;

  const spendEl = document.getElementById('brain-spend-usd');
  if (spendEl) spendEl.textContent = '$' + spentUsd.toFixed(4);
  const capEl = document.getElementById('brain-spend-cap');
  if (capEl) capEl.textContent = `of $${maxUsd.toFixed(2)}/day limit`;
  const inpEl = document.getElementById('brain-max-usd');
  if (inpEl) inpEl.value = maxUsd;

  const pct = maxUsd > 0 ? Math.min(100, Math.round((spentUsd / maxUsd) * 100)) : 0;
  const barEl = document.getElementById('brain-budget-bar');
  if (barEl) {
    barEl.style.width = pct + '%';
    barEl.className = 'progress-fill ' + (pct >= 90 ? 'red' : pct >= 70 ? 'yellow' : 'emerald');
  }
  const statusEl = document.getElementById('brain-budget-status');
  if (statusEl) {
    if (maxUsd > 0 && spentUsd >= maxUsd) {
      statusEl.textContent = 'Budget Exhausted';
      statusEl.className = 'badge t-bad';
    } else if (maxUsd > 0 && pct >= 80) {
      statusEl.textContent = 'Near Limit';
      statusEl.className = 'badge t-waiting';
    } else {
      statusEl.textContent = 'Active';
      statusEl.className = 'badge t-good';
    }
  }

  // Render Chain
  renderBrainChain(data.chain || []);

  // Render Roles
  renderBrainRoles(data.profiles || {});
}

function onChainProviderChange(selectEl) {
  const row = selectEl && selectEl.closest('.chain-row');
  if (!row) return;
  const prov = (selectEl.value || '').toLowerCase();
  const def = own(PROVIDER_DEFAULTS, prov);
  if (!def) return;
  const modelEl = row.querySelector('.chain-model');
  const urlEl = row.querySelector('.chain-url');
  const envEl = row.querySelector('.chain-env');
  const knownModels = new Set(Object.values(PROVIDER_DEFAULTS).map(d => d.model).filter(Boolean));
  const knownUrls = new Set(Object.values(PROVIDER_DEFAULTS).map(d => d.url).filter(Boolean));
  const knownEnvs = new Set(Object.values(PROVIDER_DEFAULTS).map(d => d.env).filter(Boolean));
  if (modelEl && (!modelEl.value.trim() || knownModels.has(modelEl.value.trim()))) {
    modelEl.value = def.model;
  }
  if (urlEl && (!urlEl.value.trim() || knownUrls.has(urlEl.value.trim()))) {
    urlEl.value = def.url;
  }
  if (envEl && (!envEl.value.trim() || knownEnvs.has(envEl.value.trim()))) {
    envEl.value = def.env;
  }
}

function renderBrainChain(chain) {
  const container = document.getElementById('brain-chain-container');
  if (!container) return;
  if (!chain || !chain.length) {
    container.innerHTML = '<div class="inset" style="text-align:center;color:var(--text-2);padding:14px;">No fallback chain configured. Requests will use default openai_compat.</div>';
    return;
  }
  container.innerHTML = chain.map((item, idx) => {
    const rawProv = (item.provider || '').trim();
    const provLower = rawProv.toLowerCase();
    const provList = _brainProviders.length ? _brainProviders.map(p => p.id) : KNOWN_PROVIDERS;
    const opts = (!rawProv || provList.includes(provLower)) ? provList : [rawProv, ...provList];
    const keyMap = window._brainEnvKeys || {};
    const envVar = String(item.api_key_env || '').trim();
    const hasKey = !envVar || keyMap[envVar] === true;
    return `
      <div class="chain-row${hasKey ? '' : ' is-unconfigured'}" data-idx="${idx}">
        <span class="chain-idx">${idx + 1}</span>
        <select class="form-input chain-prov" aria-label="Chain step ${idx + 1} provider" onchange="onChainProviderChange(this)">
          ${opts.map(p => `<option value="${escHtml(p)}" ${p.toLowerCase() === provLower ? 'selected' : ''}>${escHtml(p)}</option>`).join('')}
        </select>
        <div class="model-picker" data-provider="${escHtml(rawProv || 'openrouter')}" data-base-url="${escHtml(item.base_url || '')}">
          <div class="model-input-row">
            <input type="text" class="form-input chain-model" aria-label="Chain step ${idx + 1} model" placeholder="Model ID (e.g. deepseek-chat)" value="${escHtml(item.model || '')}" oninput="filterPickerMenu(this)" onfocus="filterPickerMenu(this)">
            <button type="button" class="model-fetch-btn" title="Fetch live models from provider" onclick="fetchRowModels(this, true)">Fetch</button>
          </div>
          <div class="model-menu" role="listbox" aria-label="Available models"></div>
        </div>
        <input type="text" class="form-input chain-url" aria-label="Chain step ${idx + 1} base URL" placeholder="Base URL (optional)" value="${escHtml(item.base_url || '')}">
        <input type="text" class="form-input chain-env" aria-label="Chain step ${idx + 1} API key variable" placeholder="API Key Env (e.g. DEEPSEEK_API_KEY)" value="${escHtml(item.api_key_env || '')}">
        <span class="chain-order-btns">
          <button type="button" class="btn btn-ghost btn-sm" title="Move up" aria-label="Move chain step up" onclick="moveChainRow(this, -1)">&#8593;</button>
          <button type="button" class="btn btn-ghost btn-sm" title="Move down" aria-label="Move chain step down" onclick="moveChainRow(this, 1)">&#8595;</button>
          <button type="button" class="btn btn-ghost" title="Remove" aria-label="Remove chain step ${idx + 1}" onclick="removeChainRow(this)"><svg class="icon" aria-hidden="true"><use href="#i-close"/></svg></button>
        </span>
      </div>
    `;
  }).join('');
}

function _reindexChainRows() {
  if (!document.querySelectorAll) return;
  const rows = document.querySelectorAll('#brain-chain-container .chain-row');
  rows.forEach((r, i) => {
    r.dataset.idx = i;
    const idxEl = r.querySelector('.chain-idx');
    if (idxEl) idxEl.textContent = i + 1;
  });
}

function addChainRow() {
  const container = document.getElementById('brain-chain-container');
  if (!container) return;
  const idx = container.querySelectorAll('.chain-row').length;
  if (idx === 0) container.innerHTML = '';
  const defProv = 'deepseek';
  const def = PROVIDER_DEFAULTS[defProv];
  const provList = _brainProviders.length ? _brainProviders.map(p => p.id) : KNOWN_PROVIDERS;
  const div = document.createElement('div');
  div.className = 'chain-row';
  div.dataset.idx = idx;
  div.innerHTML = `
    <span class="chain-idx">${idx + 1}</span>
    <select class="form-input chain-prov" aria-label="Chain step ${idx + 1} provider" onchange="onChainProviderChange(this)">
      ${provList.map(p => `<option value="${escHtml(p)}" ${p === defProv ? 'selected' : ''}>${escHtml(p)}</option>`).join('')}
    </select>
    <div class="model-picker" data-provider="${escHtml(defProv)}" data-base-url="${escHtml(def.url)}">
      <div class="model-input-row">
        <input type="text" class="form-input chain-model" aria-label="Chain step ${idx + 1} model" placeholder="Model ID" value="${escHtml(def.model)}" oninput="filterPickerMenu(this)" onfocus="filterPickerMenu(this)">
        <button type="button" class="model-fetch-btn" title="Fetch live models from provider" onclick="fetchRowModels(this, true)">Fetch</button>
      </div>
      <div class="model-menu" role="listbox" aria-label="Available models"></div>
    </div>
    <input type="text" class="form-input chain-url" aria-label="Chain step ${idx + 1} base URL" placeholder="Base URL (optional)" value="${escHtml(def.url)}">
    <input type="text" class="form-input chain-env" aria-label="Chain step ${idx + 1} API key variable" placeholder="API Key Env (e.g. DEEPSEEK_API_KEY)" value="${escHtml(def.env)}">
    <span class="chain-order-btns">
      <button type="button" class="btn btn-ghost btn-sm" title="Move up" aria-label="Move chain step up" onclick="moveChainRow(this, -1)">&#8593;</button>
      <button type="button" class="btn btn-ghost btn-sm" title="Move down" aria-label="Move chain step down" onclick="moveChainRow(this, 1)">&#8595;</button>
      <button type="button" class="btn btn-ghost" title="Remove" aria-label="Remove chain step ${idx + 1}" onclick="removeChainRow(this)"><svg class="icon" aria-hidden="true"><use href="#i-close"/></svg></button>
    </span>
  `;
  container.appendChild(div);
}

function moveChainRow(btn, dir) {
  const row = btn && typeof btn.closest === 'function' ? btn.closest('.chain-row') : null;
  const container = document.getElementById('brain-chain-container');
  if (!row || !container) return;
  if (dir < 0 && row.previousElementSibling && row.previousElementSibling.classList.contains('chain-row')) {
    container.insertBefore(row, row.previousElementSibling);
  } else if (dir > 0 && row.nextElementSibling && row.nextElementSibling.classList.contains('chain-row')) {
    container.insertBefore(row.nextElementSibling, row);
  }
  _reindexChainRows();
}

function removeChainRow(btn) {
  const row = btn.closest('.chain-row');
  if (row) row.remove();
  _reindexChainRows();
}

function readBrainBudgetUsd() {
  const el = document.getElementById('brain-max-usd');
  if (el && el.value !== '') {
    const n = parseFloat(el.value);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return (_brainConfig && _brainConfig.budget && Number(_brainConfig.budget.max_usd_per_day)) || 5;
}

function readBrainChainFromDom() {
  if (!document.querySelectorAll) return [];
  const rows = document.querySelectorAll('#brain-chain-container .chain-row');
  const chain = [];
  rows.forEach(r => {
    const prov = (r.querySelector('.chain-prov') || {}).value || 'openai_compat';
    const model = ((r.querySelector('.chain-model') || {}).value || '').trim();
    const url = ((r.querySelector('.chain-url') || {}).value || '').trim();
    const env = ((r.querySelector('.chain-env') || {}).value || '').trim();
    chain.push({ provider: prov, model, base_url: url, api_key_env: env });
  });
  return chain;
}

function readBrainRolesFromDom() {
  if (!document.querySelectorAll) return (_brainConfig && _brainConfig.profiles) || {};
  const boxes = document.querySelectorAll('#brain-roles-grid .role-box');
  if (!boxes.length) return (_brainConfig && _brainConfig.profiles) || {};
  const profiles = {};
  boxes.forEach(b => {
    const roleId = b.dataset.role;
    const model = ((b.querySelector('.role-model') || {}).value || '').trim();
    const prov = ((b.querySelector('.role-prov') || {}).value || '').trim();
    profiles[roleId] = { model, provider: prov };
  });
  return profiles;
}

async function toggleActivateRouter(enabled) {
  const toggle = document.getElementById('brain-activate-router');
  const domChain = readBrainChainFromDom();
  const payload = {
    activate_router: !!enabled,
    budget: { max_usd_per_day: readBrainBudgetUsd() },
    chain: domChain.length ? domChain : ((_brainConfig && Array.isArray(_brainConfig.chain) && _brainConfig.chain.length) ? _brainConfig.chain : undefined),
    profiles: readBrainRolesFromDom(),
  };
  const res = await api('/api/brain/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (res && res.success) {
    showToast(enabled ? 'AI Router activated.' : 'AI Router deactivated.', 'success');
    loadBrainStudio();
  } else {
    if (toggle) toggle.checked = !enabled;
    showToast((res && res.message) || 'Failed to update AI Router state.', 'error');
  }
}

async function saveBrainBudget(btn) {
  const val = readBrainBudgetUsd();
  const domChain = readBrainChainFromDom();
  const payload = {
    budget: { max_usd_per_day: val },
    max_usd_per_day: val,
    profiles: readBrainRolesFromDom(),
  };
  const effectiveChain = domChain.length ? domChain : (_brainConfig && Array.isArray(_brainConfig.chain) ? _brainConfig.chain : []);
  if (effectiveChain.length) payload.chain = effectiveChain;
  return withBtnLock(btn, async () => {
    const res = await api('/api/brain/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res && res.success) { showToast('Daily budget updated.', 'success'); loadBrainStudio(); }
    else showToast((res && res.message) || 'Failed to update budget.', 'error');
  });
}

async function saveBrainChain(btn) {
  const chain = readBrainChainFromDom();
  if (!chain.length) { showToast('Add at least one provider in the chain.', 'error'); return; }
  const payload = {
    budget: { max_usd_per_day: readBrainBudgetUsd() },
    chain,
    profiles: readBrainRolesFromDom(),
  };
  return withBtnLock(btn, async () => {
    const res = await api('/api/brain/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res && res.success) { showToast('Fallback chain saved.', 'success'); loadBrainStudio(); }
    else showToast((res && res.message) || 'Failed to save chain.', 'error');
  });
}

function renderBrainRoles(profiles) {
  const grid = document.getElementById('brain-roles-grid');
  if (!grid) return;
  const provList = _brainProviders.length ? _brainProviders.map(p => p.id) : KNOWN_PROVIDERS;
  grid.innerHTML = ALL_ROLES.map(role => {
    const p = profiles[role.id] || {};
    const curProv = String(p.provider || '').trim();
    const opts = (!curProv || provList.includes(curProv.toLowerCase())) ? provList : [curProv, ...provList];
    return `
      <div class="role-box" data-role="${role.id}">
        <div class="role-box-head">
          <b>${role.name}</b>
          <span>${role.desc}</span>
        </div>
        <div class="role-box-inputs">
          <div class="model-picker" data-provider="${escHtml(curProv || 'openrouter')}" data-base-url="">
            <div class="model-input-row">
              <input type="text" class="form-input role-model" aria-label="${escHtml(role.name)} model override" placeholder="Inherit chain (or type model)" value="${escHtml(p.model || '')}" oninput="filterPickerMenu(this)" onfocus="filterPickerMenu(this)">
              <button type="button" class="model-fetch-btn" title="Fetch live models" onclick="fetchRowModels(this, true)">Fetch</button>
            </div>
            <div class="model-menu" role="listbox"></div>
          </div>
          <select class="form-input role-prov" aria-label="${escHtml(role.name)} provider override">
            <option value="">Inherit chain</option>
            ${opts.map(pr => `<option value="${escHtml(pr)}" ${pr.toLowerCase() === curProv.toLowerCase() && curProv ? 'selected' : ''}>${escHtml(pr)}</option>`).join('')}
          </select>
        </div>
      </div>
    `;
  }).join('');
}

async function saveBrainRoles(btn) {
  const profiles = readBrainRolesFromDom();
  const domChain = readBrainChainFromDom();
  const chain = domChain.length ? domChain : ((_brainConfig && _brainConfig.chain) ? _brainConfig.chain : []);
  const payload = {
    budget: { max_usd_per_day: readBrainBudgetUsd() },
    chain: chain,
    profiles: profiles
  };
  return withBtnLock(btn, async () => {
    const res = await api('/api/brain/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (res && res.success) { showToast('Role routing saved.', 'success'); loadBrainStudio(); }
    else showToast((res && res.message) || 'Failed to save roles.', 'error');
  });
}

async function runBrainDoctor() {
  const btn = document.getElementById('brain-doctor-btn');
  const statusEl = document.getElementById('brain-doctor-status');
  const panel = document.getElementById('brain-doctor-results');
  if (btn) btn.disabled = true;
  if (statusEl) statusEl.textContent = 'Probing endpoints...';
  if (panel) panel.style.display = 'none';

  try {
    const data = await api('/api/brain/doctor?network=1');
    if (!data) {
      if (statusEl) statusEl.textContent = 'Doctor check failed.';
      return;
    }
    const providers = data.providers || data.checks || [];
    const readyCount = providers.filter(c => c && c.ok).length;
    if (statusEl) {
      statusEl.textContent = data.summary || `Completed — ${readyCount}/${providers.length} provider(s) ready.`;
    }
    if (panel) {
      panel.innerHTML = providers.map(c => {
        const sub = [c.model, c.base_url].filter(Boolean).map(escHtml).join(' &middot; ');
        const statusText = c.ok ? 'Ready' : escHtml(c.error || c.detail || 'Failed');
        const latNum = Number(c.latency_ms);
        const latHtml = (c.latency_ms != null && c.latency_ms !== '' && Number.isFinite(latNum))
          ? `<span class="meta">${Math.round(latNum * 10) / 10}ms</span>` : '';
        return `
          <div class="doctor-row">
            <div>
              <b>${escHtml(c.name || c.provider || '')}</b>
              ${sub ? `<div class="meta" style="font-size:11px;color:var(--text-2)">${sub}</div>` : ''}
            </div>
            <div style="display:flex;align-items:center;gap:8px;">
              <span class="email-tag ${c.ok ? 'verified' : 'invalid'}" title="${escHtml(c.detail || '')}">${statusText}</span>
              ${latHtml}
            </div>
          </div>
        `;
      }).join('') || '<div class="meta">No provider checks returned.</div>';
      panel.style.display = 'block';
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function runBrainProbe() {
  const role = (document.getElementById('probe-role') || {}).value || 'scout';
  const domain = ((document.getElementById('probe-domain') || {}).value || '').trim();
  const promptEl = document.getElementById('probe-prompt');
  const customPrompt = promptEl ? (promptEl.value || '').trim() : '';
  const prompt = customPrompt || (domain ? `Verify connectivity for ${domain}. Reply with OK.` : 'Reply with the single word OK.');
  const btn = document.getElementById('probe-btn');
  const out = document.getElementById('probe-output');
  if (btn) btn.disabled = true;
  if (out) { out.style.display = 'block'; out.textContent = 'Sending probe via ' + role + '...'; }

  try {
    const payload = { live: true, role, prompt };
    if (domain) payload.domain = domain;
    const data = await api('/api/brain/probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (out) {
      out.textContent = data
        ? JSON.stringify(data, null, 2)
        : 'Error: Probe request failed or dashboard server unreachable.';
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Clay AI Custom Columns
// ═══════════════════════════════════════════════════════════════════════════

const ENRICHMENT_PRESETS = [
  {
    key: 'tech_stack',
    name: 'Tech Stack & Tools',
    output_type: 'text',
    use_web_search: false,
    prompt: 'List visible booking tools, CRMs, chat widgets, analytics, or payments software used on this company site.',
  },
  {
    key: 'hiring_signals',
    name: 'Hiring & Growth',
    output_type: 'text',
    use_web_search: false,
    prompt: 'Summarize open roles, new locations, or expansion signals visible on the company website.',
  },
  {
    key: 'personalization_hook',
    name: 'Personalization Hook',
    output_type: 'text',
    use_web_search: false,
    prompt: 'Write one crisp cold-email opening observation anchored in specific facts visible on their website.',
  },
  {
    key: 'buyer_pain',
    name: 'Buyer Pain Angle',
    output_type: 'text',
    use_web_search: false,
    prompt: 'Identify the highest-leverage workflow or lead-conversion bottleneck suggested by their site.',
  },
];

function renderEnrichmentPresetsHtml(existingCols) {
  const existingKeys = new Set((existingCols || []).map(c => String(c.key || c.id || '').toLowerCase()));
  return '<div class="clay-presets-strip">' +
    '<span class="muted" style="font-size:12px;font-weight:500;">1-Click Starter Columns:</span>' +
    ENRICHMENT_PRESETS.map(p => {
      const exists = existingKeys.has(p.key);
      return exists
        ? '<span class="tag accent">' + escHtml(p.name) + ' &#10003;</span>'
        : '<button type="button" class="btn btn-secondary btn-sm" onclick="addPresetEnrichmentCol(' + jsq(p.key) + ', this)">+ ' + escHtml(p.name) + '</button>';
    }).join('') +
  '</div>';
}

async function addPresetEnrichmentCol(presetKey, btn) {
  const p = ENRICHMENT_PRESETS.find(x => x.key === presetKey);
  if (!p) return;
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/enrichment/columns', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: p.name,
        key: p.key,
        prompt: p.prompt,
        output_type: p.output_type,
        output_format: p.output_type,
        value_type: p.output_type,
        use_web_search: p.use_web_search,
      }),
    });
    if (res && res.success) {
      const drawer = document.getElementById('enrichment-cols-drawer');
      if (drawer) drawer.open = true;
      showToast('Added "' + p.name + '" AI column.', 'success');
      await loadEnrichment();
    } else {
      showToast((res && res.message) || 'Could not add preset column.', 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

let _enrichmentData = null;
let _enrichmentQuery = '';
let _armedDeleteEnrichColId = null;

function setEnrichmentQuery(q) {
  _enrichmentQuery = String(q || '');
  renderEnrichmentMatrix();
}

async function loadEnrichment() {
  const list = document.getElementById('clay-column-list');
  const matrixEl = document.getElementById('clay-matrix-table');
  if (!list) return;
  const data = await api('/api/enrichment/columns');
  if (!data) {
    list.innerHTML = offlineState();
    if (matrixEl) matrixEl.innerHTML = offlineState();
    return;
  }
  _enrichmentData = data;
  const cols = data.columns || [];
  const runEnrBtn = document.getElementById('enrichment-run-btn');
  if (runEnrBtn) {
    runEnrBtn.disabled = !cols.length;
    runEnrBtn.className = cols.length ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm';
    runEnrBtn.title = cols.length ? 'Run enrichment across un-enriched companies' : 'Add at least one AI column first';
  }
  const presetsHtml = renderEnrichmentPresetsHtml(cols);
  if (!cols.length) {
    list.innerHTML = presetsHtml + emptyState(icon('enrichment'), 'No AI columns yet',
      'Pick a 1-click starter column above or click <b>+ Add AI Column</b> to define a custom prompt.');
  } else {
    list.innerHTML = presetsHtml + cols.map(col => {
      const colId = col.id || col.key || '';
      const colKey = col.key || col.id || '';
      const colType = col.output_type || col.output_format || col.value_type || 'text';
      const delArmed = _armedDeleteEnrichColId === colId;
      return `
        <div class="clay-col-item">
          <div>
            <h4>${escHtml(col.name)} <span class="tag" style="text-transform:none;font-weight:normal">${escHtml(colKey)}</span> <span class="tag accent">${escHtml(colType)}</span>${col.use_web_search ? ' <span class="tag">Web Search</span>' : ''}</h4>
            <p>${escHtml(col.prompt || 'No instruction prompt.')}</p>
          </div>
          <div class="clay-col-actions">
            <button type="button" class="btn btn-secondary btn-sm" onclick="runEnrichmentColumn(${jsq(colId)}, this)">Run Column</button>
            <button type="button" class="btn btn-ghost btn-sm" onclick="openEditColumnModal(${jsq(colId)})">Edit</button>
            <button type="button" class="btn btn-ghost btn-sm" title="Delete Column" onclick="deleteEnrichmentCol(${jsq(colId)})">${delArmed ? 'Confirm?' : '<svg class="icon" aria-hidden="true"><use href="#i-close"/></svg>'}</button>
          </div>
        </div>
      `;
    }).join('');
  }
  renderEnrichmentMatrix();
}

function renderEnrichmentMatrix() {
  const matrixEl = document.getElementById('clay-matrix-table');
  const data = _enrichmentData;
  if (!matrixEl || !data) return;
  const cols = data.columns || [];
  const vals = data.values || {};
  const companiesMap = data.companies || {};
  const presetsHtml = renderEnrichmentPresetsHtml(cols);
  const prevCard = typeof matrixEl.querySelector === 'function' ? matrixEl.querySelector('.table-card') : null;
  const prevScroll = prevCard ? (prevCard.scrollLeft || 0) : 0;
  const allCompanyIds = Object.keys(companiesMap);
  for (const cid of Object.keys(vals)) {
    if (!Object.prototype.hasOwnProperty.call(companiesMap, cid)) allCompanyIds.push(cid);
  }
  const summaryEl = document.getElementById('enrichment-cols-summary');
  if (summaryEl) {
    if (!cols.length) {
      summaryEl.textContent = 'Add a starter column or custom prompt';
    } else if (!allCompanyIds.length) {
      summaryEl.textContent = cols.length + (cols.length === 1 ? ' column' : ' columns') + ' · no companies yet';
    } else {
      let filled = 0;
      const total = allCompanyIds.length * cols.length;
      for (const cid of allCompanyIds) {
        const compVals = vals[cid] || {};
        for (const col of cols) {
          const cell = compVals[col.id] || (col.key ? compVals[col.key] : null);
          const rawVal = cell && cell.value ? String(cell.value).trim() : '';
          const isErr = cell && (cell.status === 'error' || /^error:/i.test(rawVal));
          if (rawVal && !isErr) filled += 1;
        }
      }
      const pct = total ? Math.round((filled / total) * 100) : 0;
      summaryEl.textContent = cols.length + (cols.length === 1 ? ' column' : ' columns') + ' · ' + filled + '/' + total + ' cells filled (' + pct + '%)';
    }
  }
  if (!allCompanyIds.length || !cols.length) {
    const emptyDesc = (!cols.length && allCompanyIds.length)
      ? 'Pick a 1-click starter column above or click + Add AI Column to enrich your ' + allCompanyIds.length + ' discovered companies.'
      : 'Add an AI column above and discover companies to view and export enriched matrix data.';
    matrixEl.innerHTML = (!cols.length ? presetsHtml : '') +
      emptyState(icon('enrichment'), 'No matrix rows yet', emptyDesc);
    return;
  }
  const q = _enrichmentQuery.trim().toLowerCase();
  const companyIds = !q ? allCompanyIds : allCompanyIds.filter(cid => {
    const comp = companiesMap[cid] || { id: cid, name: cid, domain: '', industry: '' };
    const hay = [comp.name, comp.domain, comp.industry].join(' ').toLowerCase();
    if (hay.includes(q)) return true;
    const compVals = vals[cid] || {};
    return cols.some(col => {
      const cell = compVals[col.id] || (col.key ? compVals[col.key] : null);
      return cell && cell.value && String(cell.value).toLowerCase().includes(q);
    });
  });
  if (!companyIds.length) {
    matrixEl.innerHTML = emptyState(icon('discover'), 'No matching companies',
      'No enriched rows match "' + escHtml(_enrichmentQuery.trim()) + '".');
    return;
  }
  let mHtml = '<div class="hint" style="margin-bottom:8px">Showing ' + companyIds.length + ' of ' + allCompanyIds.length + ' companies</div>' +
    '<div class="table-card" style="overflow-x:auto"><table class="clay-table nowrap"><thead><tr>' +
    '<th>Company</th><th>Domain</th>';
  for (const col of cols) {
    mHtml += '<th>' + escHtml(col.name || col.key || col.id) + '</th>';
  }
  mHtml += '<th>Actions</th></tr></thead><tbody>';
  for (const cid of companyIds) {
    const comp = companiesMap[cid] || { id: cid, name: cid, domain: '' };
    const compVals = vals[cid] || {};
    const domainUrl = comp.domain ? (isHttpUrl(comp.domain) ? comp.domain : 'https://' + comp.domain) : '';
    const domainCell = safeHref(domainUrl)
      ? '<a href="' + safeHref(domainUrl) + '" target="_blank" rel="noopener noreferrer">' + escHtml(comp.domain) + '</a>'
      : escHtml(comp.domain || '');
    mHtml += '<tr><td class="cell-main">' + escHtml(comp.name || cid) + '</td><td>' + domainCell + '</td>';
    for (const col of cols) {
      const cell = compVals[col.id] || (col.key ? compVals[col.key] : null);
      const rawVal = cell && cell.value ? String(cell.value) : '';
      const isErrCell = cell && (cell.status === 'error' || /^error:/i.test(rawVal));
      let valHtml = '<span class="muted">—</span>';
      if (isErrCell) {
        valHtml = '<button type="button" class="badge t-bad" style="cursor:pointer" title="' + escHtml(rawVal || 'Enrichment error') + '" onclick="openClayCellModal(' + jsq(comp.name || cid) + ',' + jsq(col.name || col.key || '') + ',' + jsq(rawVal || 'Enrichment failed.') + ',' + jsq((cell && cell.source_url) || '') + ')">Error</button>';
      } else if (rawVal) {
        valHtml = '<button type="button" class="clay-cell-btn" onclick="openClayCellModal(' + jsq(comp.name || cid) + ',' + jsq(col.name || col.key || '') + ',' + jsq(rawVal) + ',' + jsq((cell && cell.source_url) || '') + ')">' + escHtml(rawVal) + '</button>';
      }
      let srcHost = 'source';
      if (cell && cell.source_url) {
        try { srcHost = new URL(cell.source_url).hostname.replace(/^www\./, ''); } catch { srcHost = 'source'; }
      }
      const srcLink = (cell && cell.source_url && safeHref(cell.source_url))
        ? '<a href="' + safeHref(cell.source_url) + '" target="_blank" rel="noopener noreferrer" class="source-pill" title="' + escHtml(cell.source_url) + '">' + escHtml(srcHost) + ' &#8599;</a>'
        : '';
      mHtml += '<td class="clay-cell" title="' + escHtml(rawVal) + '"><div class="clay-cell-wrap">' + valHtml + srcLink + '</div></td>';
    }
    mHtml += '<td><button class="btn btn-secondary btn-sm" onclick="runCompanyEnrichment(' + jsq(cid) + ', this)">Run</button></td></tr>';
  }
  matrixEl.innerHTML = mHtml + '</tbody></table></div>';
  if (prevScroll > 0 && typeof matrixEl.querySelector === 'function') {
    const nextCard = matrixEl.querySelector('.table-card');
    if (nextCard) nextCard.scrollLeft = prevScroll;
  }
}

async function runEnrichmentColumn(colId, btn) {
  if (!colId) return;
  const limit = Number((document.getElementById('enrichment-batch-limit') || {}).value || 10);
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/enrichment/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ column_id: colId, limit }),
    });
    if (res && res.success) {
      showToast('Column enrichment completed.', 'success');
      loadEnrichment();
    } else {
      showToast((res && res.message) || 'Column enrichment failed.', 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

function openAddColumnModal() {
  const titleEl = document.getElementById('enrichment-dialog-title');
  const editEl = document.getElementById('col-edit-id');
  const submitEl = document.getElementById('col-submit-btn');
  const nameEl = document.getElementById('col-name');
  const keyEl = document.getElementById('col-key');
  const promptEl = document.getElementById('col-prompt');
  const typeEl = document.getElementById('col-type');
  const webEl = document.getElementById('col-web-search');
  if (titleEl) titleEl.textContent = 'Add Custom AI Column';
  if (submitEl) submitEl.textContent = 'Save Column';
  if (editEl) editEl.value = '';
  if (nameEl) nameEl.value = '';
  if (keyEl) { keyEl.value = ''; keyEl.disabled = false; }
  if (promptEl) promptEl.value = '';
  if (typeEl) typeEl.value = 'text';
  if (webEl) webEl.checked = false;
  const d = document.getElementById('enrichment-dialog');
  if (d && d.showModal) d.showModal();
}

function openEditColumnModal(colId) {
  const cols = (_enrichmentData && Array.isArray(_enrichmentData.columns)) ? _enrichmentData.columns : [];
  const col = cols.find(c => String(c.id || c.key) === String(colId));
  if (!col) return;
  const titleEl = document.getElementById('enrichment-dialog-title');
  const editEl = document.getElementById('col-edit-id');
  const submitEl = document.getElementById('col-submit-btn');
  const nameEl = document.getElementById('col-name');
  const keyEl = document.getElementById('col-key');
  const promptEl = document.getElementById('col-prompt');
  const typeEl = document.getElementById('col-type');
  const webEl = document.getElementById('col-web-search');
  if (titleEl) titleEl.textContent = 'Edit AI Column';
  if (submitEl) submitEl.textContent = 'Update Column';
  if (editEl) editEl.value = String(col.id || col.key);
  if (nameEl) nameEl.value = col.name || '';
  if (keyEl) { keyEl.value = col.key || col.id || ''; keyEl.disabled = true; }
  if (promptEl) promptEl.value = col.prompt || '';
  if (typeEl) typeEl.value = col.output_type || col.output_format || col.value_type || 'text';
  if (webEl) webEl.checked = !!col.use_web_search;
  const d = document.getElementById('enrichment-dialog');
  if (d && d.showModal) d.showModal();
}

function closeAddColumnModal() {
  const d = document.getElementById('enrichment-dialog');
  if (d && d.close) d.close();
}

function openClayCellModal(companyName, colName, valueText, sourceUrl) {
  const titleEl = document.getElementById('clay-cell-dialog-title');
  const bodyEl = document.getElementById('clay-cell-body');
  if (titleEl) titleEl.textContent = [companyName, colName].filter(Boolean).join(' · ') || 'AI Enrichment Cell';
  if (bodyEl) {
    const srcHtml = (sourceUrl && safeHref(sourceUrl))
      ? '<p style="margin-top:10px"><a href="' + safeHref(sourceUrl) + '" target="_blank" rel="noopener noreferrer" class="source-pill">View source &#8599;</a></p>'
      : '';
    bodyEl.innerHTML = '<pre class="clay-cell-pre">' + escHtml(valueText || '') + '</pre>' + srcHtml;
  }
  const d = document.getElementById('clay-cell-dialog');
  if (d && d.showModal) d.showModal();
}

function closeClayCellModal() {
  const d = document.getElementById('clay-cell-dialog');
  if (d && d.close) d.close();
}

(function wireEnrichmentDialog() {
  const d = document.getElementById('enrichment-dialog');
  if (d) d.addEventListener('click', e => { if (e.target === d) closeAddColumnModal(); });
  const c = document.getElementById('clay-cell-dialog');
  if (c) c.addEventListener('click', e => { if (e.target === c) closeClayCellModal(); });
})();

function autoSlugColKey(val) {
  if ((document.getElementById('col-edit-id')?.value || '').trim()) return;
  const keyEl = document.getElementById('col-key');
  if (keyEl) keyEl.value = String(val || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

async function submitAddColumn(btn) {
  const editId = ((document.getElementById('col-edit-id') || {}).value || '').trim();
  const name = ((document.getElementById('col-name') || {}).value || '').trim();
  const key = ((document.getElementById('col-key') || {}).value || '').trim();
  const prompt = ((document.getElementById('col-prompt') || {}).value || '').trim();
  const type = ((document.getElementById('col-type') || {}).value || 'text').trim();
  const useWebSearch = !!(document.getElementById('col-web-search') || {}).checked;

  if (!name || (!editId && !key) || !prompt) { showToast('Please enter Name, Key, and AI Prompt.', 'error'); return; }
  const submitBtn = btn || document.getElementById('col-submit-btn');
  return withBtnLock(submitBtn, async () => {
    const url = editId ? ('/api/enrichment/columns/' + encodeURIComponent(editId)) : '/api/enrichment/columns';
    const res = await api(url, {
      method: editId ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: name,
        key: key,
        prompt: prompt,
        output_type: type,
        output_format: type,
        value_type: type,
        use_web_search: useWebSearch
      })
    });
    if (res && res.success) {
      if (!editId) {
        const drawer = document.getElementById('enrichment-cols-drawer');
        if (drawer) drawer.open = true;
      }
      showToast(editId ? 'Custom column updated.' : 'Custom column added.', 'success');
      closeAddColumnModal();
      loadEnrichment();
    } else {
      showToast((res && res.message) || (editId ? 'Failed to update column.' : 'Failed to add column.'), 'error');
    }
  });
}

async function deleteEnrichmentCol(colId) {
  if (_armedDeleteEnrichColId !== colId) {
    _armedDeleteEnrichColId = colId;
    loadEnrichment();
    return;
  }
  _armedDeleteEnrichColId = null;
  const res = await api('/api/enrichment/columns/' + encodeURIComponent(colId), { method: 'DELETE' });
  if (res && res.success) { showToast('Column deleted.', 'success'); loadEnrichment(); }
  else showToast((res && res.message) || 'Failed to delete column.', 'error');
}

async function triggerEnrichmentRun() {
  const btn = document.getElementById('enrichment-run-btn');
  const statusEl = document.getElementById('enrichment-run-status');
  const limit = Number((document.getElementById('enrichment-batch-limit') || {}).value || 10);
  if (btn) btn.disabled = true;
  if (statusEl) statusEl.textContent = 'Enrichment running (batch limit: ' + limit + ')...';
  try {
    const res = await api('/api/enrichment/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ limit }),
    });
    if (res && res.success) {
      const count = res.enriched_cells ?? res.result ?? res.enriched_count ?? 0;
      showToast('Batch enrichment completed.', 'success');
      if (statusEl) statusEl.textContent = 'Enriched: ' + count + ' items processed.';
      loadEnrichment();
    } else {
      showToast((res && res.message) || 'Enrichment trigger failed.', 'error');
      if (statusEl) statusEl.textContent = 'Ready';
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ── Today AI Strategy & Frameworks + Interactive Copilot Drawer ──────────

let _copilotHistory = [];
let _copilotBusy = false;

async function loadTodayInsights() {
  const el = document.getElementById('today-insights');
  if (!el) return;
  const data = await api('/api/agents/insights');
  if (!data || !data.ok) {
    el.innerHTML = '<p class="muted" style="font-size:12.5px">Run an agent cycle to generate funnel diagnostics and framework performance.</p>';
    return;
  }
  const insights = Array.isArray(data.insights) ? data.insights.slice(0, 3) : [];
  const fwStats = data.framework_stats && typeof data.framework_stats === 'object' ? Object.entries(data.framework_stats) : [];
  const aiRec = data.ai_recommendation ? String(data.ai_recommendation) : '';

  let html = '';
  if (aiRec) {
    html += '<div class="insight-row" style="border-color:var(--accent-line)"><strong>AI Strategy:</strong> ' + escHtml(aiRec) + '</div>';
  }
  if (insights.length) {
    html += '<div class="insight-list" style="margin-top:' + (aiRec ? '8px' : '0') + '">' +
      insights.map(ins => '<div class="insight-row">' + escHtml(ins) + '</div>').join('') +
      '</div>';
  }
  if (fwStats.length) {
    html += '<div class="bandit-row">' +
      fwStats.map(([fw, vals]) => {
        const rep = Array.isArray(vals) ? Number(vals[0] || 0) : 0;
        const fin = Array.isArray(vals) ? Number(vals[1] || 0) : 0;
        return '<span class="bandit-pill">' + escHtml(fw) + ': ' + rep + '/' + fin + ' replies</span>';
      }).join('') +
      '</div>';
  }
  if (!html) {
    html = '<p class="muted" style="font-size:12.5px">Collecting baseline campaign metrics…</p>';
  }
  el.innerHTML = html;
}

let _copilotPrevFocus = null;

function toggleCopilotDrawer(forceState) {
  const drawer = document.getElementById('copilot-drawer');
  if (!drawer) return;
  const open = typeof forceState === 'boolean' ? forceState : !drawer.classList.contains('open');
  if (open) _copilotPrevFocus = document.activeElement;
  drawer.classList.toggle('open', open);
  drawer.setAttribute('aria-hidden', open ? 'false' : 'true');
  drawer.inert = !open;
  if (open) drawer.removeAttribute('inert');
  else drawer.setAttribute('inert', '');
  if (open) {
    const inp = document.getElementById('copilot-input');
    if (inp && typeof inp.focus === 'function') setTimeout(() => inp.focus(), 60);
  } else {
    const restoreEl = (_copilotPrevFocus && document.body && document.body.contains(_copilotPrevFocus))
      ? _copilotPrevFocus
      : document.getElementById('topbar-copilot-btn');
    _copilotPrevFocus = null;
    if (restoreEl && typeof restoreEl.focus === 'function') restoreEl.focus();
  }
}

function clearCopilotChat() {
  _copilotHistory = [];
  const box = document.getElementById('copilot-messages');
  if (box) {
    box.innerHTML = '';
    _appendCopilotMsg('assistant', 'Chat cleared. Ask anything about your pipeline, campaigns, or replies.');
  }
}

function askCopilotPrompt(text) {
  const inp = document.getElementById('copilot-input');
  if (inp) inp.value = text;
  sendCopilotMessage();
}

function _appendCopilotMsg(role, text, steps) {
  const box = document.getElementById('copilot-messages');
  if (!box) return null;
  const wrap = document.createElement('div');
  wrap.className = 'copilot-msg ' + (role === 'user' ? 'user' : 'assistant');
  let html = '<div class="copilot-bubble">' + escHtml(text || '') + '</div>';
  const usedTools = Array.isArray(steps)
    ? steps.filter(s => s && s.action && s.action !== 'final').map(s => s.action)
    : [];
  if (usedTools.length) {
    html += '<div class="copilot-trace">' +
      usedTools.map(t => '<span class="copilot-tool-pill">' + escHtml(t) + '</span>').join('') +
      '</div>';
  }
  wrap.innerHTML = html;
  box.appendChild(wrap);
  box.scrollTop = box.scrollHeight;
  return wrap;
}

async function sendCopilotMessage(event) {
  if (event && typeof event.preventDefault === 'function') event.preventDefault();
  if (_copilotBusy) return;
  const inp = document.getElementById('copilot-input');
  const btn = document.getElementById('copilot-send-btn');
  const msg = inp ? String(inp.value || '').trim() : '';
  if (!msg) return;
  if (inp) inp.value = '';
  _appendCopilotMsg('user', msg);
  const pendingNode = _appendCopilotMsg('assistant', 'Thinking with pipeline tools…');
  _copilotBusy = true;
  if (btn) { btn.disabled = true; btn.textContent = '…'; }
  try {
    const res = await api('/api/copilot/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: msg, history: _copilotHistory.slice(-6) }),
    });
    if (pendingNode && typeof pendingNode.remove === 'function') pendingNode.remove();
    const answer = (res && (res.answer || res.message)) || 'Could not reach AI Copilot right now.';
    _appendCopilotMsg('assistant', answer, res && res.steps);
    if (res && res.ok) {
      _copilotHistory.push({ role: 'user', content: msg }, { role: 'assistant', content: answer });
    }
  } finally {
    _copilotBusy = false;
    if (btn) { btn.disabled = false; btn.textContent = 'Ask'; }
  }
}

if (typeof document.addEventListener === 'function') {
  document.addEventListener('click', e => {
    const t = e.target;
    document.querySelectorAll('details.more-wrap[open]').forEach(d => {
      if (!t || !d.contains(t)) d.open = false;
    });
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      document.querySelectorAll('details.more-wrap[open]').forEach(d => { d.open = false; });
      const d = document.getElementById('copilot-drawer');
      if (d && d.classList.contains('open')) toggleCopilotDrawer(false);
    }
    const target = e.target;
    const tabBtn = target && typeof target.closest === 'function' ? target.closest('[role="tab"]') : null;
    if (tabBtn && (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End')) {
      const list = tabBtn.closest('[role="tablist"]');
      if (!list) return;
      const tabs = Array.from(list.querySelectorAll('[role="tab"]')).filter(b => b.offsetParent !== null && !b.disabled);
      const curIdx = tabs.indexOf(tabBtn);
      if (curIdx < 0 || tabs.length < 2) return;
      e.preventDefault();
      let nextIdx = curIdx;
      if (e.key === 'ArrowRight') nextIdx = (curIdx + 1) % tabs.length;
      else if (e.key === 'ArrowLeft') nextIdx = (curIdx - 1 + tabs.length) % tabs.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = tabs.length - 1;
      const nextTab = tabs[nextIdx];
      if (nextTab) { nextTab.focus(); nextTab.click(); }
    }
  });
}
