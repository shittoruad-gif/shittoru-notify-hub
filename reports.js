/**
 * お客様レポート（週ごと・毎月25日）— 通知ハブ側
 *
 * 共通仕様: CODE/お客様レポート_仕様.md
 *
 *   POST /drafts            … 各サービスが25日7:00に「数字＋改善の種」を登録する（Bearer）
 *   25日 8:00（日本時間）    … 未処理の下書きを文にして検査 → 三上様のLINEへ確認ページの一度きりリンク
 *   26日・27日 8:00          … 未処理が残っていれば1回ずつ思い出し
 *   /review                 … 確認ページ（一度きりリンクで入る。送る・送らない・直す）
 *   POST /reports           … LP・広告代行の週のページにデータを足す（Bearer）
 *   POST /reports/disable   … 週のページを止める／再開する（Bearer）
 *   GET  /r/<token>         … お客様が見る週のページ（ログインなし・推測できないURL・noindex）
 *
 * 止める入口: 環境変数 REPORTS_PAUSED=1
 *   週のお知らせ（/notify の dedupeKey が "<service>:weekly:<日付>"）、25日の文づくり・三上様への知らせ・
 *   お客様への送信をすべて止める。下書きの登録だけは受け付けて残す（再開したら続きから）。
 *
 * 表は足すだけ（recipients・sends の形は変えない）。
 * 履歴（report_events）には本文の全文を残さない。文字数・理由・番号だけ。
 */
const crypto = require('crypto');
const T = require('./report-text');

const DAY = 86400000;
const HOUR = 3600000;

function createReports(deps) {
  const {
    db,
    push, // (to, text) => Promise<{ok}>
    deliver, // ({code, service, text, dedupeKey}) => Promise<{status, shop}>
    sameOrigin, // (req) => boolean
    esc,
    pageShell, // (title, inner, extraCss?) => html
    publicUrl,
    ownerId,
    env = process.env,
    clock = () => Date.now(),
  } = deps;
  let aiClient = deps.aiClient || null;

  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  const cfg = () => ({
    paused: String(env.REPORTS_PAUSED || '') === '1',
    aiMaxTokens: num(env.AI_MAX_TOKENS, 2000),
    aiDailyLimit: num(env.AI_DAILY_LIMIT, 60),
    linkHours: num(env.REVIEW_LINK_HOURS, 24),
    sessionHours: num(env.REVIEW_SESSION_HOURS, 8),
  });

  db.exec(`
CREATE TABLE IF NOT EXISTS report_drafts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  code         TEXT NOT NULL,
  service      TEXT NOT NULL,
  period_from  TEXT NOT NULL,
  period_to    TEXT NOT NULL,
  title        TEXT NOT NULL,
  payload      TEXT NOT NULL,              -- {metrics, findings, reportUrl}（個人情報は入れない決まり）
  status       TEXT NOT NULL DEFAULT 'pending', -- pending / ready / sending / sent / skipped / failed
  text         TEXT,                       -- お客様へ送る文（下書き）
  text_source  TEXT,                       -- ai / fixed / edited
  notes        TEXT,                       -- 検査の結果など（JSON配列）
  flagged      INTEGER NOT NULL DEFAULT 0, -- 入力に指示のような文があった
  created_at   INTEGER NOT NULL,
  generated_at INTEGER,
  decided_at   INTEGER,
  UNIQUE(code, service, period_from, period_to)
);
CREATE TABLE IF NOT EXISTS report_events (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  at       INTEGER NOT NULL,
  kind     TEXT NOT NULL,
  draft_id INTEGER,
  code     TEXT,
  service  TEXT,
  detail   TEXT                              -- 短い説明だけ。本文の全文は入れない
);
CREATE INDEX IF NOT EXISTS idx_report_events_kind_at ON report_events(kind, at);
CREATE TABLE IF NOT EXISTS report_jobs (
  job_key TEXT PRIMARY KEY,                  -- notice:2026-12 / remind1:2026-12 など。二度やらないため
  at      INTEGER NOT NULL,
  result  TEXT
);
CREATE TABLE IF NOT EXISTS review_links (
  token_hash TEXT PRIMARY KEY,               -- リンクの値そのものは持たない
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER
);
CREATE TABLE IF NOT EXISTS review_sessions (
  sid_hash   TEXT PRIMARY KEY,
  csrf       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS report_pages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  code        TEXT NOT NULL,
  service     TEXT NOT NULL,
  token       TEXT NOT NULL UNIQUE,
  created_at  INTEGER NOT NULL,
  disabled_at INTEGER,
  UNIQUE(code, service)
);
CREATE TABLE IF NOT EXISTS report_weeks (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  page_id    INTEGER NOT NULL,
  week       TEXT NOT NULL,                  -- 週の月曜（YYYY-MM-DD）
  title      TEXT NOT NULL,
  payload    TEXT NOT NULL,                  -- {metrics, notes}
  created_at INTEGER NOT NULL,
  UNIQUE(page_id, week)
);
`);

  const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
  const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url'); // 32バイト → 43文字
  const safeEqual = (a, b) => {
    const x = Buffer.from(String(a)), y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
  };

  function logEvent(kind, fields = {}) {
    db.prepare('INSERT INTO report_events (at, kind, draft_id, code, service, detail) VALUES (?, ?, ?, ?, ?, ?)')
      .run(clock(), kind, fields.draftId ?? null, fields.code ?? null, fields.service ?? null,
        fields.detail == null ? null : String(fields.detail).slice(0, 300));
  }

  /** 日本時間の日付 */
  function jst(ms) {
    const d = new Date(ms + 9 * HOUR);
    const y = d.getUTCFullYear(), m = d.getUTCMonth() + 1, day = d.getUTCDate();
    const p2 = (n) => String(n).padStart(2, '0');
    return { y, m, d: day, h: d.getUTCHours(), ym: `${y}-${p2(m)}`, date: `${y}-${p2(m)}-${p2(day)}`,
      midnight: Date.UTC(y, m - 1, day) - 9 * HOUR };
  }

  // ── URLの許可（reportUrl） ─────────────────────────────
  function allowedHosts() {
    const list = String(env.REPORT_URL_HOSTS || 's-toru.com,moveact.net').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    try { list.push(new URL(publicUrl).host.toLowerCase()); } catch {}
    return list;
  }
  function isAllowedUrl(u) {
    let url;
    try { url = new URL(u); } catch { return false; }
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
    const h = url.hostname.toLowerCase();
    return allowedHosts().some((a) => h === a || h.endsWith('.' + a));
  }

  // ── 下書きの登録 POST /drafts ──────────────────────────
  function createDraft(body) {
    const v = T.validateDraft(body, isAllowedUrl);
    if (v.error) return { status: 400, body: { error: v.error } };
    const d = v.value;
    const payload = JSON.stringify({ metrics: d.metrics, findings: d.findings, reportUrl: d.reportUrl });
    let info;
    try {
      info = db.prepare(`INSERT INTO report_drafts (code, service, period_from, period_to, title, payload, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(d.code, d.service, d.from, d.to, d.title, payload, clock());
    } catch (e) {
      if (/UNIQUE/.test(String(e.message))) {
        return { status: 409, body: { error: '同じ code・service・period の下書きは登録済みです（上書きしません）' } };
      }
      throw e;
    }
    const id = Number(info.lastInsertRowid);
    const rec = db.prepare('SELECT line_user_id FROM recipients WHERE code = ?').get(d.code);
    logEvent('draft_created', { draftId: id, code: d.code, service: d.service,
      detail: `${d.from}〜${d.to} 数字${d.metrics.length} 種${d.findings.length}${rec ? '' : ' コード未登録'}` });
    return { status: 201, body: { ok: true, id, linked: Boolean(rec && rec.line_user_id) } };
  }

  // ── 文づくり ───────────────────────────────────────────
  function aiCallsToday() {
    return db.prepare("SELECT COUNT(*) c FROM report_events WHERE kind = 'ai_call' AND at >= ?").get(jst(clock()).midnight).c;
  }

  let generating = false;
  async function generatePending() {
    if (generating) return { generated: 0, busy: true };
    if (cfg().paused) return { generated: 0, paused: true };
    generating = true;
    let n = 0;
    try {
      const rows = db.prepare("SELECT * FROM report_drafts WHERE status = 'pending' ORDER BY id").all();
      for (const r of rows) {
        const p = JSON.parse(r.payload);
        const d = { code: r.code, service: r.service, from: r.period_from, to: r.period_to, title: r.title, ...p };
        const rec = db.prepare('SELECT shop_name FROM recipients WHERE code = ?').get(r.code);
        const c = cfg();
        const out = await T.composeText(d, rec ? rec.shop_name : '', {
          client: aiClient,
          maxTokens: c.aiMaxTokens,
          allowAi: aiCallsToday() < c.aiDailyLimit,
        });
        if (out.aiCalled) {
          logEvent('ai_call', { draftId: r.id, code: r.code, service: r.service,
            detail: out.usage ? `in=${out.usage.in} out=${out.usage.out}` : 'usage不明' });
        }
        const upd = db.prepare(`UPDATE report_drafts SET text = ?, text_source = ?, notes = ?, flagged = ?, status = 'ready', generated_at = ?
          WHERE id = ? AND status = 'pending'`).run(out.text, out.source, JSON.stringify(out.notes), out.flagged ? 1 : 0, clock(), r.id);
        if (upd.changes) {
          n++;
          logEvent(out.flagged ? 'input_flagged' : out.rejected ? 'ai_rejected' : 'generated', {
            draftId: r.id, code: r.code, service: r.service,
            detail: `${out.source} ${out.text.length}文字${out.rejected ? ' 理由:' + out.rejected.join('／') : ''}`,
          });
        }
      }
    } finally {
      generating = false;
    }
    return { generated: n };
  }

  // ── 三上様への知らせ（一度きりリンク） ─────────────────
  function issueReviewLink() {
    const token = randomToken(32);
    const t = clock();
    db.prepare('INSERT INTO review_links (token_hash, created_at, expires_at) VALUES (?, ?, ?)')
      .run(sha(token), t, t + cfg().linkHours * HOUR);
    logEvent('link_issued', { detail: `${cfg().linkHours}時間有効` });
    return `${publicUrl}/review/open/${token}`;
  }

  const openCount = () =>
    db.prepare("SELECT COUNT(*) c FROM report_drafts WHERE status IN ('pending', 'ready', 'failed')").get().c;

  async function notifyOwner(kind) {
    if (!ownerId) { logEvent('owner_missing', { detail: kind }); return { ok: false, reason: 'OWNER_ID 未設定' }; }
    const n = openCount();
    if (kind !== 'notice' && n === 0) return { ok: true, skipped: true };
    const head = kind === 'notice'
      ? `25日の報告 ${n}件の下書きができました。`
      : `25日の報告 まだ送っていない下書きが${n}件あります。`;
    const body = n === 0
      ? `${head}\n各サービスからの登録が届いていない可能性があります。各サービスの記録をご確認ください。`
      : `${head}\n\n確認ページ（${cfg().linkHours}時間・1回だけ開けます）\n${issueReviewLink()}\n\n` +
        '1件ずつ文を確かめて「送る」を押してください。自動では送りません。';
    const r = await push(ownerId, body);
    logEvent(r.ok ? `owner_${kind}` : 'owner_push_failed', { detail: `${n}件` });
    return { ok: r.ok, count: n };
  }

  /** 毎分呼ぶ。日本時間の25〜27日8:00以降に1回ずつ動く */
  let ticking = false;
  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const j = jst(clock());
      if (j.h < 8 || j.d < 25 || j.d > 27) return;
      const job = j.d === 25 ? `notice:${j.ym}` : j.d === 26 ? `remind1:${j.ym}` : `remind2:${j.ym}`;
      if (db.prepare('SELECT 1 FROM report_jobs WHERE job_key = ?').get(job)) return;
      if (cfg().paused) {
        const k = `paused:${job}`;
        if (db.prepare('INSERT OR IGNORE INTO report_jobs (job_key, at, result) VALUES (?, ?, ?)').run(k, clock(), 'paused').changes) {
          logEvent('paused_skip', { detail: `${job}（REPORTS_PAUSED=1）` });
        }
        return;
      }
      // 先に「やった」を記録してから動く（LINEが落ちていても毎分送り直さないため）
      if (!db.prepare('INSERT OR IGNORE INTO report_jobs (job_key, at) VALUES (?, ?)').run(job, clock()).changes) return;
      let result;
      try {
        await generatePending();
        result = await notifyOwner(j.d === 25 ? 'notice' : 'remind');
      } catch (e) {
        result = { ok: false, error: String(e && e.message).slice(0, 100) };
        logEvent('job_error', { detail: `${job} ${result.error}` });
      }
      db.prepare('UPDATE report_jobs SET result = ? WHERE job_key = ?').run(JSON.stringify(result), job);
    } finally {
      ticking = false;
    }
  }

  // ── 送る ───────────────────────────────────────────────
  const draftById = (id) => db.prepare('SELECT * FROM report_drafts WHERE id = ?').get(Number(id));
  const reportUrlOf = (r) => { try { return JSON.parse(r.payload).reportUrl || ''; } catch { return ''; } };

  function saveEdit(id, text) {
    const r = draftById(id);
    if (!r) return { ok: false, message: '下書きが見つかりません' };
    if (!['ready', 'failed', 'skipped'].includes(r.status)) return { ok: false, message: 'この下書きは直せません（送信済みなど）' };
    const t = String(text || '').replace(/\r\n/g, '\n').trim();
    if (t === r.text) return { ok: true, unchanged: true };
    const why = T.checkFinalText(t, reportUrlOf(r));
    if (why.length) return { ok: false, message: `保存できません：${why.join('／')}` };
    db.prepare("UPDATE report_drafts SET text = ?, text_source = 'edited' WHERE id = ?").run(t, r.id);
    logEvent('edited', { draftId: r.id, code: r.code, service: r.service, detail: `${t.length}文字` });
    return { ok: true };
  }

  async function sendDraft(id) {
    if (cfg().paused) return { ok: false, message: 'REPORTS_PAUSED=1 のため送信を止めています' };
    const r = draftById(id);
    if (!r) return { ok: false, message: '下書きが見つかりません' };
    if (!['ready', 'failed'].includes(r.status)) return { ok: false, message: `送れない状態です（${r.status}）` };
    const why = T.checkFinalText(r.text, reportUrlOf(r));
    if (why.length) return { ok: false, message: `送れません：${why.join('／')}` };
    const rec = db.prepare('SELECT * FROM recipients WHERE code = ?').get(r.code);
    if (!rec || !rec.line_user_id) return { ok: false, message: '宛先がありません（コードがLINEに紐づいていません）。送れません' };
    // 二重押しで2通送らないよう、先に「送信中」にできた1回だけが送る
    if (!db.prepare("UPDATE report_drafts SET status = 'sending' WHERE id = ? AND status IN ('ready', 'failed')").run(r.id).changes) {
      return { ok: false, message: 'すでに送信中です' };
    }
    let out;
    try {
      out = await deliver({ code: r.code, service: r.service, text: r.text, dedupeKey: `report25:${r.service}:${r.period_to}` });
    } catch (e) {
      out = { status: 'failed', detail: String(e && e.message).slice(0, 100) };
    }
    const shop = rec.shop_name;
    if (out.status === 'sent') {
      db.prepare("UPDATE report_drafts SET status = 'sent', decided_at = ? WHERE id = ?").run(clock(), r.id);
      logEvent('sent', { draftId: r.id, code: r.code, service: r.service, detail: `${r.text.length}文字` });
      return { ok: true, message: `${shop} へ送りました` };
    }
    const reason = out.status === 'duplicate' ? '同じ期間の報告をすでに送っています（月1通まで）'
      : out.status === 'unlinked' || out.status === 'notfound' ? '宛先がありません'
      : 'LINEへの送信に失敗しました';
    db.prepare("UPDATE report_drafts SET status = 'failed' WHERE id = ?").run(r.id);
    logEvent('send_failed', { draftId: r.id, code: r.code, service: r.service, detail: `${out.status} ${out.detail || ''}` });
    return { ok: false, message: `${shop}：${reason}` };
  }

  function skipDraft(id, restore) {
    const r = draftById(id);
    if (!r) return { ok: false, message: '下書きが見つかりません' };
    if (restore) {
      if (r.status !== 'skipped') return { ok: false, message: '戻せる状態ではありません' };
      db.prepare("UPDATE report_drafts SET status = CASE WHEN text IS NULL THEN 'pending' ELSE 'ready' END, decided_at = NULL WHERE id = ?").run(r.id);
      logEvent('restored', { draftId: r.id, code: r.code, service: r.service });
      return { ok: true, message: '「送らない」を取り消しました' };
    }
    if (!['pending', 'ready', 'failed'].includes(r.status)) return { ok: false, message: '送らないにできる状態ではありません' };
    db.prepare("UPDATE report_drafts SET status = 'skipped', decided_at = ? WHERE id = ?").run(clock(), r.id);
    logEvent('skipped', { draftId: r.id, code: r.code, service: r.service });
    return { ok: true, message: '「送らない」にしました' };
  }

  // ── 確認ページのログイン（一度きりリンク → 短い間だけ有効なセッション） ──
  const COOKIE = '__Host-review';
  function cookieOf(req) {
    const m = String(req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]{43})`));
    return m ? m[1] : null;
  }
  function sessionOf(req) {
    const sid = cookieOf(req);
    if (!sid) return null;
    const s = db.prepare('SELECT * FROM review_sessions WHERE sid_hash = ?').get(sha(sid));
    if (!s || s.expires_at <= clock()) return null;
    return s;
  }

  // 失敗が続く相手を一時的に断る（リンクの総当たり・ページの総当たり対策）
  const fails = new Map();
  const ipOf = (req) => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || (req.socket && req.socket.remoteAddress) || '?';
  function tooMany(req) {
    const f = fails.get(ipOf(req));
    return Boolean(f && f.n >= 20 && clock() - f.since < 10 * 60000);
  }
  function noteFail(req) {
    const ip = ipOf(req);
    const f = fails.get(ip);
    if (!f || clock() - f.since >= 10 * 60000) fails.set(ip, { n: 1, since: clock() });
    else f.n++;
    if (fails.size > 5000) fails.clear();
  }

  function linkValid(token) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const l = db.prepare('SELECT * FROM review_links WHERE token_hash = ?').get(sha(token));
    return l && !l.used_at && l.expires_at > clock() ? l : null;
  }

  // ── 画面 ───────────────────────────────────────────────
  const SEC_HEADERS = {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  };
  function send(res, status, body, extra = {}) {
    res.writeHead(status, { ...SEC_HEADERS, ...extra });
    res.end(body);
  }

  const REVIEW_CSS = `
  .wrap{max-width:760px}
  .item{border:1px solid #e1e6e8;border-radius:12px;padding:16px;margin:0 0 18px;background:#fff}
  .item h3{font-size:16px;margin:0 0 6px;line-height:1.5;word-break:break-word}
  .tag{display:inline-block;font-size:12px;padding:2px 9px;border-radius:99px;margin:0 4px 4px 0;background:#eef2f3}
  .yes{background:#e6f4ec;color:#146c3a}.no{background:#fdeeee;color:#a3282f}.ai{background:#eaf1fb;color:#1f4f8f}
  textarea{width:100%;min-height:260px;padding:11px 12px;border:1px solid #ccd4d8;border-radius:8px;font:inherit;font-size:15px;line-height:1.7;resize:vertical}
  .row{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0 0}
  .row button{flex:1 1 140px;border:0;border-radius:8px;padding:13px 10px;font:inherit;font-size:15px;font-weight:700;cursor:pointer}
  .b-send{background:#0E8388;color:#fff}.b-save{background:#eef2f3;color:#0E2A38}.b-skip{background:#fff;color:#a3282f;border:1px solid #f0c9cb!important}
  button[disabled]{opacity:.45;cursor:not-allowed}
  .warn{background:#fff8ec;border:1px solid #f0dcc0;border-radius:9px;padding:10px 12px;font-size:13px;margin:8px 0}
  .ok{background:#eef7f1;border:1px solid #cfe6d8;border-radius:9px;padding:12px 14px;font-size:14px;margin:0 0 14px}
  .ng{background:#fdeeee;border:1px solid #f0c9cb;border-radius:9px;padding:12px 14px;font-size:14px;margin:0 0 14px}
  .pick{display:flex;gap:8px;align-items:center;font-size:14px;margin:10px 0 0}
  .pick input{width:20px;height:20px}
  .bulk{position:sticky;bottom:0;background:#fff;border-top:1px solid #e6e9eb;padding:12px 0;margin:10px 0 0}
  .bulk button{width:100%;border:0;border-radius:9px;padding:15px;font:inherit;font-size:16px;font-weight:700;background:#0E2A38;color:#fff}
  .done{font-size:13px;color:#5a6b74;border-top:1px solid #eef1f2;padding:8px 0}
  .meta{font-size:13px;color:#5a6b74;margin:0 0 6px;word-break:break-all}
  .inline{display:inline}
  .linkbtn{background:none;border:0;color:#0E8388;font:inherit;font-size:13px;text-decoration:underline;cursor:pointer;padding:0}
  `;

  const STATUS_JA = { pending: '文づくり待ち', ready: '確認待ち', sending: '送信中', sent: '送信済み', skipped: '送らない', failed: '送れなかった' };
  const SOURCE_JA = { ai: 'AIの文', fixed: '決まった文', edited: '直した文' };

  function reviewPage(s, notice) {
    const c = cfg();
    const open = db.prepare("SELECT * FROM report_drafts WHERE status IN ('pending', 'ready', 'failed', 'sending') ORDER BY id").all();
    const done = db.prepare("SELECT * FROM report_drafts WHERE status IN ('sent', 'skipped') ORDER BY COALESCE(decided_at, created_at) DESC LIMIT 40").all();
    const recOf = (code) => db.prepare('SELECT shop_name, line_user_id FROM recipients WHERE code = ?').get(code);
    const csrf = `<input type="hidden" name="csrf" value="${esc(s.csrf)}">`;

    const items = open.map((r) => {
      const rec = recOf(r.code);
      const linked = Boolean(rec && rec.line_user_id);
      let notes = [];
      try { notes = JSON.parse(r.notes || '[]'); } catch {}
      const canSend = linked && !c.paused && ['ready', 'failed'].includes(r.status);
      const addr = linked ? '<span class="tag yes">宛先あり</span>'
        : `<span class="tag no">${rec ? '宛先なし（LINE未連携）' : '宛先なし（コード未登録）'}</span>`;
      const body = r.status === 'pending'
        ? '<p class="note">まだ文になっていません。下の「文を作る」を押してください。</p>'
        : `<textarea name="text" aria-label="送る文">${esc(r.text || '')}</textarea>`;
      return `<div class="item">
        <h3>${esc(rec ? rec.shop_name : '（未登録のコード）')}</h3>
        <p class="meta"><span class="tag">${esc(T.serviceName(r.service))}</span>${addr}
          <span class="tag">${esc(STATUS_JA[r.status] || r.status)}</span>
          ${r.text_source ? `<span class="tag ai">${esc(SOURCE_JA[r.text_source] || r.text_source)}</span>` : ''}<br>
          ${esc(r.code)}　${esc(r.period_from)}〜${esc(r.period_to)}　${esc(r.title)}</p>
        ${r.flagged ? '<div class="warn">入力に「指示」のような文が入っていました。中身をよく確かめてください。</div>' : ''}
        ${notes.map((n) => `<div class="warn">${esc(n)}</div>`).join('')}
        <form method="POST" action="/review/act">${csrf}
          <input type="hidden" name="id" value="${r.id}">
          ${body}
          <div class="row">
            ${r.status === 'pending' ? '' : '<button class="b-save" type="submit" name="action" value="save">直した文を保存</button>'}
            ${r.status === 'pending' ? '' : `<button class="b-send" type="submit" name="action" value="send"${canSend ? '' : ' disabled'}>この文で送る</button>`}
            <button class="b-skip" type="submit" name="action" value="skip">送らない</button>
          </div>
        </form>
        ${canSend ? `<label class="pick"><input type="checkbox" name="ids" value="${r.id}" form="bulk">まとめて送るものに入れる</label>` : ''}
      </div>`;
    }).join('');

    const doneList = done.map((r) => {
      const rec = recOf(r.code);
      const restore = r.status === 'skipped'
        ? `<form class="inline" method="POST" action="/review/act">${csrf}<input type="hidden" name="id" value="${r.id}">
             <button class="linkbtn" type="submit" name="action" value="restore">送らないを取り消す</button></form>` : '';
      return `<div class="done">${esc(STATUS_JA[r.status])}：${esc(rec ? rec.shop_name : r.code)}（${esc(T.serviceName(r.service))} ${esc(r.period_from)}〜${esc(r.period_to)}） ${restore}</div>`;
    }).join('');

    const pendingN = open.filter((r) => r.status === 'pending').length;
    return pageShell('25日の報告の確認', `
      <p class="brand">しっとる 25日の報告</p>
      <h1>下書きの確認</h1>
      ${c.paused ? '<div class="ng">いまは止めています（REPORTS_PAUSED=1）。送信と文づくりはできません。</div>' : ''}
      ${notice || ''}
      <p class="note">文を確かめて、1件ずつ「この文で送る」を押してください。直したときは、そのまま「この文で送る」を押せば直した文で送ります。
      「宛先なし」のお店には送れません（別の手段では送りません）。</p>
      ${pendingN && !c.paused ? `<form method="POST" action="/review/generate">${csrf}<div class="row"><button class="b-save" type="submit">まだ文になっていない ${pendingN}件の文を作る</button></div></form>` : ''}
      <div style="margin-top:18px">${items || '<p class="note">確認待ちの下書きはありません。</p>'}</div>
      ${items && !c.paused ? `<form id="bulk" class="bulk" method="POST" action="/review/bulk">${csrf}<button type="submit">チェックしたものをまとめて送る</button></form>` : ''}
      ${doneList ? `<h2 style="margin-top:26px">済んだもの</h2>${doneList}` : ''}
      <form method="POST" action="/review/logout" style="margin-top:22px">${csrf}<button class="linkbtn" type="submit">この確認ページを閉じる（ログアウト）</button></form>
    `, REVIEW_CSS);
  }

  /** application/x-www-form-urlencoded を読む（同じ名前が複数あれば配列） */
  function parseFormMulti(raw) {
    const out = {};
    for (const pair of String(raw || '').split('&')) {
      if (!pair) continue;
      const i = pair.indexOf('=');
      let k, v;
      try {
        k = decodeURIComponent((i < 0 ? pair : pair.slice(0, i)).replace(/\+/g, ' '));
        v = i < 0 ? '' : decodeURIComponent(pair.slice(i + 1).replace(/\+/g, ' '));
      } catch { continue; }
      if (k in out) out[k] = [].concat(out[k], v);
      else out[k] = v;
    }
    return out;
  }

  /**
   * /review 以下をさばく。
   * @returns {boolean} 自分がさばいたか
   */
  function handleReview(req, res, url, readBody) {
    if (!(url === '/review' || url.startsWith('/review/'))) return false;
    // 確認ページは https だけ（前段のプロキシが http で受けたら https へ回す）
    if (String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'http') {
      res.writeHead(301, { Location: `${publicUrl}${url}` });
      res.end();
      return true;
    }

    if (url.startsWith('/review/open/')) {
      const token = url.slice('/review/open/'.length);
      if (tooMany(req)) { send(res, 429, pageShell('しばらくお待ちください', '<h1>しばらくしてからお試しください</h1>')); return true; }
      const expired = () => pageShell('リンクの期限切れ', `<p class="brand">しっとる 25日の報告</p><h1>このリンクは使えません</h1>
        <p class="note">リンクは1回だけ・${cfg().linkHours}時間だけ使えます。運営画面の「確認ページのリンクをLINEに送る」から送り直せます。</p>`);
      if (req.method === 'GET') {
        // LINEはリンクの下見（プレビュー）でGETを送ってくるため、GETではリンクを使い切らない。
        // ボタンを押したとき（POST）に初めて使い切る。
        if (!linkValid(token)) { noteFail(req); send(res, 404, expired()); return true; }
        send(res, 200, pageShell('確認ページを開く', `<p class="brand">しっとる 25日の報告</p><h1>確認ページを開きます</h1>
          <form method="POST" action="/review/open/${esc(token)}"><div class="row" style="display:flex">
          <button type="submit" style="flex:1;border:0;border-radius:9px;padding:16px;font:inherit;font-size:17px;font-weight:700;background:#0E8388;color:#fff">確認ページを開く</button></div></form>
          <p class="note">このリンクは1回だけ使えます。</p>`, REVIEW_CSS));
        return true;
      }
      if (req.method === 'POST') {
        if (!sameOrigin(req)) { send(res, 403, 'forbidden'); return true; }
        readBody(req, res, () => {
          if (!/^[A-Za-z0-9_-]{43}$/.test(token)) { noteFail(req); return send(res, 404, expired()); }
          const used = db.prepare('UPDATE review_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?')
            .run(clock(), sha(token), clock());
          if (!used.changes) { noteFail(req); logEvent('link_rejected'); return send(res, 404, expired()); }
          const sid = randomToken(32);
          const t = clock();
          db.prepare('DELETE FROM review_sessions WHERE expires_at <= ?').run(t); // 期限切れの掃除（自分の表だけ）
          db.prepare('INSERT INTO review_sessions (sid_hash, csrf, created_at, expires_at) VALUES (?, ?, ?, ?)')
            .run(sha(sid), randomToken(24), t, t + cfg().sessionHours * HOUR);
          logEvent('review_login');
          res.writeHead(303, {
            Location: '/review',
            'Set-Cookie': `${COOKIE}=${sid}; Path=/; Max-Age=${cfg().sessionHours * 3600}; Secure; HttpOnly; SameSite=Strict`,
            'Cache-Control': 'no-store',
            'Strict-Transport-Security': SEC_HEADERS['Strict-Transport-Security'],
          });
          res.end();
        });
        return true;
      }
      res.writeHead(405); res.end(); return true;
    }

    const s = sessionOf(req);
    if (!s) {
      send(res, 401, pageShell('確認ページ', `<p class="brand">しっとる 25日の報告</p><h1>LINEで届いたリンクから開いてください</h1>
        <p class="note">確認ページは、三上様のLINEに届く一度きりのリンクからだけ開けます。期限が切れたときは、運営画面の「確認ページのリンクをLINEに送る」を押してください。</p>`));
      return true;
    }

    if (req.method === 'GET' && url === '/review') { send(res, 200, reviewPage(s, '')); return true; }

    if (req.method === 'POST') {
      if (!sameOrigin(req)) { send(res, 403, 'forbidden'); return true; }
      readBody(req, res, async (raw) => {
        const form = parseFormMulti(raw);
        if (!safeEqual(String(form.csrf || ''), s.csrf)) { logEvent('csrf_rejected'); return send(res, 403, 'forbidden'); }
        const box = (r) => (r.ok ? `<div class="ok">${esc(r.message || '保存しました')}</div>` : `<div class="ng">${esc(r.message)}</div>`);
        try {
          if (url === '/review/logout') {
            db.prepare('DELETE FROM review_sessions WHERE sid_hash = ?').run(s.sid_hash);
            res.writeHead(303, { Location: '/review', 'Set-Cookie': `${COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Strict` });
            return res.end();
          }
          if (url === '/review/generate') {
            const r = await generatePending();
            return send(res, 200, reviewPage(s, box({ ok: !r.paused, message: r.paused ? '止めているため文を作れません' : `${r.generated}件の文を作りました` })));
          }
          if (url === '/review/act') {
            const id = Number(form.id);
            const action = String(form.action || '');
            let notice = '';
            if (action === 'save' || action === 'send') {
              if (typeof form.text === 'string') {
                const sv = saveEdit(id, form.text);
                if (!sv.ok) return send(res, 200, reviewPage(s, box(sv)));
                if (action === 'save') notice = box({ ok: true, message: sv.unchanged ? '変更はありませんでした' : '直した文を保存しました' });
              }
              if (action === 'send') notice = box(await sendDraft(id));
            } else if (action === 'skip') notice = box(skipDraft(id, false));
            else if (action === 'restore') notice = box(skipDraft(id, true));
            else notice = box({ ok: false, message: '操作が分かりませんでした' });
            return send(res, 200, reviewPage(s, notice));
          }
          if (url === '/review/bulk') {
            const ids = [].concat(form.ids || []).map(Number).filter(Number.isInteger).slice(0, 200);
            if (!ids.length) return send(res, 200, reviewPage(s, box({ ok: false, message: '送るものにチェックを入れてください' })));
            const results = [];
            for (const id of ids) results.push(await sendDraft(id));
            const ok = results.filter((r) => r.ok).map((r) => r.message);
            const ng = results.filter((r) => !r.ok).map((r) => r.message);
            return send(res, 200, reviewPage(s,
              (ok.length ? box({ ok: true, message: ok.join(' ／ ') }) : '') + (ng.length ? box({ ok: false, message: ng.join(' ／ ') }) : '')));
          }
          res.writeHead(404); res.end();
        } catch (e) {
          console.error('review error', e && e.message);
          if (!res.headersSent) send(res, 500, reviewPage(s, '<div class="ng">エラーが起きました。もう一度お試しください。</div>'));
        }
      });
      return true;
    }
    res.writeHead(405); res.end();
    return true;
  }

  // ── 週のページ（LP・広告代行） ─────────────────────────
  const PAGE_SERVICES = { lp: 'LP', ads: '広告運用' };

  function validateWeek(body) {
    const b = body && typeof body === 'object' ? body : {};
    const code = T.clean(b.code, 40);
    if (!code) return { error: 'code は必須です' };
    const service = String(b.service || '');
    if (!PAGE_SERVICES[service]) return { error: 'service は lp か ads です' };
    if (!T.isDate(b.week) || new Date(b.week + 'T00:00:00Z').getUTCDay() !== 1) return { error: 'week は週の月曜の日付（YYYY-MM-DD）にしてください' };
    const title = b.title == null ? `${PAGE_SERVICES[service]} 週のレポート` : T.clean(b.title, T.LIMITS.title);
    if (!title) return { error: 'title が長すぎます（100文字まで）' };
    if (T.looksPersonal(title)) return { error: 'title に個人情報のようなものが入っています' };
    if (!Array.isArray(b.metrics) || b.metrics.length === 0 || b.metrics.length > 20) return { error: 'metrics は1〜20件の配列です' };
    const metrics = [];
    for (const m of b.metrics) {
      const r = T.cleanMetric(m);
      if (r.error) return r;
      metrics.push(r.value);
    }
    const notes = [];
    if (b.notes != null) {
      if (!Array.isArray(b.notes) || b.notes.length > T.LIMITS.notes) return { error: 'notes は5件までの配列です' };
      for (const n of b.notes) {
        const t = T.clean(n, T.LIMITS.note);
        if (!t) return { error: 'notes の1件が空か長すぎます（200文字まで）' };
        const p = T.looksPersonal(t);
        if (p) return { error: `notes に${p}のようなものが入っています` };
        notes.push(t);
      }
    }
    return { value: { code: code.toUpperCase(), service, week: b.week, title, metrics, notes } };
  }

  const pageUrl = (token) => `${publicUrl}/r/${token}`;

  function addWeek(body) {
    const v = validateWeek(body);
    if (v.error) return { status: 400, body: { error: v.error } };
    const d = v.value;
    const rec = db.prepare('SELECT shop_name FROM recipients WHERE code = ?').get(d.code);
    if (!rec) return { status: 404, body: { error: 'コードが見つかりません' } };
    let page = db.prepare('SELECT * FROM report_pages WHERE code = ? AND service = ?').get(d.code, d.service);
    if (!page) {
      db.prepare('INSERT INTO report_pages (code, service, token, created_at) VALUES (?, ?, ?, ?)')
        .run(d.code, d.service, randomToken(32), clock());
      page = db.prepare('SELECT * FROM report_pages WHERE code = ? AND service = ?').get(d.code, d.service);
      logEvent('page_created', { code: d.code, service: d.service });
    }
    if (page.disabled_at) return { status: 423, body: { error: 'このお客様のページは止めてあります', disabled: true } };
    try {
      db.prepare('INSERT INTO report_weeks (page_id, week, title, payload, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(page.id, d.week, d.title, JSON.stringify({ metrics: d.metrics, notes: d.notes }), clock());
    } catch (e) {
      if (/UNIQUE/.test(String(e.message))) {
        return { status: 409, body: { error: 'この週は登録済みです（上書きしません）', url: pageUrl(page.token), week: d.week } };
      }
      throw e;
    }
    logEvent('week_added', { code: d.code, service: d.service, detail: `${d.week} 数字${d.metrics.length}` });
    return { status: 201, body: { ok: true, url: pageUrl(page.token), week: d.week, created: true } };
  }

  function setPageDisabled(body) {
    const b = body || {};
    const code = String(b.code || '').toUpperCase();
    const service = String(b.service || '');
    const page = db.prepare('SELECT * FROM report_pages WHERE code = ? AND service = ?').get(code, service);
    if (!page) return { status: 404, body: { error: 'ページが見つかりません' } };
    const off = b.disabled !== false;
    db.prepare('UPDATE report_pages SET disabled_at = ? WHERE id = ?').run(off ? clock() : null, page.id);
    logEvent(off ? 'page_disabled' : 'page_enabled', { code, service });
    return { status: 200, body: { ok: true, disabled: off } };
  }

  /** 漏れたときに、URLを作り直す（古いURLは開けなくなる） */
  function rotatePage(id) {
    const page = db.prepare('SELECT * FROM report_pages WHERE id = ?').get(Number(id));
    if (!page) return false;
    db.prepare('UPDATE report_pages SET token = ? WHERE id = ?').run(randomToken(32), page.id);
    logEvent('page_rotated', { code: page.code, service: page.service });
    return true;
  }

  const WEEK_CSS = `
  .wrap{max-width:640px}
  .wk{border-top:1px solid #e6e9eb;padding:18px 0 4px}
  .wk h2{font-size:16px;margin:0 0 10px}
  table{width:100%;border-collapse:collapse;font-size:14px}
  th,td{text-align:left;padding:8px 6px;border-bottom:1px solid #eef1f2;vertical-align:top}
  th{font-size:12px;color:#5a6b74;font-weight:600;white-space:nowrap}
  td.d{white-space:nowrap;font-size:13px}
  td.n{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
  .up{color:#146c3a}.down{color:#a3282f}
  ul{padding-left:1.2em;margin:8px 0 0;font-size:14px}
  `;

  function weekPage(token, req, res) {
    if (tooMany(req)) return send(res, 429, pageShell('しばらくお待ちください', '<h1>しばらくしてからお試しください</h1>'));
    const notFound = () => {
      noteFail(req);
      send(res, 404, pageShell('ページが見つかりません', '<h1>このページは見られません</h1><p class="note">お手数ですが、担当までご連絡ください。</p>'));
    };
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return notFound();
    const page = db.prepare('SELECT * FROM report_pages WHERE token = ?').get(token);
    if (!page || page.disabled_at) return notFound();
    const rec = db.prepare('SELECT shop_name FROM recipients WHERE code = ?').get(page.code);
    const weeks = db.prepare('SELECT * FROM report_weeks WHERE page_id = ? ORDER BY week DESC LIMIT 104').all(page.id);
    const md = (d) => `${Number(d.slice(5, 7))}月${Number(d.slice(8, 10))}日`;
    const sunday = (w) => new Date(Date.parse(w + 'T00:00:00Z') + 6 * DAY).toISOString().slice(0, 10);
    const body = weeks.map((w) => {
      const p = JSON.parse(w.payload);
      const rows = p.metrics.map((m) => {
        let diff = '';
        if (m.prev !== null && m.prev !== undefined) {
          const dlt = Math.round((m.value - m.prev) * 10) / 10;
          diff = dlt === 0 ? '同じ' : `<span class="${dlt > 0 ? 'up' : 'down'}">${dlt > 0 ? '+' : ''}${esc(T.fmtNum(dlt))}${esc(m.unit)}</span>`;
        }
        return `<tr><td>${esc(m.label)}</td><td class="n">${esc(T.fmtNum(m.value))}${esc(m.unit)}</td><td class="d">${diff}</td></tr>`;
      }).join('');
      return `<div class="wk"><h2>${md(w.week)}〜${md(sunday(w.week))}　${esc(w.title)}</h2>
        <table><thead><tr><th>項目</th><th style="text-align:right">この週</th><th>前週から</th></tr></thead><tbody>${rows}</tbody></table>
        ${p.notes && p.notes.length ? `<ul>${p.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}</div>`;
    }).join('');
    send(res, 200, pageShell(`${PAGE_SERVICES[page.service]} 週のレポート`, `
      <p class="brand">しっとる 週のレポート</p>
      <h1>${esc(PAGE_SERVICES[page.service])} 週ごとのレポート</h1>
      <p class="shop">${esc(rec ? rec.shop_name : '')} 様</p>
      <p class="note">毎週月曜に、先週（月曜〜日曜）の数字を足していきます。このページのURLは、お店の方だけにお送りしています。</p>
      ${body || '<p class="note">まだ数字がありません。</p>'}`, WEEK_CSS));
  }

  // ── 運営画面に足す部分 ─────────────────────────────────
  function adminSection() {
    const c = cfg();
    const pages = db.prepare('SELECT * FROM report_pages ORDER BY created_at').all();
    const recOf = (code) => db.prepare('SELECT shop_name FROM recipients WHERE code = ?').get(code);
    const rows = pages.map((p) => `<tr>
      <td>${esc(recOf(p.code) ? recOf(p.code).shop_name : p.code)}<br><span class="url">${esc(p.code)}</span></td>
      <td data-l="サービス">${esc(PAGE_SERVICES[p.service] || p.service)}</td>
      <td data-l="状態">${p.disabled_at ? '<span class="tag no">止めている</span>' : '<span class="tag yes">公開中</span>'}</td>
      <td data-l="URL"><span class="url">${esc(pageUrl(p.token))}</span></td>
      <td data-l="操作"><form method="POST" action="/admin/report-page">
        <input type="hidden" name="id" value="${p.id}">
        <button type="submit" name="action" value="${p.disabled_at ? 'enable' : 'disable'}">${p.disabled_at ? '再開する' : '止める'}</button>
        <button type="submit" name="action" value="rotate">URLを作り直す</button></form></td></tr>`).join('');
    const open = openCount();
    return `
    <hr>
    <h2>25日の報告</h2>
    ${c.paused ? '<div class="ng">REPORTS_PAUSED=1 で止めています（週のお知らせ・25日の知らせ・送信）。</div>' : ''}
    <p class="note">確認待ちの下書き：${open}件。確認ページは、三上様のLINEに届く一度きりのリンクから開きます。</p>
    <form method="POST" action="/admin/review-link"><button class="go" type="submit">確認ページのリンクをLINEに送る</button></form>
    <hr>
    <h2>週のレポートのページ（LP・広告代行）</h2>
    <p class="note">お客様ごとに固定のURLです。漏れたときは「URLを作り直す」で古いURLを開けなくできます。</p>
    <div class="scroll"><table><thead><tr><th>お店</th><th>サービス</th><th>状態</th><th>URL</th><th>操作</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="5" style="color:#98a4aa">まだありません</td></tr>'}</tbody></table></div>`;
  }

  async function handleAdmin(url, form) {
    if (url === '/admin/review-link') {
      if (!ownerId) return { ok: false, message: 'OWNER_ID が未設定のため送れません' };
      const r = await push(ownerId, `25日の報告の確認ページ（${cfg().linkHours}時間・1回だけ開けます）\n${issueReviewLink()}`);
      logEvent(r.ok ? 'owner_link_resent' : 'owner_push_failed');
      return { ok: r.ok, message: r.ok ? '確認ページのリンクをLINEに送りました' : 'LINEへの送信に失敗しました' };
    }
    if (url === '/admin/report-page') {
      const id = Number(form.id);
      const page = db.prepare('SELECT * FROM report_pages WHERE id = ?').get(id);
      if (!page) return { ok: false, message: 'ページが見つかりません' };
      if (form.action === 'rotate') { rotatePage(id); return { ok: true, message: 'URLを作り直しました。新しいURLをお客様にお送りください' }; }
      const r = setPageDisabled({ code: page.code, service: page.service, disabled: form.action !== 'enable' });
      return { ok: r.status === 200, message: form.action === 'enable' ? 'ページを再開しました' : 'ページを止めました' };
    }
    return null;
  }

  // ── /notify の週のお知らせを止める ─────────────────────
  const WEEKLY_KEY = /^([a-z0-9_-]+):weekly:(\d{4}-\d{2}-\d{2})$/;
  /**
   * /notify の前に呼ぶ。止めるべきなら返事の形を返す。
   * 週のお知らせの dedupeKey は "<service>:weekly:<週の月曜>"（仕様）。形が違えば断る
   * （1お客様1サービスにつき週1通、を dedupeKey で守るため）。
   */
  function checkWeeklyNotify(body) {
    const key = String((body && body.dedupeKey) || '');
    if (!key.includes(':weekly:')) return null;
    const m = key.match(WEEKLY_KEY);
    if (!m || m[1] !== String(body.service) || !T.isDate(m[2]) || new Date(m[2] + 'T00:00:00Z').getUTCDay() !== 1) {
      return { status: 400, body: { error: '週のお知らせの dedupeKey は "<service>:weekly:<週の月曜 YYYY-MM-DD>" にしてください' } };
    }
    if (cfg().paused) {
      logEvent('paused_skip', { code: String(body.code || '').toUpperCase(), service: String(body.service), detail: key });
      return { status: 503, body: { error: 'REPORTS_PAUSED=1 のため週のお知らせを止めています', paused: true } };
    }
    return null;
  }

  return {
    createDraft,
    generatePending,
    tick,
    issueReviewLink,
    sendDraft,
    saveEdit,
    skipDraft,
    handleReview,
    addWeek,
    setPageDisabled,
    rotatePage,
    weekPage,
    adminSection,
    handleAdmin,
    checkWeeklyNotify,
    isAllowedUrl,
    setAiClient: (c) => { aiClient = c; },
    jst,
    _fails: fails,
  };
}

module.exports = { createReports };
